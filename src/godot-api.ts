import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, lstat, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, extname, isAbsolute, join, resolve } from 'node:path';

const kinds = ['class', 'method', 'property', 'signal'] as const;
const maxDumpBytes = 32 * 1024 * 1024;
const dumpTimeoutMs = 30_000;
const maxCachedExecutables = 3;

type ApiKind = typeof kinds[number];
type DumpRecord = Record<string, unknown>;

export interface GodotApiLookupOptions {
  query: string;
  kind?: ApiKind;
  className?: string;
  limit?: number;
}

interface ApiSymbol {
  kind: ApiKind;
  name: string;
  qualifiedName: string;
  signature: string;
  className?: string;
  inherits?: string;
  apiType?: string;
  isInstantiable?: boolean;
  isVirtual?: true;
  setter?: string;
  getter?: string;
  briefDescription?: string;
  description?: string;
  descriptionTruncated?: boolean;
  inherited?: true;
}

export interface GodotApiLookupResult {
  engineVersion: string;
  query: string;
  className?: string;
  kind?: ApiKind;
  totalMatches: number;
  truncated: boolean;
  results: ApiSymbol[];
}

interface IndexedSymbol {
  symbol: ApiSymbol;
  name: string;
  compactName: string;
}

interface ApiClass {
  detail: IndexedSymbol;
  members: IndexedSymbol[];
}

interface ApiIndex {
  engineVersion: string;
  classes: Map<string, ApiClass>;
  symbols: IndexedSymbol[];
}

const cache = new Map<string, { fingerprint: string; index: Promise<ApiIndex> }>();

function lookupText(value: unknown, label: string, maxLength: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maxLength || /[\x00-\x1f\x7f]/.test(value)) {
    throw new Error(`${label} must be a non-empty string of at most ${maxLength} characters without control characters.`);
  }
  return value.trim();
}

async function executablePath(executable: string): Promise<string> {
  if (isAbsolute(executable) || executable.includes('/') || (process.platform === 'win32' && executable.includes('\\'))) {
    return resolve(executable);
  }
  const extensions = process.platform === 'win32' && !extname(executable) ? ['.com', '.exe'] : [''];
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    for (const extension of extensions) {
      const candidate = resolve(dir.replace(/^"(.*)"$/, '$1'), executable + extension);
      const file = await stat(candidate).catch(() => undefined);
      if (file?.isFile() && await access(candidate, constants.X_OK).then(() => true, () => false)) return candidate;
    }
  }
  throw new Error('Godot was not found on PATH. Set GODOT_PATH to the Godot editor executable.');
}

