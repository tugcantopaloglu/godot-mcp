import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, unlinkSync } from 'fs';
import { createConnection } from 'net';
import { join, relative } from 'path';
import { configSections, writeConfigFile } from './project-config.js';
import { isPathWithinRoot, resolveProjectFile } from './security.js';

/**
 * The editor bridge is a Godot editor plugin that the MCP server installs into a project. While
 * the editor runs with it enabled, it listens on a loopback port and edits the open scene
 * through the editor's undo history, so the editor never holds a stale copy of a file the
 * server changed and every change can be undone with Ctrl+Z.
 *
 * The plugin writes its port and a random token to .godot/mcp_editor_bridge.json; requests
 * carry the token. Requests and responses are JSON, one per line.
 */

export const EDITOR_PLUGIN_DIR = 'addons/godot_mcp_editor';
export const EDITOR_PLUGIN_CFG = `res://${EDITOR_PLUGIN_DIR}/plugin.cfg`;
const PLUGIN_FILES = ['plugin.cfg', 'plugin.gd'];
const BRIDGE_FILE = join('.godot', 'mcp_editor_bridge.json');
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

function parsePackedStrings(value: string): string[] {
  const body = /^PackedStringArray\(([\s\S]*)\)$/.exec(value.trim());
  if (!body) throw new Error(`[editor_plugins] enabled has an unexpected value: ${value}`);
  return [...body[1].matchAll(/"((?:\\.|[^"\\])*)"/g)].map(match => JSON.parse(`"${match[1]}"`) as string);
}

/** Plugins listed in [editor_plugins] enabled, as res:// paths to their plugin.cfg. */
export function enabledEditorPlugins(config: string): string[] {
  const setting = configSections(config).find(section => section.name === 'editor_plugins')?.settings.get('enabled');
  return setting ? parsePackedStrings(setting.value) : [];
}

/** project.godot text with a plugin added to or removed from [editor_plugins] enabled. */
export function setEditorPluginEnabled(config: string, pluginCfg: string, enabled: boolean): string {
  const newline = config.includes('\r\n') ? '\r\n' : '\n';
  const section = configSections(config).find(entry => entry.name === 'editor_plugins');
  const setting = section?.settings.get('enabled');
  const current = setting ? parsePackedStrings(setting.value) : [];
  const next = enabled ? (current.includes(pluginCfg) ? current : [...current, pluginCfg]) : current.filter(path => path !== pluginCfg);
  if (next.length === current.length && next.every((path, index) => path === current[index])) return config;
  const value = `PackedStringArray(${next.map(path => JSON.stringify(path)).join(', ')})`;
  if (setting) {
    if (!next.length) return config.slice(0, setting.start) + config.slice(setting.end);
    return config.slice(0, setting.valueStart) + value + config.slice(setting.valueStart + setting.value.length);
  }
  if (section) {
    // After the header and the blank line Godot writes below it.
    let at = config.indexOf('\n', section.start) + 1 || config.length;
    if (config.startsWith(newline, at)) at += newline.length;
    return `${config.slice(0, at)}enabled=${value}${newline}${config.slice(at)}`;
  }
  const base = config.length && !config.endsWith('\n') ? config + newline : config;
  return `${base}${newline}[editor_plugins]${newline}${newline}enabled=${value}${newline}`;
}

const ADDON_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;

/** The res:// path of an addon's plugin.cfg, from its folder name under addons/. */
export function addonPluginCfg(pluginName: string): string {
  if (!ADDON_NAME.test(pluginName)) throw new Error(`pluginName must be a folder name under addons/: ${pluginName}`);
  return `res://addons/${pluginName}/plugin.cfg`;
}

/** The addon folder name for a res://addons/<name>/plugin.cfg path, or the path itself. */
export function addonName(pluginCfg: string): string {
  return /^res:\/\/addons\/([^/]+)\/plugin\.cfg$/.exec(pluginCfg)?.[1] ?? pluginCfg;
}

/** project.godot text without the "<name>/enabled=" line older manage_plugins versions wrote. */
export function removeLegacyPluginSetting(config: string, pluginName: string): string {
  const setting = configSections(config).find(section => section.name === 'editor_plugins')?.settings.get(`${pluginName}/enabled`);
  return setting ? config.slice(0, setting.start) + config.slice(setting.end) : config;
}

export interface BridgeInfo {
  protocol: number;
  port: number;
  token: string;
  pid: number;
  version: string;
}

function readBridgeFile(projectPath: string): BridgeInfo | null {
  const path = join(projectPath, BRIDGE_FILE);
  if (!existsSync(path)) return null;
  try {
    const data = JSON.parse(readFileSync(path, 'utf8'));
    if (Number.isInteger(data?.port) && typeof data?.token === 'string' && /^[0-9a-f]{32}$/.test(data.token)) return data as BridgeInfo;
  } catch {
    // A file being written or left half-written reads as no bridge.
  }
  return null;
}

function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

let nextRequestId = 0;

