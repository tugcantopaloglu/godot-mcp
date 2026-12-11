import { relative } from 'path';
import { resolveProjectFile, validateToolPaths } from './security.js';
import { normalizeParameters, validatePath, type OperationParams } from './utils.js';

/**
 * batch_scene_operations runs several headless scene edits in one Godot process. Each entry
 * names a public tool and its arguments; this table turns them into the operation and
 * parameters godot_operations.gd expects, exactly as the single-call handler would.
 * tests/scene-batch.test.ts checks every mapping against its handler.
 */

export const MAX_BATCH_OPERATIONS = 50;

interface BatchTool {
  operation: string;
  required: string[];
  /** Arguments that name project files or nodes and must not contain "..". */
  paths: string[];
  map(args: OperationParams, projectPath: string): OperationParams;
}

const pick = (args: OperationParams, keys: string[]) =>
  Object.fromEntries(keys.filter(key => args[key] !== undefined && args[key] !== '').map(key => [key, args[key]]));

function resPath(projectPath: string, path: string): string {
  return `res://${relative(projectPath, resolveProjectFile(projectPath, path)).replace(/\\/g, '/')}`;
}

export const BATCH_TOOLS: Record<string, BatchTool> = {
  create_scene: {
    operation: 'create_scene', required: ['scenePath'], paths: ['scenePath'],
    map: a => ({ scenePath: a.scenePath, rootNodeType: a.rootNodeType || 'Node2D' }),
  },
  add_node: {
    operation: 'add_node', required: ['scenePath', 'nodeName'], paths: ['scenePath', 'instanceScenePath'],
    map: (a, projectPath) => {
      const instancing = a.instanceScenePath !== undefined;
      if (instancing === (a.nodeType !== undefined)) {
        throw new Error('Supply either a nodeType or a source .tscn or .scn file in instanceScenePath.');
      }
      if (instancing && (typeof a.instanceScenePath !== 'string' || !/\.(?:tscn|scn)$/i.test(a.instanceScenePath))) {
        throw new Error('instanceScenePath must be a .tscn or .scn file.');
      }
      if (!instancing && (typeof a.nodeType !== 'string' || !a.nodeType.trim())) throw new Error('nodeType must be a class name.');
      if (instancing && resPath(projectPath, a.scenePath) === resPath(projectPath, a.instanceScenePath)) {
        throw new Error('A scene cannot instance itself.');
      }
      return {
        scenePath: instancing ? resPath(projectPath, a.scenePath) : a.scenePath,
        nodeType: a.nodeType,
        instanceScenePath: instancing ? resPath(projectPath, a.instanceScenePath) : undefined,
        nodeName: a.nodeName,
        parentNodePath: a.parentNodePath,
        properties: a.properties,
      };
    },
  },
  load_sprite: {
    operation: 'load_sprite', required: ['scenePath', 'nodePath', 'texturePath'], paths: ['scenePath', 'nodePath', 'texturePath'],
    map: a => ({ scenePath: a.scenePath, nodePath: a.nodePath, texturePath: a.texturePath }),
  },
  save_scene: {
    operation: 'save_scene', required: ['scenePath'], paths: ['scenePath', 'newPath'],
    map: a => ({ scenePath: a.scenePath, ...pick(a, ['newPath']) }),
  },
  modify_scene_node: {
    operation: 'modify_node', required: ['scenePath', 'nodePath', 'properties'], paths: ['scenePath'],
    map: a => ({ scenePath: a.scenePath, nodePath: a.nodePath, properties: a.properties }),
  },
  remove_scene_node: {
    operation: 'remove_node', required: ['scenePath', 'nodePath'], paths: ['scenePath'],
    map: a => ({ scenePath: a.scenePath, nodePath: a.nodePath }),
  },
  attach_script: {
    operation: 'attach_script', required: ['scenePath', 'nodePath', 'scriptPath'], paths: ['scenePath', 'scriptPath'],
    map: a => ({ scenePath: a.scenePath, nodePath: a.nodePath, scriptPath: a.scriptPath }),
  },
  create_resource: {
    operation: 'create_resource', required: ['resourceType', 'resourcePath'], paths: ['resourcePath'],
    map: a => ({ resourceType: a.resourceType, resourcePath: a.resourcePath, ...pick(a, ['properties']) }),
  },
  manage_resource: {
    operation: 'manage_resource', required: ['resourcePath', 'action'], paths: ['resourcePath'],
    map: a => ({ resourcePath: a.resourcePath, action: a.action, ...pick(a, ['properties']) }),
  },
  manage_scene_signals: {
    operation: 'manage_scene_signals', required: ['scenePath', 'action'], paths: ['scenePath'],
    map: a => ({ scenePath: a.scenePath, action: a.action, ...pick(a, ['signalName', 'sourcePath', 'targetPath', 'method']) }),
  },
  manage_theme_resource: {
    operation: 'manage_theme_resource', required: ['resourcePath', 'action'], paths: ['resourcePath'],
    map: a => ({ resourcePath: a.resourcePath, action: a.action, ...pick(a, ['properties']) }),
  },
  manage_scene_structure: {
    operation: 'manage_scene_structure', required: ['scenePath', 'action', 'nodePath'], paths: ['scenePath'],
    map: a => ({ scenePath: a.scenePath, action: a.action, nodePath: a.nodePath, ...pick(a, ['newName', 'newParentPath']) }),
  },
};

