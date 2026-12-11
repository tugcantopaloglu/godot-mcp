import { lstat, readFile, readdir } from 'fs/promises';
import { extname, isAbsolute, join, relative, resolve, sep } from 'path';
import { validatePath } from './utils.js';

export const SOURCE_EXTENSIONS = [
  '.gd', '.cs', '.tscn', '.tres', '.godot', '.gdshader', '.gdshaderinc',
  '.shader', '.gdextension', '.glsl', '.cpp', '.c', '.h', '.hpp', '.csproj',
  '.cfg', '.ini', '.json', '.xml', '.csv', '.po', '.txt', '.md',
];
const IGNORED_DIRECTORIES = new Set(['node_modules', 'bin', 'obj', 'build', 'dist']);
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const PREVIEW_LENGTH = 320;
/** Files read ahead of the one being searched. */
const READ_AHEAD = 16;
const LARGE = Symbol('large');

function isIgnoredDirectory(name: string) {
  return name.startsWith('.') || IGNORED_DIRECTORIES.has(name.toLowerCase());
}

export async function searchProjectText(args: Record<string, unknown>) {
  const { projectPath, query, caseSensitive = true, maxResults = 50, subdirectory = '' } = args;
  if (typeof projectPath !== 'string' || !validatePath(projectPath)) throw new Error('Invalid projectPath.');
  if (typeof query !== 'string' || !query.length || query.length > 256 || /[\r\n]/.test(query)) {
    throw new Error('query must contain 1 to 256 characters on one line.');
  }
  if (typeof maxResults !== 'number' || !Number.isInteger(maxResults) || maxResults < 1 || maxResults > 200) {
    throw new Error('maxResults must be an integer from 1 to 200.');
  }
  if (typeof caseSensitive !== 'boolean') throw new Error('caseSensitive must be a boolean.');
  if (typeof subdirectory !== 'string') throw new Error('Invalid subdirectory.');
  const requested = args.extensions === undefined ? SOURCE_EXTENSIONS : args.extensions;
  if (!Array.isArray(requested) || !requested.length || requested.some(ext => !SOURCE_EXTENSIONS.includes(ext))) {
    throw new Error('extensions must be a nonempty list of supported text file extensions: ' + SOURCE_EXTENSIONS.join(', '));
  }
  const extensions = new Set<string>(requested);
  const root = resolve(projectPath);
  const marker = await lstat(join(root, 'project.godot')).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined;
    throw error;
  });
  if (!marker?.isFile() || !(await lstat(root)).isDirectory()) throw new Error('Not a valid Godot project: ' + projectPath);

  const folder = subdirectory.replace(/^res:\/\//, '');
  if (isAbsolute(folder) || /^[A-Za-z]:|^[/\\]/.test(folder)) throw new Error('subdirectory must be relative to the project.');
  let start = root;
  for (const part of folder.split(/[/\\]+/).filter(part => part && part !== '.')) {
    if (isIgnoredDirectory(part)) throw new Error('subdirectory must be a searchable folder inside the project.');
    start = join(start, part);
    if (!(await lstat(start)).isDirectory()) throw new Error('subdirectory must be a directory inside the project.');
  }

  const literal = query.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&');
  const pattern = new RegExp(literal, caseSensitive ? 'u' : 'iu');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const matches: { path: string; line: number; column: number; text: string }[] = [];
  let skippedLargeFiles = 0;

  // Files are read several at a time but searched in folder order, so results and the
  // point where maxResults stops the search are the same as reading them one by one.
  const files = walk(start, extensions);
  const window: Promise<{ path: string; file: TextFile | { error: unknown } }>[] = [];
  let listed = false;
  let truncated = false;
  while (!truncated) {
    while (!listed && window.length < READ_AHEAD) {
      const next = await files.next();
      if (next.done) listed = true;
      else window.push(loadText(next.value, decoder).then(file => ({ path: next.value, file }), error => ({ path: next.value, file: { error } })));
    }
    const head = window.shift();
    if (!head) break;
    const { path, file } = await head;
    if (file !== null && typeof file === 'object') throw file.error;
    if (file === LARGE) skippedLargeFiles++;
    if (typeof file !== 'string' || !pattern.test(file)) continue;
    const lines = file.split(/\r\n?|\n/);
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index];
      const offset = line.search(pattern);
      if (offset < 0) continue;
      if (matches.length === maxResults) {
        truncated = true;
        break;
      }
      const left = Math.max(0, offset - 40);
      const right = left + PREVIEW_LENGTH;
      const text = (left ? '…' : '') + line.slice(left, right) + (right < line.length ? '…' : '');
      matches.push({ path: relative(root, path).split(sep).join('/'), line: index + 1, column: offset + 1, text });
    }
  }
  return { matches, truncated, skippedLargeFiles };
}

/** Text of a file, LARGE past MAX_FILE_BYTES, or null if it is not a regular UTF-8 text file. */
type TextFile = string | typeof LARGE | null;

async function loadText(path: string, decoder: TextDecoder): Promise<TextFile> {
  const stat = await lstat(path);
  if (!stat.isFile()) return null;
  if (stat.size > MAX_FILE_BYTES) return LARGE;
  const data = await readFile(path);
  if (data.includes(0)) return null;
  try {
    return decoder.decode(data);
  } catch {
    return null;
  }
}

/** Searchable files under a folder, depth first in name order. */
async function* walk(directory: string, extensions: Set<string>): AsyncGenerator<string> {
  const entries = await readdir(directory, { withFileTypes: true });
  entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const fullPath = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!isIgnoredDirectory(entry.name)) yield* walk(fullPath, extensions);
    } else if (entry.isFile() && extensions.has(extname(entry.name).toLowerCase())) {
      yield fullPath;
    }
  }
}
