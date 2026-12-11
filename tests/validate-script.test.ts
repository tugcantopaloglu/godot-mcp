import { describe, it, expect } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { GodotServer } from '../src/index.js';
import { parseGodotScriptDiagnostics, collectGdPaths } from '../src/utils.js';

it.skipIf(!process.env.GODOT_SMOKE_PATH)('checks autoload types without starting autoloads and reports only target compilation errors', async () => {
  const projectPath = mkdtempSync(join(tmpdir(), 'godot-validate-'));
  const config = 'config_version=5\n\n[autoload]\nFirst="*res://service.gd"\nSecond="*res://service.gd"\n';
  const listeners = process.listeners('SIGINT');
  const instance: any = new GodotServer({ godotPath: process.env.GODOT_SMOKE_PATH });
  const added = process.listeners('SIGINT').filter(listener => !listeners.includes(listener));
  const client = new Client({ name: 'validator-test', version: '1.0.0' });
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  try {
    writeFileSync(join(projectPath, 'project.godot'), config);
    writeFileSync(join(projectPath, 'service.gd'), [
      'extends Node', 'var value: int = 1', 'func _init() -> void:',
      '\tvar marker := FileAccess.open("res://autoload-ran", FileAccess.WRITE)', '\tmarker.store_string("started")',
    ].join('\n'));
    writeFileSync(join(projectPath, 'good (script).gd'), [
      'extends Node', 'func total() -> int:', '\treturn First.value + Second.value',
      'static func _static_init() -> void:', '\tvar lookup := {}', '\tprint(lookup["missing"])',
    ].join('\n'));
    writeFileSync(join(projectPath, 'wrong.gd'),
      'extends Node\nfunc wrong() -> String:\n\tvar value: String = Second.value\n\treturn value\n');
    writeFileSync(join(projectPath, 'depends.gd'), 'extends Node\nconst Wrong := preload("res://wrong.gd")\n');
    writeFileSync(join(projectPath, 'model.gd'), 'class_name ExampleModel\nextends RefCounted\n');
    writeFileSync(join(projectPath, 'uses_model.gd'), 'extends Node\nvar model := ExampleModel.new()\n');
    await Promise.all([instance.server.connect(serverTransport), client.connect(clientTransport)]);
    async function call(name: string, args: Record<string, unknown>) {
      const result = await client.callTool({ name, arguments: { projectPath, ...args } });
      expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
      return JSON.parse((result.content as { text: string }[])[0].text);
    }
    const good = await call('validate_script', { scriptPath: 'res://good (script).gd' });
    expect(good).toMatchObject({ valid: true, errors: [] });
    const version = await client.callTool({ name: 'get_godot_version', arguments: {} });
    expect(version.isError).not.toBe(true);
    const [major, minor] = (version.content as { text: string }[])[0].text.split('.').map(Number);
    if (major > 4 || (major === 4 && minor >= 5)) {
      writeFileSync(join(projectPath, 'abstract.gd'), '@abstract\nextends Node\n@abstract func execute() -> void\n');
      const abstract = await call('validate_script', { scriptPath: 'abstract.gd' });
      expect(abstract).toMatchObject({ valid: true, errors: [] });
      // A broken abstract script must still fail: Godot 4.8 clears is_abstract() when compilation fails.
      writeFileSync(join(projectPath, 'broken_abstract.gd'),
        '@abstract\nextends Node\n@abstract func execute() -> void\nfunc broken() -> int:\n\tvar s: String = 5\n\treturn s\n');
      const brokenAbstract = await call('validate_script', { scriptPath: 'broken_abstract.gd' });
      expect(brokenAbstract.valid).toBe(false);
      expect(brokenAbstract.errors).toContainEqual(expect.objectContaining({ file: 'res://broken_abstract.gd', line: 5 }));
    }
    const batch = await call('validate_scripts', { scriptPaths: ['wrong.gd', 'res://depends.gd'] });
    expect(batch).toMatchObject({ fileCount: 2, filesWithErrors: 2, allValid: false });
    for (const item of batch.results) {
      expect(item.errors).toContainEqual(expect.objectContaining({ file: 'res://wrong.gd', line: 3 }));
    }
    const paths = Array.from({ length: 65 }, (_, index) => 'sample-' + index + '.gd');
    for (const path of paths) writeFileSync(join(projectPath, path), 'extends Node\n');
    writeFileSync(join(projectPath, paths[64]), 'extends Node\nfunc broken(\n');
    const all = await call('get_project_diagnostics', { scope: 'all', importProject: false, limit: 50 });
    expect(all.scripts.fileCount).toBeGreaterThan(65);
    expect(all.scripts).toMatchObject({ status: 'errors', checkedCount: all.scripts.fileCount, uncheckedCount: 0 });
    expect(all.scripts.diagnostics).toContainEqual(expect.objectContaining({ file: 'res://' + paths[64] }));
    const explicit = await call('validate_scripts', { scriptPaths: [...paths, 'missing.gd'] });
    expect(explicit).toMatchObject({ checkedCount: 65, uncheckedCount: 1, fileCount: 66, filesWithErrors: 1, allValid: false });
    const uncached = await call('validate_script', { scriptPath: 'uses_model.gd' });
    expect(uncached.hint).toContain('import_project_assets');
    expect(existsSync(join(projectPath, 'autoload-ran'))).toBe(false);
    expect(readFileSync(join(projectPath, 'project.godot'), 'utf8')).toBe(config);
  } finally {
    await client.close();
    await instance.server.close();
    for (const listener of added) process.removeListener('SIGINT', listener);
    rmSync(projectPath, { recursive: true, force: true });
  }
}, 120000);