async function binaryFingerprint(executable: string): Promise<string> {
  const file = await stat(executable, { bigint: true }).catch(() => undefined);
  if (!file?.isFile()) throw new Error('Could not read the configured Godot executable. Check GODOT_PATH.');
  return [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(':');
}

/**
 * The environment with Godot's settings, data and cache folders moved into `root`.
 * Dumping the API with docs rewrites the editor's documentation cache, which the user's editor
 * or another headless Godot run may be reading at that moment; in its own folders it cannot clash.
 */
function isolatedProfileEnv(root: string): NodeJS.ProcessEnv {
  const folders: Record<string, string> = {
    APPDATA: join(root, 'roaming'), // Windows
    LOCALAPPDATA: join(root, 'local'),
    XDG_CONFIG_HOME: join(root, 'config'), // Linux and BSD
    XDG_DATA_HOME: join(root, 'data'),
    XDG_CACHE_HOME: join(root, 'cache'),
    ...(process.platform === 'darwin' ? { HOME: root } : {}), // macOS reads only HOME
  };
  const replaced = new Set(Object.keys(folders).map(name => name.toUpperCase()));
  // Windows treats variable names case-insensitively, so drop every spelling being replaced.
  const kept = Object.entries(process.env).filter(([name]) => !replaced.has(process.platform === 'win32' ? name.toUpperCase() : name));
  return { ...Object.fromEntries(kept), ...folders };
}

function runDump(executable: string, cwd: string): Promise<void> {
  return new Promise((resolveDump, reject) => {
    const child = execFile(executable, ['--headless', '--quit', '--dump-extension-api-with-docs'], {
      cwd,
      env: isolatedProfileEnv(join(cwd, 'profile')),
      windowsHide: true,
      killSignal: 'SIGKILL',
      timeout: dumpTimeoutMs,
      maxBuffer: 128 * 1024,
    }, error => {
      if (!error) return resolveDump();
      if (error.killed) return reject(new Error('Godot timed out while generating its API reference.'));
      reject(new Error('Godot could not generate its API reference. Check that GODOT_PATH points to a Godot 4 editor build.'));
    });
    child.stdin?.end();
  });
}

async function createIndex(executable: string, fingerprint: string): Promise<ApiIndex> {
  const cwd = await mkdtemp(join(tmpdir(), 'godot-mcp-api-'));
  try {
    await runDump(executable, cwd);
    const path = join(cwd, 'extension_api.json');
    const file = await lstat(path).catch(() => undefined);
    if (!file?.isFile()) throw new Error('Godot did not produce an API dump. Use a Godot 4 editor build.');
    if (file.size > maxDumpBytes) throw new Error('The Godot API dump exceeds 32 MiB.');
    const text = await readFile(path, 'utf8');
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error('Godot produced an invalid JSON API dump.');
    }
    if (await binaryFingerprint(executable) !== fingerprint) {
      throw new Error('The Godot executable changed during API generation. Retry the lookup.');
    }
    return indexDump(data);
  } finally {
    await rm(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}

async function loadIndex(executable: string): Promise<ApiIndex> {
  const path = await executablePath(executable);
  const fingerprint = await binaryFingerprint(path);
  let entry = cache.get(path);
  if (!entry || entry.fingerprint !== fingerprint) {
    const index = createIndex(path, fingerprint).catch(error => {
      if (cache.get(path)?.index === index) cache.delete(path);
      throw error;
    });
    entry = { fingerprint, index };
  }
  cache.delete(path);
  cache.set(path, entry);
  if (cache.size > maxCachedExecutables) cache.delete(cache.keys().next().value!);
  return entry.index;
}

function record(value: unknown): DumpRecord | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as DumpRecord : undefined;
}

function rows(value: unknown): DumpRecord[] {
  return Array.isArray(value) ? value.map(record).filter((item): item is DumpRecord => item !== undefined) : [];
}

function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function compactName(name: string): string {
  return name.replace(/[_\s]+/g, '');
}

function clip(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '').trimEnd() + '…';
}

function shortText(value: unknown, limit: number): string | undefined {
  const text = optionalText(value);
  return text === undefined ? undefined : clip(text, limit);
}

function indexSymbol(symbol: ApiSymbol): IndexedSymbol {
  const name = symbol.name.toLowerCase();
  return { symbol, name, compactName: compactName(name) };
}

function displayType(type: string): string {
  const array = /^typedarray::(?:\d+\/\d+:)?(.*)$/.exec(type);
  if (array) return array[1] ? `Array[${array[1]}]` : 'Array';
  const dictionary = /^typeddictionary::([^;]+);([^;]+)$/.exec(type);
  if (dictionary) return `Dictionary[${dictionary[1]}, ${dictionary[2]}]`;
  return type.replace(/^(?:enum|bitfield)::/, '');
}

function methodArguments(data: DumpRecord): string {
  const args = rows(data.arguments).map(arg => {
    const name = optionalText(arg.name) ?? '?';
    const type = optionalText(arg.type);
    const defaultValue = typeof arg.default_value === 'string' ? ` = ${arg.default_value}` : '';
    return `${name}${type ? `: ${displayType(type)}` : ''}${defaultValue}`;
  });
  if (data.is_vararg === true) args.push('...');
  return args.join(', ');
}

function memberSymbol(kind: Exclude<ApiKind, 'class'>, className: string, data: DumpRecord): IndexedSymbol | undefined {
  const name = optionalText(data.name);
  if (!name || name.length > 160) return undefined;
  let signature: string;
  if (kind === 'property') {
    const type = optionalText(data.type);
    if (!type) return undefined;
    signature = `var ${name}: ${displayType(type)}`;
  } else if (kind === 'signal') {
    signature = `signal ${name}(${methodArguments(data)})`;
  } else {
    const type = optionalText(record(data.return_value)?.type) ?? optionalText(data.return_type) ?? 'void';
    signature = `${data.is_static === true ? 'static ' : ''}func ${name}(${methodArguments(data)}) -> ${displayType(type)}`;
  }
  return indexSymbol({
    kind,
    name,
    className,
    qualifiedName: `${className}.${name}`,
    signature: clip(signature, 600),
    isVirtual: data.is_virtual === true ? true : undefined,
    setter: shortText(data.setter, 160),
    getter: shortText(data.getter, 160),
    description: optionalText(data.description),
  });
}

