import { ChildProcess, execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { lookupGodotApi } from '../src/godot-api.js';

vi.mock('node:child_process', async importOriginal => {
  const original = await importOriginal<typeof import('node:child_process')>();
  return { ...original, execFile: vi.fn(original.execFile) };
});

const fixture = {
  header: { version_major: 4, version_full_name: 'Godot Engine v4.7.1.stable.fixture' },
  classes: [
    {
      name: 'Object', api_type: 'core', is_instantiable: true,
      methods: [{ name: 'connect', return_value: { type: 'enum::Error' }, is_vararg: true }],
    },
    {
      name: 'Node', inherits: 'Object', api_type: 'core', is_instantiable: true,
      brief_description: 'Base class for scene objects.',
      description: 'A node can have children.',
      methods: [{
        name: 'add_child',
        arguments: [
          { name: 'node', type: 'Node' },
          { name: 'force_readable_name', type: 'bool', default_value: 'false' },
          { name: 'internal', type: 'enum::Node.InternalMode', default_value: '0' },
        ],
        description: 'Adds a child. '.repeat(180),
      }, { name: 'get_children', return_value: { type: 'typedarray::Node' } }],
      properties: [{ name: 'name', type: 'StringName', getter: 'get_name', setter: 'set_name' }],
      signals: [{ name: 'child_entered_tree', arguments: [{ name: 'node', type: 'Node' }] }],
    },
    {
      name: 'Node3D', inherits: 'Node', api_type: 'core',
      properties: [{ name: 'position', type: 'Vector3' }],
    },
    { name: 'Control', inherits: 'Node', api_type: 'core' },
  ],
  builtin_classes: [{
    name: 'Vector2', members: [{ name: 'x', type: 'float' }],
    methods: [{ name: 'normalized', return_type: 'Vector2' }],
  }],
};

function queueDump(writeDump: (path: string) => void, error: Error | null = null) {
  vi.mocked(execFile).mockImplementationOnce((...args: unknown[]) => {
    const options = args[2] as { cwd: string };
    const done = args[3] as (error: Error | null) => void;
    writeDump(join(options.cwd, 'extension_api.json'));
    done(error);
    return new ChildProcess();
  });
}

function queueFixture() {
  queueDump(path => writeFileSync(path, JSON.stringify(fixture)));
}

describe('lookupGodotApi', () => {
  let testRoot: string;
  let engine: string;

  beforeEach(() => {
    vi.mocked(execFile).mockClear();
    testRoot = mkdtempSync(join(tmpdir(), 'godot-api-test-'));
    engine = join(testRoot, process.platform === 'win32' ? 'godot.exe' : 'godot');
    writeFileSync(engine, 'fixture executable', { mode: 0o700 });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(testRoot, { recursive: true, force: true });
  });

  it('reuses a version-matched dump across concurrent requests and finds inherited API details', async () => {
    queueFixture();
    const results = await Promise.all([
      lookupGodotApi(engine, { query: 'Node', kind: 'class', limit: 1 }),
      lookupGodotApi(engine, { query: 'node3d::add_child()' }),
      lookupGodotApi(engine, { query: 'name', className: 'Node3D', kind: 'property' }),
      lookupGodotApi(engine, { query: 'Node.child entered tree', kind: 'signal' }),
      lookupGodotApi(engine, { query: 'Vector2.normalized', kind: 'method' }),
      lookupGodotApi(engine, { query: 'Vector2.x', kind: 'property' }),
      lookupGodotApi(engine, { query: 'Node.get_children', kind: 'method' }),
      lookupGodotApi(engine, { query: 'Node.connect', kind: 'method' }),
    ]);
    expect(vi.mocked(execFile)).toHaveBeenCalledTimes(1);
    const [, args, options] = vi.mocked(execFile).mock.calls[0];
    expect(args).toEqual(['--headless', '--quit', '--dump-extension-api-with-docs']);
    expect(options).toMatchObject({ timeout: 30_000, windowsHide: true });
    expect(existsSync((options as { cwd: string }).cwd)).toBe(false);
    // Godot's settings, data and cache folders point into the dump's own directory.
    const { cwd, env } = options as { cwd: string; env: NodeJS.ProcessEnv };
    const profileVariables = ['APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', ...(process.platform === 'darwin' ? ['HOME'] : [])];
    for (const name of profileVariables) expect(env[name], name).toMatch(new RegExp('^' + cwd.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')));
    expect(env.PATH ?? env.Path).toBe(process.env.PATH);
    expect(results[0]).toMatchObject({
      engineVersion: 'Godot Engine v4.7.1.stable.fixture',
      totalMatches: 2,
      truncated: true,
      results: [{
        kind: 'class', name: 'Node', signature: 'Node extends Object', isInstantiable: true,
        briefDescription: 'Base class for scene objects.', description: 'A node can have children.',
      }],
    });
    expect(results[1]).toMatchObject({
      className: 'Node3D',
      results: [{
        qualifiedName: 'Node.add_child', inherited: true, descriptionTruncated: true,
        signature: 'func add_child(node: Node, force_readable_name: bool = false, internal: Node.InternalMode = 0) -> void',
      }],
    });
    expect(results[1].results[0].description?.length).toBeLessThanOrEqual(1600);
    expect(results.map(result => result.results[0].signature).slice(2)).toEqual([
      'var name: StringName',
      'signal child_entered_tree(node: Node)',
      'func normalized() -> Vector2',
      'var x: float',
      'func get_children() -> Array[Node]',
      'func connect(...) -> Error',
    ]);
    expect(results[2].results[0]).toMatchObject({ getter: 'get_name', setter: 'set_name', inherited: true });
    expect(await lookupGodotApi(engine, { query: 'Node.does_not_exist' })).toMatchObject({ totalMatches: 0, truncated: false, results: [] });
    expect(await lookupGodotApi(engine, { query: 'add_chil', kind: 'method' })).toMatchObject({
      results: [{ qualifiedName: 'Node.add_child', descriptionTruncated: true }],
    });
  });

  it('resolves the PATH command and refreshes the cache when its executable changes', async () => {
    vi.stubEnv('PATH', testRoot);
    const initialFixture = { ...fixture, header: { ...fixture.header, version_full_name: 'Godot Engine v4.4.stable.fixture' } };
    queueDump(path => writeFileSync(path, JSON.stringify(initialFixture)));
    expect((await lookupGodotApi('godot', { query: 'Node' })).engineVersion).toBe(initialFixture.header.version_full_name);
    expect(vi.mocked(execFile).mock.calls[0][0]).toBe(engine);
    writeFileSync(engine, 'fixture executable changed');
    queueFixture();
    expect((await lookupGodotApi('godot', { query: 'Node' })).engineVersion).toBe(fixture.header.version_full_name);
    expect(vi.mocked(execFile)).toHaveBeenCalledTimes(2);
  });

  it('cleans up failed dumps and retries without retaining failures', async () => {
    queueDump(path => writeFileSync(path, '!'));
    await expect(lookupGodotApi(engine, { query: 'Node' })).rejects.toThrow('invalid JSON API dump');
    queueDump(path => writeFileSync(path, JSON.stringify({ ...fixture, classes: [] })));
    await expect(lookupGodotApi(engine, { query: 'Node' })).rejects.toThrow('native class reference');
    queueDump(path => {
      writeFileSync(path, '');
      truncateSync(path, 32 * 1024 * 1024 + 1);
    });
    await expect(lookupGodotApi(engine, { query: 'Node' })).rejects.toThrow('exceeds 32 MiB');
    queueDump(() => {}, Object.assign(new Error('process interrupted'), { killed: true }));
    await expect(lookupGodotApi(engine, { query: 'Node' })).rejects.toThrow('timed out');
    queueDump(() => {});
    await expect(lookupGodotApi(engine, { query: 'Node' })).rejects.toThrow('did not produce an API dump');
    queueFixture();
    expect((await lookupGodotApi(engine, { query: 'Node' })).results[0].name).toBe('Node');
    for (const [, , options] of vi.mocked(execFile).mock.calls) {
      expect(existsSync((options as { cwd: string }).cwd)).toBe(false);
    }
  });

  it('validates lookup options before starting Godot', async () => {
    await expect(lookupGodotApi(engine, { query: '   ' })).rejects.toThrow('query');
    await expect(lookupGodotApi(engine, { query: 'Node.add_child', className: 'Object' })).rejects.toThrow('must match');
    await expect(lookupGodotApi(engine, { query: 'Node', limit: 26 })).rejects.toThrow('limit');
    expect(vi.mocked(execFile)).not.toHaveBeenCalled();
  });
});

it.skipIf(!process.env.GODOT_SMOKE_PATH)('looks up documented API symbols from the installed Godot editor', async () => {
  const configured = process.env.GODOT_SMOKE_PATH!;
  const direct = process.platform === 'win32' ? configured.replace(/_console\.exe$/i, '.exe') : configured;
  const engine = existsSync(direct) ? direct : configured;
  // The dump regenerates the editor's documentation cache; it must not touch the one other Godot
  // processes share, since one of them could be reading it at that moment.
  const shortVersion = execFileSync(engine, ['--version'], { encoding: 'utf8', windowsHide: true }).trim().split('.').slice(0, 2).join('.');
  const cacheRoot = process.platform === 'win32' ? join(process.env.LOCALAPPDATA ?? '', 'Godot')
    : process.platform === 'darwin' ? join(homedir(), 'Library', 'Caches', 'Godot')
    : join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'godot');
  const sharedDocCache = join(cacheRoot, `editor_doc_cache-${shortVersion}.res`);
  const sharedBefore = statSync(sharedDocCache, { throwIfNoEntry: false })?.mtimeMs;
  const [engineVersion, node, method, property, signal, builtin] = await Promise.all([
    new Promise<string>((resolve, reject) => execFile(engine, ['--version'], { windowsHide: true }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout.trim());
    })),
    lookupGodotApi(engine, { query: 'Node', kind: 'class', limit: 1 }),
    lookupGodotApi(engine, { query: 'Node3D.add_child', kind: 'method', limit: 1 }),
    lookupGodotApi(engine, { query: 'Node3D.position', kind: 'property', limit: 1 }),
    lookupGodotApi(engine, { query: 'Node.child_entered_tree', kind: 'signal', limit: 1 }),
    lookupGodotApi(engine, { query: 'Vector2.normalized', kind: 'method', limit: 1 }),
  ]);
  expect(engineVersion).toMatch(/^4\./);
  const majorMinorPatch = engineVersion.split('.').slice(0, 3).filter(part => /^\d+$/.test(part)).join('.');
  expect(node.engineVersion).toContain(`v${majorMinorPatch}.`);
  expect(node.results[0]).toMatchObject({ kind: 'class', name: 'Node', briefDescription: expect.any(String) });
  expect(method.results[0]).toMatchObject({ qualifiedName: 'Node.add_child', inherited: true, description: expect.any(String) });
  expect(property.results[0]).toMatchObject({ signature: 'var position: Vector3', description: expect.any(String) });
  expect(signal.results[0]).toMatchObject({ signature: 'signal child_entered_tree(node: Node)', description: expect.any(String) });
  expect(builtin.results[0]).toMatchObject({ signature: 'func normalized() -> Vector2', description: expect.any(String) });
  expect(statSync(sharedDocCache, { throwIfNoEntry: false })?.mtimeMs).toBe(sharedBefore);
}, 45_000);
