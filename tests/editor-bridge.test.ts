import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/client';
import { GodotServer } from '../src/index.js';
import {
  EDITOR_PLUGIN_CFG, editorBridgeStatus, enabledEditorPlugins, installEditorPlugin, sendEditorCommand, setEditorPluginEnabled,
  uninstallEditorPlugin,
} from '../src/editor-bridge.js';

const root = mkdtempSync(join(tmpdir(), 'godot-mcp-editor-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const pluginSource = join(__dirname, '..', 'src', 'scripts', 'editor_plugin');

function project(): string {
  const dir = mkdtempSync(join(root, 'project-'));
  writeFileSync(join(dir, 'project.godot'), 'config_version=5\n\n[application]\n\nconfig/name="Bridge"\n');
  writeFileSync(join(dir, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node2D"]\n');
  writeFileSync(join(dir, 'enemy.tscn'), '[gd_scene format=3]\n\n[node name="Enemy" type="Node2D"]\n\n[node name="Body" type="Sprite2D" parent="."]\n');
  return dir;
}

describe('[editor_plugins] enabled', () => {
  const cfg = EDITOR_PLUGIN_CFG;

  it('adds the plugin to a new section, an empty section or an existing list, once', () => {
    expect(setEditorPluginEnabled('config_version=5\n', cfg, true))
      .toBe(`config_version=5\n\n[editor_plugins]\n\nenabled=PackedStringArray("${cfg}")\n`);
    expect(setEditorPluginEnabled('[editor_plugins]\n\n[gui]\n', cfg, true))
      .toBe(`[editor_plugins]\n\nenabled=PackedStringArray("${cfg}")\n[gui]\n`);
    const listed = '[editor_plugins]\r\n\r\nenabled=PackedStringArray("res://addons/gut/plugin.cfg")\r\n';
    const added = setEditorPluginEnabled(listed, cfg, true);
    expect(added).toBe(`[editor_plugins]\r\n\r\nenabled=PackedStringArray("res://addons/gut/plugin.cfg", "${cfg}")\r\n`);
    expect(setEditorPluginEnabled(added, cfg, true)).toBe(added);
    expect(enabledEditorPlugins(added)).toEqual(['res://addons/gut/plugin.cfg', cfg]);
  });

  it('removes only this plugin, and the line when it was the last', () => {
    const both = `[editor_plugins]\n\nenabled=PackedStringArray("res://addons/gut/plugin.cfg", "${cfg}")\n\n[gui]\n`;
    expect(setEditorPluginEnabled(both, cfg, false)).toBe('[editor_plugins]\n\nenabled=PackedStringArray("res://addons/gut/plugin.cfg")\n\n[gui]\n');
    expect(setEditorPluginEnabled(`[editor_plugins]\n\nenabled=PackedStringArray("${cfg}")\n`, cfg, false)).toBe('[editor_plugins]\n\n');
    expect(setEditorPluginEnabled('config_version=5\n', cfg, false)).toBe('config_version=5\n');
  });

  it('refuses a value it cannot read rather than overwrite it', () => {
    expect(() => setEditorPluginEnabled('[editor_plugins]\n\nenabled=["a"]\n', cfg, true)).toThrow(/unexpected value/);
  });
});

describe('installing the plugin', () => {
  it('copies the plugin, enables it, and removes only its own files', async () => {
    const dir = project();
    const result = installEditorPlugin(dir, pluginSource);
    expect(result).toMatchObject({ installed: true, enabled: true, files: ['res://addons/godot_mcp_editor/plugin.cfg', 'res://addons/godot_mcp_editor/plugin.gd'] });
    expect(readFileSync(join(dir, 'addons', 'godot_mcp_editor', 'plugin.gd'), 'utf8')).toBe(readFileSync(join(pluginSource, 'plugin.gd'), 'utf8'));
    expect(enabledEditorPlugins(readFileSync(join(dir, 'project.godot'), 'utf8'))).toEqual([EDITOR_PLUGIN_CFG]);
    expect(await editorBridgeStatus(dir)).toEqual({ installed: true, enabled: true, running: false });

    writeFileSync(join(dir, 'addons', 'godot_mcp_editor', 'plugin.gd.uid'), 'uid://x');
    expect(uninstallEditorPlugin(dir).removed).toHaveLength(3);
    expect(existsSync(join(dir, 'addons', 'godot_mcp_editor'))).toBe(false);
    expect(enabledEditorPlugins(readFileSync(join(dir, 'project.godot'), 'utf8'))).toEqual([]);

    installEditorPlugin(dir, pluginSource);
    writeFileSync(join(dir, 'addons', 'godot_mcp_editor', 'notes.txt'), 'mine');
    uninstallEditorPlugin(dir);
    expect(readFileSync(join(dir, 'addons', 'godot_mcp_editor', 'notes.txt'), 'utf8')).toBe('mine');
  });
});

describe('talking to the bridge', () => {
  function bridgeFile(dir: string, port: number, pid = process.pid) {
    mkdirSync(join(dir, '.godot'), { recursive: true });
    writeFileSync(join(dir, '.godot', 'mcp_editor_bridge.json'), JSON.stringify({ protocol: 1, port, token: 'ab'.repeat(16), pid, version: '4.8' }));
  }

  it('says when no editor runs the bridge, or when that editor has exited', async () => {
    const dir = project();
    await expect(sendEditorCommand(dir, 'get_state')).rejects.toThrow(/editor bridge is not running/);
    const exited = spawnSync(process.execPath, ['-e', '']).pid!;
    bridgeFile(dir, 1, exited);
    await expect(sendEditorCommand(dir, 'get_state')).rejects.toThrow(/has exited/);
  });

  it('sends the token and command as one JSON line and returns the result or the error', async () => {
    const dir = project();
    const requests: any[] = [];
    const server = createServer(socket => {
      socket.once('data', chunk => {
        const request = JSON.parse(chunk.toString().trimEnd());
        requests.push(request);
        const reply = request.command === 'fail' ? { id: request.id, ok: false, error: 'No scene is open in the editor.' } : { id: request.id, ok: true, result: { echoed: request.params } };
        socket.end(`${JSON.stringify(reply)}\n`);
      });
    });
    await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
    try {
      bridgeFile(dir, (server.address() as { port: number }).port);
      expect(await sendEditorCommand(dir, 'get_state', { maxNodes: 3 })).toEqual({ echoed: { maxNodes: 3 } });
      expect(requests[0]).toMatchObject({ token: 'ab'.repeat(16), command: 'get_state', params: { maxNodes: 3 } });
      await expect(sendEditorCommand(dir, 'fail')).rejects.toThrow('No scene is open in the editor.');
    } finally {
      server.close();
    }
  });

  it('reads a large answer sent in small pieces, and refuses one past 32 MiB', async () => {
    const dir = project();
    const tree = 'Node😀'.repeat(300_000);
    const server = createServer(socket => {
      socket.on('error', () => {}); // The client hangs up once the answer passes the limit.
      socket.once('data', chunk => {
        const request = JSON.parse(chunk.toString().trimEnd());
        if (request.params.huge) {
          const piece = Buffer.alloc(1 << 20, 'x');
          for (let i = 0; i < 33; i++) socket.write(piece);
          socket.end();
          return;
        }
        const bytes = Buffer.from(`${JSON.stringify({ id: request.id, ok: true, result: { tree } })}\n`);
        for (let at = 0; at < bytes.length; at += 999) socket.write(bytes.subarray(at, at + 999));
        socket.end();
      });
    });
    await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
    try {
      bridgeFile(dir, (server.address() as { port: number }).port);
      expect(await sendEditorCommand(dir, 'get_state', {})).toEqual({ tree });
      await expect(sendEditorCommand(dir, 'get_state', { huge: true })).rejects.toThrow('exceeds 32 MiB');
    } finally {
      server.close();
    }
  }, 60_000);
});

describe('editor tools over MCP', () => {
  const client = new Client({ name: 'editor-test', version: '1.0.0' });
  let server: any;
  let added: NodeJS.SignalsListener[];
  let editor: ChildProcess | undefined;

  beforeAll(async () => {
    const listeners = process.listeners('SIGINT');
    server = new GodotServer({ godotPath: process.env.GODOT_SMOKE_PATH });
    added = process.listeners('SIGINT').filter(listener => !listeners.includes(listener));
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.server.connect(serverTransport), client.connect(clientTransport)]);
  });

  afterAll(async () => {
    if (editor && editor.exitCode === null && editor.signalCode === null) {
      const exited = new Promise(resolveExit => editor!.once('exit', resolveExit));
      editor.kill('SIGKILL');
      await exited;
    }
    await client.close();
    await server.server.close();
    for (const listener of added) process.removeListener('SIGINT', listener);
  });

  const raw = (name: string, args: Record<string, unknown>) =>
    client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 }) as Promise<{ content: { text: string }[]; isError?: boolean }>;
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await raw(name, args);
    if (result.isError) throw new Error(result.content[0].text);
    return JSON.parse(result.content[0].text);
  };

  it('checks arguments before contacting the editor', async () => {
    const dir = project();
    for (const [args, message] of [
      [{ action: 'paint' }, /action must be one of/],
      [{ action: 'apply' }, /apply needs 1 to 100 operations/],
      [{ action: 'open_scene' }, /open_scene needs scenePath/],
      [{ action: 'select', nodePaths: [1] }, /select needs nodePaths/],
      [{ action: 'apply', operations: [{ op: 'add_node', name: 'X', instanceScenePath: '../outside.tscn' }] }, /outside the project directory/],
      [{ action: 'save_scene' }, /editor bridge is not running/],
    ] as const) {
      const result = await raw('editor_edit', { projectPath: dir, ...args });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(message);
    }
  });

  describe.skipIf(!process.env.GODOT_SMOKE_PATH)('with a running editor', () => {
    const names = (node: any): string[] => [node.name, ...(node.children ?? []).flatMap(names)];
    let dir: string;

    beforeAll(async () => {
      dir = project();
      expect(await call('editor_bridge', { projectPath: dir, action: 'install' })).toMatchObject({ installed: true, enabled: true });
      // Godot's Windows console wrapper exits before the engine it starts lets go of the project folder.
      const smoke = process.env.GODOT_SMOKE_PATH!;
      const engine = smoke.replace(/_console\.exe$/i, '.exe');
      editor = spawn(existsSync(engine) ? engine : smoke, ['--headless', '--editor', '--path', dir], { stdio: 'ignore' });
      const deadline = Date.now() + 90_000;
      while (!(await call('editor_bridge', { projectPath: dir, action: 'status' })).running) {
        if (Date.now() > deadline) throw new Error('The editor bridge did not start.');
        await new Promise(resolveWait => setTimeout(resolveWait, 500));
      }
    }, 120_000);

    it('edits the open scene as one undo step', async () => {
      const opened = await call('editor_edit', { projectPath: dir, action: 'open_scene', scenePath: 'main.tscn' });
      expect(opened.editedScene).toBe('res://main.tscn');

      const applied = await call('editor_edit', { projectPath: dir, action: 'apply', actionName: 'Add hero', operations: [
        { op: 'add_node', name: 'Hero', type: 'Sprite2D', properties: { position: { x: 10, y: 20 } } },
        { op: 'add_node', name: 'Foe', instanceScenePath: 'enemy.tscn' },
        { op: 'add_node', name: 'Temp', type: 'Node' },
        { op: 'rename_node', nodePath: 'Temp', newName: 'Helper' },
        // A node added and renamed in this action is reachable by its new name.
        { op: 'add_node', parentPath: 'Helper', name: 'Tool', type: 'Node' },
        { op: 'set_property', nodePath: 'Hero', property: 'modulate', value: '#ff0000' },
      ] });
      expect(applied).toEqual({ applied: 6, action: 'Add hero', editedScene: 'res://main.tscn' });
      const state = await call('editor_get_state', { projectPath: dir });
      expect(names(state.tree)).toEqual(['Main', 'Hero', 'Foe', 'Helper', 'Tool']);
      expect(state.tree.children[1]).toMatchObject({ name: 'Foe', instance: 'res://enemy.tscn' });

      expect(await call('editor_edit', { projectPath: dir, action: 'undo' })).toEqual({ done: true, action: 'Add hero' });
      expect(names((await call('editor_get_state', { projectPath: dir })).tree)).toEqual(['Main']);
      expect(await call('editor_edit', { projectPath: dir, action: 'redo' })).toMatchObject({ done: true });
      expect(names((await call('editor_get_state', { projectPath: dir })).tree)).toEqual(['Main', 'Hero', 'Foe', 'Helper', 'Tool']);
    }, 120_000);

    it('changes nothing when one operation fails', async () => {
      const result = await raw('editor_edit', { projectPath: dir, action: 'apply', operations: [
        { op: 'add_node', name: 'Ghost', type: 'Node2D' },
        { op: 'set_property', nodePath: 'Missing', property: 'visible', value: false },
      ] });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('operations[1]: Node not found: Missing');
      expect(names((await call('editor_get_state', { projectPath: dir })).tree)).not.toContain('Ghost');
      const typed = await raw('editor_edit', { projectPath: dir, action: 'apply', operations: [{ op: 'set_property', nodePath: 'Hero', property: 'position', value: 'left' }] });
      expect(typed.content[0].text).toMatch(/Invalid value for 'position'/);
    }, 120_000);

    it('brings back a removed parent and child with undo, then saves them', async () => {
      await call('editor_edit', { projectPath: dir, action: 'apply', operations: [
        { op: 'add_node', name: 'Group', type: 'Node2D' },
        { op: 'add_node', parentPath: 'Group', name: 'Leaf', type: 'Node2D' },
      ] });
      await call('editor_edit', { projectPath: dir, action: 'apply', actionName: 'Remove group', operations: [
        { op: 'remove_node', nodePath: 'Group/Leaf' },
        { op: 'remove_node', nodePath: 'Group' },
      ] });
      expect(names((await call('editor_get_state', { projectPath: dir })).tree)).not.toContain('Group');
      await call('editor_edit', { projectPath: dir, action: 'undo' });
      const tree = (await call('editor_get_state', { projectPath: dir })).tree;
      expect(tree.children.find((child: any) => child.name === 'Group')?.children).toEqual([expect.objectContaining({ name: 'Leaf', path: 'Group/Leaf' })]);

      expect(await call('editor_edit', { projectPath: dir, action: 'select', nodePaths: ['Hero'] })).toEqual({ selection: ['Hero'] });
      expect((await call('editor_get_state', { projectPath: dir, includeTree: false })).selection).toEqual(['Hero']);
      expect(await call('editor_edit', { projectPath: dir, action: 'save_scene' })).toEqual({ saved: 'res://main.tscn' });
      const saved = readFileSync(join(dir, 'main.tscn'), 'utf8');
      // Godot 4.8 adds unique_id to node headers.
      const id = '(?: unique_id=\\d+)?';
      expect(saved).toMatch(new RegExp(`\\[node name="Hero" type="Sprite2D" parent="\\."${id}\\]\\r?\\nmodulate = Color\\(1, 0, 0, 1\\)\\r?\\nposition = Vector2\\(10, 20\\)`));
      expect(saved).toMatch(new RegExp(`\\[node name="Foe" parent="\\."${id} instance=ExtResource\\(`));
      expect(saved).toMatch(new RegExp(`\\[node name="Leaf" type="Node2D" parent="Group"${id}\\]`));
      expect(saved).toMatch(new RegExp(`\\[node name="Helper" type="Node" parent="\\."${id}\\]`));
    }, 120_000);

    it('rejects a request with the wrong token', async () => {
      const { port } = JSON.parse(readFileSync(join(dir, '.godot', 'mcp_editor_bridge.json'), 'utf8'));
      const reply = await new Promise<string>((resolveReply, reject) => {
        const socket = createConnection(port, '127.0.0.1', () => socket.write(`${JSON.stringify({ id: 1, token: '00'.repeat(16), command: 'get_state' })}\n`));
        socket.once('data', chunk => { resolveReply(chunk.toString()); socket.destroy(); });
        socket.once('error', reject);
      });
      expect(JSON.parse(reply)).toEqual({ id: 1, ok: false, error: 'The token does not match this editor.' });
    }, 60_000);

    it('reports an editor that has gone', async () => {
      editor!.kill('SIGKILL');
      await new Promise(resolveExit => editor!.once('exit', resolveExit));
      const status = await call('editor_bridge', { projectPath: dir, action: 'status' });
      expect(status).toMatchObject({ installed: true, enabled: true, running: false, error: expect.stringMatching(/has exited/) });
    }, 60_000);
  });
});
