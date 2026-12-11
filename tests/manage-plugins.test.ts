import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { GodotServer } from '../src/index.js';
import { addonName, addonPluginCfg, removeLegacyPluginSetting } from '../src/editor-bridge.js';

const root = mkdtempSync(join(tmpdir(), 'godot-mcp-plugins-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function project(config = 'config_version=5\n\n[application]\n\nconfig/name="Plugins"\n'): string {
  const dir = mkdtempSync(join(root, 'project-'));
  writeFileSync(join(dir, 'project.godot'), config);
  for (const name of ['gut', 'dialogue_manager']) {
    mkdirSync(join(dir, 'addons', name), { recursive: true });
    writeFileSync(join(dir, 'addons', name, 'plugin.cfg'), `[plugin]\n\nname="${name}"\nscript="plugin.gd"\n`);
  }
  // An asset folder with no plugin.cfg is not a plugin.
  mkdirSync(join(dir, 'addons', 'fonts'), { recursive: true });
  return dir;
}

describe('addon plugin paths', () => {
  it('maps folder names to plugin.cfg paths and back', () => {
    expect(addonPluginCfg('gut')).toBe('res://addons/gut/plugin.cfg');
    expect(addonName('res://addons/gut/plugin.cfg')).toBe('gut');
    expect(addonName('res://tools/editor/plugin.cfg')).toBe('res://tools/editor/plugin.cfg');
  });

  it('refuses names that are not a single folder', () => {
    for (const name of ['', '..', '../outside', 'a/b', 'a\\b', 'res://addons/gut/plugin.cfg', '.hidden']) {
      expect(() => addonPluginCfg(name), name).toThrow(/folder name under addons/);
    }
  });

  it('removes the line older versions wrote, and nothing else', () => {
    const config = '[editor_plugins]\n\ngut/enabled=true\nenabled=PackedStringArray("res://addons/x/plugin.cfg")\n\n[gui]\n\ngut/enabled=true\n';
    expect(removeLegacyPluginSetting(config, 'gut'))
      .toBe('[editor_plugins]\n\nenabled=PackedStringArray("res://addons/x/plugin.cfg")\n\n[gui]\n\ngut/enabled=true\n');
    expect(removeLegacyPluginSetting(config, 'other')).toBe(config);
  });
});

describe('manage_plugins over MCP', () => {
  const client = new Client({ name: 'plugins-test', version: '1.0.0' });
  let server: any;
  let added: NodeJS.SignalsListener[];

  beforeAll(async () => {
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
  });

  const call = (args: Record<string, unknown>) =>
    client.callTool({ name: 'manage_plugins', arguments: args }) as Promise<{ content: { text: string }[]; isError?: boolean }>;
  const list = async (projectPath: string) => JSON.parse((await call({ projectPath, action: 'list' })).content[0].text);

  it('writes the PackedStringArray Godot 4 reads', async () => {
    const dir = project();
    expect(await list(dir)).toEqual({ enabled: [], available: ['dialogue_manager', 'gut'] });

    const enabled = await call({ projectPath: dir, action: 'enable', pluginName: 'gut' });
    expect(enabled.isError).toBeFalsy();
    expect(enabled.content[0].text).toContain('res://addons/gut/plugin.cfg');
    await call({ projectPath: dir, action: 'enable', pluginName: 'dialogue_manager' });
    await call({ projectPath: dir, action: 'enable', pluginName: 'gut' });

    const config = readFileSync(join(dir, 'project.godot'), 'utf8');
    expect(config).toContain('[editor_plugins]\n\nenabled=PackedStringArray("res://addons/gut/plugin.cfg", "res://addons/dialogue_manager/plugin.cfg")\n');
    expect(config).not.toMatch(/\/enabled=/);
    expect((await list(dir)).enabled).toEqual(['gut', 'dialogue_manager']);

    await call({ projectPath: dir, action: 'disable', pluginName: 'gut' });
    expect((await list(dir)).enabled).toEqual(['dialogue_manager']);
    await call({ projectPath: dir, action: 'disable', pluginName: 'dialogue_manager' });
    expect(readFileSync(join(dir, 'project.godot'), 'utf8')).not.toContain('enabled=');
  });

  it('replaces the lines older versions wrote', async () => {
    const dir = project('config_version=5\n\n[editor_plugins]\n\ngut/enabled=true\n');
    await call({ projectPath: dir, action: 'enable', pluginName: 'gut' });
    expect(readFileSync(join(dir, 'project.godot'), 'utf8'))
      .toBe('config_version=5\n\n[editor_plugins]\n\nenabled=PackedStringArray("res://addons/gut/plugin.cfg")\n');
  });

  it('lists plugins enabled by path outside addons/ by their path', async () => {
    const dir = project('[editor_plugins]\n\nenabled=PackedStringArray("res://addons/gut/plugin.cfg", "res://tools/plugin.cfg")\n');
    expect((await list(dir)).enabled).toEqual(['gut', 'res://tools/plugin.cfg']);
  });

  it('refuses a missing addon or a path as the name, and leaves project.godot alone', async () => {
    const dir = project();
    const before = readFileSync(join(dir, 'project.godot'), 'utf8');
    const missing = await call({ projectPath: dir, action: 'enable', pluginName: 'fonts' });
    expect(missing.isError).toBe(true);
    expect(missing.content[0].text).toMatch(/No plugin\.cfg in addons\/fonts/);
    const escaped = await call({ projectPath: dir, action: 'enable', pluginName: '../gut' });
    expect(escaped.isError).toBe(true);
    expect(escaped.content[0].text).toMatch(/folder name under addons/);
    expect((await call({ projectPath: dir, action: 'enable' })).isError).toBe(true);
    expect(readFileSync(join(dir, 'project.godot'), 'utf8')).toBe(before);
  });

  it('disables a plugin whose folder is already gone', async () => {
    const dir = project('[editor_plugins]\n\nenabled=PackedStringArray("res://addons/removed/plugin.cfg")\n');
    const result = await call({ projectPath: dir, action: 'disable', pluginName: 'removed' });
    expect(result.isError).toBeFalsy();
    expect(readFileSync(join(dir, 'project.godot'), 'utf8')).toBe('[editor_plugins]\n\n');
  });
});
