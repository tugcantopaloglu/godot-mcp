import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { GodotServer } from '../src/index.js';

// Answers `godot --version` without an engine and counts how often it was asked.
const engine = vi.hoisted(() => ({ version: '4.8.stable.official.first', calls: 0 }));
vi.mock('child_process', async importOriginal => {
  const original = await importOriginal<typeof import('child_process')>();
  const execFile = vi.fn(original.execFile) as unknown as typeof original.execFile & Record<symbol, unknown>;
  const realAsync = (original.execFile as unknown as Record<symbol, (...args: unknown[]) => Promise<unknown>>)[promisify.custom];
  execFile[promisify.custom] = (file: string, args: string[], options?: unknown) => {
    if (args?.[0] !== '--version') return realAsync(file, args, options);
    engine.calls++;
    return Promise.resolve({ stdout: engine.version + '\n', stderr: '' });
  };
  return { ...original, execFile };
});

const root = mkdtempSync(join(tmpdir(), 'godot-mcp-version-'));
const executable = join(root, process.platform === 'win32' ? 'godot.exe' : 'godot');
const project = join(root, 'game');
const client = new Client({ name: 'version-test', version: '1' });
let server: any;
let added: NodeJS.SignalsListener[] = [];

beforeAll(async () => {
  writeFileSync(executable, 'first build');
  mkdirSync(project);
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
  const listeners = process.listeners('SIGINT');
  server = new GodotServer({ godotPath: executable });
  added = process.listeners('SIGINT').filter(listener => !listeners.includes(listener));
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.server.connect(serverTransport), client.connect(clientTransport)]);
});

afterAll(async () => {
  await client.close();
  await server?.server.close();
  for (const listener of added) process.removeListener('SIGINT', listener);
  rmSync(root, { recursive: true, force: true });
});

const text = async (name: string, args: Record<string, unknown> = {}) => {
  const result = await client.callTool({ name, arguments: args }) as { content: { text: string }[]; isError?: boolean };
  expect(result.isError, result.content[0].text).not.toBe(true);
  return result.content[0].text;
};

it('asks Godot for its version once while the executable is unchanged', async () => {
  engine.calls = 0;
  for (let i = 0; i < 3; i++) expect(await text('get_godot_version')).toBe('4.8.stable.official.first');
  expect(JSON.parse(await text('get_project_info', { projectPath: project })).godotVersion).toBe('4.8.stable.official.first');
  expect(engine.calls).toBe(1);

  // A replaced executable is asked again.
  engine.version = '4.9.stable.official.second';
  writeFileSync(executable, 'second, longer build');
  expect(await text('get_godot_version')).toBe('4.9.stable.official.second');
  expect(engine.calls).toBe(2);
});
