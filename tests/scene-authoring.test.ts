import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GodotServer } from '../src/index.js';

describe.skipIf(!process.env.GODOT_SMOKE_PATH)('Godot scene authoring', () => {
  const client = new Client({ name: 'scene-authoring-smoke', version: '1' });
  let projectPath: string;
  let server: GodotServer;
  let listeners: NodeJS.SignalsListener[];

  const write = (name: string, content: string) => writeFileSync(join(projectPath, name), content);
  const read = (name: string) => readFileSync(join(projectPath, name), 'utf8');
  const call = (name: string, args: Record<string, unknown>) =>
    client.callTool({ name, arguments: { projectPath, ...args } });

  async function success(name: string, args: Record<string, unknown>) {
    const result = await call(name, args);
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    return (result.content as { type: string; text: string }[])[0].text;
  }

  beforeAll(async () => {
    projectPath = mkdtempSync(join(tmpdir(), 'godot-scene-authoring-'));
    write('project.godot', 'config_version=5\n');
    const previous = process.listeners('SIGINT');
    server = new GodotServer({ godotPath: process.env.GODOT_SMOKE_PATH });
    listeners = process.listeners('SIGINT').filter(listener => !previous.includes(listener));
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([(server as any).server.connect(serverTransport), client.connect(clientTransport)]);
  });

  afterAll(async () => {
    await client.close();
    await (server as any)?.server.close();
    for (const listener of listeners ?? []) process.removeListener('SIGINT', listener);
    if (projectPath) rmSync(projectPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('persists a linked instance, verifies its root overrides and rejects invalid edits atomically', async () => {
    const scenePath = 'target.tscn';
    write(scenePath, '[gd_scene format=3 uid="uid://dtmh47p2ccm6d"]\n' +
      '[node name="Root" type="Node2D"]\n[node name="Group" type="Node2D" parent="."]\n');
    write('component.gd', 'extends Node2D\n@export var displayTitle = "Default"\n');
    const source = '[gd_scene format=3]\n[ext_resource type="Script" path="res://component.gd" id="1"]\n' +
      '[node name="Component" type="Node2D"]\nscript = ExtResource("1")\n' +
      '[node name="Visual" type="Sprite2D" parent="."]\n';
    write('component.tscn', source);
    const options = { scenePath, instance_scene_path: 'res://component.tscn', parentNodePath: 'Group', nodeName: 'Linked' };
    const report = await success('add_node', { ...options, properties: { position: { x: 24, y: -8 }, displayTitle: 'Override' } });
    expect(JSON.parse(report.split('SCENE_WRITE_VERIFIED ')[1])).toMatchObject({
      checks: ['node', 'properties', 'instanceScene'], nodePath: 'Group/Linked', nodeType: 'Node2D',
      instanceScenePath: 'res://component.tscn', properties: expect.arrayContaining(['position', 'displayTitle']),
    });
    await success('add_node', { scenePath, nodeName: 'Second', instanceScenePath: 'component.tscn',
      properties: { position: { x: -16, y: 32 }, displayTitle: 'Second override' } });
    const saved = read(scenePath);
    expect(saved).toContain('uid="uid://dtmh47p2ccm6d"');
    expect(saved).toContain('path="res://component.tscn"');
    expect(saved).toMatch(/\[node name="Linked" parent="Group"[^\]\n]* instance=ExtResource\("[^"]+"\)\]/);
    expect(saved).toContain('position = Vector2(24, -8)');
    expect(saved).toContain('displayTitle = "Override"');
    expect(saved).not.toContain('name="Visual"');
    expect(read('component.tscn')).toBe(source);

    write('middle.tscn', '[gd_scene format=3]\n[ext_resource type="PackedScene" path="res://target.tscn" id="1"]\n' +
      '[node name="Middle" instance=ExtResource("1")]\n');
    write('cycle.tscn', '[gd_scene format=3]\n[ext_resource type="PackedScene" path="res://middle.tscn" id="1"]\n' +
      '[node name="Cycle" instance=ExtResource("1")]\n');
    for (const [invalid, message] of [
      [{ ...options, nodeType: 'Node2D' }, 'Supply either'],
      [{ scenePath, nodeName: 'NoType' }, 'Supply either'],
      [{ ...options, parentNodePath: 'Missing' }, 'Parent node not found'],
      [{ ...options, parentNodePath: 'Group:position' }, 'Parent node not found'],
      [options, 'duplicate child node name'],
      [{ ...options, instance_scene_path: 'absent.tscn' }, 'Source scene file does not exist'],
      [{ ...options, instance_scene_path: scenePath }, 'cannot instance itself'],
      [{ ...options, instance_scene_path: 'cycle.tscn' }, 'would create a scene dependency cycle'],
      [{ ...options, instance_scene_path: '../outside.tscn' }, 'outside the project directory'],
      [{ ...options, nodeName: 'InvalidOverride', properties: { missingProperty: 1 } }, 'Unknown property'],
    ] as const) {
      const result = await call('add_node', invalid);
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain(message);
      expect(read(scenePath)).toBe(saved);
    }
    expect(readdirSync(projectPath).filter(name => name.startsWith('.godot-mcp-'))).toEqual([]);

    write('component.tscn', source.replace('name="Visual"', 'name="UpdatedVisual"'));
    await success('add_node', { scenePath, nodeType: 'Node2D', nodeName: 'Unrelated' });
    const tree = JSON.parse(await success('read_scene', { scenePath }));
    expect(tree.children[0].children[0]).toMatchObject({
      name: 'Linked', children: [{ name: 'UpdatedVisual' }],
      properties: { displayTitle: 'Override', position: '(24.0, -8.0)' },
    });
    expect(tree.children[1]).toMatchObject({
      name: 'Second', children: [{ name: 'UpdatedVisual' }],
      properties: { displayTitle: 'Second override', position: '(-16.0, 32.0)' },
    });
  }, 120_000);

  it('reports scene loads and dependency resolution without running scene or autoload lifecycle callbacks', async () => {
    write('project.godot', 'config_version=5\n[autoload]\nCallbacks="*res://callbacks.gd"\n');
    write('silent.gd', 'extends Node\n');
    write('callbacks.gd', 'extends Node\n' +
      'func _init():\n    record_callback()\n' +
      'func _enter_tree():\n    record_callback()\n' +
      'func _ready():\n    record_callback()\n' +
      'func record_callback():\n    FileAccess.open("res://callbacks-fired", FileAccess.WRITE).store_line("ran")\n');
    write('check-base.tscn', '[gd_scene format=3]\n[ext_resource type="Script" path="res://callbacks.gd" id="1"]\n' +
      '[node name="Base" type="Node"]\nscript = ExtResource("1")\n' +
      '[node name="Child" type="Node" parent="."]\n');
    write('check-derived.tscn', '[gd_scene format=3]\n' +
      '[ext_resource type="PackedScene" uid="uid://bjxe23jrmwfej" path="res://check-base.tscn" id="1"]\n' +
      '[node name="Derived" instance=ExtResource("1")]\n[node name="Leaf" type="Node" parent="Child"]\n');
    write('missing-dependency.tres', '[gd_resource type="Resource" format=3]\n' +
      '[ext_resource type="Resource" path="res://absent-resource.tres" id="1"]\n' +
      '[resource]\nmetadata/dep = ExtResource("1")\n');
    write('broken-dependency.tscn', '[gd_scene format=3]\n' +
      '[ext_resource type="Resource" path="res://missing-dependency.tres" id="1"]\n' +
      '[node name="Root" type="Node"]\nmetadata/dep = ExtResource("1")\n');
    write('invalid-scene.tscn', '[gd_scene format=3]\n[node name="Root" type="Node"]\n' +
      '[node name="Orphan" type="Node" parent="Missing"]\n');
    write('malformed.tscn', '[gd_scene format=3]\n[node name="Root" type="Node"]\nmetadata/broken = ExtResource("unknown")\n');
    const settings = { importProject: false, scriptPaths: ['silent.gd'] };
    const report = JSON.parse(await success('get_project_diagnostics', {
      ...settings,
      scene_paths: ['check-derived.tscn', 'broken-dependency.tscn', 'invalid-scene.tscn', 'malformed.tscn', 'missing.tscn', 'res://check-derived.tscn'],
    }));
    expect(report.scenes).toMatchObject({ status: 'errors', checkedCount: 5, failedCount: 4, skippedCount: 1 });
    const [valid, broken, orphan, malformed, missing, duplicate] = report.scenes.results;
    expect(valid).toMatchObject({
      scenePath: 'res://check-derived.tscn', status: 'ok', loaded: true, nodeCount: 2, dependencyCount: 2,
      dependencies: expect.arrayContaining([expect.objectContaining({
        path: 'res://check-base.tscn', resolvedPath: 'res://check-base.tscn', status: 'resolved',
        uid: 'uid://bjxe23jrmwfej', resolution: 'fallback',
      })]),
    });
    expect(broken).toMatchObject({ status: 'errors', dependencies: expect.arrayContaining([expect.objectContaining({
      from: 'res://missing-dependency.tres', path: 'res://absent-resource.tres', status: 'missing',
    })]) });
    expect(orphan).toMatchObject({ status: 'errors', loaded: true, diagnostics: [expect.objectContaining({ code: 'missing_parent' })] });
    expect(malformed).toMatchObject({ status: 'errors', loaded: false, diagnostics: expect.arrayContaining([
      expect.objectContaining({ code: 'godot_error', message: expect.stringMatching(/parse error/i) }),
    ]) });
    expect(missing).toMatchObject({ status: 'errors', loaded: false, diagnostics: [expect.objectContaining({ code: 'scene_missing' })] });
    expect(duplicate).toMatchObject({ status: 'skipped', reason: 'Duplicate scene path.' });
    expect(existsSync(join(projectPath, 'callbacks-fired'))).toBe(false);
    expect(JSON.parse(await success('get_project_diagnostics', settings))).not.toHaveProperty('scenes');
    for (const scenePaths of [[], ['../outside.tscn'], ['silent.gd'], Array(13).fill('check-derived.tscn')]) {
      expect((await call('get_project_diagnostics', { ...settings, scenePaths })).isError).toBe(true);
    }
  }, 120_000);
});
