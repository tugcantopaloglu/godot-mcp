import { spawn, type ChildProcess } from 'child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'fs';
import { createConnection, createServer, type Socket } from 'net';
import { extname, join, relative } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { setTimeout as delay } from 'timers/promises';
import { stripVTControlCharacters } from 'util';
import { isPathWithinRoot, resolveProjectFile } from './security.js';

/**
 * GDScript code intelligence from Godot's own language server. A headless editor started with
 * --lsp-port parses every script in the project; the tools ask it for definitions, references,
 * hover text, document symbols and renames. Starting the editor takes a few seconds, so one
 * editor per project stays open between calls and closes after five idle minutes.
 *
 * Godot 4.8 counts LSP columns in Unicode code points, not the UTF-16 units of the spec, and
 * treats a tab as one column. Every edit is checked against the text it replaces before it is
 * written, so a server that counts differently cannot corrupt a file.
 */

const START_TIMEOUT_MS = 90_000;
const CLOSE_TIMEOUT_MS = 5_000;
const REQUEST_TIMEOUT_MS = 30_000;
const IDLE_MS = 300_000;
const MAX_SESSIONS = 2;
const MAX_SCRIPTS = 10_000;
const LOG_LENGTH = 16 * 1024;
const MAX_MENTIONS = 50;

type Position = { line: number; character: number };
type Range = { start: Position; end: Position };
type Location = { uri: string; range: Range };
type TextEdit = { range: Range; newText: string };

// ---------------------------------------------------------------------------------------------
// Text positions

/** Lines of a file with their offsets; a leading BOM is not part of line 1. */
export function splitLines(text: string): { start: number; text: string }[] {
  const lines: { start: number; text: string }[] = [];
  let start = text.startsWith('﻿') ? 1 : 0;
  for (;;) {
    const end = text.indexOf('\n', start);
    const raw = text.slice(start, end < 0 ? text.length : end);
    lines.push({ start, text: raw.endsWith('\r') ? raw.slice(0, -1) : raw });
    if (end < 0) return lines;
    start = end + 1;
  }
}

/** UTF-16 index in a line of the given code point column, clamped to the line. */
export function codePointToIndex(line: string, column: number): number {
  let index = 0;
  for (let count = 0; count < column && index < line.length; count++) {
    index += line.codePointAt(index)! > 0xffff ? 2 : 1;
  }
  return index;
}

export function indexToCodePoint(line: string, index: number): number {
  return Array.from(line.slice(0, index)).length;
}

function rangeText(lines: { text: string }[], range: Range): string | null {
  if (range.start.line !== range.end.line) return null;
  const line = lines[range.start.line]?.text;
  if (line === undefined) return null;
  return line.slice(codePointToIndex(line, range.start.character), codePointToIndex(line, range.end.character));
}

/** Where code ends on a line: the first # outside a string. */
function codeEnd(line: string): number {
  let quote = '';
  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if (quote) {
      if (char === '\\') index++;
      else if (char === quote) quote = '';
    } else if (char === '"' || char === "'") quote = char;
    else if (char === '#') return index;
  }
  return line.length;
}

const identifier = (name: string) => new RegExp(`(?<![A-Za-z0-9_])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_])`, 'g');

/**
 * The position to ask about: line and column, or a symbol on a line, or a symbol anywhere in
 * the file, preferring its declaration. Lines and columns are 1-based in the tools.
 */
