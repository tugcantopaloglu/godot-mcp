import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { GodotServer } from '../src/index.js';
import { BATCH_TOOLS, MAX_BATCH_OPERATIONS, planBatch, readBatchResults } from '../src/scene-batch.js';

const root = mkdtempSync(join(tmpdir(), 'godot-mcp-batch-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function project(): string {
  const dir = mkdtempSync(join(root, 'project-'));
  writeFileSync(join(dir, 'project.godot'), 'config_version=5\n');
  return dir;
}

describe('planBatch', () => {
  const dir = project();
  const plan = (operations: unknown) => planBatch(dir, operations, [root]);

  it('maps public tool arguments to operations, converting instanced scene paths to res://', () => {
    expect(plan([
      { tool: 'create_scene', args: { scenePath: 'scenes/Main.tscn' } },
      { tool: 'add_node', args: { scene_path: 'scenes/Main.tscn', instanceScenePath: 'scenes\\Enemy.tscn', nodeName: 'Enemy' } },
      { tool: 'modify_scene_node', args: { scenePath: 'scenes/Main.tscn', nodePath: 'Enemy', properties: { position_x: 1 } } },
    ])).toEqual([
      { tool: 'create_scene', operation: 'create_scene', params: { scenePath: 'scenes/Main.tscn', rootNodeType: 'Node2D' } },
      { tool: 'add_node', operation: 'add_node', params: {
        scenePath: 'res://scenes/Main.tscn', instanceScenePath: 'res://scenes/Enemy.tscn', nodeName: 'Enemy',
        nodeType: undefined, parentNodePath: undefined, properties: undefined,
      } },
      { tool: 'modify_scene_node', operation: 'modify_node', params: { scenePath: 'scenes/Main.tscn', nodePath: 'Enemy', properties: { position_x: 1 } } },
    ]);
  });

  it.each([
    [[], /non-empty array/],
    [Array.from({ length: MAX_BATCH_OPERATIONS + 1 }, () => ({ tool: 'create_scene', args: { scenePath: 'a.tscn' } })), /at most 50/],
    [[{ tool: 'delete_file', args: { filePath: 'a.gd' } }], /delete_file cannot run in a batch/],
    [[{ tool: 'batch_scene_operations', args: {} }], /cannot run in a batch/],
    [[{ tool: 'add_node', args: { scenePath: 'a.tscn' } }], /operations\[0\] \(add_node\) is missing nodeName/],
    [[{ tool: 'add_node', args: { scenePath: 'a.tscn', nodeName: 'N', nodeType: 'Node', instanceScenePath: 'b.tscn' } }], /either a nodeType or/],
    [[{ tool: 'add_node', args: { scenePath: 'a.tscn', nodeName: 'N', instanceScenePath: 'res://a.tscn' } }], /cannot instance itself/],
    [[{ tool: 'create_scene', args: { scenePath: '../escape.tscn' } }], /invalid scenePath/],
    [[{ tool: 'create_scene', args: { scenePath: join(tmpdir(), 'elsewhere.tscn') } }], /outside the project directory/],
    [[{ tool: 'create_scene', args: { projectPath: tmpdir(), scenePath: 'a.tscn' } }], /leave projectPath out/],
    [[{ tool: 'create_scene', args: [] }], /args must be an object/],
  ])('rejects invalid batch %#', (operations, message) => {
    expect(() => plan(operations)).toThrow(message);
  });
});

describe('readBatchResults', () => {
  const plan = ['create_scene', 'add_node', 'add_node', 'remove_scene_node'].map(tool => ({ tool, operation: tool, params: {} }));

  it('attributes output by markers and tells failed, cut-short and skipped operations apart', () => {
    const stdout = [
      '[INFO] Executing operation: batch',
      'BATCH_OPERATION_BEGIN 0', 'Scene created', 'BATCH_OPERATION_END {"index":0,"operation":"create_scene","ok":true}',
      'BATCH_OPERATION_BEGIN 1', 'BATCH_OPERATION_END {"index":1,"operation":"add_node","ok":false}',
      'BATCH_OPERATION_BEGIN 2', '[DEBUG] noise',
    ].join('\r\n');
    const stderr = [
      'BATCH_OPERATION_BEGIN 1', 'Node not found: Missing', 'BATCH_OPERATION_END 1',
      'BATCH_OPERATION_BEGIN 2', 'SCRIPT ERROR: Invalid call', '   at: add_node (res://godot_operations.gd:400)',
    ].join('\n');
    expect(readBatchResults(plan, stdout, stderr)).toEqual([
      { index: 0, tool: 'create_scene', status: 'ok', output: ['Scene created'] },
      { index: 1, tool: 'add_node', status: 'failed', errors: ['Node not found: Missing'] },
      { index: 2, tool: 'add_node', status: 'failed', errors: ['SCRIPT ERROR: Invalid call', '   at: add_node (res://godot_operations.gd:400)'] },
      { index: 3, tool: 'remove_scene_node', status: 'not_run' },
    ]);
  });

  it('bounds the lines kept per operation', () => {
    const lines = Array.from({ length: 60 }, (_, index) => `line ${index}`);
    const stdout = ['BATCH_OPERATION_BEGIN 0', ...lines, 'BATCH_OPERATION_END {"index":0,"ok":true}'].join('\n');
    const [first] = readBatchResults(plan.slice(0, 1), stdout, '');
    expect(first.output).toHaveLength(41);
    expect(first.output!.at(-1)).toBe('... 20 more lines');
  });
});

describe('batch_scene_operations over MCP', () => {
  const client = new Client({ name: 'batch-test', version: '1.0.0' });
  let server: any;
  let added: NodeJS.SignalsListener[];

  beforeAll(async () => {
    vi.stubEnv('GODOT_MCP_ALLOWED_DIRS', root);
    const listeners = process.listeners('SIGINT');
    server = new GodotServer({ godotPath: process.env.GODOT_SMOKE_PATH });
    added = process.listeners('SIGINT').filter(listener => !listeners.includes(listener));
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.server.connect(serverTransport), client.connect(clientTransport)]);
  });

  afterAll(async () => {
    await client.close();
    await server.server.close();
    for (const listener of added) process.removeListener('SIGINT', listener);
    vi.unstubAllEnvs();
  });

  const text = (result: any) => (result.content as { text: string }[])[0].text;

  it('passes each tool the same operation parameters as its single-call handler', async () => {
    const dir = project();
    for (const file of ['Main.tscn', 'Enemy.tscn', 'icon.png', 'player.gd', 'theme.tres', 'data.tres']) writeFileSync(join(dir, file), '');
    const samples: Record<string, Record<string, unknown>> = {
      create_scene: { scenePath: 'New.tscn', rootNodeType: 'Node3D' },
      add_node: { scenePath: 'Main.tscn', nodeName: 'Enemy', instanceScenePath: 'Enemy.tscn', parentNodePath: '.', properties: { visible: false } },
      load_sprite: { scenePath: 'Main.tscn', nodePath: 'Sprite', texturePath: 'icon.png' },
      save_scene: { scenePath: 'Main.tscn', newPath: 'Copy.tscn' },
      modify_scene_node: { scenePath: 'Main.tscn', nodePath: 'Player', properties: { speed: 3 } },
      remove_scene_node: { scenePath: 'Main.tscn', nodePath: 'Player' },
      attach_script: { scenePath: 'Main.tscn', nodePath: 'Player', scriptPath: 'player.gd' },
      create_resource: { resourceType: 'Resource', resourcePath: 'new.tres', properties: { resource_name: 'x' } },
      manage_resource: { resourcePath: 'data.tres', action: 'modify', properties: { resource_name: 'y' } },
      manage_scene_signals: { scenePath: 'Main.tscn', action: 'add', signalName: 'ready', sourcePath: '.', targetPath: 'Player', method: 'on_ready' },
      manage_theme_resource: { resourcePath: 'theme.tres', action: 'read' },
      manage_scene_structure: { scenePath: 'Main.tscn', action: 'rename', nodePath: 'Player', newName: 'Hero' },
    };
    expect(Object.keys(samples).sort()).toEqual(Object.keys(BATCH_TOOLS).sort());
    const calls: { operation: string; params: unknown }[] = [];
    const spy = vi.spyOn(server, 'executeOperation').mockImplementation(async (...args: unknown[]) => {
      calls.push({ operation: args[0] as string, params: args[1] });
      return { stdout: '', stderr: '' };
    });
    try {
      for (const [tool, args] of Object.entries(samples)) {
        calls.length = 0;
        const result = await client.callTool({ name: tool, arguments: { projectPath: dir, ...args } });
        expect(result.isError, `${tool}: ${text(result)}`).not.toBe(true);
        const [planned] = planBatch(dir, [{ tool, args }], [root]);
        expect(calls, tool).toEqual([{ operation: planned.operation, params: planned.params }]);
      }
    } finally {
      spy.mockRestore();
    }
  });

  it('returns the planning error without starting Godot', async () => {
    const result = await client.callTool({ name: 'batch_scene_operations', arguments: {
      projectPath: project(), operations: [{ tool: 'add_node', args: { scenePath: 'a.tscn' } }],
    } });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('is missing nodeName');
  });

  describe.skipIf(!process.env.GODOT_SMOKE_PATH)('with the engine', () => {
    const batch = (projectPath: string, operations: unknown[], stopOnError?: boolean) =>
      client.callTool({ name: 'batch_scene_operations', arguments: { projectPath, operations, ...(stopOnError === undefined ? {} : { stopOnError }) } }, undefined, { timeout: 300_000 });
    const readScene = async (projectPath: string, scenePath: string) =>
      JSON.parse(text(await client.callTool({ name: 'read_scene', arguments: { projectPath, scenePath } })));
    const names = (node: any): string[] => [node.name, ...(node.children ?? []).flatMap(names)];

    it('builds scenes in one launch, where each edit sees the ones before it', async () => {
      const dir = project();
      mkdirSync(join(dir, 'scripts'));
      writeFileSync(join(dir, 'scripts', 'player.gd'), 'extends CharacterBody2D\n');
      const result = await batch(dir, [
        { tool: 'create_scene', args: { scenePath: 'scenes/Enemy.tscn', rootNodeType: 'Node2D' } },
        { tool: 'add_node', args: { scenePath: 'scenes/Enemy.tscn', nodeName: 'Body', nodeType: 'Sprite2D' } },
        { tool: 'create_scene', args: { scenePath: 'scenes/Main.tscn' } },
        { tool: 'add_node', args: { scenePath: 'scenes/Main.tscn', nodeName: 'Player', nodeType: 'CharacterBody2D' } },
        { tool: 'add_node', args: { scenePath: 'scenes/Main.tscn', nodeName: 'Sprite', nodeType: 'Sprite2D', parentNodePath: 'Player' } },
        { tool: 'add_node', args: { scenePath: 'scenes/Main.tscn', nodeName: 'Enemy', instanceScenePath: 'scenes/Enemy.tscn' } },
        { tool: 'modify_scene_node', args: { scenePath: 'scenes/Main.tscn', nodePath: 'Player', properties: { position: { x: 32, y: 48 } } } },
        { tool: 'attach_script', args: { scenePath: 'scenes/Main.tscn', nodePath: 'Player', scriptPath: 'scripts/player.gd' } },
        { tool: 'manage_scene_structure', args: { scenePath: 'scenes/Main.tscn', action: 'rename', nodePath: 'Player/Sprite', newName: 'Look' } },
      ]);
      const report = JSON.parse(text(result));
      expect(result.isError, text(result)).not.toBe(true);
      expect(report).toMatchObject({ success: true, completed: 9, failed: 0, notRun: 0 });

      const main = await readScene(dir, 'scenes/Main.tscn');
      expect(names(main)).toEqual(expect.arrayContaining(['Player', 'Look', 'Enemy']));
      expect(JSON.stringify(main)).toContain('player.gd');
      expect(JSON.stringify(main)).toMatch(/32/);
      const enemy = await readScene(dir, 'scenes/Enemy.tscn');
      expect(names(enemy)).toContain('Body');
    }, 300_000);

    it('stops after a failed edit unless told to continue', async () => {
      const dir = project();
      const operations = [
        { tool: 'create_scene', args: { scenePath: 'Main.tscn' } },
        { tool: 'modify_scene_node', args: { scenePath: 'Main.tscn', nodePath: 'Missing', properties: { visible: false } } },
        { tool: 'add_node', args: { scenePath: 'Main.tscn', nodeName: 'After', nodeType: 'Node2D' } },
      ];
      const stopped = await batch(dir, operations);
      expect(stopped.isError).toBe(true);
      const report = JSON.parse(text(stopped));
      expect(report).toMatchObject({ success: false, completed: 1, failed: 1, notRun: 1 });
      expect(report.results.map((entry: any) => entry.status)).toEqual(['ok', 'failed', 'not_run']);
      expect(report.results[1].errors.join('\n')).toMatch(/Missing/);

      const continued = JSON.parse(text(await batch(dir, operations.slice(1), false)));
      expect(continued.results.map((entry: any) => entry.status)).toEqual(['failed', 'ok']);
      expect(names(await readScene(dir, 'Main.tscn'))).toContain('After');
    }, 300_000);

    it('passes parameters too long for a command line through a file', async () => {
      const dir = project();
      const description = 'x'.repeat(40_000); // past the ~32K Windows command-line limit
      const report = JSON.parse(text(await batch(dir, [
        { tool: 'create_scene', args: { scenePath: 'Long.tscn' } },
        { tool: 'modify_scene_node', args: { scenePath: 'Long.tscn', nodePath: '.', properties: { editor_description: description } } },
      ])));
      expect(report).toMatchObject({ success: true, completed: 2 });
      expect(JSON.stringify(await readScene(dir, 'Long.tscn'))).toContain(description);
    }, 300_000);
  });
});