describe('parseGodotScriptDiagnostics', () => {
  it('returns no diagnostics for empty/clean output', () => {
    expect(parseGodotScriptDiagnostics('')).toEqual([]);
    expect(parseGodotScriptDiagnostics('Godot Engine v4.7.stable\n')).toEqual([]);
  });

  it('parses a parse error with file and line (real 4.x format)', () => {
    const out = [
      'SCRIPT ERROR: Parse Error: Expected ":" after "if" condition.',
      '   at: GDScript::reload (res://broken.gd:6)',
      'ERROR: Failed to load script "res://broken.gd" with error "Parse error".',
    ].join('\n');
    const d = parseGodotScriptDiagnostics(out);
    expect(d).toHaveLength(1);
    expect(d[0]).toEqual({ message: 'Expected ":" after "if" condition.', file: 'res://broken.gd', line: 6 });
  });

  it('strips the "Parse Error:" prefix from the message', () => {
    const out = 'SCRIPT ERROR: Parse Error: Cannot assign a value of type "String" as "int".\n   at: GDScript::reload (res://typeerr.gd:3)';
    const d = parseGodotScriptDiagnostics(out);
    expect(d[0].message).toBe('Cannot assign a value of type "String" as "int".');
    expect(d[0].line).toBe(3);
  });

  it('parses multiple independent errors', () => {
    const out = [
      'SCRIPT ERROR: Parse Error: First problem.',
      '   at: GDScript::reload (res://a.gd:3)',
      'SCRIPT ERROR: Parse Error: Second problem.',
      '   at: GDScript::reload (res://a.gd:5)',
    ].join('\n');
    const d = parseGodotScriptDiagnostics(out);
    expect(d).toHaveLength(2);
    expect(d.map(e => e.line)).toEqual([3, 5]);
  });

  it('keeps a diagnostic even when no location line follows', () => {
    const d = parseGodotScriptDiagnostics('SCRIPT ERROR: Parse Error: Something went wrong.');
    expect(d).toHaveLength(1);
    expect(d[0].message).toBe('Something went wrong.');
    expect(d[0].line).toBeUndefined();
  });

  it('ignores non-SCRIPT ERROR noise', () => {
    const out = 'WARNING: something\nERROR: Failed to load script "res://x.gd".\n';
    expect(parseGodotScriptDiagnostics(out)).toEqual([]);
  });

  it('handles a res:// path containing parentheses', () => {
    const out = 'SCRIPT ERROR: Parse Error: Bad.\n   at: GDScript::reload (res://player (old).gd:6)';
    const d = parseGodotScriptDiagnostics(out);
    expect(d[0].file).toBe('res://player (old).gd');
    expect(d[0].line).toBe(6);
  });

  it('prefers the at: location over a location inside the message', () => {
    const out = 'SCRIPT ERROR: Parse Error: see (res://other.gd:99) for context.\n   at: GDScript::reload (res://real.gd:4)';
    const d = parseGodotScriptDiagnostics(out);
    expect(d[0].file).toBe('res://real.gd');
    expect(d[0].line).toBe(4);
  });
});

describe('collectGdPaths', () => {
  it('collects .gd paths across multiple git outputs and dedupes', () => {
    const unstaged = 'scripts/a.gd\nscripts/readme.md\n';
    const staged = 'scripts/b.gd\n';
    const untracked = 'scripts/c.gd\nscripts/a.gd\n';
    expect(collectGdPaths([unstaged, staged, untracked]))
      .toEqual(['scripts/a.gd', 'scripts/b.gd', 'scripts/c.gd']);
  });

  it('excludes non-.gd files', () => {
    expect(collectGdPaths(['a.tscn\nb.cs\nc.md\n'])).toEqual([]);
  });

  it('normalizes backslashes and trims blank lines', () => {
    expect(collectGdPaths(['scripts\\player.gd\n\n  ui/menu.gd  \n'])).toEqual(['scripts/player.gd', 'ui/menu.gd']);
  });

  it('returns empty for empty output', () => {
    expect(collectGdPaths(['', '\n'])).toEqual([]);
  });
});