export function locateSymbol(text: string, target: { line?: number; column?: number; symbol?: string }): Position {
  const lines = splitLines(text);
  const { line, column, symbol } = target;
  if (line !== undefined && (line < 1 || line > lines.length)) throw new Error(`line must be from 1 to ${lines.length}.`);
  if (column !== undefined) {
    if (line === undefined) throw new Error('column needs a line.');
    return { line: line - 1, character: column - 1 };
  }
  if (!symbol) throw new Error('Pass symbol, or line and column.');
  const candidates = line !== undefined ? [line - 1] : lines.map((_, index) => index);
  const hits: Position[] = [];
  for (const index of candidates) {
    const code = lines[index].text.slice(0, codeEnd(lines[index].text));
    for (const match of code.matchAll(identifier(symbol))) {
      // Inside the name rather than on its first character.
      hits.push({ line: index, character: indexToCodePoint(code, match.index!) + (symbol.length > 1 ? 1 : 0) });
    }
  }
  if (!hits.length) {
    throw new Error(line !== undefined ? `${symbol} is not on line ${line}: ${lines[line - 1].text.trim()}` : `${symbol} does not appear in the script's code.`);
  }
  if (line !== undefined) return hits[0];
  const declaration = new RegExp(`^\\s*(?:static\\s+)?(?:func|var|const|signal|enum|class|class_name)\\s+${symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_])`);
  return hits.find(hit => declaration.test(lines[hit.line].text)) ?? hits[0];
}

// ---------------------------------------------------------------------------------------------
// Project scripts

/** Folders Godot does not scan: hidden ones, ones with .gdignore, and nested projects. */
function walkProject(projectPath: string, extensions: Set<string>, limit: number): string[] {
  const files: string[] = [];
  const visit = (folder: string, top: boolean) => {
    let entries;
    try {
      entries = readdirSync(folder, { withFileTypes: true });
    } catch {
      return;
    }
    if (!top && entries.some(entry => entry.name === '.gdignore' || entry.name === 'project.godot')) return;
    for (const entry of entries) {
      if (files.length >= limit) return;
      if (entry.name.startsWith('.')) continue;
      const path = join(folder, entry.name);
      if (entry.isDirectory()) visit(path, false);
      else if (entry.isFile() && extensions.has(extname(entry.name).toLowerCase())) files.push(path);
    }
  };
  visit(projectPath, true);
  return files;
}

const SCRIPTS = new Set(['.gd']);

/** Map key for a path: Windows paths compare without case. */
function fileKey(path: string): string {
  return process.platform === 'win32' ? path.toLowerCase() : path;
}

function resPath(projectPath: string, path: string): string {
  return `res://${relative(projectPath, path).replace(/\\/g, '/')}`;
}

// ---------------------------------------------------------------------------------------------
// Session: one headless editor and its language server connection

interface FileState { mtimeMs: number; size: number; version: number; className: string }

function className(text: string): string {
  return /^class_name\s+([A-Za-z_][A-Za-z0-9_]*)/m.exec(text)?.[1] ?? '';
}

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => (address && typeof address === 'object' ? resolvePort(address.port) : reject(new Error('No free port.'))));
    });
  });
}

const live = new Set<ChildProcess>();
const killAll = () => { for (const child of live) child.kill('SIGKILL'); };