function indexDump(value: unknown): ApiIndex {
  const dump = record(value);
  const header = record(dump?.header);
  const engineVersion = optionalText(header?.version_full_name);
  const nativeClasses = rows(dump?.classes);
  if (header?.version_major !== 4 || !engineVersion || engineVersion.length > 200 || !nativeClasses.length) {
    throw new Error('The API dump does not contain a Godot 4 version and native class reference.');
  }

  const classes = new Map<string, ApiClass>();
  const symbols: IndexedSymbol[] = [];
  for (const data of [...nativeClasses, ...rows(dump?.builtin_classes)]) {
    const name = optionalText(data.name);
    if (!name || name.length > 128 || classes.has(name.toLowerCase())) continue;
    const inherits = shortText(data.inherits, 128);
    const detail = indexSymbol({
      kind: 'class',
      name,
      qualifiedName: name,
      inherits,
      signature: clip(inherits ? `${name} extends ${inherits}` : name, 600),
      apiType: shortText(data.api_type, 32) ?? 'builtin',
      isInstantiable: typeof data.is_instantiable === 'boolean' ? data.is_instantiable : undefined,
      briefDescription: optionalText(data.brief_description),
      description: optionalText(data.description),
    });
    const members: IndexedSymbol[] = [];
    symbols.push(detail);
    const lists = [['method', data.methods], ['property', data.properties], ['property', data.members], ['signal', data.signals]] as const;
    for (const [kind, list] of lists) {
      for (const member of rows(list)) {
        const found = memberSymbol(kind, name, member);
        if (!found) continue;
        members.push(found);
        symbols.push(found);
      }
    }
    classes.set(detail.name, { detail, members });
  }
  if (!classes.size) throw new Error('The Godot API reference contains no readable classes.');
  return { engineVersion, classes, symbols };
}

