import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { createServer, type AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { GodotServer } from '../src/index.js';

const { spawn, createConnection } = vi.hoisted(() => ({ spawn: vi.fn(), createConnection: vi.fn() }));
vi.mock('child_process', async importOriginal => ({
  ...await importOriginal<typeof import('child_process')>(),
  spawn,
}));
vi.mock('net', async importOriginal => ({
  ...await importOriginal<typeof import('net')>(),
  createConnection,
}));

class TestChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly closed = new Promise<void>(resolve => this.once('close', resolve));
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;

  kill = vi.fn(() => {
    this.killed = true;
    setImmediate(() => {
      this.stdout.write('terminated\n');
      this.finish(null, 'SIGTERM');
    });
    return true;
  });

  finish(code: number | null, signal: NodeJS.Signals | null) {
    this.exitCode = code;
    this.signalCode = signal;
    this.emit('exit', code, signal);
    this.stdout.end();
    this.stderr.end();
    setImmediate(() => this.emit('close', code, signal));
  }
}

describe('project process lifecycle over MCP', () => {
  let workspace: string;
  let project: string;
  let client: Client;
  let server: any;
  let addedListeners: NodeJS.SignalsListener[];

  function makeProject(name: string) {
    const directory = join(workspace, name);
    mkdirSync(directory);
    writeFileSync(join(directory, 'project.godot'), 'config_version=5\n');
    return directory;
  }

  function nextChild(spawnError?: Error) {
    const child = new TestChild();
    spawn.mockImplementationOnce(() => {
      setImmediate(() => {
        if (spawnError) {
          child.emit('error', spawnError);
          child.stdout.end();
          child.stderr.end();
          child.emit('close', -2, null);
        } else {
          child.emit('spawn');
        }
      });
      return child;
    });
    return child;
  }

  async function call(name: string, args: Record<string, unknown> = {}) {
    const result = await client.callTool({ name, arguments: args });
    const message = (result.content as { type: string; text: string }[])[0].text;
    return { error: result.isError === true, message };
  }

  async function success(name: string, args: Record<string, unknown> = {}) {
    const result = await call(name, args);
    expect(result.error, result.message).toBe(false);
    return result.message;
  }

  beforeEach(async () => {
    spawn.mockReset();
    createConnection.mockReset();
    workspace = mkdtempSync(join(tmpdir(), 'godot-mcp-lifecycle-'));
    project = makeProject('first');
    const listeners = process.listeners('SIGINT');
    server = new GodotServer({ godotPath: process.execPath });
    addedListeners = process.listeners('SIGINT').filter(listener => !listeners.includes(listener));
    client = new Client({ name: 'project-lifecycle-test', version: '1.0' });
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.server.connect(serverTransport), client.connect(clientTransport)]);
  });

  afterEach(async () => {
    await call('stop_project');
    await client.close();
    await server.server.close();
    for (const listener of addedListeners) process.removeListener('SIGINT', listener);
    rmSync(workspace, { recursive: true, force: true });
  });

  it.each(['launch_editor', 'run_project'])('reports a spawn failure for %s', async name => {
    const child = nextChild(new Error('test executable unavailable'));
    const result = await call(name, { projectPath: project });
    await child.closed;
    expect(result).toEqual({ error: true, message: expect.stringContaining('test executable unavailable') });
    expect(readFileSync(join(project, 'project.godot'), 'utf8')).not.toContain('McpInteractionServer');
    expect(existsSync(join(project, 'mcp_interaction_server.gd'))).toBe(false);
  });

  it('preserves an existing project script and UID across launch and stop', async () => {
    const script = join(project, 'mcp_interaction_server.gd');
    writeFileSync(script, 'extends Node\n# user script\n');
    writeFileSync(script + '.uid', 'uid://existing\n');
    nextChild();
    await success('run_project', { projectPath: project });
    expect(readFileSync(script, 'utf8') === 'extends Node\n# user script\n', 'user script changed during launch').toBe(true);
    await success('stop_project');
    expect(readFileSync(script, 'utf8') === 'extends Node\n# user script\n', 'user script changed during stop').toBe(true);
    expect(readFileSync(script + '.uid', 'utf8')).toBe('uid://existing\n');
  });

  it('reports when the bridge does not answer and leaves the game available to stop', async () => {
    const child = nextChild();
    const socket = Object.assign(new EventEmitter(), { destroy: vi.fn(), setEncoding: vi.fn(), write: vi.fn() });
    createConnection.mockImplementationOnce((_options: unknown, onConnect: () => void) => {
      queueMicrotask(onConnect);
      return socket;
    });
    const result = await call('run_project', { projectPath: project, wait_for_bridge: true, bridge_timeout_ms: 1000 });
    expect(result.error).toBe(true);
    expect(JSON.parse(result.message)).toMatchObject({ running: true, interactionReady: false });
    expect(socket.write).toHaveBeenCalledWith(expect.stringContaining('get_performance'));
    expect(child.kill).not.toHaveBeenCalled();
    await success('stop_project');
  });

  it('lets stop_project interrupt a pending readiness wait', async () => {
    const child = nextChild();
    const socket = Object.assign(new EventEmitter(), { destroy: vi.fn(), setEncoding: vi.fn(), write: vi.fn() });
    createConnection.mockImplementationOnce((_options: unknown, onConnect: () => void) => {
      queueMicrotask(onConnect);
      return socket;
    });
    const opening = call('run_project', { projectPath: project, waitForBridge: true, bridgeTimeoutMs: 30000 });
    await expect.poll(() => socket.write.mock.calls.length).toBe(1);
    await success('stop_project');
    const result = await opening;
    expect(result.error).toBe(true);
    expect(JSON.parse(result.message)).toMatchObject({ running: false, interactionReady: false });
    expect(child.kill).toHaveBeenCalledOnce();
  });

  it('reports an occupied user-managed bridge port before spawning a game', async () => {
    const config = 'config_version=5\n[autoload]\nMcpInteractionServer="*res://custom.gd"\n';
    writeFileSync(join(project, 'project.godot'), config);
    const listener = createServer();
    await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve));
    server.INTERACTION_PORT = (listener.address() as AddressInfo).port;
    try {
      const result = await call('run_project', { projectPath: project });
      expect(result.error).toBe(true);
      expect(result.message).toContain('EADDRINUSE');
      expect(spawn).not.toHaveBeenCalled();
      expect(readFileSync(join(project, 'project.godot'), 'utf8')).toBe(config);
    } finally {
      await new Promise<void>(resolve => listener.close(() => resolve()));
    }
  });

  it('retains complete UTF-8 lines, blank lines and final partial lines after a natural exit', async () => {
    const child = nextChild();
    await success('run_project', { projectPath: project, headless: true });
    expect(spawn.mock.calls[0][1]).toContain('--headless');
    const text = Buffer.from('a🌙b\r\n\nfinal');
    child.stdout.write(text.subarray(0, 3));
    child.stdout.write(text.subarray(3, 7));
    child.stdout.write(text.subarray(7));
    child.stderr.write('engine failure');
    child.finish(1, null);
    await child.closed;
    const expected = ['a🌙b', '', 'final'];
    const debug = JSON.parse(await success('get_debug_output'));
    expect(debug).toMatchObject({ output: expected, errors: ['engine failure'], running: false, exitCode: 1 });
    expect(JSON.parse(await success('game_get_logs')).logs).toEqual(expected);
    expect(JSON.parse(await success('game_get_errors')).errors).toEqual(['engine failure']);
    expect((await call('stop_project')).error).toBe(true);
  });

  it('returns only unread debug output on each call and rereads from an explicit cursor', async () => {
    const child = nextChild();
    await success('run_project', { projectPath: project });
    child.stdout.write('one\ntwo\nthree\n');
    child.stderr.write('warning\n');
    await expect.poll(async () => {
      const page = JSON.parse(await success('get_debug_output', { outputCursor: 0, errorCursor: 0 }));
      return [page.outputCursor, page.errorCursor];
    }).toEqual([3, 1]);

    const first = JSON.parse(await success('get_debug_output', { outputCursor: 0, errorCursor: 0, limit: 2 }));
    expect(first).toMatchObject({ output: ['one', 'two'], errors: ['warning'], outputCursor: 2, errorCursor: 1, hasMore: true, dropped: false, running: true });
    const second = JSON.parse(await success('get_debug_output'));
    expect(second).toMatchObject({ output: ['three'], errors: [], outputCursor: 3, errorCursor: 1, hasMore: false });
    expect(JSON.parse(await success('get_debug_output'))).toMatchObject({ output: [], errors: [] });

    child.stdout.write('four\n');
    await expect.poll(async () => JSON.parse(await success('get_debug_output', { outputCursor: 3 })).output).toEqual(['four']);
    expect(JSON.parse(await success('game_get_logs')).logs).toEqual(['one', 'two', 'three', 'four']);
    expect(JSON.parse(await success('get_debug_output', { output_cursor: 0 })).output).toHaveLength(4);
    expect((await call('get_debug_output', { limit: 501 })).error).toBe(true);

    const stopped = JSON.parse(await success('stop_project'));
    expect(stopped).toMatchObject({ finalOutput: ['terminated'], finalErrors: [], hasMore: false });
    expect(JSON.parse(await success('get_debug_output'))).toMatchObject({ output: [], running: false });
  });

  it('preserves the replacement project bridge and returns output drained during stop', async () => {
    const secondProject = makeProject('second');
    const first = nextChild();
    await success('run_project', { projectPath: project });
    first.stdout.write('old\n');
    const second = nextChild();
    await success('run_project', { projectPath: secondProject });
    await first.closed;
    expect(first.kill).toHaveBeenCalledOnce();
    expect(readFileSync(join(project, 'project.godot'), 'utf8')).not.toContain('McpInteractionServer');
    expect(readFileSync(join(secondProject, 'project.godot'), 'utf8')).toContain('McpInteractionServer');
    second.stdout.write('new\n');
    const stopped = JSON.parse(await success('stop_project'));
    expect(stopped.finalOutput).toEqual(['new', 'terminated']);
    expect(readFileSync(join(secondProject, 'project.godot'), 'utf8')).not.toContain('McpInteractionServer');
  });

  it('ignores a delayed close from the previous game socket', async () => {
    function nextConnection() {
      const socket = Object.assign(new EventEmitter(), {
        destroy: vi.fn(),
        setEncoding: vi.fn(),
        write: vi.fn((data: string) => {
          const { id } = JSON.parse(data);
          queueMicrotask(() => socket.emit('data', Buffer.from(JSON.stringify({ id, success: true }) + '\n')));
          return true;
        }),
      });
      const connected = new Promise<void>(resolve => {
        createConnection.mockImplementationOnce((_options: unknown, onConnect: () => void) => {
          queueMicrotask(() => {
            onConnect();
            resolve();
          });
          return socket;
        });
      });
      return { socket, connected };
    }
    const first = nextConnection();
    nextChild();
    await success('run_project', { projectPath: project });
    await first.connected;
    const second = nextConnection();
    nextChild();
    await success('run_project', { projectPath: makeProject('second') });
    await second.connected;
    first.socket.emit('close');
    await success('game_click', { x: 1, y: 2 });
    expect(second.socket.write).toHaveBeenCalledOnce();
  }, 12000);
});