export class GdscriptLspSession {
  readonly projectPath: string;
  capabilities: Record<string, unknown> = {};
  lastUsed = Date.now();
  private child?: ChildProcess;
  private socket?: Socket;
  private buffer = Buffer.alloc(0);
  /** Chunks of a message body still arriving, joined to the buffer once it is complete. */
  private unjoined: Buffer[] = [];
  private unjoinedBytes = 0;
  /** Buffer length the message being received needs, once its header has arrived. */
  private needed = 0;
  private nextId = 0;
  private pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void; timer: NodeJS.Timeout }>();
  private files = new Map<string, FileState>();
  private queue: Promise<unknown> = Promise.resolve();
  private log = '';
  /** Settles once the editor process has exited and released the project's files. */
  private exit: Promise<void> = Promise.resolve();
  closed = false;

  private constructor(projectPath: string) {
    this.projectPath = projectPath;
  }

  static async start(executable: string, projectPath: string): Promise<GdscriptLspSession> {
    const session = new GdscriptLspSession(projectPath);
    // Taken before the editor starts: Godot parses these from disk, and any later change is resent.
    for (const path of walkProject(projectPath, SCRIPTS, MAX_SCRIPTS)) session.record(path, 0);
    try {
      await session.launch(executable);
    } catch (error) {
      await session.close();
      throw error;
    }
    return session;
  }

  private record(path: string, version: number, text?: string): void {
    const stat = statSync(path);
    this.files.set(fileKey(path), { mtimeMs: stat.mtimeMs, size: stat.size, version, className: className(text ?? readFileSync(path, 'utf8')) });
  }

  private async launch(executable: string): Promise<void> {
    const port = await freePort();
    const child = spawn(executable, ['--headless', '--editor', '--path', this.projectPath, '--lsp-port', String(port)], {
      cwd: this.projectPath, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    this.child = child;
    if (live.size === 0) process.on('exit', killAll);
    live.add(child);
    for (const stream of [child.stdout!, child.stderr!]) {
      stream.setEncoding('utf8').on('data', (chunk: string) => { this.log = (this.log + chunk).slice(-LOG_LENGTH); });
    }
    let exited = '';
    this.exit = new Promise(resolveExit => child.once('exit', () => resolveExit()));
    // 'exit' can come before the editor's last output has been read; 'close' comes after it.
    const outputRead = new Promise<void>(resolveRead => child.once('close', () => resolveRead()));
    child.once('exit', (code, signal) => {
      exited = signal ? `signal ${signal}` : `exit code ${code}`;
      void this.close();
    });
    const deadline = Date.now() + START_TIMEOUT_MS;
    while (!this.socket) {
      if (exited) {
        await Promise.race([outputRead, delay(1_000, undefined, { ref: false })]);
        throw new Error(`The Godot editor exited (${exited}) before its language server started.\n${this.logTail()}`);
      }
      if (Date.now() > deadline) throw new Error(`The Godot language server did not start within ${START_TIMEOUT_MS / 1000} s.\n${this.logTail()}`);
      await new Promise(resolveWait => setTimeout(resolveWait, 250));
      this.socket = await new Promise<Socket | undefined>(resolveSocket => {
        const socket = createConnection(port, '127.0.0.1');
        socket.once('connect', () => resolveSocket(socket));
        socket.once('error', () => resolveSocket(undefined));
      });
    }
    this.socket.on('data', chunk => this.receive(chunk));
    this.socket.on('close', () => void this.close());
    this.socket.on('error', () => void this.close());
    const result = await this.request('initialize', {
      processId: process.pid, rootUri: pathToFileURL(this.projectPath).href, capabilities: {},
    }, START_TIMEOUT_MS) as { capabilities?: Record<string, unknown> };
    this.capabilities = result?.capabilities ?? {};
    this.notify('initialized', {});
  }

  logTail(): string {
    return stripVTControlCharacters(this.log).split(/\r?\n/).filter(Boolean).slice(-15).join('\n');
  }

  private receive(chunk: Buffer): void {
    // Joining on every chunk copied a large answer once per chunk.
    this.unjoined.push(chunk);
    this.unjoinedBytes += chunk.length;
    if (this.buffer.length + this.unjoinedBytes < this.needed) return;
    this.buffer = Buffer.concat([this.buffer, ...this.unjoined]);
    this.unjoined = [];
    this.unjoinedBytes = 0;
    this.needed = 0;
    for (;;) {
      const end = this.buffer.indexOf('\r\n\r\n');
      if (end < 0) return;
      const length = Number(/Content-Length: *(\d+)/i.exec(this.buffer.subarray(0, end).toString('ascii'))?.[1]);
      if (!Number.isFinite(length)) {
        void this.close();
        return;
      }
      if (this.buffer.length < end + 4 + length) {
        this.needed = end + 4 + length;
        return;
      }
      const body = this.buffer.subarray(end + 4, end + 4 + length).toString('utf8');
      this.buffer = this.buffer.subarray(end + 4 + length);
      let message: { id?: number; method?: string; result?: unknown; error?: { message: string } };
      try {
        message = JSON.parse(body);
      } catch {
        continue;
      }
      if (message.method && message.id !== undefined) {
        // A request from the server, such as workspace/configuration: answer so it does not wait.
        this.send({ id: message.id, result: null });
      } else if (message.id !== undefined && this.pending.has(message.id)) {
        const waiter = this.pending.get(message.id)!;
        this.pending.delete(message.id);
        clearTimeout(waiter.timer);
        if (message.error) waiter.reject(new Error(message.error.message));
        else waiter.resolve(message.result);
      }
    }
  }

  private send(message: object): void {
    const body = JSON.stringify({ jsonrpc: '2.0', ...message });
    this.socket?.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  }

  request(method: string, params: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error('The Godot language server closed.'));
    return new Promise((resolveRequest, reject) => {
      const id = ++this.nextId;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`The Godot language server did not answer ${method} within ${timeoutMs / 1000} s.`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolveRequest, reject, timer });
      this.send({ id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    this.send({ method, params });
  }

  /** Run tasks one at a time, so a sync and the request after it see the same files. */
  run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(task);
    this.queue = result.then(() => {}, () => {});
    this.lastUsed = Date.now();
    return result;
  }

  /** Send the language server every script that changed since it last saw it. */
  sync(): 'ok' | 'restart' {
    const seen = new Set<string>();
    let classesChanged = false;
    for (const path of walkProject(this.projectPath, SCRIPTS, MAX_SCRIPTS)) {
      seen.add(fileKey(path));
      const known = this.files.get(fileKey(path));
      const stat = statSync(path);
      if (known && known.mtimeMs === stat.mtimeMs && known.size === stat.size) continue;
      const text = readFileSync(path, 'utf8');
      if ((known?.className ?? '') !== className(text)) classesChanged = true;
      this.open(path, text);
    }
    for (const [key, state] of this.files) {
      if (seen.has(key)) continue;
      if (state.className) classesChanged = true;
      this.files.delete(key);
    }
    // Godot learns global class names only from a filesystem scan, which a headless editor does
    // at startup; a new, renamed or deleted class_name needs a fresh editor.
    return classesChanged ? 'restart' : 'ok';
  }

  open(path: string, text = readFileSync(path, 'utf8')): void {
    const version = (this.files.get(fileKey(path))?.version ?? 0) + 1;
    this.record(path, version, text);
    this.notify('textDocument/didOpen', { textDocument: { uri: pathToFileURL(path).href, languageId: 'gdscript', version, text } });
  }

  /** Whether the file is as the language server last saw it. */
  unchanged(path: string): boolean {
    const known = this.files.get(fileKey(path));
    if (!known || !existsSync(path)) return false;
    const stat = statSync(path);
    return known.mtimeMs === stat.mtimeMs && known.size === stat.size;
  }

  /**
   * Stop the editor. The returned promise settles once it has exited (at most a few seconds),
   * since on Windows a killed process keeps the project folder open until then.
   */
  close(): Promise<void> {
    const exited = Promise.race([this.exit, delay(CLOSE_TIMEOUT_MS, undefined, { ref: false })]);
    if (this.closed) return exited;
    this.closed = true;
    for (const waiter of this.pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error('The Godot language server closed.'));
    }
    this.pending.clear();
    this.socket?.destroy();
    if (this.child) {
      if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill('SIGKILL');
      live.delete(this.child);
      if (live.size === 0) process.off('exit', killAll);
    }
    return exited;
  }
}