function scopedSymbols(classes: Map<string, ApiClass>, className: string, includeClass: boolean): IndexedSymbol[] {
  let current = classes.get(className.toLowerCase());
  const symbols = includeClass && current ? [current.detail] : [];
  const visited = new Set<ApiClass>();
  const seen = new Set<string>();
  while (current && !visited.has(current)) {
    visited.add(current);
    for (const member of current.members) {
      const key = `${member.symbol.kind}:${member.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      symbols.push(member);
    }
    current = classes.get(current.detail.symbol.inherits?.toLowerCase() ?? '');
  }
  return symbols;
}

function searchRank(entry: IndexedSymbol, query: string, compactQuery: string): number {
  if (entry.name === query) return 0;
  if (compactQuery && entry.compactName === compactQuery) return 1;
  if (entry.name.startsWith(query)) return 2;
  if (entry.name.includes(query)) return 3;
  if (compactQuery && entry.compactName.includes(compactQuery)) return 4;
  return -1;
}

export async function lookupGodotApi(executable: string, options: GodotApiLookupOptions): Promise<GodotApiLookupResult> {
  const query = lookupText(options?.query, 'query', 160);
  const kind = options.kind;
  if (kind !== undefined && !kinds.includes(kind)) throw new Error('kind must be class, method, property, or signal.');
  const limit = options.limit === undefined ? 10 : options.limit;
  if (!Number.isInteger(limit) || limit < 1 || limit > 25) throw new Error('limit must be an integer from 1 to 25.');
  let className = options.className === undefined ? undefined : lookupText(options.className, 'className', 128);
  const qualified = /^([^.:]+)(?:\.|::)(.+)$/.exec(query);
  if (qualified) {
    const qualifier = lookupText(qualified[1], 'query class name', 128);
    if (className && className.toLowerCase() !== qualifier.toLowerCase()) {
      throw new Error('className and the class in the qualified query must match.');
    }
    className = qualifier;
  }
  const term = (qualified?.[2] ?? query).replace(/\(\s*\)$/, '').trim().toLowerCase();
  if (!term) throw new Error('query must include a class or member name.');
  const compactTerm = compactName(term);
  const index = await loadIndex(executable);
  if (className) className = index.classes.get(className.toLowerCase())?.detail.symbol.name ?? className;
  const candidates = className ? scopedSymbols(index.classes, className, !qualified) : index.symbols;
  const matches = candidates.flatMap(entry => {
    if (kind && entry.symbol.kind !== kind) return [];
    const rank = searchRank(entry, term, compactTerm);
    return rank >= 0 ? [{ symbol: entry.symbol, rank }] : [];
  }).sort((a, b) => a.rank - b.rank || a.symbol.name.length - b.symbol.name.length ||
    Number(b.symbol.kind === 'class') - Number(a.symbol.kind === 'class') ||
    a.symbol.qualifiedName.localeCompare(b.symbol.qualifiedName, 'en') || a.symbol.kind.localeCompare(b.symbol.kind, 'en'));
  const results = matches.slice(0, limit).map(({ symbol, rank }, position): ApiSymbol => {
    const detailed = rank <= 1 && (position === 0 || className !== undefined);
    const descriptionLimit = detailed ? 1600 : 240;
    const description = detailed ? symbol.description : symbol.briefDescription ?? symbol.description;
    return {
      ...symbol,
      briefDescription: detailed ? shortText(symbol.briefDescription, 240) : undefined,
      description: description && clip(description, descriptionLimit),
      descriptionTruncated: description && description.length > descriptionLimit ? true : undefined,
      inherited: className && symbol.className && className !== symbol.className ? true : undefined,
    };
  });
  return { engineVersion: index.engineVersion, query, className, kind, totalMatches: matches.length, truncated: matches.length > limit, results };
}

const maxReferenceLength = 60_000;

/** The first sentence of a description, for one-line member summaries. */
function summary(text: string | undefined): string {
  if (!text) return '';
  const flat = text.replace(/\s+/g, ' ').trim();
  const sentence = /^(.+?[.!?])(?:\s|$)/.exec(flat)?.[1] ?? flat;
  return clip(sentence, 240);
}

/**
 * A Markdown reference for one class: its inheritance chain, description and the members it
 * declares. Inherited members are documented under each parent class.
 */
export async function godotClassReference(executable: string, className: string): Promise<{ engineVersion: string; name: string; markdown: string }> {
  const requested = lookupText(className, 'className', 128);
  const index = await loadIndex(executable);
  const entry = index.classes.get(requested.toLowerCase());
  if (!entry) throw new Error(`Godot ${index.engineVersion} has no class named ${requested}.`);
  const detail = entry.detail.symbol;
  const chain: string[] = [];
  for (let parent = detail.inherits; parent && chain.length < 64; parent = index.classes.get(parent.toLowerCase())?.detail.symbol.inherits) {
    chain.push(parent);
  }
  const lines = [`# ${detail.name}`, '', `From ${index.engineVersion}.`];
  if (chain.length) lines.push(`Inherits: ${chain.join(' < ')}.`);
  if (detail.apiType === 'builtin') lines.push('A built-in Variant type.');
  else if (detail.isInstantiable === false) lines.push('Not instantiable from scripts.');
  if (detail.briefDescription) lines.push('', detail.briefDescription);
  if (detail.description && detail.description !== detail.briefDescription) lines.push('', clip(detail.description, 4000));
  const sections = [['property', 'Properties'], ['method', 'Methods'], ['signal', 'Signals']] as const;
  for (const [kind, title] of sections) {
    const members = entry.members.filter(member => member.symbol.kind === kind)
      .sort((a, b) => a.symbol.name.localeCompare(b.symbol.name, 'en'));
    if (!members.length) continue;
    lines.push('', `## ${title}`, '');
    for (const { symbol } of members) {
      const note = summary(symbol.description);
      lines.push(`- \`${symbol.signature}\`${symbol.isVirtual ? ' (virtual)' : ''}${note ? ` - ${note}` : ''}`);
    }
  }
  if (chain.length) lines.push('', `Inherited members: see godot://api/${chain[0]}.`);
  let markdown = lines.join('\n');
  if (markdown.length > maxReferenceLength) {
    markdown = `${clip(markdown, maxReferenceLength)}\n\nThe reference was cut short. Use lookup_godot_api with className ${detail.name} for single members.`;
  }
  return { engineVersion: index.engineVersion, name: detail.name, markdown };
}

/** Class names that start with a prefix, for completing godot://api/{className}. */
export async function godotClassNames(executable: string, prefix: string, limit = 100): Promise<string[]> {
  const index = await loadIndex(executable);
  const start = prefix.toLowerCase();
  return [...index.classes.values()].map(entry => entry.detail.symbol.name)
    .filter(name => name.toLowerCase().startsWith(start))
    .sort((a, b) => a.length - b.length || a.localeCompare(b, 'en'))
    .slice(0, limit);
}
