import { expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { GodotServer } from '../src/index.js';

it.skipIf(!process.env.GODOT_SMOKE_PATH)('imports, verifies and preserves project UIDs across successive updates', async () => {
  const projectPath = mkdtempSync(join(tmpdir(), 'godot-uid-'));
  const server: any = new GodotServer({ godotPath: process.env.GODOT_SMOKE_PATH });
  const client = new Client({ name: 'uid-smoke', version: '1' });
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  const call = (name: string, args: Record<string, unknown> = {}) =>
    client.callTool({ name, arguments: { projectPath, ...args } });
  async function success(name: string, args: Record<string, unknown> = {}) {
    const result = await call(name, args);
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    const [item] = result.content;
    if (item.type !== 'text') throw new Error('Expected JSON text');
    return JSON.parse(item.text);
  }
  try {
    await Promise.all([server.server.connect(serverTransport), client.connect(clientTransport)]);
    mkdirSync(join(projectPath, 'nested'));
    writeFileSync(join(projectPath, 'project.godot'), 'config_version=5\n');
    writeFileSync(join(projectPath, 'nested', 'logic.gd'), 'extends Node\n');
    writeFileSync(join(projectPath, 'color.gdshader'), 'shader_type canvas_item;\n');
    writeFileSync(join(projectPath, 'color.gdshaderinc'), '// colors\n');
    writeFileSync(join(projectPath, 'scene.tscn'), '[gd_scene format=3]\n[node name="Main" type="Node"]\n');
    writeFileSync(join(projectPath, 'data.tres'), '[gd_resource type="Resource" format=3]\n[resource]\n');
    writeFileSync(join(projectPath, 'existing.tres'), '[gd_resource type="Resource" format=3 uid="uid://bcd"]\n[resource]\n');
    writeFileSync(join(projectPath, 'nested', 'logic.gd.uid'), 'uid://efg\n');

    expect(await success('get_uid', { filePath: 'scene.tscn' })).toMatchObject({ exists: false });
    expect(await success('get_uid', { filePath: 'existing.tres' })).toMatchObject({ uid: 'uid://bcd' });
    expect(await success('get_uid', { filePath: 'nested/logic.gd' })).toMatchObject({ uid: 'uid://efg' });
    expect(await success('update_project_uids')).toMatchObject({ sidecarsVerified: 3, scenesResaved: 1, resourcesAssigned: 1 });
    const ids: string[] = [];
    for (const filePath of ['nested/logic.gd', 'color.gdshader', 'color.gdshaderinc', 'scene.tscn', 'data.tres']) {
      const result = await success('get_uid', { filePath: 'res://' + filePath });
      expect(result).toMatchObject({ exists: true, uid: expect.stringMatching(/^uid:\/\/[a-z0-9]+$/) });
      const textPath = /\.(tscn|tres)$/.test(filePath) ? filePath : filePath + '.uid';
      expect(readFileSync(join(projectPath, textPath), 'utf8')).toContain(result.uid);
      ids.push(result.uid);
    }
    expect(new Set(ids).size).toBe(5);
    expect(await success('update_project_uids')).toMatchObject({ resourcesAssigned: 0 });
    expect((await success('get_uid', { filePath: 'scene.tscn' })).uid).toBe(ids[3]);
    expect(readFileSync(join(projectPath, 'nested/logic.gd.uid'), 'utf8').trim()).toBe(ids[0]);
    expect(ids[0]).toBe('uid://efg');

    writeFileSync(join(projectPath, 'broken.tscn'), 'invalid scene\n');
    const failed = await call('update_project_uids');
    expect(failed.isError, JSON.stringify(failed.content)).toBe(true);
    expect(JSON.stringify(failed.content)).toContain('broken.tscn');
  } finally {
    await client.close();
    await server.server.close();
    rmSync(projectPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 120_000);
