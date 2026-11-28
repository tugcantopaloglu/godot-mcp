import { afterEach, beforeEach, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GodotServer } from '../src/index.js';

let project: string;
let config: string;
let bridge: string;
let server: { injectInteractionServer(project: string): void; removeInteractionServer(project: string): void };
let addedListeners: NodeJS.SignalsListener[];

beforeEach(() => {
  project = mkdtempSync(join(tmpdir(), 'godot-autoload-'));
  config = join(project, 'project.godot');
  bridge = join(project, 'mcp_interaction_server.gd');
  const listeners = process.listeners('SIGINT');
  server = new GodotServer() as unknown as typeof server;
  addedListeners = process.listeners('SIGINT').filter(listener => !listeners.includes(listener));
});

afterEach(() => {
  for (const listener of addedListeners) process.removeListener('SIGINT', listener);
  rmSync(project, { recursive: true, force: true });
});

it.each([
  'config_version=5',
  'config_version=5\r\n\r\n[autoload]\r\n\r\nPlayer="*res://player.gd"\r\n',
  '; McpInteractionServer is temporarily injected\n[autoload]',
])('round trips a project config exactly', original => {
  writeFileSync(config, original);
  server.injectInteractionServer(project);
  expect(readFileSync(config, 'utf8')).toContain('McpInteractionServer="*res://mcp_interaction_server.gd"');
  writeFileSync(bridge + '.uid', 'uid://abcd1234\n');
  server.removeInteractionServer(project);
  expect(readFileSync(config, 'utf8')).toBe(original);
  expect(readdirSync(project)).toEqual(['project.godot']);
});

it('leaves a manually registered bridge at a custom path untouched', () => {
  const original = 'config_version=5\n[autoload] ; registered in the editor\nMcpInteractionServer = "*res://addons/bridge.gd"\n';
  writeFileSync(config, original);
  server.injectInteractionServer(project);
  server.removeInteractionServer(project);
  expect(readFileSync(config, 'utf8')).toBe(original);
  expect(existsSync(bridge)).toBe(false);
});

it('preserves autoloads and settings added by the editor while the game runs', () => {
  const original = 'config_version=5\r\n';
  writeFileSync(config, original);
  server.injectInteractionServer(project);
  const edited = 'Player="*res://player.gd"\r\n\r\n[display]\r\nwindow/stretch/mode="canvas_items"\r\n';
  writeFileSync(config, readFileSync(config, 'utf8') + edited);
  server.removeInteractionServer(project);
  expect(readFileSync(config, 'utf8')).toBe(original + '[autoload]\r\n' + edited);
  expect(existsSync(bridge)).toBe(false);
});

it('keeps a script and UID that the user changes during a run', () => {
  writeFileSync(config, 'config_version=5\n');
  server.injectInteractionServer(project);
  writeFileSync(bridge, 'extends Node\n# changed\n');
  writeFileSync(bridge + '.uid', 'uid://abcd\n');
  server.removeInteractionServer(project);
  expect(readFileSync(bridge, 'utf8')).toBe('extends Node\n# changed\n');
  expect(readFileSync(bridge + '.uid', 'utf8')).toBe('uid://abcd\n');
});
