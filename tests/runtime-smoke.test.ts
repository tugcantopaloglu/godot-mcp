import { expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

function createGame() {
  const projectPath = mkdtempSync(join(tmpdir(), 'godot-runtime-smoke-'));
  const sceneName = basename(projectPath);
  const nodePath = '/root/' + sceneName;
  const config = [
    'config_version=5', '[application]', 'run/main_scene="res://main.tscn"',
    '[debug]', 'file_logging/enable_file_logging=false',
  ].join('\n') + '\n';
  writeFileSync(join(projectPath, 'project.godot'), config);
  writeFileSync(join(projectPath, 'main.tscn'), [
    '[gd_scene load_steps=2 format=3]',
    '[ext_resource type="Script" path="res://main.gd" id="1"]',
    `[node name="${sceneName}" type="Node2D"]`, 'script = ExtResource("1")',
    '[node name="Visible" type="Button" parent="."]', 'text = "Play"',
    '[node name="HiddenMenu" type="Control" parent="."]', 'visible = false',
    '[node name="HiddenChild" type="Button" parent="HiddenMenu"]', 'text = "Resume"',
    '[node name="FlatControl" type="Control" parent="."]', 'offset_right = 50.0',
  ].join('\n'));
  writeFileSync(join(projectPath, 'main.gd'), [
    'extends Node2D',
    'signal tick', 'signal samples(values: Array)', 'signal scored(points: int, position_value: Vector2, extra: Variant)',
    '@export var stats: Dictionary = {}',
    '@export var resource: Resource',
    'var engine_pid: int = OS.get_process_id()',
    'func _ready() -> void:',
    '\tpush_error("runtime smoke error")',
    '\tget_tree().create_timer(45.0).timeout.connect(get_tree().quit)',
    'func _process(_delta: float) -> void:', '\ttick.emit()', '\tsamples.emit([3, 4])', '\tscored.emit(7, Vector2(2, 5), null)',
  ].join('\n'));

  const client = new Client({ name: 'runtime-smoke', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../build/index.js', import.meta.url))],
    env: { GODOT_PATH: process.env.GODOT_SMOKE_PATH!, GODOT_MCP_ALLOWED_DIRS: projectPath },
    stderr: 'pipe',
  });
  const request = (name: string, args: Record<string, unknown> = {}) =>
    client.callTool({ name, arguments: args });
  async function read(name: string, args: Record<string, unknown> = {}) {
    const result = await request(name, args);
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    const [item] = result.content;
    if (item.type !== 'text') throw new Error('Expected a text response from ' + name);
    return JSON.parse(item.text);
  }

  async function launch(waitForBridge = true) {
    await client.connect(transport);
    if (waitForBridge) {
      expect(await read('run_project', { projectPath, headless: true, waitForBridge })).toMatchObject({ running: true, interactionReady: true });
    } else {
      const result = await request('run_project', { projectPath, headless: true });
      expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
      await expect.poll(async () => JSON.stringify((await request('game_get_scene_tree')).content), { timeout: 15000 }).toContain(sceneName);
    }
    return (await read('game_get_property', { nodePath, property: 'engine_pid' })).value as number;
  }
  async function close() {
    try {
      await client.close();
    } finally {
      rmSync(projectPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
    }
  }
  return { nodePath, launch, close, request, read, projectPath, config };
}

it.skipIf(!process.env.GODOT_SMOKE_PATH)('controls independent headless games through the packaged stdio servers', async () => {
  const game = createGame();
  const other = createGame();
  const { nodePath, request, read, projectPath, config } = game;
  try {
    const [pid, otherPid] = await Promise.all([game.launch(), other.launch(false)]);
    expect(pid).toBeGreaterThan(0);
    expect(otherPid).toBeGreaterThan(0);
    expect(otherPid).not.toBe(pid);
    const ui = await read('game_get_ui');
    const uiPaths = ui.elements.map((element: { path: string }) => element.path);
    expect(uiPaths).toContain(nodePath + '/Visible');
    expect(uiPaths).not.toContain(nodePath + '/HiddenMenu/HiddenChild');
    expect(uiPaths).not.toContain(nodePath + '/FlatControl');
    for (const [signalName, expected] of [['tick', []], ['samples', [[3, 4]]], ['scored', [7, { x: 2, y: 5 }, null]]] as const) {
      expect(await read('game_await_signal', { nodePath, signalName, timeout: 2 })).toMatchObject({ received: true, args: expected });
    }
    await read('game_time_scale', { action: 'set', timeScale: 0.01 });
    expect(await read('game_await_signal', { nodePath, signalName: 'tree_exiting', timeout: 0.1 })).toMatchObject({ received: false, timeout: true });
    await read('game_time_scale', { action: 'set', timeScale: 1 });
    writeFileSync(join(projectPath, 'broken.gd'), 'extends Node\nfunc invalid(\n');
    const diagnostics = await read('get_project_diagnostics', { projectPath, scriptPaths: ['res://broken.gd'] });
    expect(diagnostics.import).toMatchObject({ exitCode: 0 });
    expect(diagnostics.scripts).toMatchObject({ status: 'errors', fileCount: 1, filesWithErrors: 1,
      diagnostics: expect.arrayContaining([expect.objectContaining({ file: 'res://broken.gd' })]) });
    const engineErrors: string[] = (await read('get_debug_output', { limit: 500 })).errors;
    expect(engineErrors.filter(line => line.includes('mcp_interaction_server'))).toEqual([]);
    const errorIndex = engineErrors.indexOf('ERROR: runtime smoke error');
    expect(errorIndex).toBeGreaterThanOrEqual(0);
    const hasSourceLocation = engineErrors.slice(errorIndex + 1, errorIndex + 5).some(line => line.includes('res://main.gd:'));
    expect(diagnostics.runtime).toMatchObject({ status: 'errors', running: true,
      diagnostics: expect.arrayContaining([expect.objectContaining({
        message: 'runtime smoke error', ...(hasSourceLocation ? { file: 'res://main.gd' } : {}),
      })]) });
    expect(await read('game_pause', { paused: true })).toMatchObject({ paused: true });
    const position = { x: 8, y: 3 };
    expect(await read('game_set_property', { nodePath, property: 'position', value: position })).toMatchObject({ value: position });
    expect(await read('game_get_property', { nodePath, property: 'position' })).toMatchObject({ value: position });
    const stats = { x: 'ışık', y: '夜' };
    expect(await read('game_set_property', { nodePath, property: 'stats', value: stats })).toMatchObject({ value: stats });
    expect(await read('game_get_property', { nodePath, property: 'resource' })).toMatchObject({ value: null });
    for (const name of ['game_get_property', 'game_set_property']) {
      const result = await request(name, { nodePath, property: 'missing', value: 1 });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain('Property not found');
    }
    for (const frameType of ['render', 'physics']) {
      expect(await read('game_wait', { frames: 2, frameType })).toMatchObject({ waited_frames: 2, frame_type: frameType });
    }
    const screenshot = await request('game_screenshot');
    expect(screenshot.isError).toBe(true);
    expect(JSON.stringify(screenshot.content)).toContain('headless');
    expect(await read('game_pause', { paused: false })).toMatchObject({ paused: false });
    const stop = await request('stop_project');
    expect(stop.isError, JSON.stringify(stop.content)).not.toBe(true);
    await expect.poll(() => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
        throw error;
      }
    }, { timeout: 5000 }).toBe(false);
    expect(readFileSync(join(projectPath, 'project.godot'), 'utf8')).toBe(config);
    expect(await other.read('game_get_property', { nodePath: other.nodePath, property: 'engine_pid' })).toMatchObject({ value: otherPid });
    const otherStop = await other.request('stop_project');
    expect(otherStop.isError, JSON.stringify(otherStop.content)).not.toBe(true);
  } finally {
    await Promise.all([game.close(), other.close()]);
  }
}, 35000);