export class GdscriptLspPool {
  private sessions = new Map<string, Promise<GdscriptLspSession>>();
  private timer?: NodeJS.Timeout;

  constructor(private readonly idleMs = IDLE_MS, private readonly maxSessions = MAX_SESSIONS) {}

  get size(): number {
    return this.sessions.size;
  }

  async use<T>(executable: string, projectPath: string, task: (session: GdscriptLspSession) => Promise<T>): Promise<T> {
    const key = realpathSync(projectPath);
    for (let attempt = 0; ; attempt++) {
      const session = await this.session(executable, key);
      const outcome = await session.run(async () => {
        if (session.closed) return { retry: true as const };
        if (session.sync() === 'restart') {
          // Two editors must not share the project's .godot folder, even briefly.
          await this.drop(key, session);
          return { retry: true as const };
        }
        return { value: await task(session) };
      });
      if (!('retry' in outcome)) return outcome.value;
      if (attempt >= 1) throw new Error('The Godot language server closed twice in a row.');
    }
  }

  private async session(executable: string, key: string): Promise<GdscriptLspSession> {
    let pending = this.sessions.get(key);
    if (pending) {
      const session = await pending.catch(() => undefined);
      if (session && !session.closed) return session;
      this.sessions.delete(key);
    }
    while (this.sessions.size >= this.maxSessions) {
      // Close the session used longest ago.
      const settled = await Promise.all([...this.sessions].map(async ([path, entry]) => [path, await entry.catch(() => undefined)] as const));
      const [oldest] = settled.sort((a, b) => (a[1]?.lastUsed ?? 0) - (b[1]?.lastUsed ?? 0));
      if (oldest[1]) void this.drop(oldest[0], oldest[1]);
      else this.sessions.delete(oldest[0]);
    }
    pending = GdscriptLspSession.start(executable, key);
    this.sessions.set(key, pending);
    pending.catch(() => { if (this.sessions.get(key) === pending) this.sessions.delete(key); });
    this.timer ??= setInterval(() => void this.closeIdle(), Math.min(60_000, this.idleMs)).unref();
    return pending;
  }

