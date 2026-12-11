import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/client';
import { GodotServer } from '../src/index.js';

describe('search_project_text', () => {
  const client = new Client({ name: 'search-tests', version: '1' });
  let workspace: string;
  let project: string;
  let server: any;
  let listeners: NodeJS.SignalsListener[];
  const call = (args: Record<string, unknown>) => client.callTool({ name: 'search_project_text', arguments: { project_path: project, ...args } });

  beforeAll(async () => {
    workspace = await mkdtemp(join(tmpdir(), 'godot-project-search-'));
    project = join(workspace, 'project');
    const scripts = join(project, 'scripts');
    await mkdir(scripts, { recursive: true });
    await writeFile(join(project, 'project.godot'), 'config_version=5');
    await writeFile(join(project, 'main.tscn'), 'signal="Target[0]"');
    await writeFile(join(scripts, 'hero.GD'), 'extends Node\r\n  target[0] + target[0]\r\n Target[0]\r\n');
    await writeFile(join(scripts, 'packed.tres'), 'a'.repeat(600) + 'hiddenText' + 'b'.repeat(600));
    await writeFile(join(scripts, 'large.gd'), 'Target[0]' + ' '.repeat(2 * 1024 * 1024));
    await writeFile(join(scripts, 'sprite.png'), 'Target[0]');
    await writeFile(join(scripts, 'binary.gd'), Buffer.from('Target[0]\0binary'));
    await writeFile(join(scripts, 'invalid.gd'), Buffer.from([0xff, ...Buffer.from('Target[0]')]));
    for (const dir of ['.godot', '.git', 'obj', 'node_modules']) {
      await mkdir(join(project, dir));
      await writeFile(join(project, dir, 'generated.gd'), 'Target[0]');
    }
    const outside = join(workspace, 'outside');
    await mkdir(outside);
    await writeFile(join(outside, 'other.gd'), 'Target[0]');
    await symlink(outside, join(project, 'external'), process.platform === 'win32' ? 'junction' : 'dir');
    const before = process.listeners('SIGINT');
    server = new GodotServer();
    listeners = process.listeners('SIGINT').filter(listener => !before.includes(listener));
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.server.connect(serverTransport), client.connect(clientTransport)]);
  });

  afterAll(async () => {
    await client.close();
    await server?.server.close();
    for (const listener of listeners || []) process.removeListener('SIGINT', listener);
    if (workspace) await rm(workspace, { recursive: true, force: true });
  });

  async function search(args: Record<string, unknown>) {
    const result = await call(args);
    expect(result.isError).not.toBe(true);
    return JSON.parse((result.content as { text: string }[])[0].text);
  }

  it('finds literal case-sensitive text in UTF-8 source and skips generated, linked, binary, and oversized files', async () => {
    expect(await search({ query: 'Target[0]' })).toEqual({
      matches: [
        { path: 'main.tscn', line: 1, column: 9, text: 'signal="Target[0]"' },
        { path: 'scripts/hero.GD', line: 3, column: 2, text: ' Target[0]' },
      ],
      truncated: false,
      skippedLargeFiles: 1,
    });
  });

  it('filters by directory and extension, returning one result per matching line', async () => {
    const args = { query: 'Target[0]', subdirectory: 'res://scripts', extensions: ['.gd'], case_sensitive: false };
    const exact = await search({ ...args, max_results: 2 });
    expect(exact.truncated).toBe(false);
    expect(exact.matches.map((m: { line: number }) => m.line)).toEqual([2, 3]);
    const limited = await search({ ...args, maxResults: 1 });
    expect(limited.truncated).toBe(true);
    expect(limited.matches).toEqual([exact.matches[0]]);
  });

  it('returns matches in folder order across many files and stops at maxResults', async () => {
    const many = join(project, 'many');
    await mkdir(join(many, 'f050_dir'), { recursive: true });
    const expected: string[] = [];
    for (let i = 0; i < 120; i++) {
      const name = `f${String(i).padStart(3, '0')}.gd`;
      await writeFile(join(many, name), i % 7 ? 'needle\n' : 'hay\n');
      if (i % 7) expected.push(`many/${name}`);
      if (i === 50) expected.push('many/f050_dir/inner.gd');
    }
    await writeFile(join(many, 'f050_dir', 'inner.gd'), 'needle\n');
    const all = await search({ query: 'needle', subdirectory: 'many', maxResults: 200 });
    expect(all.matches.map((m: { path: string }) => m.path)).toEqual(expected);
    expect(all.truncated).toBe(false);
    const limited = await search({ query: 'needle', subdirectory: 'many', maxResults: 60 });
    expect(limited.matches.map((m: { path: string }) => m.path)).toEqual(expected.slice(0, 60));
    expect(limited.truncated).toBe(true);
  });

  it('keeps the match in a bounded excerpt from a long line', async () => {
    const { matches } = await search({ query: 'hiddenText' });
    expect(matches[0].column).toBe(601);
    expect(matches[0].text).toContain('hiddenText');
    expect(matches[0].text.length).toBeLessThanOrEqual(322);
  });

  it.each([
    { query: '' }, { query: 'a\nb' }, { query: 'a'.repeat(257) },
    { query: 'a', maxResults: 201 }, { query: 'a', maxResults: 0.5 },
    { query: 'a', caseSensitive: 'yes' }, { query: 'a', extensions: ['.png'] },
    { query: 'a', subdirectory: '../outside' }, { query: 'a', subdirectory: 'external' },
    { query: 'a', subdirectory: '.godot' }, { query: 'a', subdirectory: 'main.tscn' },
    { query: 'a', project_path: 'missing-godot-project-search-fixture' },
  ])('rejects invalid options or roots %j', async args => {
    expect((await call(args)).isError).toBe(true);
  });
});