/** Send one command to the editor bridge of a project and return its result. */
export function sendEditorCommand(projectPath: string, command: string, params: Record<string, unknown> = {},
  timeoutMs = REQUEST_TIMEOUT_MS): Promise<any> {
  const bridge = readBridgeFile(projectPath);
  if (!bridge) {
    return Promise.reject(new Error('The editor bridge is not running. Open the project in the Godot editor with the Godot MCP Editor Bridge plugin enabled (editor_bridge with action install sets it up).'));
  }
  if (!processAlive(bridge.pid)) {
    return Promise.reject(new Error('The editor that started the bridge has exited. Reopen the project in the Godot editor.'));
  }
  const id = ++nextRequestId;
  return new Promise((resolveCommand, reject) => {
    const socket = createConnection(bridge.port, '127.0.0.1');
    // Chunks are kept apart and joined once the line is complete: joining on every chunk
    // copied the whole answer each time, which took seconds for answers of several MiB.
    const received: Buffer[] = [];
    let size = 0;
    const finish = (error: Error | null, result?: unknown) => {
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolveCommand(result);
    };
    const timer = setTimeout(() => finish(new Error(`The editor did not answer ${command} within ${timeoutMs / 1000} s.`)), timeoutMs);
    socket.once('connect', () => socket.write(`${JSON.stringify({ id, token: bridge.token, command, params })}\n`));
    socket.on('data', (chunk: Buffer) => {
      const newline = chunk.indexOf(10);
      const line = newline < 0 ? chunk : chunk.subarray(0, newline);
      received.push(line);
      size += line.length;
      if (size > MAX_RESPONSE_BYTES) return finish(new Error('The editor response exceeds 32 MiB.'));
      if (newline < 0) return;
      let response: { id?: number; ok?: boolean; result?: unknown; error?: string };
      try {
        response = JSON.parse(Buffer.concat(received, size).toString('utf8'));
      } catch {
        return finish(new Error('The editor sent a response that is not JSON.'));
      }
      if (response.id !== id) return finish(new Error('The editor answered a different request.'));
      if (!response.ok) return finish(new Error(response.error ?? 'The editor reported an error.'));
      finish(null, response.result);
    });
    socket.once('error', error => finish(new Error(`Could not reach the editor bridge: ${error.message}`)));
    socket.once('close', () => finish(new Error('The editor closed the connection before answering.')));
  });
}

export function installEditorPlugin(projectPath: string, sourceDir: string) {
  const target = join(projectPath, EDITOR_PLUGIN_DIR);
  mkdirSync(target, { recursive: true });
  for (const file of PLUGIN_FILES) copyFileSync(join(sourceDir, file), join(target, file));
  const projectFile = join(projectPath, 'project.godot');
  const config = readFileSync(projectFile, 'utf8');
  const updated = setEditorPluginEnabled(config, EDITOR_PLUGIN_CFG, true);
  if (updated !== config) writeConfigFile(projectFile, updated);
  return {
    installed: true,
    enabled: true,
    files: PLUGIN_FILES.map(file => `res://${EDITOR_PLUGIN_DIR}/${file}`),
    note: 'An editor that is already open loads the plugin after Project > Reload Current Project, or when you enable "Godot MCP Editor Bridge" under Project Settings > Plugins.',
  };
}

export function uninstallEditorPlugin(projectPath: string) {
  const projectFile = join(projectPath, 'project.godot');
  const config = readFileSync(projectFile, 'utf8');
  const updated = setEditorPluginEnabled(config, EDITOR_PLUGIN_CFG, false);
  if (updated !== config) writeConfigFile(projectFile, updated);
  const target = join(projectPath, EDITOR_PLUGIN_DIR);
  const removed: string[] = [];
  // Only the plugin's own files and the .uid files Godot made for them.
  for (const file of [...PLUGIN_FILES, 'plugin.gd.uid']) {
    if (existsSync(join(target, file))) {
      unlinkSync(join(target, file));
      removed.push(`res://${EDITOR_PLUGIN_DIR}/${file}`);
    }
  }
  if (existsSync(target) && readdirSync(target).length === 0) rmdirSync(target);
  return { installed: false, enabled: false, removed };
}

export async function editorBridgeStatus(projectPath: string) {
  const installed = PLUGIN_FILES.every(file => existsSync(join(projectPath, EDITOR_PLUGIN_DIR, file)));
  const enabled = enabledEditorPlugins(readFileSync(join(projectPath, 'project.godot'), 'utf8')).includes(EDITOR_PLUGIN_CFG);
  const bridge = readBridgeFile(projectPath);
  const status: Record<string, unknown> = { installed, enabled, running: false };
  if (!bridge) return status;
  try {
    const state = await sendEditorCommand(projectPath, 'get_state', { includeTree: false }, 5_000);
    return { ...status, running: true, version: state.version, editedScene: state.editedScene, openScenes: state.openScenes };
  } catch (error: unknown) {
    return { ...status, error: error instanceof Error ? error.message : String(error) };
  }
}

/** A project path as res://, refusing anything outside the project. */
export function bridgeResPath(projectPath: string, path: string, label: string): string {
  if (typeof path !== 'string' || !path) throw new Error(`${label} is required.`);
  const file = resolveProjectFile(projectPath, path);
  if (!isPathWithinRoot(file, projectPath)) throw new Error(`${label} is outside the project directory.`);
  return `res://${relative(projectPath, file).replace(/\\/g, '/')}`;
}