  private drop(key: string, session: GdscriptLspSession): Promise<void> {
    this.sessions.delete(key);
    return session.close();
  }

  private async closeIdle(): Promise<void> {
    for (const [key, pending] of this.sessions) {
      const session = await pending.catch(() => undefined);
      if (session && Date.now() - session.lastUsed > this.idleMs) void this.drop(key, session);
    }
    if (this.sessions.size === 0 && this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  async closeAll(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.all(sessions.map(async pending => (await pending.catch(() => undefined))?.close()));
  }
}

// ---------------------------------------------------------------------------------------------
// Tools

const SYMBOL_KINDS: Record<number, string> = {
  5: 'class', 6: 'method', 7: 'property', 8: 'field', 9: 'constructor', 10: 'enum', 12: 'function',
  13: 'variable', 14: 'constant', 22: 'enum_member', 24: 'signal',
};

export interface ScriptTarget {
  projectPath: string;
  scriptPath: string;
  line?: number;
  column?: number;
  symbol?: string;
}

function scriptFile(target: ScriptTarget): string {
  if (typeof target.scriptPath !== 'string' || !/\.gd$/i.test(target.scriptPath)) throw new Error('scriptPath must be a .gd file.');
  const path = resolveProjectFile(target.projectPath, target.scriptPath);
  if (!isPathWithinRoot(path, target.projectPath)) throw new Error('scriptPath is outside the project directory.');
  if (!existsSync(path)) throw new Error(`Script not found: ${target.scriptPath}`);
  return realpathSync(path);
}

function checkTarget(target: ScriptTarget): void {
  for (const key of ['line', 'column'] as const) {
    const value = target[key];
    if (value !== undefined && (!Number.isInteger(value) || value < 1)) throw new Error(`${key} must be a positive integer.`);
  }
  if (target.symbol !== undefined && (typeof target.symbol !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(target.symbol))) {
    throw new Error('symbol must be an identifier.');
  }
}

class FileLines {
  private cache = new Map<string, { start: number; text: string }[] | null>();
  get(path: string) {
    if (!this.cache.has(path)) this.cache.set(path, existsSync(path) ? splitLines(readFileSync(path, 'utf8')) : null);
    return this.cache.get(path)!;
  }
}

function describeLocation(projectPath: string, location: Location, lines: FileLines) {
  const path = fileURLToPath(location.uri);
  const text = lines.get(path)?.[location.range.start.line]?.text;
  return {
    file: isPathWithinRoot(path, projectPath) ? resPath(projectPath, path) : path,
    line: location.range.start.line + 1,
    column: location.range.start.character + 1,
    endLine: location.range.end.line + 1,
    endColumn: location.range.end.character + 1,
    ...(text === undefined ? {} : { text: text.trim() }),
  };
}

function flattenSymbols(symbols: any[], container?: string, out: object[] = []): object[] {
  for (const symbol of symbols ?? []) {
    const range = symbol.range ?? symbol.location?.range;
    out.push({
      name: symbol.name,
      kind: SYMBOL_KINDS[symbol.kind] ?? 'other',
      ...(symbol.detail ? { detail: symbol.detail } : {}),
      ...(container ? { container } : {}),
      line: range ? range.start.line + 1 : undefined,
      endLine: range ? range.end.line + 1 : undefined,
    });
    if (symbol.children?.length) flattenSymbols(symbol.children, symbol.name, out);
  }
  return out;
}

export type LspAction = 'definition' | 'references' | 'hover' | 'symbols';
export const LSP_ACTIONS: LspAction[] = ['definition', 'references', 'hover', 'symbols'];

export async function queryGdscript(pool: GdscriptLspPool, executable: string,
  args: ScriptTarget & { action: LspAction; maxResults?: number }) {
  if (!LSP_ACTIONS.includes(args.action)) throw new Error(`action must be one of ${LSP_ACTIONS.join(', ')}.`);
  checkTarget(args);
  const maxResults = args.maxResults ?? 100;
  if (!Number.isInteger(maxResults) || maxResults < 1 || maxResults > 500) throw new Error('maxResults must be an integer from 1 to 500.');
  const path = scriptFile(args);
  const projectPath = realpathSync(args.projectPath);
  const position = args.action === 'symbols' ? undefined : locateSymbol(readFileSync(path, 'utf8'), args);
  return pool.use(executable, projectPath, async session => {
    const textDocument = { uri: pathToFileURL(path).href };
    const script = resPath(projectPath, path);
    if (args.action === 'symbols') {
      const symbols = flattenSymbols(await session.request('textDocument/documentSymbol', { textDocument }) as any[]);
      return { script, count: symbols.length, symbols: symbols.slice(0, maxResults), truncated: symbols.length > maxResults };
    }
    const at = { line: position!.line + 1, column: position!.character + 1 };
    if (args.action === 'hover') {
      const hover = await session.request('textDocument/hover', { textDocument, position }) as { contents?: any } | null;
      const contents = hover?.contents;
      const value = typeof contents === 'string' ? contents : Array.isArray(contents) ? contents.map(part => part.value ?? part).join('\n') : contents?.value ?? '';
      // Godot links the defining script with a file:// URL; show its res:// path instead.
      const text = String(value).replace(/\]\((file:[^)]+)\)/g, (_, uri: string) => {
        const file = fileURLToPath(uri);
        return isPathWithinRoot(file, projectPath) ? `](${resPath(projectPath, file)})` : `](${file})`;
      }).trim();
      return { script, position: at, found: text.length > 0, contents: text };
    }
    const method = args.action === 'definition' ? 'textDocument/definition' : 'textDocument/references';
    const params = args.action === 'references' ? { textDocument, position, context: { includeDeclaration: true } } : { textDocument, position };
    const raw = await session.request(method, params);
    const locations = (Array.isArray(raw) ? raw : raw ? [raw] : []).map((entry: any) => entry.targetUri
      ? { uri: entry.targetUri, range: entry.targetSelectionRange ?? entry.targetRange } : entry as Location)
      // A script deleted since the editor started can still be in its index.
      .filter(location => existsSync(fileURLToPath(location.uri)));
    const lines = new FileLines();
    const described = locations.slice(0, maxResults).map(location => describeLocation(projectPath, location, lines));
    return { script, position: at, count: locations.length, locations: described, truncated: locations.length > maxResults };
  });
}

