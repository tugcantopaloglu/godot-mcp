import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { GodotServer } from '../src/index.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const readJson = (directory: string, name: string) => JSON.parse(readFileSync(join(directory, name), 'utf8'));

describe('release metadata', () => {
  it('keeps package.json, package-lock.json and server.json on one version', () => {
    const { version } = readJson(root, 'package.json');
    const lock = readJson(root, 'package-lock.json');
    const server = readJson(root, 'server.json');
    expect(lock.version).toBe(version);
    expect(lock.packages[''].version).toBe(version);
    expect(server.version).toBe(version);
    expect(server.packages.map((entry: { version: string }) => entry.version)).toEqual([version]);
  });

  it('copies a bumped package version into server.json', () => {
    const copy = mkdtempSync(join(tmpdir(), 'godot-mcp-version-'));
    try {
      for (const name of ['package.json', 'server.json']) cpSync(join(root, name), join(copy, name));
      cpSync(join(root, 'scripts', 'sync-version.js'), join(copy, 'scripts', 'sync-version.js'));
      writeFileSync(join(copy, 'package.json'), JSON.stringify({ ...readJson(copy, 'package.json'), version: '9.8.7' }));
      execFileSync(process.execPath, [join(copy, 'scripts', 'sync-version.js')]);
      const server = readJson(copy, 'server.json');
      expect(server.version).toBe('9.8.7');
      expect(server.packages.map((entry: { version: string }) => entry.version)).toEqual(['9.8.7']);
      expect({ ...server, version: '', packages: [] }).toEqual({ ...readJson(root, 'server.json'), version: '', packages: [] });
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  });
});

describe('advertised tool count', () => {
  const client = new Client({ name: 'release-metadata-test', version: '1.0.0' });
  let server: any;
  let addedListeners: NodeJS.SignalsListener[];
  let toolCount: number;

  beforeAll(async () => {
    const listeners = process.listeners('SIGINT');
    server = new GodotServer();
    addedListeners = process.listeners('SIGINT').filter(listener => !listeners.includes(listener));
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.server.connect(serverTransport), client.connect(clientTransport)]);
    toolCount = (await client.listTools()).tools.length;
  });

  afterAll(async () => {
    await client.close();
    await server.server.close();
    for (const listener of addedListeners) process.removeListener('SIGINT', listener);
  });

  it.each(['package.json', 'server.json'])('matches the description in %s', name => {
    expect(readJson(root, name).description).toContain(`${toolCount} tools`);
  });

  it('matches every tool count stated in the README', () => {
    const readme = readFileSync(join(root, 'README.md'), 'utf8');
    const stated = [...readme.matchAll(/\*\*(\d+) tools\*\*|^## All (\d+) Tools/gm)].map(match => Number(match[1] ?? match[2]));
    expect(stated.length).toBeGreaterThanOrEqual(3);
    expect(new Set(stated)).toEqual(new Set([toolCount]));
  });
});
