import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parseGodotScriptDiagnostics } from './utils.js';

const execFileAsync = promisify(execFile);
const diagnosticScript = fileURLToPath(new URL('./scripts/diagnose_scenes.gd', import.meta.url));
const resultMarker = 'MCP_SCENE_DIAGNOSTICS ';
export const MAX_SCENE_DIAGNOSTIC_PATHS = 12;
export const MAX_SCENE_DIAGNOSTIC_PATH_LENGTH = 512;

interface SceneDiagnostic {
  code: string;
  message: string;
  file?: string;
  line?: number;
}

interface SceneDependency {
  from: string;
  path: string;
  uid?: string;
  resolution: 'path' | 'uid' | 'fallback';
  resolvedPath: string;
  status: 'resolved' | 'missing' | 'unavailable';
}

interface SceneCheck {
  scenePath: string;
  status: 'ok' | 'errors' | 'skipped';
  loaded: boolean;
  reason?: string;
  nodeCount?: number;
  connectionCount?: number;
  dependencyCount?: number;
  dependencies?: SceneDependency[];
  diagnosticCount?: number;
  diagnostics?: SceneDiagnostic[];
  truncated?: boolean;
}

export async function diagnoseProjectScenes(
  projectPath: string,
  engineExecutable: string,
  scenePaths: string[],
  limit: number,
) {
  const { stdout, stderr } = await execFileAsync(
    engineExecutable,
    ['--headless', '--path', projectPath, '--script', diagnosticScript, '--', JSON.stringify({ scenePaths, limit })],
    { timeout: 30_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
  );
  const results = stdout.split(/\r?\n/).filter(line => line.startsWith(resultMarker))
    .map(line => JSON.parse(line.slice(resultMarker.length)) as SceneCheck);
  if (results.length !== scenePaths.length || results.some((result, index) => result.scenePath !== scenePaths[index])) {
    throw new Error('Godot did not return a complete scene diagnostics report.');
  }
  for (const match of stderr.matchAll(/^MCP_SCENE_BEGIN (\d+)\r?\n([\s\S]*?)^MCP_SCENE_END \1\r?$/gm)) {
    const scene = results[Number(match[1])];
    const errors = parseGodotScriptDiagnostics(match[2], true);
    if (!scene || errors.length === 0) continue;
    scene.status = 'errors';
    scene.diagnosticCount = (scene.diagnosticCount ?? 0) + errors.length;
    const messages = errors.map(({ message, file, line }) => ({
      code: 'godot_error',
      message: message.slice(0, 800),
      file: file?.slice(0, 1024),
      line,
    }));
    scene.diagnostics = [...(scene.diagnostics ?? []), ...messages].slice(0, limit);
    scene.truncated = scene.truncated || scene.diagnosticCount > limit
      || errors.some(({ message, file }) => message.length > 800 || (file?.length ?? 0) > 1024);
  }
  const skippedCount = results.filter(result => result.status === 'skipped').length;
  const failedCount = results.filter(result => result.status === 'errors').length;
  return {
    status: failedCount > 0 ? 'errors' : skippedCount > 0 ? 'incomplete' : 'ok',
    checkedCount: results.length - skippedCount,
    failedCount,
    skippedCount,
    results,
  };
}