const KEYWORDS = new Set([
  'if', 'elif', 'else', 'for', 'while', 'match', 'when', 'break', 'continue', 'pass', 'return', 'class', 'class_name',
  'extends', 'is', 'in', 'as', 'self', 'super', 'signal', 'func', 'static', 'const', 'enum', 'var', 'breakpoint',
  'preload', 'await', 'yield', 'assert', 'void', 'PI', 'TAU', 'INF', 'NAN', 'true', 'false', 'null', 'not', 'and', 'or',
  'abstract', 'namespace', 'trait',
]);

function writeAtomically(path: string, text: string): void {
  const temporary = `${path}.mcp-rename-${process.pid}.tmp`;
  try {
    writeFileSync(temporary, text, { mode: statSync(path).mode });
    renameSync(temporary, path);
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

export async function renameGdscriptSymbol(pool: GdscriptLspPool, executable: string,
  args: ScriptTarget & { newName: string; apply?: boolean }) {
  checkTarget(args);
  if (typeof args.newName !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(args.newName)) throw new Error('newName must be an identifier.');
  if (KEYWORDS.has(args.newName)) throw new Error(`${args.newName} is a GDScript keyword.`);
  if (args.apply !== undefined && typeof args.apply !== 'boolean') throw new Error('apply must be true or false.');
  const path = scriptFile(args);
  const projectPath = realpathSync(args.projectPath);
  const position = locateSymbol(readFileSync(path, 'utf8'), args);
  return pool.use(executable, projectPath, async session => {
    const renameProvider = session.capabilities.renameProvider;
    if (!renameProvider) throw new Error("This Godot version's language server cannot rename.");
    const textDocument = { uri: pathToFileURL(path).href };
    let oldName: string | null = args.symbol ?? null;
    if (typeof renameProvider === 'object' && (renameProvider as { prepareProvider?: boolean }).prepareProvider) {
      const prepared = await session.request('textDocument/prepareRename', { textDocument, position }) as Range | { range: Range } | null;
      if (!prepared) throw new Error(`Nothing at line ${position.line + 1}, column ${position.character + 1} can be renamed.`);
      oldName = rangeText(splitLines(readFileSync(path, 'utf8')), 'range' in prepared ? prepared.range : prepared);
    }
    if (!oldName) throw new Error('Could not read the name to rename.');
    if (oldName === args.newName) throw new Error(`The symbol is already named ${oldName}.`);
    const edit = await session.request('textDocument/rename', { textDocument, position, newName: args.newName }) as {
      changes?: Record<string, TextEdit[]>; documentChanges?: { textDocument: { uri: string }; edits: TextEdit[] }[];
    } | null;
    const changes = new Map<string, TextEdit[]>();
    for (const [uri, edits] of Object.entries(edit?.changes ?? {})) changes.set(uri, edits);
    for (const change of edit?.documentChanges ?? []) {
      if (!change.textDocument || !Array.isArray(change.edits)) throw new Error('The rename includes a file operation, which this tool does not apply.');
      changes.set(change.textDocument.uri, [...(changes.get(change.textDocument.uri) ?? []), ...change.edits]);
    }
    if (changes.size === 0) throw new Error(`The language server found nothing to rename for ${oldName}.`);

    const files: { path: string; text: string; edits: TextEdit[] }[] = [];
    for (const [uri, edits] of changes) {
      const file = fileURLToPath(uri);
      if (!isPathWithinRoot(file, projectPath) || extname(file).toLowerCase() !== '.gd') {
        throw new Error(`The rename would edit ${file}, which is not a script in this project. Nothing was changed.`);
      }
      const text = readFileSync(file, 'utf8');
      const lines = splitLines(text);
      for (const change of edits) {
        const replaced = rangeText(lines, change.range);
        if (replaced !== oldName || change.newText !== args.newName) {
          throw new Error(`The language server returned an edit in ${resPath(projectPath, file)} at line ${change.range.start.line + 1} that does not replace ${oldName}. Nothing was changed.`);
        }
      }
      files.push({ path: file, text, edits });
    }

    const covered = new Set<string>();
    const report = files.map(({ path: file, text, edits }) => {
      const lines = splitLines(text);
      const byLine = new Map<number, TextEdit[]>();
      for (const change of edits) {
        covered.add(`${fileKey(file)}:${change.range.start.line}:${change.range.start.character}`);
        byLine.set(change.range.start.line, [...(byLine.get(change.range.start.line) ?? []), change]);
      }
      return {
        file: resPath(projectPath, file),
        edits: [...byLine].sort(([a], [b]) => a - b).map(([line, changes]) => {
          let after = lines[line].text;
          for (const change of [...changes].sort((a, b) => b.range.start.character - a.range.start.character)) {
            after = after.slice(0, codePointToIndex(after, change.range.start.character)) + change.newText + after.slice(codePointToIndex(after, change.range.end.character));
          }
          return { line: line + 1, before: lines[line].text.trim(), after: after.trim() };
        }),
      };
    });

    // Names the analyzer could not tie to the symbol: untyped calls, strings, and scene connections.
    const mentions: { file: string; line: number; column: number; text: string }[] = [];
    let moreMentions = false;
    for (const file of walkProject(projectPath, new Set(['.gd', '.tscn', '.tres', '.godot', '.cfg']), MAX_SCRIPTS)) {
      const text = readFileSync(file, 'utf8');
      if (!text.includes(oldName)) continue;
      splitLines(text).forEach(({ text: line }, index) => {
        for (const match of line.matchAll(identifier(oldName!))) {
          const column = indexToCodePoint(line, match.index!);
          if (covered.has(`${fileKey(file)}:${index}:${column}`)) continue;
          if (mentions.length >= MAX_MENTIONS) {
            moreMentions = true;
            return;
          }
          mentions.push({ file: resPath(projectPath, file), line: index + 1, column: column + 1, text: line.trim().slice(0, 200) });
        }
      });
    }

    const editCount = files.reduce((total, file) => total + file.edits.length, 0);
    if (args.apply) {
      const changed = files.filter(file => !session.unchanged(file.path));
      if (changed.length) {
        throw new Error(`${changed.map(file => resPath(projectPath, file.path)).join(', ')} changed during the rename. Nothing was changed; run it again.`);
      }
      for (const file of files) {
        const lines = splitLines(file.text);
        const offsets = file.edits.map(change => {
          const line = lines[change.range.start.line];
          return {
            start: line.start + codePointToIndex(line.text, change.range.start.character),
            end: line.start + codePointToIndex(line.text, change.range.end.character),
            text: change.newText,
          };
        }).sort((a, b) => b.start - a.start);
        let text = file.text;
        for (const offset of offsets) text = text.slice(0, offset.start) + offset.text + text.slice(offset.end);
        writeAtomically(file.path, text);
        session.open(file.path, text);
      }
    }
    return {
      oldName,
      newName: args.newName,
      applied: args.apply === true,
      fileCount: files.length,
      editCount,
      files: report,
      unresolvedMentions: mentions,
      ...(moreMentions ? { moreUnresolvedMentions: true } : {}),
      ...(mentions.length ? { note: 'unresolvedMentions lists other places the old name appears that the language server did not tie to this symbol, such as untyped calls, strings and scene signal connections. Review them by hand.' } : {}),
    };
  });
}
