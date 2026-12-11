import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/client';
import { GodotServer } from '../src/index.js';
import {
  codePointToIndex, GdscriptLspPool, GdscriptLspSession, indexToCodePoint, locateSymbol, queryGdscript, renameGdscriptSymbol, splitLines,
} from '../src/gdscript-lsp.js';

const root = mkdtempSync(join(tmpdir(), 'godot-mcp-lsp-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const PLAYER = `class_name Player
extends Node

signal died

var health := 10

func take_damage(amount: int) -> void:
	health -= amount
	if health <= 0:
		died.emit()
`;

// CRLF on purpose: a rename must keep the file's line endings.
const MAIN = [
  'extends Node',
  '',
  'func _ready() -> void:',
  '\tvar player := Player.new()',
  '\tplayer.take_damage(3)',
  '\tvar face := "\u{1F600}"; player.take_damage(5)',
  '\t# take_damage in a comment is not code',
  '\tvar other = get_node("Other")',
  '\tother.take_damage(1)',
  '\tif player.has_method("take_damage"):',
  '\t\tpass',
  '',
].join('\r\n');

const SCENE = `[gd_scene load_steps=2 format=3]

[ext_resource type="Script" path="res://main.gd" id="1"]

[node name="Main" type="Node"]
script = ExtResource("1")

[connection signal="ready" from="." to="." method="take_damage"]
`;

function project(): string {
  const dir = mkdtempSync(join(root, 'project-'));
  writeFileSync(join(dir, 'project.godot'), 'config_version=5\n\n[application]\n\nconfig/name="Lsp"\n');
  writeFileSync(join(dir, 'player.gd'), PLAYER);
  writeFileSync(join(dir, 'main.gd'), MAIN);
  writeFileSync(join(dir, 'main.tscn'), SCENE);
  return dir;
}

describe('text positions', () => {
  it('splits lines without their endings and without a BOM', () => {
    expect(splitLines('﻿a\r\nbc\n')).toEqual([{ start: 1, text: 'a' }, { start: 4, text: 'bc' }, { start: 7, text: '' }]);
  });

  it('converts code point columns, which Godot uses, to string indexes and back', () => {
    const line = 'x := "\u{1F600}"; y';
    expect(codePointToIndex(line, 9)).toBe(10);
    expect(indexToCodePoint(line, 10)).toBe(9);
    expect(codePointToIndex(line, 99)).toBe(line.length);
  });

  it('finds a symbol inside its name, skipping comments, and prefers its declaration', () => {
    expect(locateSymbol(MAIN, { line: 5, symbol: 'take_damage' })).toEqual({ line: 4, character: 9 });
    // After the emoji, code points and UTF-16 differ by one.
    expect(locateSymbol(MAIN, { line: 6, symbol: 'take_damage' })).toEqual({ line: 5, character: 26 });
    expect(() => locateSymbol(MAIN, { line: 7, symbol: 'take_damage' })).toThrow(/is not on line 7/);
    expect(locateSymbol(PLAYER, { symbol: 'take_damage' })).toEqual({ line: 7, character: 6 });
    expect(locateSymbol(PLAYER, { symbol: 'health' })).toEqual({ line: 5, character: 5 });
    expect(locateSymbol(MAIN, { line: 5, column: 9 })).toEqual({ line: 4, character: 8 });
  });

  it.each([
    [{ symbol: 'missing' }, /does not appear/],
    [{ line: 99, symbol: 'x' }, /line must be from 1 to/],
    [{ column: 3 }, /column needs a line/],
    [{}, /Pass symbol, or line and column/],
  ])('rejects target %j', (target, message) => {
    expect(() => locateSymbol(PLAYER, target)).toThrow(message);
  });
});

describe('language server message framing', () => {
  const frame = (id: number, result: unknown) => {
    const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, result }));
    return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]);
  };

  it('reads messages split anywhere, including inside headers and characters, and several per chunk', async () => {
    const session: any = new (GdscriptLspSession as any)(root);
    try {
      const answers = [session.request('a', {}), session.request('b', {}), session.request('c', {}), session.request('d', {})];
      const large = 'x\u{1F600}'.repeat(100_000);
      const split = Buffer.concat([frame(1, large), frame(2, 'small')]);
      for (let at = 0; at < split.length; at += 999) session.receive(split.subarray(at, at + 999));
      session.receive(Buffer.concat([frame(3, [1, 2]), frame(4, { done: true })]));
      expect(await Promise.all(answers)).toEqual([large, 'small', [1, 2], { done: true }]);
    } finally {
      await session.close();
    }
  });
});

describe('an editor that exits while starting', () => {
  it('reports how it ended and what it printed', async () => {
    // Node stands in for the editor: it refuses --headless with a message and exit code 9.
    const failure = GdscriptLspSession.start(process.execPath, project());
    await expect(failure).rejects.toThrow(/exited \(exit code 9\) before its language server started\.\n.*bad option: --headless/);
  }, 30_000);
});

describe('argument checks before Godot starts', () => {
  const pool = new GdscriptLspPool();
  const dir = project();

  it.each([
    [{ action: 'complete', scriptPath: 'player.gd', symbol: 'x' }, /action must be one of/],
    [{ action: 'hover', scriptPath: 'main.tscn', symbol: 'x' }, /scriptPath must be a .gd file/],
    [{ action: 'hover', scriptPath: '../player.gd', symbol: 'x' }, /outside the project directory/],
    [{ action: 'hover', scriptPath: 'missing.gd', symbol: 'x' }, /Script not found/],
    [{ action: 'hover', scriptPath: 'player.gd', symbol: 'not an identifier' }, /symbol must be an identifier/],
    [{ action: 'hover', scriptPath: 'player.gd', line: 0 }, /line must be a positive integer/],
    [{ action: 'references', scriptPath: 'player.gd', symbol: 'health', maxResults: 501 }, /maxResults must be/],
  ])('query %j', async (args, message) => {
    await expect(queryGdscript(pool, 'no-godot', { projectPath: dir, ...args } as any)).rejects.toThrow(message);
  });

  it.each([
    [{ newName: 'two words' }, /newName must be an identifier/],
    [{ newName: 'func' }, /func is a GDScript keyword/],
    [{ newName: 'hurt', apply: 'yes' }, /apply must be true or false/],
  ])('rename %j', async (args, message) => {
    await expect(renameGdscriptSymbol(pool, 'no-godot', { projectPath: dir, scriptPath: 'player.gd', symbol: 'take_damage', ...args } as any))
      .rejects.toThrow(message);
  });

  it('starts no editor for a rejected call', () => {
    expect(pool.size).toBe(0);
  });
});

describe.skipIf(!process.env.GODOT_SMOKE_PATH)('GDScript language server tools over MCP', () => {
  const client = new Client({ name: 'lsp-test', version: '1.0.0' });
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
    await server.lspSessions.closeAll();
    await client.close();
    await server.server.close();
    for (const listener of added) process.removeListener('SIGINT', listener);
  });

  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 180_000 }) as { content: { text: string }[]; isError?: boolean };
    if (result.isError) throw new Error(result.content[0].text);
    return JSON.parse(result.content[0].text);
  };

  it('answers symbols, definition, hover and references from one editor', async () => {
    const dir = project();
    const outline = await call('gdscript_lsp', { projectPath: dir, scriptPath: 'player.gd', action: 'symbols' });
    expect(outline.symbols).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'take_damage', kind: 'method', detail: 'func take_damage(amount: int) -> void', line: 8, container: 'Player' }),
      expect.objectContaining({ name: 'died', kind: 'signal', line: 4 }),
      expect.objectContaining({ name: 'health', kind: 'variable', line: 6 }),
    ]));

    const definition = await call('gdscript_lsp', { projectPath: dir, scriptPath: 'main.gd', action: 'definition', line: 5, symbol: 'take_damage' });
    expect(definition.locations).toEqual([expect.objectContaining({ file: 'res://player.gd', line: 8, column: 6, text: 'func take_damage(amount: int) -> void:' })]);

    const hover = await call('gdscript_lsp', { projectPath: dir, scriptPath: 'main.gd', action: 'hover', line: 6, symbol: 'take_damage' });
    expect(hover.contents).toContain('func take_damage(amount: int) -> void');
    expect(hover.contents).toContain('(res://player.gd)');
    expect(hover.contents).not.toContain('file:');

    const references = await call('gdscript_lsp', { projectPath: dir, scriptPath: 'player.gd', action: 'references', symbol: 'take_damage' });
    expect(references.locations.map((entry: any) => `${entry.file}:${entry.line}:${entry.column}`)).toEqual(expect.arrayContaining([
      'res://player.gd:8:6', 'res://main.gd:5:9', 'res://main.gd:6:26',
    ]));
    expect(server.lspSessions.size).toBe(1);
  }, 300_000);

  it('sees edits made after the editor started, and restarts it for a new class_name', async () => {
    const dir = project();
    const count = async () => (await call('gdscript_lsp', { projectPath: dir, scriptPath: 'player.gd', action: 'references', symbol: 'take_damage' })).count;
    const before = await count();
    appendFileSync(join(dir, 'main.gd'), '\tplayer.take_damage(9)\r\n');
    expect(await count()).toBe(before + 1);

    writeFileSync(join(dir, 'enemy.gd'), 'class_name Enemy\nextends Node\n\nfunc attack() -> void:\n\tpass\n');
    writeFileSync(join(dir, 'arena.gd'), 'extends Node\n\nfunc _ready() -> void:\n\tEnemy.new().attack()\n');
    const definition = await call('gdscript_lsp', { projectPath: dir, scriptPath: 'arena.gd', action: 'definition', line: 4, symbol: 'attack' });
    expect(definition.locations).toEqual([expect.objectContaining({ file: 'res://enemy.gd', line: 4 })]);
  }, 300_000);

  it('previews a rename, lists the mentions it cannot resolve, then applies it', async () => {
    const dir = project();
    const args = { projectPath: dir, scriptPath: 'player.gd', symbol: 'take_damage', newName: 'apply_damage' };
    const preview = await call('gdscript_rename', args);
    expect(preview).toMatchObject({ oldName: 'take_damage', newName: 'apply_damage', applied: false, fileCount: 2, editCount: 3 });
    expect(preview.files).toEqual(expect.arrayContaining([
      { file: 'res://player.gd', edits: [{ line: 8, before: 'func take_damage(amount: int) -> void:', after: 'func apply_damage(amount: int) -> void:' }] },
      { file: 'res://main.gd', edits: [
        { line: 5, before: 'player.take_damage(3)', after: 'player.apply_damage(3)' },
        { line: 6, before: 'var face := "\u{1F600}"; player.take_damage(5)', after: 'var face := "\u{1F600}"; player.apply_damage(5)' },
      ] },
    ]));
    expect(preview.unresolvedMentions.map((entry: any) => `${entry.file}:${entry.line}`)).toEqual(expect.arrayContaining([
      'res://main.gd:7', 'res://main.gd:9', 'res://main.gd:10', 'res://main.tscn:8',
    ]));
    expect(preview.note).toMatch(/Review them by hand/);
    expect(readFileSync(join(dir, 'player.gd'), 'utf8')).toBe(PLAYER);

    const applied = await call('gdscript_rename', { ...args, apply: true });
    expect(applied).toMatchObject({ applied: true, editCount: 3 });
    expect(readFileSync(join(dir, 'player.gd'), 'utf8')).toBe(PLAYER.replace('func take_damage', 'func apply_damage'));
    const main = readFileSync(join(dir, 'main.gd'), 'utf8');
    expect(main).toBe(MAIN.replace('player.take_damage(3)', 'player.apply_damage(3)').replace('player.take_damage(5)', 'player.apply_damage(5)'));
    expect(main.split('\r\n')).toHaveLength(MAIN.split('\r\n').length);

    // The editor saw the written files: the new name now resolves.
    const references = await call('gdscript_lsp', { projectPath: dir, scriptPath: 'player.gd', action: 'references', symbol: 'apply_damage' });
    expect(references.count).toBe(3);
  }, 300_000);

  it('refuses to rename what is not a symbol', async () => {
    const dir = project();
    await expect(call('gdscript_rename', { projectPath: dir, scriptPath: 'player.gd', line: 2, symbol: 'extends', newName: 'x' }))
      .rejects.toThrow(/gdscript_rename failed/);
  }, 300_000);
});

describe.skipIf(!process.env.GODOT_SMOKE_PATH)('language server editor lifetime', () => {
  // The server starts the engine itself, not Godot's Windows console wrapper.
  const smoke = process.env.GODOT_SMOKE_PATH ?? '';
  const engine = existsSync(smoke.replace(/_console\.exe$/i, '.exe')) ? smoke.replace(/_console\.exe$/i, '.exe') : smoke;
  const exited = (session: any) => session.child.exitCode !== null || session.child.signalCode !== null;

  it('closes every editor before closeAll returns, so the project can be deleted', async () => {
    const dir = project();
    const pool = new GdscriptLspPool();
    const session = await pool.use(engine, dir, async open => open);
    await pool.closeAll();
    expect(exited(session)).toBe(true);
    expect(() => rmSync(dir, { recursive: true })).not.toThrow();
  }, 300_000);

  it('stops the old editor before starting one for a new class_name', async () => {
    const dir = project();
    const pool = new GdscriptLspPool();
    try {
      const first = await pool.use(engine, dir, async open => open);
      writeFileSync(join(dir, 'enemy.gd'), 'class_name Enemy\nextends Node\n');
      let firstExitedBeforeSecond: boolean | undefined;
      const start = GdscriptLspSession.start.bind(GdscriptLspSession);
      const spy = vi.spyOn(GdscriptLspSession, 'start').mockImplementation((...args) => {
        firstExitedBeforeSecond ??= exited(first);
        return start(...args);
      });
      try {
        const second = await pool.use(engine, dir, async open => open);
        expect(second).not.toBe(first);
      } finally {
        spy.mockRestore();
      }
      expect(firstExitedBeforeSecond).toBe(true);
    } finally {
      await pool.closeAll();
    }
  }, 300_000);
});
