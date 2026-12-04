import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GodotServer } from '../src/index.js';

describe.skipIf(!process.env.GODOT_SMOKE_PATH)('scene write read-back', () => {
  const client = new Client({ name: 'scene-write-smoke', version: '1' });
  let projectPath: string;
  let server: GodotServer;
  let addedListeners: NodeJS.SignalsListener[];

  const write = (name: string, content: string) => writeFileSync(join(projectPath, name), content);
  const read = (name: string) => readFileSync(join(projectPath, name), 'utf8');
  const call = (name: string, args: Record<string, unknown>) =>
    client.callTool({ name, arguments: { projectPath, ...args } });

  async function verified(name: string, args: Record<string, unknown>) {
    const result = await call(name, args);
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    const content = result.content as { type: string; text?: string }[];
    const marker = content.flatMap(item => item.text?.split(/\r?\n/) ?? [])
      .find(line => line.startsWith('SCENE_WRITE_VERIFIED '));
    expect(marker, JSON.stringify(content)).toBeDefined();
    return JSON.parse(marker!.slice('SCENE_WRITE_VERIFIED '.length));
  }

  beforeAll(async () => {
    projectPath = mkdtempSync(join(tmpdir(), 'godot-scene-write-'));
    write('project.godot', 'config_version=5\n');
    const listeners = process.listeners('SIGINT');
    server = new GodotServer({ godotPath: process.env.GODOT_SMOKE_PATH });
    addedListeners = process.listeners('SIGINT').filter(listener => !listeners.includes(listener));
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([(server as any).server.connect(serverTransport), client.connect(clientTransport)]);
  });

  afterAll(async () => {
    await client.close();
    await (server as any)?.server.close();
    for (const listener of addedListeners ?? []) process.removeListener('SIGINT', listener);
    if (projectPath) rmSync(projectPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('verifies node types, typed properties, textures, scripts and the saved copy', async () => {
    const scenePath = 'round-trip.tscn';
    expect(await verified('create_scene', { scenePath })).toMatchObject({ scenePath: 'res://' + scenePath, nodePath: '.', nodeType: 'Node2D' });
    expect(await verified('add_node', {
      scenePath, nodeName: 'Sprite', nodeType: 'Sprite2D', properties: { position: { x: 2, y: 4 } },
    })).toMatchObject({ nodePath: 'Sprite', nodeType: 'Sprite2D', properties: ['position'] });
    write('sprite.gd', 'extends Sprite2D\n@export var labels: PackedStringArray = []\n');
    expect(await verified('attach_script', { scenePath, nodePath: 'Sprite', scriptPath: 'sprite.gd' })).toMatchObject({
      nodePath: 'Sprite', scriptPath: 'res://sprite.gd',
    });
    expect(await verified('modify_scene_node', {
      scenePath, nodePath: 'Sprite', properties: { labels: ['one', 'two'], rotationDegrees: 22.5 },
    })).toMatchObject({ nodePath: 'Sprite', properties: expect.arrayContaining(['labels', 'rotation_degrees']) });
    write('texture.tres', '[gd_resource type="GradientTexture2D" format=3]\n[resource]\n');
    expect(await verified('load_sprite', { scenePath, nodePath: 'Sprite', texturePath: 'texture.tres' })).toMatchObject({
      nodePath: 'Sprite', texturePath: 'res://texture.tres',
    });
    expect(await verified('save_scene', { scenePath, newPath: 'nested/copy.tscn' })).toMatchObject({
      scenePath: 'res://nested/copy.tscn', nodeCount: 2, connectionCount: 0,
    });
    expect(read('nested/copy.tscn')).toContain('labels = PackedStringArray("one", "two")');
    expect(read('nested/copy.tscn')).toContain('res://texture.tres');
  }, 120_000);

  it('preserves the original scene when an edit disappears on reopen', async () => {
    const scenePath = 'lost-property.tscn';
    write('lost.gd', 'extends Node2D\n@export var stored = false\nvar transient = false\n');
    const original = '[gd_scene format=3]\n[ext_resource type="Script" path="res://lost.gd" id="1"]\n' +
      '[node name="Root" type="Node2D"]\nscript = ExtResource("1")\n';
    write(scenePath, original);
    const failed = await call('modify_scene_node', { scenePath, nodePath: '.', properties: { stored: true, transient: true } });
    expect(failed.isError, JSON.stringify(failed.content)).toBe(true);
    expect(JSON.stringify(failed.content)).toContain("property 'transient' on node . did not persist");
    expect(read(scenePath)).toBe(original);
    expect(readdirSync(projectPath).filter(name => name.startsWith('.godot-mcp-'))).toEqual([]);
  }, 120_000);

  it('reports when removing an inherited node would leave it in the scene', async () => {
    const scenePath = 'derived.tscn';
    write('base.tscn', '[gd_scene format=3]\n[node name="Root" type="Node2D"]\n' +
      '[node name="Inherited" type="Node2D" parent="."]\n');
    const original = '[gd_scene format=3]\n[ext_resource type="PackedScene" path="res://base.tscn" id="1"]\n' +
      '[node name="Root" instance=ExtResource("1")]\n';
    write(scenePath, original);
    const failed = await call('remove_scene_node', { scenePath, nodePath: 'Inherited' });
    expect(failed.isError, JSON.stringify(failed.content)).toBe(true);
    expect(JSON.stringify(failed.content)).toContain('removed node Inherited is still present');
    expect(read(scenePath)).toBe(original);
  }, 120_000);

  it('verifies structure edits and checks both changed and idempotent signal results', async () => {
    const scenePath = 'operations.tscn';
    write(scenePath, '[gd_scene format=3]\n[node name="Root" type="Control"]\n' +
      '[node name="Button" type="Button" parent="."]\n[node name="Group" type="Control" parent="."]\n');
    expect(await verified('manage_scene_structure', { scenePath, action: 'rename', nodePath: 'Button', newName: 'Click' })).toMatchObject({
      nodePath: 'Click', previousNodePath: 'Button',
    });
    expect(await verified('manage_scene_structure', { scenePath, action: 'move', nodePath: 'Click', newParentPath: 'Group' })).toMatchObject({
      nodePath: 'Group/Click', previousNodePath: 'Click',
    });
    const duplicate = await verified('manage_scene_structure', { scenePath, action: 'duplicate', nodePath: 'Group/Click' });
    expect(duplicate).toMatchObject({ nodePath: 'Group/Click2', previousNodePath: 'Group/Click' });
    expect(await verified('remove_scene_node', { scenePath, nodePath: duplicate.nodePath })).toMatchObject({
      nodePath: 'Group/Click2', checks: ['nodeAbsent'],
    });
    const connection = { scenePath, signalName: 'pressed', sourcePath: 'Group/Click', targetPath: '.', method: 'hide' };
    expect(await verified('manage_scene_signals', { ...connection, action: 'add' })).toMatchObject({ changed: true, checks: ['connectionPresent'] });
    expect(await verified('manage_scene_signals', { ...connection, action: 'add' })).toMatchObject({ changed: false, checks: ['connectionPresent'] });
    expect(await verified('manage_scene_signals', { ...connection, action: 'remove' })).toMatchObject({ changed: true, removedCount: 1 });
    expect(await verified('manage_scene_signals', { ...connection, action: 'remove' })).toMatchObject({ changed: false, removedCount: 0 });
    expect(read(scenePath)).not.toContain('name="Click2"');
    expect(read(scenePath)).not.toContain('[connection ');
  }, 120_000);
});
