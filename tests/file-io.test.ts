import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

describe('Godot project file tools over MCP', () => {
  const workspace = mkdtempSync(join(tmpdir(), 'godot-mcp-files-'));
  const project = join(workspace, 'project');
  const sample = '\uFEFFone\r\n\nüç\rfour';
  const client = new Client({ name: 'file-tests', version: '1.0.0' });

  beforeAll(async () => {
    mkdirSync(project);
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    writeFileSync(join(project, 'sample.txt'), sample);
    vi.stubEnv('GODOT_MCP_ALLOWED_DIRS', workspace);
    const { GodotServer } = await import('../src/index.js');
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([new GodotServer()['server'].connect(serverTransport), client.connect(clientTransport)]);
  });

  afterAll(async () => {
    await client.close();
    vi.unstubAllEnvs();
    rmSync(workspace, { recursive: true, force: true });
  });

  function call(name: string, args: Record<string, unknown>) {
    return client.callTool({ name, arguments: { projectPath: project, ...args } });
  }

  it('advertises optional integer line ranges', async () => {
    const { tools } = await client.listTools();
    const schema = tools.find(tool => tool.name === 'read_file')?.inputSchema;
    expect(schema?.properties).toMatchObject({
      startLine: { type: 'integer', minimum: 1 },
      lineCount: { type: 'integer', minimum: 1 },
    });
    expect(schema?.required).toEqual(['projectPath', 'filePath']);
  });

  it.each([
    [{}, sample],
    [{ lineCount: 1 }, '\uFEFFone\r\n'],
    [{ startLine: 2, lineCount: 2 }, '\nüç\r'],
    [{ start_line: 3, line_count: 1 }, 'üç\r'],
    [{ startLine: 3 }, 'üç\rfour'],
    [{ startLine: 4, lineCount: 10 }, 'four'],
    [{ startLine: 5 }, ''],
  ] as const)('returns the exact text for range %o', async (range, expected) => {
    const result = await call('read_file', { filePath: 'res://sample.txt', ...range });
    expect(result.content).toEqual([{ type: 'text', text: expected }]);
  });

  it.each([
    { startLine: 0 }, { startLine: 2.5 }, { startLine: null },
    { lineCount: -1 }, { lineCount: 0 }, { lineCount: '1' },
  ])('rejects invalid range %o', async range => {
    const result = await call('read_file', { filePath: 'sample.txt', ...range });
    expect(result.isError).toBe(true);
  });

  it('recognizes CRLF spanning two 64 KiB chunks as one line ending', async () => {
    const firstLine = 'x'.repeat(64 * 1024 - 1) + '\r\n';
    writeFileSync(join(project, 'boundary.txt'), firstLine + 'second\r\nthird');
    for (const [index, expected] of [firstLine, 'second\r\n', 'third'].entries()) {
      const result = await call('read_file', { filePath: 'boundary.txt', startLine: index + 1, lineCount: 1 });
      expect(result.content).toEqual([{ type: 'text', text: expected }]);
    }
  });

  it.each([
    ['', 1, ''],
    ['last\r', 1, 'last\r'],
    ['last\r', 2, ''],
  ] as const)('reads through EOF for %j from line %i', async (source, startLine, expected) => {
    writeFileSync(join(project, 'eof.txt'), source);
    const result = await call('read_file', { filePath: 'eof.txt', startLine });
    expect(result.content).toEqual([{ type: 'text', text: expected }]);
  });

  it('uses the same on-disk location for resource and relative paths throughout a file lifecycle', async () => {
    const directory = 'scripts/actors';
    const file = directory + '/player.gd';
    const moved = 'scripts/player.gd';
    const source = 'extends Node\n';
    expect((await call('create_directory', { directoryPath: 'res://' + directory })).isError).not.toBe(true);
    expect(statSync(join(project, directory)).isDirectory()).toBe(true);
    expect((await call('write_file', { filePath: 'res://' + file, content: source })).isError).not.toBe(true);
    expect((await call('read_file', { filePath: file })).content).toEqual([{ type: 'text', text: source }]);
    expect((await call('rename_file', { filePath: 'res://' + file, newPath: 'res://' + moved })).isError).not.toBe(true);
    expect(existsSync(join(project, file))).toBe(false);
    expect(readFileSync(join(project, moved), 'utf8')).toBe(source);
    expect((await call('delete_file', { filePath: 'res://' + moved })).isError).not.toBe(true);
    expect(existsSync(join(project, moved))).toBe(false);
  });

  it('keeps resource paths inside the project for source and destination arguments', async () => {
    const outside = join(workspace, 'outside.txt');
    writeFileSync(outside, 'original');
    const outsidePath = 'res://../outside.txt';
    for (const [name, args] of [
      ['read_file', { filePath: outsidePath }],
      ['write_file', { filePath: outsidePath, content: 'replacement' }],
      ['delete_file', { filePath: outsidePath }],
      ['create_directory', { directoryPath: 'res://../new-dir' }],
      ['rename_file', { filePath: 'sample.txt', newPath: outsidePath }],
      ['rename_file', { filePath: outsidePath, newPath: 'res://moved.txt' }],
    ] as const) {
      expect((await call(name, args)).isError).toBe(true);
    }
    expect(readFileSync(outside, 'utf8')).toBe('original');
    expect(readFileSync(join(project, 'sample.txt'), 'utf8')).toBe(sample);
    expect(existsSync(join(workspace, 'new-dir'))).toBe(false);
    expect(existsSync(join(project, 'moved.txt'))).toBe(false);
  });

  it('reports an unresolved directory link during path validation', async () => {
    const target = join(project, 'temporary-directory');
    const link = join(project, 'directory-link');
    mkdirSync(target);
    symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
    try {
      rmdirSync(target);
      const result = await call('read_file', { filePath: 'res://directory-link/sample.txt' });
      expect(result.isError).toBe(true);
      expect(result.content).toEqual([{ type: 'text', text: expect.stringContaining('Unable to validate paths') }]);
    } finally {
      unlinkSync(link);
    }
  });

  it('validates the project.godot location before reading project settings', async () => {
    const linkedProject = join(workspace, 'linked-marker-project');
    const marker = join(linkedProject, 'project.godot');
    mkdirSync(linkedProject);
    symlinkSync(project, marker, process.platform === 'win32' ? 'junction' : 'dir');
    try {
      const result = await call('read_project_settings', { projectPath: linkedProject });
      expect(result.isError).toBe(true);
      expect(result.content).toEqual([{ type: 'text', text: expect.stringContaining('project.godot is outside the project') }]);
    } finally {
      unlinkSync(marker);
    }
  });
});
