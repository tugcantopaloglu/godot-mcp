import { execFile } from 'node:child_process';
import {
  chmodSync, constants, copyFileSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, realpathSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync,
  type Stats,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { diagnoseProjectScenes, MAX_SCENE_DIAGNOSTIC_PATHS } from './project-scene-diagnostics.js';
import { GODOT_ROOT_CERTIFICATE_ERROR } from './utils.js';

const execFileAsync = promisify(execFile);
const textExtensions = new Set(['.tscn', '.tres', '.gd', '.gdshader', '.gdshaderinc', '.shader', '.cfg', '.godot', '.gdextension', '.import']);
const opaqueExtensions = new Set(['.scn', '.res', '.gdc', '.gde', '.cs', '.glb', '.gltf', '.blend', '.fbx', '.obj', '.escn', '.material']);
const generatedDirectories = new Set(['node_modules']);
const linkFallbackErrors = new Set(['EACCES', 'EPERM', 'EXDEV', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EMLINK']);
const uidPattern = /uid:\/\/[a-z0-9]+/;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const activeProjects = new Set<string>();
const limitations = [
  'Computed paths, C# references, strings outside supported static reference sites, and references inside opaque formats require manual review.',
  'Hidden, generated, ignored, and nested project directories are outside the reference scan.',
  'Godot refreshes generated import caches and editor state when it rescans the project.',
];

type Edit = { from: string; to: string; text?: string };
type Inventory = { files: Map<string, Stats>; skipped: Set<string> };
type Reference = { start: number; end: number; value: string; quote: string; base?: 'owner' | 'project'; uidHint?: string };

function resPath(file: string) {
  return 'res://' + file;
}

function projectFile(root: string, input: unknown) {
  if (typeof input !== 'string' || !input || /[\u0000-\u001f]/u.test(input)) throw new Error('Invalid resource path.');
  const supplied = input.replace(/^res:\/\//, '').replace(/\\/g, '/');
  if (supplied.split('/').includes('..')) throw new Error('Resource paths must stay inside the project.');
  const file = relative(root, resolve(root, supplied)).split(sep).join('/');
  if (!file || file.startsWith('../') || isAbsolute(file) || /[:"<>|?*]/.test(file)
    || file.split('/').some(part => ['.git', '.godot', '.gdignore'].includes(part.toLowerCase())
      || part.startsWith('.godot-mcp-') || part.endsWith('.') || part.endsWith(' ')
      || (process.platform === 'win32' && /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(part)))) {
    throw new Error('Use a valid file path inside the Godot project.');
  }
  const lower = file.toLowerCase();
  if (lower === 'project.godot' || lower.endsWith('.uid') || lower.endsWith('.import')) {
    throw new Error('Move the resource file itself. Godot project markers and resource sidecars cannot be moved directly.');
  }
  return file;
}

function scanProject(root: string, from: string): Inventory {
  const files = new Map<string, Stats>();
  const skipped = new Set<string>();
  const pending = [''];
  for (const directory of pending) {
    const absolute = join(root, directory);
    for (const entry of readdirSync(absolute, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const file = posix.join(directory, entry.name);
      const info = lstatSync(join(root, file));
      if (info.isDirectory()) {
        if (!generatedDirectories.has(entry.name) && !lstatSync(join(root, file, '.gdignore'), { throwIfNoEntry: false })
          && !lstatSync(join(root, file, 'project.godot'), { throwIfNoEntry: false })) pending.push(file);
      } else if (info.isFile()) {
        files.set(file, info);
      } else {
        skipped.add(file);
      }
    }
  }
  if (from.split('/').some(part => part.startsWith('.'))) {
    checkDirectories(root, from);
    for (const suffix of ['', '.uid', '.import']) {
      const file = from + suffix;
      const info = lstatSync(join(root, file), { throwIfNoEntry: false });
      if (!info || !readdirSync(join(root, posix.dirname(from))).includes(basename(file))) continue;
      if (info.isFile()) files.set(file, info);
      else skipped.add(file);
    }
  }
  return { files, skipped };
}

function checkDirectories(root: string, file: string) {
  let parent = root;
  for (const part of file.split('/').slice(0, -1)) {
    if (generatedDirectories.has(part)) throw new Error('Use directories inside the Godot project resource tree.');
    const directory = join(parent, part);
    const entry = lstatSync(directory, { throwIfNoEntry: false });
    if (!entry) return;
    if (!entry.isDirectory() || !readdirSync(parent).includes(part)
      || lstatSync(join(directory, '.gdignore'), { throwIfNoEntry: false })
      || lstatSync(join(directory, 'project.godot'), { throwIfNoEntry: false })) {
      throw new Error('Destination must use regular directories inside this Godot project.');
    }
    parent = directory;
  }
}

function checkDestination(root: string, from: string, to: string) {
  checkDirectories(root, to);
  const folder = join(root, posix.dirname(to));
  const entries = lstatSync(folder, { throwIfNoEntry: false }) ? readdirSync(folder) : [];
  const oldName = basename(from);
  const newName = basename(to);
  for (const suffix of ['', '.uid', '.import']) {
    const existing = entries.find(name => name.toLowerCase() === (newName + suffix).toLowerCase()
      && !(posix.dirname(from) === posix.dirname(to) && name === oldName + suffix));
    if (existing) throw new Error('Destination already exists: ' + resPath(posix.join(posix.dirname(to), existing)));
  }
}

function readText(root: string, file: string): string | undefined {
  const data = readFileSync(join(root, file));
  if (data.includes(0)) return undefined;
  try {
    return decoder.decode(data);
  } catch {
    return undefined;
  }
}

function fileUid(file: string, text: string): string | undefined {
  const extension = extname(file).toLowerCase();
  if (extension === '.uid') return text.trim().match(uidPattern)?.[0];
  if (extension === '.import') return text.match(/^uid\s*=\s*"(uid:\/\/[a-z0-9]+)"/m)?.[1];
  return text.match(/^\uFEFF?[ \t]*\[gd_(?:scene|resource)\b[^\r\n]*\buid\s*=\s*"(uid:\/\/[a-z0-9]+)"/m)?.[1];
}

function references(file: string, text: string): Reference[] {
  const extension = extname(file).toLowerCase();
  const script = extension === '.gd';
  const shader = ['.gdshader', '.gdshaderinc', '.shader'].includes(extension);
  const pattern = script
    ? /#[^\r\n]*|"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'/g
    : shader
      ? /\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|"(?:\\[\s\S]|[^"\\])*"/g
      : /;[^\r\n]*|"(?:\\[\s\S]|[^"\\])*"/g;
  const result: Reference[] = [];
  for (const token of text.matchAll(pattern)) {
    const raw = token[0];
    const quote = raw[0];
    if ((quote !== '"' && quote !== "'") || raw.startsWith(quote.repeat(3))) continue;
    const start = token.index!;
    const end = start + raw.length;
    const lineStart = Math.max(text.lastIndexOf('\n', start - 1), text.lastIndexOf('\r', start - 1)) + 1;
    const linePrefix = text.slice(lineStart, start);
    const value = raw.slice(1, -1).replace(/\\(["'\\/])/g, '$1');
    let base: Reference['base'];
    let uidHint: string | undefined;
    if (script) {
      const prefix = text.slice(Math.max(0, start - 256), start);
      const suffix = text.slice(end, end + 256);
      if (/^\s*extends\s+$/.test(linePrefix)) base = 'owner';
      else {
        const call = prefix.match(/(?:^|[^\w.])(preload|load|ResourceLoader\.(?:load|exists|load_threaded_request)|get_tree\(\)\.change_scene_to_file)\s*\(\s*$/)?.[1];
        if (!call || !/^\s*[,)]/.test(suffix)) continue;
        base = call === 'preload' ? 'owner' : 'project';
      }
    } else if (shader) {
      if (!/^\s*#\s*include\s+$/.test(linePrefix)) continue;
      base = 'owner';
    } else if (/^\s*\[ext_resource\b/.test(linePrefix) && /\bpath\s*=\s*$/.test(linePrefix)) {
      base = 'owner';
      const lineEnd = text.indexOf('\n', end);
      const header = text.slice(lineStart, lineEnd === -1 ? text.length : lineEnd);
      uidHint = header.match(/\suid\s*=\s*"(uid:\/\/[a-z0-9]+)"/)?.[1];
    } else if (basename(file) === 'plugin.cfg' && /^\s*script\s*=\s*$/.test(linePrefix)) {
      base = 'owner';
    }
    if (base || /^(?:\*?res|uid):\/\//.test(value)) result.push({ start, end, value, quote, base, uidHint });
  }
  return result;
}

function referenceTarget(reference: Reference, owner: string) {
  const value = reference.value.replace(/^\*(?=res:\/\/)/, '').split('::')[0];
  if (value.startsWith('uid://')) return value;
  if (value.startsWith('res://')) return posix.normalize(value.slice(6));
  if (!reference.base || !value || value.includes('://') || posix.isAbsolute(value)) return undefined;
  return posix.normalize(reference.base === 'owner' ? posix.join(posix.dirname(owner), value) : value);
}

function rewriteReference(reference: Reference, owner: string, target: string) {
  const value = reference.value;
  const suffix = value.includes('::') ? value.slice(value.indexOf('::')) : '';
  const replacement = /^(?:\*?res):\/\//.test(value)
    ? (value.startsWith('*') ? '*' : '') + resPath(target)
    : reference.base === 'owner' ? posix.relative(posix.dirname(owner), target) : target;
  return reference.quote + (replacement + suffix).replace(/\\/g, '\\\\')
    .replaceAll(reference.quote, '\\' + reference.quote) + reference.quote;
}

function planProject(root: string, from: string, to: string, inventory: Inventory) {
  const edits = new Map<string, Edit>([[from, { from, to }]]);
  const sidecars: { from: string; to: string }[] = [];
  for (const suffix of ['.uid', '.import']) {
    const source = from + suffix;
    const destination = to + suffix;
    if (inventory.skipped.has(source)) throw new Error('Resource sidecar is not a regular file: ' + resPath(source));
    if (!inventory.files.has(source)) continue;
    sidecars.push({ from: resPath(source), to: resPath(destination) });
    edits.set(source, { from: source, to: destination });
  }
  const updated = new Set<string>();
  const dependencies = new Map<string, Set<string>>();
  const uidOwners = new Map<string, Set<string>>();
  const skipped = new Set(inventory.skipped);
  const preservedUids = new Set<string>();
  for (const source of edits.keys()) {
    if (source === from && !['.tscn', '.tres'].includes(extname(source).toLowerCase())) continue;
    const text = readText(root, source);
    const uid = text !== undefined ? fileUid(source, text) : undefined;
    if (uid) preservedUids.add(uid);
  }
  const filesByFoldedPath = new Map<string, string | null>();
  for (const file of inventory.files.keys()) {
    const key = file.toLowerCase();
    filesByFoldedPath.set(key, filesByFoldedPath.has(key) ? null : file);
  }
  for (const file of inventory.files.keys()) {
    const extension = extname(file).toLowerCase();
    if (opaqueExtensions.has(extension)) skipped.add(file);
    if (!textExtensions.has(extension) && extension !== '.uid') continue;
    const text = readText(root, file);
    if (text === undefined) {
      if (edits.has(file)) throw new Error('Cannot safely read resource or sidecar as UTF-8: ' + resPath(file));
      skipped.add(file);
      continue;
    }
    const uid = fileUid(file, text);
    if (uid) {
      const owner = file.replace(/\.(?:uid|import)$/i, '');
      const owners = uidOwners.get(uid) ?? new Set<string>();
      owners.add(owner);
      uidOwners.set(uid, owners);
    }
    if (extension === '.uid') continue;
    const nextOwner = edits.get(file)?.to ?? file;
    let cursor = 0;
    const chunks: string[] = [];
    const refs = new Set<string>();
    for (const reference of references(file, text)) {
      const rawTarget = referenceTarget(reference, file);
      if (!rawTarget) continue;
      const target = inventory.files.has(rawTarget) ? rawTarget : filesByFoldedPath.get(rawTarget.toLowerCase()) ?? rawTarget;
      refs.add(target);
      if (target.startsWith('uid://')) continue;
      const sourceUid = reference.uidHint && preservedUids.has(reference.uidHint);
      const nextTarget = target === from || sourceUid ? to : target;
      const relativeOwnerMoved = reference.base === 'owner' && !/^(?:\*?res):\/\//.test(reference.value)
        && posix.dirname(file) !== posix.dirname(nextOwner);
      if (nextTarget === target && !relativeOwnerMoved) continue;
      const replacement = rewriteReference(reference, nextOwner, nextTarget);
      if (replacement === text.slice(reference.start, reference.end)) continue;
      chunks.push(text.slice(cursor, reference.start), replacement);
      cursor = reference.end;
    }
    dependencies.set(file, refs);
    if (chunks.length) {
      chunks.push(text.slice(cursor));
      edits.set(file, { from: file, to: nextOwner, text: chunks.join('') });
      updated.add(file);
    }
  }
  for (const uid of preservedUids) {
    if ((uidOwners.get(uid)?.size ?? 0) > 1) throw new Error('Resource UID also belongs to another project file: ' + uid);
  }
  const dependents = new Map<string, Set<string>>();
  for (const [owner, targets] of dependencies) {
    for (const target of targets) {
      for (const key of uidOwners.get(target) ?? [target]) {
        const owners = dependents.get(key) ?? new Set<string>();
        owners.add(owner);
        dependents.set(key, owners);
      }
    }
  }
  const affected = new Set([from, ...updated]);
  for (const file of affected) {
    for (const dependent of dependents.get(file) ?? []) affected.add(dependent);
  }
  const scenes = [...affected].filter(file => extname(file).toLowerCase() === '.tscn')
    .map(file => resPath(edits.get(file)?.to ?? file)).sort();
  return {
    edits, scenes, sidecars, preservedUids: [...preservedUids].sort(),
    affectedResources: [...affected].sort().map(resPath),
    updatedResources: [...updated].sort().map(resPath),
    unscannedResources: [...skipped].sort().map(resPath),
  };
}

function sameFile(before: Stats, after: Stats | undefined) {
  return !!after && before.dev === after.dev && before.ino === after.ino
    && before.size === after.size && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs;
}

function assertUnchanged(before: Inventory, after: Inventory) {
  if (before.files.size !== after.files.size
    || [...before.files].some(([file, info]) => !sameFile(info, after.files.get(file)))
    || before.skipped.size !== after.skipped.size
    || [...before.skipped].some(file => !after.skipped.has(file))) {
    throw new Error('Project files changed during move verification. Preview the move again.');
  }
}

function writeEdit(root: string, output: string, edit: Edit, info: Stats) {
  if (edit.text === undefined) copyFileSync(join(root, edit.from), output, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
  else {
    writeFileSync(output, edit.text, { flag: 'wx' });
    chmodSync(output, info.mode & 0o777);
  }
}

function removeScratch(directory: string) {
  rmSync(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
}

function engineErrors(output: string) {
  return output.split(/\r?\n/).map(line => line.trim())
    .filter(line => /^(?:SCRIPT )?ERROR:/.test(line) && line !== GODOT_ROOT_CERTIFICATE_ERROR);
}

async function verifyScenes(
  root: string, inventory: Inventory, edits: Map<string, Edit>, scenes: string[], engine: string,
) {
  const staging = mkdtempSync(join(tmpdir(), 'godot-mcp-move-'));
  try {
    for (const [file, info] of inventory.files) {
      const edit = edits.get(file) ?? { from: file, to: file };
      const output = join(staging, edit.to);
      mkdirSync(dirname(output), { recursive: true });
      writeEdit(root, output, edit, info);
    }
    const args = ['--headless', '--path', staging, '--import', '--recovery-mode'];
    const options = { windowsHide: true, timeout: 120_000, maxBuffer: 8 * 1024 * 1024, cwd: staging };
    const imported = await execFileAsync(engine, args, options).catch(error => {
      const messages = engineErrors(`${error.stderr ?? ''}\n${error.stdout ?? ''}`).slice(0, 5).join('\n');
      throw new Error('Godot could not import the staged move. ' + (messages || (error.killed ? 'Import timed out.' : String(error.code ?? error))));
    });
    const importErrors = engineErrors(imported.stderr + '\n' + imported.stdout);
    for (let index = 0; index < scenes.length; index += MAX_SCENE_DIAGNOSTIC_PATHS) {
      const batch = scenes.slice(index, index + MAX_SCENE_DIAGNOSTIC_PATHS);
      const report = await diagnoseProjectScenes(staging, engine, batch, 5).catch(error => {
        const detail = String(error.stderr || error.message || error).trim().split(/\r?\n/).slice(-5).join('\n');
        throw new Error('Godot could not reload the staged scenes.\n' + detail);
      });
      const failed = report.results.find(scene => scene.status !== 'ok' || !scene.loaded);
      if (failed) {
        const detail = failed.diagnostics?.map(item => item.message).join('\n') || failed.reason || 'No scene loaded.';
        throw new Error(`Godot could not reload ${failed.scenePath} in the staged move.\n${detail}`);
      }
    }
    return importErrors.length ? ['The staged import logged additional errors. All affected scenes reloaded.'] : [];
  } finally {
    removeScratch(staging);
  }
}

function publishFile(source: string, destination: string) {
  try {
    linkSync(source, destination);
  } catch (error) {
    if (!linkFallbackErrors.has((error as NodeJS.ErrnoException).code ?? '')) throw error;
    copyFileSync(source, destination, constants.COPYFILE_EXCL);
  }
}

function commitMove(root: string, original: Inventory, edits: Map<string, Edit>) {
  const staging = new Map<string, string>();
  const created = new Set<string>();
  const replacements: { edit: Edit; backup: string; staged: string; backedUp?: boolean; installed?: Stats }[] = [];
  const scratch = (directory: string) => {
    const existing = staging.get(directory);
    if (existing) return existing;
    const location = mkdtempSync(join(directory, '.godot-mcp-move-'));
    staging.set(directory, location);
    return location;
  };
  function ensureDirectory(directory: string) {
    const info = lstatSync(directory, { throwIfNoEntry: false });
    if (info?.isDirectory()) return;
    if (info) throw new Error('Destination parent is no longer a regular directory.');
    ensureDirectory(dirname(directory));
    mkdirSync(directory);
    created.add(directory);
  }

  try {
    for (const edit of edits.values()) {
      const source = join(root, edit.from);
      if (!sameFile(original.files.get(edit.from)!, lstatSync(source, { throwIfNoEntry: false }))) {
        throw new Error('File changed during move verification: ' + resPath(edit.from));
      }
      const destination = join(root, edit.to);
      ensureDirectory(dirname(destination));
      const index = replacements.length;
      const staged = join(scratch(dirname(destination)), `edited-${index}`);
      const backup = join(scratch(dirname(source)), `original-${index}`);
      replacements.push({ edit, backup, staged });
      writeEdit(root, staged, edit, original.files.get(edit.from)!);
    }
    for (const replacement of replacements) {
      const { edit, backup, staged } = replacement;
      const source = join(root, edit.from);
      const destination = join(root, edit.to);
      if (!sameFile(original.files.get(edit.from)!, lstatSync(source, { throwIfNoEntry: false }))) {
        throw new Error('File changed during the move: ' + resPath(edit.from));
      }
      renameSync(source, backup);
      replacement.backedUp = true;
      publishFile(staged, destination);
      replacement.installed = lstatSync(destination);
    }
  } catch (error) {
    const failures: string[] = [];
    const retained: string[] = [];
    for (const { edit, backup, backedUp, installed } of replacements.reverse()) {
      try {
        if (installed) {
          const destination = join(root, edit.to);
          const current = lstatSync(destination, { throwIfNoEntry: false });
          if (sameFile(installed, current)) unlinkSync(destination);
          else if (current) retained.push(resPath(edit.to));
        }
        if (backedUp) publishFile(backup, join(root, edit.from));
      } catch {
        failures.push(`${resPath(edit.from)} (original at ${backup})`);
      }
    }
    if (failures.length) throw new Error(`${(error as Error).message} Rollback could not restore ${failures.join(', ')}.`);
    for (const directory of staging.values()) removeScratch(directory);
    for (const directory of [...created].reverse()) {
      if (readdirSync(directory).length === 0) rmdirSync(directory);
    }
    if (retained.length) throw new Error(`${(error as Error).message} Kept concurrently changed files: ${retained.join(', ')}.`);
    throw error;
  }
  const warnings: string[] = [];
  for (const directory of staging.values()) {
    try {
      removeScratch(directory);
    } catch {
      warnings.push('Temporary move files remain at ' + directory);
    }
  }
  return warnings;
}

export async function moveProjectResource(args: Record<string, unknown>, getEngine: () => Promise<string>) {
  const { projectPath, filePath, newPath, preview = false } = args;
  if (typeof projectPath !== 'string' || !projectPath || typeof preview !== 'boolean') throw new Error('Provide projectPath and a boolean preview.');
  const root = realpathSync(resolve(projectPath));
  if (!lstatSync(join(root, 'project.godot'), { throwIfNoEntry: false })?.isFile()) {
    throw new Error('Not a valid Godot project: ' + projectPath);
  }
  const from = projectFile(root, filePath);
  const to = projectFile(root, newPath);
  if (from === to) throw new Error('Source and destination are the same file.');
  if (activeProjects.has(root)) throw new Error('Another resource move is in progress in this project.');
  activeProjects.add(root);
  try {
    const inventory = scanProject(root, from);
    if (!inventory.files.has(from)) throw new Error('Source is not a regular file in the Godot project: ' + resPath(from));
    checkDestination(root, from, to);
    const { edits, scenes, ...report } = planProject(root, from, to, inventory);
    const extension = extname(from).toLowerCase();
    if (to.split('/').some(part => part.startsWith('.'))
      && (report.sidecars.length || textExtensions.has(extension) || opaqueExtensions.has(extension) || report.affectedResources.length > 1)) {
      throw new Error('Godot resources and referenced files require a visible destination.');
    }
    if (extension !== extname(to).toLowerCase()
      && (report.sidecars.length || textExtensions.has(extension) || opaqueExtensions.has(extension))) {
      throw new Error('Keep the original extension when moving a Godot resource.');
    }
    const result = {
      preview, from: resPath(from), to: resPath(to), ...report,
      scenesToReload: scenes, reloadedScenes: [] as string[], limitations,
    };
    if (preview) return result;
    const warnings: string[] = [];
    if (scenes.length) {
      warnings.push(...await verifyScenes(root, inventory, edits, scenes, await getEngine()));
      assertUnchanged(inventory, scanProject(root, from));
      checkDestination(root, from, to);
    }
    warnings.push(...commitMove(root, inventory, edits));
    return { ...result, reloadedScenes: scenes, warnings };
  } finally {
    activeProjects.delete(root);
  }
}