export interface PlannedOperation {
  tool: string;
  operation: string;
  params: OperationParams;
}

/**
 * Check every entry before Godot starts: a known tool, its required arguments, and paths
 * inside the project. Files are not required to exist, because an earlier entry may create them.
 */
export function planBatch(projectPath: string, entries: unknown, roots: string[]): PlannedOperation[] {
  if (!Array.isArray(entries) || entries.length === 0) throw new Error('operations must be a non-empty array.');
  if (entries.length > MAX_BATCH_OPERATIONS) throw new Error(`A batch runs at most ${MAX_BATCH_OPERATIONS} operations.`);
  return entries.map((entry: any, index: number) => {
    const where = `operations[${index}]`;
    if (!entry || typeof entry !== 'object' || typeof entry.tool !== 'string') throw new Error(`${where} needs a tool name.`);
    const spec = BATCH_TOOLS[entry.tool];
    if (!spec) throw new Error(`${where}: ${entry.tool} cannot run in a batch. Supported: ${Object.keys(BATCH_TOOLS).join(', ')}.`);
    if (entry.args !== undefined && (typeof entry.args !== 'object' || Array.isArray(entry.args) || entry.args === null)) {
      throw new Error(`${where}: args must be an object.`);
    }
    const args = normalizeParameters({ ...(entry.args ?? {}) });
    if (args.projectPath !== undefined && args.projectPath !== projectPath) {
      throw new Error(`${where}: every operation runs in the batch's projectPath; leave projectPath out of args.`);
    }
    const missing = spec.required.filter(key => args[key] === undefined || args[key] === '');
    if (missing.length) throw new Error(`${where} (${entry.tool}) is missing ${missing.join(', ')}.`);
    for (const key of spec.paths) {
      if (args[key] !== undefined && (typeof args[key] !== 'string' || !validatePath(args[key]))) {
        throw new Error(`${where} (${entry.tool}): invalid ${key}.`);
      }
    }
    const pathError = validateToolPaths({ ...args, projectPath }, roots);
    if (pathError) throw new Error(`${where} (${entry.tool}): ${pathError}`);
    try {
      return { tool: entry.tool, operation: spec.operation, params: spec.map(args, projectPath) };
    } catch (error: unknown) {
      throw new Error(`${where} (${entry.tool}): ${error instanceof Error ? error.message : String(error)}`);
    }
  });
}

export interface BatchOperationResult {
  index: number;
  tool: string;
  status: 'ok' | 'failed' | 'not_run';
  output?: string[];
  errors?: string[];
}

const MAX_LINES_PER_OPERATION = 40;

function sections(stream: string): Map<number, string[]> {
  const result = new Map<number, string[]>();
  let current: number | null = null;
  for (const line of stream.split(/\r?\n/)) {
    const begin = /^BATCH_OPERATION_BEGIN (\d+)$/.exec(line);
    if (begin) {
      current = Number(begin[1]);
      result.set(current, []);
      continue;
    }
    if (/^BATCH_OPERATION_END /.test(line)) {
      current = null;
      continue;
    }
    if (current !== null && line.trim()) result.get(current)!.push(line);
  }
  return result;
}

function bounded(lines: string[] | undefined): string[] | undefined {
  if (!lines || lines.length === 0) return undefined;
  if (lines.length <= MAX_LINES_PER_OPERATION) return lines;
  return [...lines.slice(0, MAX_LINES_PER_OPERATION), `... ${lines.length - MAX_LINES_PER_OPERATION} more lines`];
}

/**
 * Attribute output to operations by their markers. An operation that began but never ended
 * was cut short by a script error, which also stops the rest of the batch.
 */
export function readBatchResults(plan: PlannedOperation[], stdout: string, stderr: string): BatchOperationResult[] {
  const finished = new Map<number, boolean>();
  for (const match of stdout.matchAll(/^BATCH_OPERATION_END (\{.*\})\r?$/gm)) {
    try {
      const entry = JSON.parse(match[1]);
      finished.set(Number(entry.index), entry.ok === true);
    } catch {
      // A malformed marker leaves the operation unfinished.
    }
  }
  const output = sections(stdout);
  const errors = sections(stderr);
  return plan.map((operation, index) => {
    const began = output.has(index) || errors.has(index);
    const status = finished.has(index) ? (finished.get(index) ? 'ok' : 'failed') : began ? 'failed' : 'not_run';
    const result: BatchOperationResult = { index, tool: operation.tool, status };
    const out = bounded(output.get(index)?.filter(line => !line.startsWith('[DEBUG]')));
    const err = bounded(errors.get(index));
    if (out) result.output = out;
    if (err) result.errors = err;
    return result;
  });
}
