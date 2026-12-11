import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { GodotServer } from '../src/index.js';

describe.skipIf(!process.env.GODOT_SMOKE_PATH)('headless Godot tools', () => {
  let workspace: string;
  let projectPath: string;
  let instance: any;
  let addedListeners: NodeJS.SignalsListener[];
  const client = new Client({ name: 'headless-smoke', version: '1.0.0' });

  async function call(name: string, args: Record<string, unknown>) {
    const result = await client.callTool({ name, arguments: { projectPath, ...args } });
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    return result;
  }

  const read = (name: string) => readFileSync(join(projectPath, name), 'utf8');
  const write = (name: string, content: string) => writeFileSync(join(projectPath, name), content);

  beforeAll(async () => {
    workspace = mkdtempSync(join(tmpdir(), 'godot-engine-smoke-'));
    projectPath = join(workspace, 'project');
    const listeners = process.listeners('SIGINT');
    instance = new GodotServer({ godotPath: process.env.GODOT_SMOKE_PATH });
    addedListeners = process.listeners('SIGINT').filter(listener => !listeners.includes(listener));
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([instance.server.connect(serverTransport), client.connect(clientTransport)]);
    const version = await call('get_godot_version', {});
    // x.0 releases print no patch number, e.g. "4.8.stable.official".
    const match = JSON.stringify(version.content).match(/"text":"(\d+\.\d+)[.\d]*\.stable/);
    expect(match).not.toBeNull();
    await call('create_project', { projectName: 'EngineSmoke' });
    expect(read('project.godot')).toContain('"' + match![1] + '"');
  }, 120000);

  afterAll(async () => {
    await client.close();
    await instance?.server.close();
    for (const listener of addedListeners ?? []) process.removeListener('SIGINT', listener);
    if (workspace) rmSync(workspace, { recursive: true, force: true });
  });

  it('edits and saves a scene, preserving custom property names and native aliases', async () => {
    const scenePath = 'res://main.tscn';
    await call('create_scene', { scenePath, rootNodeType: 'Node2D' });
    expect(read('main.tscn')).toContain('type="Node2D"');
    await call('add_node', { scenePath, nodeType: 'Node2D', nodeName: 'Marker' });
    write('marker.gd', 'extends Node2D\n@export var customOptions: Dictionary = {}\n');
    await call('attach_script', { scenePath, nodePath: 'root/Marker', scriptPath: 'marker.gd' });
    await call('modify_scene_node', {
      scenePath, nodePath: 'Marker',
      properties: { visible: false, zIndex: 2, customOptions: { CaseSensitiveKey: 'kept' } },
    });
    const saved = read('main.tscn');
    expect(saved).toContain('visible = false');
    expect(saved).toContain('z_index = 2');
    expect(saved).toContain('customOptions = {');
    expect(saved).toContain('"CaseSensitiveKey": "kept"');
    expect(JSON.stringify((await call('read_scene', { scenePath })).content)).toContain('Marker');
    await call('save_scene', { scenePath, newPath: 'nested/saved.tscn' });
    expect(read('nested/saved.tscn')).toContain('Marker');

    for (const args of [
      { nodePath: 'Missing', properties: { visible: true } },
      { nodePath: 'Marker', properties: { visible: true, wrongProperty: 2 } },
    ]) {
      const result = await client.callTool({ name: 'modify_scene_node', arguments: { projectPath, scenePath, ...args } });
      expect(result.isError).toBe(true);
      expect(read('main.tscn')).toBe(saved);
    }
  }, 120000);

  it('loads a root sprite and persists a moved, duplicated and removed subtree', async () => {
    const scenePath = 'sprite.tscn';
    write('texture.tres', '[gd_resource type="GradientTexture2D" format=3]\n[resource]\n');
    await call('create_scene', { scenePath, rootNodeType: 'Sprite2D' });
    await call('load_sprite', { scenePath, nodePath: 'root', texturePath: 'texture.tres' });
    expect(read(scenePath)).toContain('res://texture.tres');
    for (const [nodeName, parentNodePath] of [['Group', '.'], ['Branch', '.'], ['Leaf', 'Branch']]) {
      await call('add_node', { scenePath, nodeType: 'Node2D', nodeName, parentNodePath });
    }
    await call('manage_scene_structure', { scenePath, action: 'move', nodePath: 'Branch', newParentPath: 'Group' });
    await call('manage_scene_structure', { scenePath, action: 'duplicate', nodePath: 'Group/Branch' });
    await call('remove_scene_node', { scenePath, nodePath: 'Group/Branch' });
    expect(read(scenePath)).toContain('parent="Group/Branch2"');
    expect(read(scenePath)).not.toContain('name="Branch"');
  }, 120000);

  it('retains inherited scene links and resource UIDs when adding children', async () => {
    write('base.tscn', '[gd_scene format=3]\n[node name="Base" type="Node2D"]\n');
    write('derived.tscn', '[gd_scene format=3 uid="uid://bjxe23jrmwfej"]\n' +
      '[ext_resource type="PackedScene" path="res://base.tscn" id="1"]\n' +
      '[node name="Derived" instance=ExtResource("1")]\n');
    await call('add_node', { scenePath: 'derived.tscn', nodeType: 'Node2D', nodeName: 'Child' });
    const saved = read('derived.tscn');
    expect(saved).toContain('uid="uid://bjxe23jrmwfej"');
    expect(saved).toContain('path="res://base.tscn"');
    expect(saved).toContain('instance=ExtResource(');
    expect(saved).toContain('name="Child"');
  }, 120000);

  it('adds a signal connection idempotently and removes only the matching source', async () => {
    const scenePath = 'buttons.tscn';
    write(scenePath, '[gd_scene format=3]\n[node name="UI" type="Control"]\n' +
      '[node name="A" type="Button" parent="."]\n[node name="B" type="Button" parent="."]\n');
    const connection = { scenePath, signalName: 'pressed', targetPath: '.', method: 'hide' };
    for (const sourcePath of ['A', 'A', 'B']) {
      await call('manage_scene_signals', { ...connection, action: 'add', sourcePath });
    }
    expect(read(scenePath).match(/\[connection /g)).toHaveLength(2);
    await call('manage_scene_signals', { ...connection, action: 'remove', sourcePath: 'A' });
    expect(read(scenePath)).toContain('from="B"');
    expect(read(scenePath)).not.toContain('from="A"');
  }, 120000);

  it('round trips typed, case-sensitive theme properties in a nested directory', async () => {
    const resourcePath = 'ui/menu.tres';
    await call('manage_theme_resource', { action: 'create', resourcePath, properties: {
      'Button/colors/font_color': '#ff0000', 'Button/font_sizes/font_size': 23,
    } });
    const theme = await call('manage_theme_resource', { action: 'read', resourcePath });
    expect(JSON.stringify(theme.content)).toContain('Button/colors/font_color');
    expect(read(resourcePath)).toContain('Button/font_sizes/font_size = 23');
    expect(read(resourcePath)).toContain('Color(1, 0, 0, 1)');
  }, 120000);

  it('exports a nested mesh and its transformed collision shape', async () => {
    const scenePath = 'meshes.tscn';
    write(scenePath, '[gd_scene format=3]\n[sub_resource type="BoxMesh" id="M"]\n' +
      '[sub_resource type="BoxShape3D" id="S"]\n[node name="Root" type="Node3D"]\n' +
      '[node name="Block" type="Node3D" parent="."]\n' +
      '[node name="Visual" type="MeshInstance3D" parent="Block"]\nposition = Vector3(2, 0, 0)\nmesh = SubResource("M")\n' +
      '[node name="Physics" type="StaticBody3D" parent="Block"]\n' +
      '[node name="Collider" type="CollisionShape3D" parent="Block/Physics"]\nposition = Vector3(0, 0, 5)\nshape = SubResource("S")\n');
    await call('export_mesh_library', { scenePath, outputPath: 'exports/mesh.tres' });
    const library = read('exports/mesh.tres');
    expect(library).toContain('item/0/name = "Block"');
    expect(library).toMatch(/item\/0\/mesh_transform = Transform3D\([^\n]+2, 0, 0\)/);
    expect(library).toMatch(/item\/0\/shapes = \[SubResource\("[^"]+"\), Transform3D\([^\n]+0, 0, 5\)\]/);
  }, 120000);
});
