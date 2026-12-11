#!/usr/bin/env node
/**
 * Godot MCP Server
 *
 * This MCP server provides tools for interacting with the Godot game engine.
 * It enables AI assistants to launch the Godot editor, run Godot projects,
 * capture debug output, and control project execution.
 */

import { fileURLToPath } from 'url';
import { join, dirname, basename, normalize, resolve, relative } from 'path';
import { existsSync, readdirSync, readFileSync, writeFileSync, copyFileSync, constants, lstatSync, statSync, unlinkSync, mkdirSync, renameSync, realpathSync, openSync, closeSync, rmSync } from 'fs';
import { randomUUID } from 'crypto';
import { spawn, execFile, type ChildProcessWithoutNullStreams } from 'child_process';
import { once } from 'events';
import type { Readable } from 'stream';
import { setTimeout as delay } from 'timers/promises';
import { promisify } from 'util';
import { createConnection, createServer, Socket } from 'net';

import { ProtocolError, ProtocolErrorCode, Server, type ListToolsResult } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { isPathWithinAllowedRoots, isPathWithinRoot, resolveProjectFile, validateToolPaths } from './security.js';
import { appendBoundedLines, readLogPage } from './logs.js';
import { addInputEvent, configSections, exportPresets, reindexPresets, writeConfigFile } from './project-config.js';
import { readFileText } from './file-lines.js';
import { searchProjectText, SOURCE_EXTENSIONS } from './project-search.js';
import { checkGdScripts, type ProjectScriptCheck } from './script-checks.js';
import { lookupGodotApi } from './godot-api.js';
import { runProjectTests } from './project-tests.js';
import { diagnoseProjectScenes, MAX_SCENE_DIAGNOSTIC_PATHS, MAX_SCENE_DIAGNOSTIC_PATH_LENGTH } from './project-scene-diagnostics.js';
import { moveProjectResource } from './resource-move.js';
import { runDotnetBuild } from './dotnet-build.js';
import { GdscriptLspPool, LSP_ACTIONS, queryGdscript, renameGdscriptSymbol } from './gdscript-lsp.js';
import { addonName, addonPluginCfg, bridgeResPath, editorBridgeStatus, enabledEditorPlugins, installEditorPlugin, removeLegacyPluginSetting, sendEditorCommand, setEditorPluginEnabled, uninstallEditorPlugin } from './editor-bridge.js';

const EDITOR_ACTIONS = ['apply', 'undo', 'redo', 'open_scene', 'save_scene', 'select'];
const MAX_EDITOR_OPERATIONS = 100;
import { frameImage, MAX_MOVIE_FPS, MAX_MOVIE_FRAMES, MAX_RETURNED_FRAMES, planMovie, prepareMovieOutput, readMovieResult, runMovie } from './movie-capture.js';
import { MAX_BATCH_OPERATIONS, BATCH_TOOLS, planBatch, readBatchResults } from './scene-batch.js';
import { ANDROID_SECRETS, WORKFLOW_PATH, buildWorkflow, planCiPipeline } from './ci-pipeline.js';
import { tmpdir } from 'os';
import { CALL_TOOL, CATALOG_TOOL, COMPACT_TOOLS, ToolCatalog, parseToolMode, type ToolMode } from './tool-catalog.js';
import { annotateTools } from './tool-annotations.js';
import { serverInstructions } from './server-instructions.js';
import { getPrompt, listPrompts } from './prompts.js';
import { completeResourceArgument, listResources, listResourceTemplates, readResource } from './resources.js';

import {
  PARAMETER_MAPPINGS,
  REVERSE_PARAMETER_MAPPINGS,
  normalizeParameters,
  convertCamelToSnakeCase,
  validatePath,
  createErrorResponse,
  isGodot44OrLater,
  DEFAULT_GODOT_VERSION,
  parseGodotNetSdkVersion,
  generateGodotProjectFeatures,
  generateCsprojContent,
  generateCsharpScriptSource,
  toDotnetIdentifier,
  isValidCsharpIdentifier,
  parseGodotScriptDiagnostics,
  GODOT_ROOT_CERTIFICATE_ERROR,
  collectGdPaths,
  type OperationParams,
  type ScriptDiagnostic,
} from './utils.js';

// Check if debug mode is enabled
const DEBUG_MODE: boolean = process.env.DEBUG === 'true';

const ALLOWED_PROJECT_ROOTS: string[] = (process.env.GODOT_MCP_ALLOWED_DIRS || '')
  .split(process.platform === 'win32' ? /[;,]/ : /[:,]/)
  .map(p => p.trim())
  .filter(p => p.length > 0)
  .map(p => resolve(p));

const execFileAsync = promisify(execFile);

// Derive __filename and __dirname in ESM
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const packageVersion: string = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8')).version;

function isCliEntry(entryPath: string | undefined): boolean {
  try {
    return !!entryPath && realpathSync(entryPath) === realpathSync(__filename);
  } catch {
    return false;
  }
}

/**
 * Interface representing a running Godot process
 */
interface GodotOutput {
  projectPath: string;
  output: string[];
  errors: string[];
  outputOffset: number;
  errorOffset: number;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stopRequested: boolean;
}

interface GodotProcess extends GodotOutput {
  process: ChildProcessWithoutNullStreams;
  closed: Promise<void>;
  connectionAbort: AbortController;
  port: number;
  cleanupError?: Error;
}

async function availableInteractionPort(preferred: number): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(preferred, '127.0.0.1', resolve);
  });
  const address = probe.address();
  await new Promise<void>((resolve, reject) => {
    probe.close(error => error ? reject(error) : resolve());
  });
  if (!address || typeof address === 'string') throw new Error('Could not allocate a loopback interaction port.');
  return address.port;
}

function captureProcessLines(stream: Readable, append: (lines: string[]) => void): void {
  let partial = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => {
    const parts = chunk.split('\n');
    parts[0] = partial + parts[0];
    partial = parts.pop()!.slice(0, 4097);
    if (parts.length) append(parts.map(line => line.replace(/\r$/, '')));
  });
  stream.once('end', () => {
    if (partial.length) append([partial.replace(/\r$/, '')]);
  });
}

/**
 * Interface for server configuration
 */
interface GodotServerConfig {
  godotPath?: string;
  debugMode?: boolean;
  godotDebugMode?: boolean;
  strictPathValidation?: boolean; // New option to control path validation behavior
  toolMode?: ToolMode; // 'compact' lists two routing tools instead of every operation
}

/**
 * Interface for a TCP connection to the running game
 */
interface GameConnection {
  socket: Socket | null;
  connected: boolean;
  responseBuffer: string;
  pendingRequests: Map<number, (value: any) => void>;
}

interface InteractionAutoload {
  projectPath: string;
  projectFile: string;
  script: string;
  setting: string;
  original: string;
  installed: string;
  addedSection: boolean;
}

function findAutoloadSection(config: string) {
  let section: { header: number; body: number; end: number } | undefined;
  for (const match of config.matchAll(/^[\t \uFEFF]*\[([^\]\r\n]+)\][\t ]*(?:;[^\r\n]*)?(?:\r?\n|$)/gm)) {
    if (section) {
      section.end = match.index!;
      break;
    }
    if (match[1] === 'autoload') {
      section = { header: match.index!, body: match.index! + match[0].length, end: config.length };
    }
  }
  return section;
}

function replaceProjectConfig(file: string, content: string, previous: string): void {
  const temporary = join(dirname(file), `.mcp-${randomUUID()}.tmp`);
  const fd = openSync(temporary, 'wx', statSync(file).mode);
  try {
    try {
      writeFileSync(fd, content, 'utf8');
    } finally {
      closeSync(fd);
    }
    if (readFileSync(file, 'utf8') !== previous) throw new Error('project.godot changed while updating its autoload.');
    renameSync(temporary, file);
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

/** Size and modification time of an executable, or '' for a command name looked up on PATH. */
function executableStamp(path: string): string {
  const stat = statSync(path, { throwIfNoEntry: false });
  return stat ? `${stat.size}:${stat.mtimeMs}` : '';
}

/**
 * Main server class for the Godot MCP server
 */
export class GodotServer {
  private server: Server;
  private activeProcess: GodotProcess | null = null;
  private lastOutput: GodotOutput | null = null;
  private projectChange: Promise<void> = Promise.resolve();
  /** Headless editors serving the GDScript language server, one per project, closed when idle. */
  private lspSessions = new GdscriptLspPool();
  private shuttingDown = false;
  private godotPath: string | null = null;
  private readonly activeImports = new Map<string, ReturnType<GodotServer['runProjectImport']>>();
  private operationsScriptPath: string;
  private interactionScriptPath: string;
  private validateScriptPath: string;
  private validatedPaths: Map<string, boolean> = new Map();
  /** `godot --version` output, kept while the executable's size and modification time are unchanged. */
  private versionCache: { path: string; stamp: string; version: string } | null = null;
  private uidUpdates = new Map<string, Promise<string>>();
  private strictPathValidation: boolean = false;
  private readonly debugMode: boolean;
  private readonly godotDebugMode: boolean;
  private readonly toolMode: ToolMode;
  private catalog!: ToolCatalog;
  private gameConnection: GameConnection = {
    socket: null,
    connected: false,
    responseBuffer: '',
    pendingRequests: new Map(),
  };
  private interactionAutoload: InteractionAutoload | null = null;
  private nextRequestId: number = 1;
  private lastErrorIndex: number = 0;
  private lastLogIndex: number = 0;
  // get_debug_output and stop_project keep their own read position, apart from game_get_logs and game_get_errors.
  private debugOutputCursor: number = 0;
  private debugErrorCursor: number = 0;
  private readonly INTERACTION_PORT = 9090;
  private readonly AUTOLOAD_NAME = 'McpInteractionServer';

  constructor(config?: GodotServerConfig) {
    // Apply configuration if provided
    this.debugMode = config?.debugMode ?? DEBUG_MODE;
    this.godotDebugMode = config?.godotDebugMode ?? this.debugMode;
    this.toolMode = config?.toolMode ?? parseToolMode(process.env.GODOT_MCP_TOOL_MODE);

    if (config) {
      if (config.strictPathValidation !== undefined) {
        this.strictPathValidation = config.strictPathValidation;
      }

      // Store and validate custom Godot path if provided
      if (config.godotPath) {
        const normalizedPath = normalize(config.godotPath);
        this.godotPath = normalizedPath;
        this.logDebug(`Custom Godot path provided: ${this.godotPath}`);

        // Validate immediately with sync check
        if (!this.isValidGodotPathSync(this.godotPath)) {
          console.warn(`[SERVER] Invalid custom Godot path provided: ${this.godotPath}`);
          this.godotPath = null; // Reset to trigger auto-detection later
        }
      }
    }

    // Set the path to the operations script
    this.operationsScriptPath = join(__dirname, 'scripts', 'godot_operations.gd');
    this.interactionScriptPath = join(__dirname, 'scripts', 'mcp_interaction_server.gd');
    this.validateScriptPath = join(__dirname, 'scripts', 'validate_script.gd');
    this.logDebug(`Operations script path: ${this.operationsScriptPath}`);

    // Initialize the MCP server
    this.server = new Server(
      {
        name: 'godot-mcp',
        version: packageVersion,
      },
      {
        capabilities: {
          tools: {},
          resources: {},
          prompts: {},
          completions: {},
        },
        instructions: serverInstructions(this.toolMode),
      }
    );

    // Set up tool handlers
    this.setupToolHandlers();

    // Error handling
    this.server.onerror = (error) => console.error('[MCP Error]', error);
  }

  /**
   * Log debug messages if debug mode is enabled
   * Using stderr instead of stdout to avoid interfering with JSON-RPC communication
   */
  private logDebug(message: string): void {
    if (this.debugMode) {
      console.error(`[DEBUG] ${message}`);
    }
  }


  /**
   * Synchronous validation for constructor use
   * This is a quick check that only verifies file existence, not executable validity
   * Full validation will be performed later in detectGodotPath
   * @param path Path to check
   * @returns True if the path exists or is 'godot' (which might be in PATH)
   */
  private isValidGodotPathSync(path: string): boolean {
    try {
      this.logDebug(`Quick-validating Godot path: ${path}`);
      return path === 'godot' || existsSync(path);
    } catch (error) {
      this.logDebug(`Invalid Godot path: ${path}, error: ${error}`);
      return false;
    }
  }

  /**
   * Validate if a Godot path is valid and executable
   */
  private async isValidGodotPath(path: string): Promise<boolean> {
    // Check cache first
    if (this.validatedPaths.has(path)) {
      return this.validatedPaths.get(path)!;
    }

    try {
      this.logDebug(`Validating Godot path: ${path}`);

      // Check if the file exists (skip for 'godot' which might be in PATH)
      if (path !== 'godot' && !existsSync(path)) {
        this.logDebug(`Path does not exist: ${path}`);
        this.validatedPaths.set(path, false);
        return false;
      }

      // Try to execute Godot with --version flag
      // Using execFileAsync with argument array to prevent command injection
      const stamp = executableStamp(path);
      const { stdout } = await execFileAsync(path, ['--version'], { windowsHide: true });
      this.versionCache = { path, stamp, version: stdout.trim() };

      this.logDebug(`Valid Godot path: ${path}`);
      this.validatedPaths.set(path, true);
      return true;
    } catch (error) {
      this.logDebug(`Invalid Godot path: ${path}, error: ${error}`);
      this.validatedPaths.set(path, false);
      return false;
    }
  }

  /**
   * The `godot --version` output of the configured executable. Starting Godot just to print its
   * version takes tens of milliseconds, so the answer is reused until the executable changes.
   */
  private async engineVersion(): Promise<string> {
    if (!this.godotPath) await this.detectGodotPath();
    const path = this.godotPath;
    if (!path) throw new Error('Could not find a valid Godot executable path');
    const stamp = executableStamp(path);
    const cached = this.versionCache;
    if (cached && cached.path === path && cached.stamp === stamp) return cached.version;
    const { stdout } = await execFileAsync(path, ['--version'], { windowsHide: true, timeout: 10_000 });
    const version = stdout.trim();
    this.versionCache = { path, stamp, version };
    return version;
  }

  /**
   * Detect the Godot executable path based on the operating system
   */
  private async detectGodotPath() {
    // If godotPath is already set and valid, use it
    if (this.godotPath && await this.isValidGodotPath(this.godotPath)) {
      this.logDebug(`Using existing Godot path: ${this.godotPath}`);
      return;
    }

    // Check environment variable next
    if (process.env.GODOT_PATH) {
      const normalizedPath = normalize(process.env.GODOT_PATH);
      this.logDebug(`Checking GODOT_PATH environment variable: ${normalizedPath}`);
      if (await this.isValidGodotPath(normalizedPath)) {
        this.godotPath = normalizedPath;
        this.logDebug(`Using Godot path from environment: ${this.godotPath}`);
        return;
      } else {
        this.logDebug(`GODOT_PATH environment variable is invalid`);
      }
    }

    // Auto-detect based on platform
    const osPlatform = process.platform;
    this.logDebug(`Auto-detecting Godot path for platform: ${osPlatform}`);

    const possiblePaths: string[] = [
      'godot', // Check if 'godot' is in PATH first
    ];

    // Add platform-specific paths
    if (osPlatform === 'darwin') {
      possiblePaths.push(
        '/Applications/Godot.app/Contents/MacOS/Godot',
        '/Applications/Godot_4.app/Contents/MacOS/Godot',
        `${process.env.HOME}/Applications/Godot.app/Contents/MacOS/Godot`,
        `${process.env.HOME}/Applications/Godot_4.app/Contents/MacOS/Godot`,
        `${process.env.HOME}/Library/Application Support/Steam/steamapps/common/Godot Engine/Godot.app/Contents/MacOS/Godot`
      );
    } else if (osPlatform === 'win32') {
      possiblePaths.push(
        'C:\\Program Files\\Godot\\Godot.exe',
        'C:\\Program Files (x86)\\Godot\\Godot.exe',
        'C:\\Program Files\\Godot_4\\Godot.exe',
        'C:\\Program Files (x86)\\Godot_4\\Godot.exe',
        `${process.env.USERPROFILE}\\Godot\\Godot.exe`
      );
    } else if (osPlatform === 'linux') {
      possiblePaths.push(
        '/usr/bin/godot',
        '/usr/local/bin/godot',
        '/snap/bin/godot',
        `${process.env.HOME}/.local/bin/godot`
      );
    }

    // Try each possible path
    for (const path of possiblePaths) {
      const normalizedPath = normalize(path);
      if (await this.isValidGodotPath(normalizedPath)) {
        this.godotPath = normalizedPath;
        this.logDebug(`Found Godot at: ${normalizedPath}`);
        return;
      }
    }

    // If we get here, we couldn't find Godot
    this.logDebug(`Warning: Could not find Godot in common locations for ${osPlatform}`);
    console.error(`[SERVER] Could not find Godot in common locations for ${osPlatform}`);
    console.error(`[SERVER] Set GODOT_PATH=/path/to/godot environment variable or pass { godotPath: '/path/to/godot' } in the config to specify the correct path.`);

    if (this.strictPathValidation) {
      // In strict mode, throw an error
      throw new Error(`Could not find a valid Godot executable. Set GODOT_PATH or provide a valid path in config.`);
    } else {
      // Fallback to a default path in non-strict mode; this may not be valid and requires user configuration for reliability
      if (osPlatform === 'win32') {
        this.godotPath = normalize('C:\\Program Files\\Godot\\Godot.exe');
      } else if (osPlatform === 'darwin') {
        this.godotPath = normalize('/Applications/Godot.app/Contents/MacOS/Godot');
      } else {
        this.godotPath = normalize('/usr/bin/godot');
      }

      this.logDebug(`Using default path: ${this.godotPath}, but this may not work.`);
      console.error(`[SERVER] Using default path: ${this.godotPath}, but this may not work.`);
      console.error(`[SERVER] This fallback behavior will be removed in a future version. Set strictPathValidation: true to opt-in to the new behavior.`);
    }
  }

  /**
   * Set a custom Godot path
   * @param customPath Path to the Godot executable
   * @returns True if the path is valid and was set, false otherwise
   */
  public async setGodotPath(customPath: string): Promise<boolean> {
    if (!customPath) {
      return false;
    }

    // Normalize the path to ensure consistent format across platforms
    // (e.g., backslashes to forward slashes on Windows, resolving relative paths)
    const normalizedPath = normalize(customPath);
    if (await this.isValidGodotPath(normalizedPath)) {
      this.godotPath = normalizedPath;
      this.logDebug(`Godot path set to: ${normalizedPath}`);
      return true;
    }

    this.logDebug(`Failed to set invalid Godot path: ${normalizedPath}`);
    return false;
  }

  /**
   * Inject the interaction server script into the Godot project
   */
  private injectInteractionServer(projectPath: string): void {
    const projectFile = realpathSync(join(projectPath, 'project.godot'));
    if (!isPathWithinRoot(projectFile, projectPath)) throw new Error('project.godot is outside the project directory.');
    const original = readFileSync(projectFile, 'utf8');
    const section = findAutoloadSection(original);
    if (section && /^[ \t]*McpInteractionServer[ \t]*=/m.test(original.slice(section.body, section.end))) return;

    let script = join(realpathSync(projectPath), 'mcp_interaction_server.gd');
    if (lstatSync(script, { throwIfNoEntry: false }) || lstatSync(script + '.uid', { throwIfNoEntry: false })) {
      script = join(dirname(script), 'mcp_interaction_server_' + randomUUID() + '.gd');
    }
    const setting = this.AUTOLOAD_NAME + '="*res://' + basename(script) + '"';
    const newline = original.includes('\r\n') ? '\r\n' : '\n';
    const at = section?.body ?? original.length;
    const prefix = original.slice(0, at);
    const separator = prefix && !prefix.endsWith('\n') ? newline : '';
    const installed = prefix + separator + (section ? '' : '[autoload]' + newline) +
      setting + newline + original.slice(at);

    copyFileSync(this.interactionScriptPath, script, constants.COPYFILE_EXCL);
    try {
      replaceProjectConfig(projectFile, installed, original);
    } catch (error) {
      unlinkSync(script);
      throw error;
    }
    this.interactionAutoload = { projectPath: resolve(projectPath), projectFile, script, setting, original, installed, addedSection: !section };
  }

  private removeInteractionServer(projectPath: string): void {
    const injection = this.interactionAutoload;
    if (!injection || injection.projectPath !== resolve(projectPath)) return;
    const { projectFile, script, setting } = injection;
    let config = '';
    if (existsSync(projectFile)) {
      if (!isPathWithinRoot(projectFile, projectPath)) throw new Error('project.godot moved outside the project directory.');
      const current = readFileSync(projectFile, 'utf8');
      config = current;
      if (current === injection.installed) {
        config = injection.original;
      } else {
        const section = findAutoloadSection(current);
        if (section) {
          const body = current.slice(section.body, section.end);
          const lines = body.match(/[^\n]*\n|[^\n]+$/g) ?? [];
          const index = lines.findIndex(line => line.trim() === setting);
          if (index >= 0) {
            lines.splice(index, 1);
            const remaining = lines.join('');
            const cut = injection.addedSection && !remaining.trim() ? section.header : section.body;
            config = current.slice(0, cut) + remaining + current.slice(section.end);
          }
        }
      }
      if (config !== current) replaceProjectConfig(projectFile, config, current);
    }

    if (isPathWithinRoot(script, projectPath) && lstatSync(script, { throwIfNoEntry: false })?.isFile() &&
        readFileSync(script).equals(readFileSync(this.interactionScriptPath))) {
      const uidFile = script + '.uid';
      const uidStat = lstatSync(uidFile, { throwIfNoEntry: false });
      const uid = uidStat?.isFile() && uidStat.size < 128 ? readFileSync(uidFile, 'utf8').trim() : '';
      const validUid = /^uid:\/\/[a-z0-9]+$/.test(uid);
      if (!config.includes('res://' + basename(script)) && !(validUid && config.includes(uid))) {
        if (validUid) unlinkSync(uidFile);
        unlinkSync(script);
      }
    }
    this.interactionAutoload = null;
  }

  /**
   * Connect to the game's TCP interaction server with retries
   */
  private async connectToGame(run: GodotProcess, timeoutMs?: number): Promise<boolean> {
    const { signal } = run.connectionAbort;
    const deadline = performance.now() + (timeoutMs ?? 7000);
    // A refused local connection fails within milliseconds, so trying often costs little and
    // game tools work as soon as the game listens.
    const retryDelay = 100;

    for (let attempt = 1; performance.now() < deadline; attempt++) {
      if (this.activeProcess !== run || signal.aborted) {
        this.logDebug('Game process no longer running, aborting connection');
        return false;
      }

      try {
        return await new Promise<boolean>((resolve, reject) => {
          const socket = createConnection({ host: '127.0.0.1', port: run.port, signal }, () => {
            if (this.activeProcess !== run || signal.aborted) {
              socket.destroy();
              resolve(false);
              return;
            }
            this.gameConnection.socket = socket;
            this.gameConnection.connected = true;
            this.gameConnection.responseBuffer = '';
            this.gameConnection.pendingRequests.clear();
            this.logDebug(`Connected to game interaction server (attempt ${attempt})`);
            console.error(`[SERVER] Connected to game interaction server on port ${run.port}`);

            socket.setEncoding('utf8');
            socket.on('data', (data: string) => {
              if (this.gameConnection.socket !== socket) return;
              // Search only the new chunk for line ends: rescanning the whole buffer made a
              // multi-megabyte response, such as a screenshot, cost quadratic time.
              let start = 0;
              for (let end = data.indexOf('\n'); end >= 0; end = data.indexOf('\n', start)) {
                const line = (this.gameConnection.responseBuffer + data.slice(start, end)).trim();
                this.gameConnection.responseBuffer = '';
                start = end + 1;
                if (line.length > 0) {
                  try {
                    const parsed = JSON.parse(line);
                    this.resolveGameResponse(parsed);
                  } catch (e) {
                    this.logDebug(`Failed to parse game response: ${line}`);
                  }
                }
              }
              this.gameConnection.responseBuffer += data.slice(start);
            });

            socket.on('close', () => {
              if (this.gameConnection.socket !== socket) return;
              this.logDebug('Game interaction connection closed');
              this.gameConnection.connected = false;
              this.gameConnection.socket = null;
              this.rejectAllPending({ error: 'Connection closed' });
            });

            socket.on('error', (err: Error) => {
              this.logDebug(`Game interaction socket error: ${err.message}`);
            });

            resolve(true);
          });

          socket.on('error', (err: Error) => {
            reject(err);
          });
        });

      } catch (err) {
        if (signal.aborted) return false;
        this.logDebug(`Connection attempt ${attempt} failed: ${err}`);
        const remaining = deadline - performance.now();
        if (remaining > 0) await delay(Math.min(retryDelay, remaining), undefined, { signal, ref: false });
      }
    }

    console.error('[SERVER] Game interaction server did not connect before the deadline');
    return false;
  }

  /**
   * Disconnect from the game interaction server
   */
  private disconnectFromGame(): void {
    if (this.gameConnection.socket) {
      this.gameConnection.socket.destroy();
      this.gameConnection.socket = null;
    }
    this.gameConnection.connected = false;
    this.gameConnection.responseBuffer = '';
    this.rejectAllPending({ error: 'Disconnected' });
  }

  private rejectAllPending(response: any): void {
    for (const resolver of this.gameConnection.pendingRequests.values()) {
      resolver(response);
    }
    this.gameConnection.pendingRequests.clear();
  }

  private resolveGameResponse(parsed: any): void {
    const pending = this.gameConnection.pendingRequests;
    if (pending.size === 0) return;
    let id: number | undefined;
    if (parsed && typeof parsed.id === 'number') {
      if (!pending.has(parsed.id)) return;
      id = parsed.id;
    } else {
      id = pending.keys().next().value;
    }
    if (id === undefined) return;
    const resolver = pending.get(id)!;
    pending.delete(id);
    resolver(parsed);
  }

  /**
   * Send a command to the running game and wait for a response
   */
  private async sendGameCommand(command: string, params: Record<string, any> = {}, timeoutMs: number = 10000): Promise<any> {
    if (!this.gameConnection.connected || !this.gameConnection.socket) {
      throw new Error('Not connected to game interaction server. Is the game running?');
    }

    const id = this.nextRequestId++;
    const payload = JSON.stringify({ command, params, id }) + '\n';

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.gameConnection.pendingRequests.delete(id);
        reject(new Error(`Game command '${command}' timed out after ${timeoutMs / 1000}s`));
      }, timeoutMs);

      this.gameConnection.pendingRequests.set(id, (response: any) => {
        clearTimeout(timeout);
        resolve(response);
      });

      this.gameConnection.socket!.write(payload);
    });
  }

  /**
   * Clean up resources when shutting down
   */
  private async cleanup() {
    this.shuttingDown = true;
    try {
      await this.withProjectChange(async () => {
        if (this.activeProcess) await this.terminateProject(this.activeProcess);
        if (this.interactionAutoload) this.removeInteractionServer(this.interactionAutoload.projectPath);
      });
    } finally {
      await this.lspSessions.closeAll();
      await this.server.close();
    }
  }

  private withProjectChange<T>(change: () => Promise<T>): Promise<T> {
    const result = this.projectChange.then(change);
    this.projectChange = result.then(() => {}, () => {});
    return result;
  }

  private async terminateProject(run: GodotProcess): Promise<void> {
    run.stopRequested = true;
    run.connectionAbort.abort();
    this.disconnectFromGame();
    const child = run.process;
    const running = () => child.exitCode === null && child.signalCode === null;
    if (running()) child.kill();

    const force = setTimeout(() => {
      if (running()) child.kill('SIGKILL');
    }, 3000);
    let deadline: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        deadline = setTimeout(() => reject(new Error('Timed out waiting for the Godot process to close.')), 8000);
      });
      await Promise.race([run.closed, timeout]);
      if (run.cleanupError) throw run.cleanupError;
    } finally {
      clearTimeout(force);
      clearTimeout(deadline);
    }
  }

  private async gameCommand(
    name: string,
    args: any,
    argsFn: (a: any) => Record<string, any>,
    timeoutMs?: number
  ): Promise<any> {
    if (!this.activeProcess) return createErrorResponse('No active Godot process. Use run_project first.');
    if (!this.gameConnection.connected) return createErrorResponse('Not connected to game interaction server.');
    args = normalizeParameters(args || {});
    try {
      const response = await this.sendGameCommand(name, argsFn(args), timeoutMs);
      if (response.error) return createErrorResponse(`${name} failed: ${response.error}`);
      return { content: [{ type: 'text', text: JSON.stringify(response) }] };
    } catch (error: any) {
      return createErrorResponse(`${name} failed: ${error?.message || 'Unknown error'}`);
    }
  }

  private async headlessOp(
    operation: string,
    args: any,
    argsFn: (a: any) => { projectPath: string; params: OperationParams }
  ): Promise<any> {
    args = normalizeParameters(args || {});
    const { projectPath, params } = argsFn(args);

    if (!projectPath) return createErrorResponse('projectPath is required.');
    if (!validatePath(projectPath)) return createErrorResponse('Invalid path.');

    const projectFile = join(projectPath, 'project.godot');
    if (!existsSync(projectFile)) return createErrorResponse(`Not a valid Godot project: ${projectPath}`);

    try {
      const { stdout } = await this.executeOperation(operation, params, projectPath);
      return { content: [{ type: 'text', text: `${operation} succeeded.\n\nOutput: ${stdout}` }] };
    } catch (error: any) {
      return createErrorResponse(`${operation} failed: ${error?.message || 'Unknown error'}`);
    }
  }

  /**
   * Execute a Godot operation using the operations script
   * @param operation The operation to execute
   * @param params The parameters for the operation
   * @param projectPath The path to the Godot project
   * @returns The stdout and stderr from the operation
   */
  private async executeOperation(
    operation: string,
    params: OperationParams,
    projectPath: string
  ): Promise<{ stdout: string; stderr: string }> {
    this.logDebug(`Executing operation: ${operation} in project: ${projectPath}`);
    this.logDebug(`Original operation params: ${JSON.stringify(params)}`);

    // Convert camelCase parameters to snake_case for Godot script
    const snakeCaseParams = convertCamelToSnakeCase(params);
    this.logDebug(`Converted snake_case params: ${JSON.stringify(snakeCaseParams)}`);


    // Ensure godotPath is set
    if (!this.godotPath) {
      await this.detectGodotPath();
      if (!this.godotPath) {
        throw new Error('Could not find a valid Godot executable path');
      }
    }

    try {
      // Serialize the snake_case parameters to a valid JSON string
      const paramsJson = JSON.stringify(snakeCaseParams);

      // Build argument array for execFile to prevent command injection
      // Using execFile with argument arrays avoids shell interpretation entirely
      const args = [
        '--headless',
        ...(operation === 'resave_resources' ? ['--editor'] : []),
        '--path',
        projectPath,  // Safe: passed as argument, not interpolated into shell command
        '--script',
        this.operationsScriptPath,
        operation,
        paramsJson,  // Safe: passed as argument, not interpreted by shell
      ];

      
      if (this.godotDebugMode) {
        args.push('--debug-godot');
      }

      this.logDebug(`Executing: ${this.godotPath} ${args.join(' ')}`);

      const { stdout, stderr } = await execFileAsync(this.engineExecutable(), args, {
        windowsHide: true,
        timeout: 120_000,
        maxBuffer: 8 * 1024 * 1024,
      });
      if (/^SCRIPT ERROR:/m.test(stderr)) throw new Error(stderr.trim());
      return { stdout, stderr };
    } catch (error: unknown) {
      if (error instanceof Error && 'code' in error) {
        const failure = error as Error & { code: unknown; signal?: string; killed?: boolean; stderr?: string };
        const reason = failure.killed ? 'was terminated' : `failed (${failure.signal || failure.code})`;
        const diagnostic = failure.stderr?.trim();
        throw new Error(`Godot ${reason}${diagnostic ? ': ' + diagnostic : '.'}`);
      }
      throw error;
    }
  }

  /**
   * Run the operations script and return its output whatever the exit code, for callers
   * such as batches that read per-operation results from the output. Parameters too long
   * for a command line go through a temporary file that the script reads as "@path".
   */
  private async runOperationProcess(
    operation: string,
    params: OperationParams,
    projectPath: string,
    timeoutMs: number,
  ): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
    if (!this.godotPath) {
      await this.detectGodotPath();
      if (!this.godotPath) throw new Error('Could not find a valid Godot executable path');
    }
    const json = JSON.stringify(convertCamelToSnakeCase(params));
    let paramsFile: string | null = null;
    if (json.length > 8000) {
      paramsFile = join(tmpdir(), `godot-mcp-params-${randomUUID()}.json`);
      writeFileSync(paramsFile, json, { encoding: 'utf8', mode: 0o600 });
    }
    const args = ['--headless', '--path', projectPath, '--script', this.operationsScriptPath, operation, paramsFile ? `@${paramsFile}` : json];
    if (this.godotDebugMode) args.push('--debug-godot');
    try {
      const { stdout, stderr } = await execFileAsync(this.engineExecutable(), args, {
        windowsHide: true, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024,
      });
      return { stdout, stderr, exitCode: 0 };
    } catch (error: any) {
      if (error?.killed) throw new Error(`Godot did not finish within ${Math.round(timeoutMs / 1000)} seconds.`);
      if (typeof error?.code !== 'number') throw error;
      return { stdout: error.stdout ?? '', stderr: error.stderr ?? '', exitCode: error.code };
    } finally {
      if (paramsFile) rmSync(paramsFile, { force: true });
    }
  }

  /**
   * Get the structure of a Godot project
   * @param projectPath Path to the Godot project
   * @returns Object representing the project structure
   */
  private async getProjectStructure(projectPath: string): Promise<any> {
    try {
      // Get top-level directories in the project
      const entries = readdirSync(projectPath, { withFileTypes: true });

      const structure: any = {
        scenes: [],
        scripts: [],
        assets: [],
        other: [],
      };

      for (const entry of entries) {
        if (entry.isDirectory()) {
          const dirName = entry.name.toLowerCase();

          // Skip hidden directories
          if (dirName.startsWith('.')) {
            continue;
          }

          // Count files in common directories
          if (dirName === 'scenes' || dirName.includes('scene')) {
            structure.scenes.push(entry.name);
          } else if (dirName === 'scripts' || dirName.includes('script')) {
            structure.scripts.push(entry.name);
          } else if (
            dirName === 'assets' ||
            dirName === 'textures' ||
            dirName === 'models' ||
            dirName === 'sounds' ||
            dirName === 'music'
          ) {
            structure.assets.push(entry.name);
          } else {
            structure.other.push(entry.name);
          }
        }
      }

      return structure;
    } catch (error) {
      this.logDebug(`Error getting project structure: ${error}`);
      return { error: 'Failed to get project structure' };
    }
  }

  /**
   * Find Godot projects in a directory
   * @param directory Directory to search
   * @param recursive Whether to search recursively
   * @returns Array of Godot projects
   */
  private findGodotProjects(directory: string, recursive: boolean): Array<{ path: string; name: string }> {
    const projects: Array<{ path: string; name: string }> = [];

    try {
      // Check if the directory itself is a Godot project
      const projectFile = join(directory, 'project.godot');
      if (existsSync(projectFile)) {
        projects.push({
          path: directory,
          name: basename(directory),
        });
      }

      // If not recursive, only check immediate subdirectories
      if (!recursive) {
        const entries = readdirSync(directory, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.isDirectory()) {
            const subdir = join(directory, entry.name);
            const projectFile = join(subdir, 'project.godot');
            if (existsSync(projectFile)) {
              projects.push({
                path: subdir,
                name: entry.name,
              });
            }
          }
        }
      } else {
        // Recursive search
        const entries = readdirSync(directory, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.isDirectory()) {
            const subdir = join(directory, entry.name);
            // Skip hidden directories
            if (entry.name.startsWith('.')) {
              continue;
            }
            // Check if this directory is a Godot project
            const projectFile = join(subdir, 'project.godot');
            if (existsSync(projectFile)) {
              projects.push({
                path: subdir,
                name: entry.name,
              });
            } else {
              // Recursively search this directory
              const subProjects = this.findGodotProjects(subdir, true);
              projects.push(...subProjects);
            }
          }
        }
      }
    } catch (error) {
      this.logDebug(`Error searching directory ${directory}: ${error}`);
    }

    return projects;
  }

  /**
   * Set up the tool handlers for the MCP server
   */
  private setupToolHandlers() {
    // Every operation the server can run. Full mode lists them all, compact mode lists two routing tools instead.
    const definitions = {
      tools: [
        {
          name: 'launch_editor',
          description: 'Launch Godot editor for a specific project',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: {
                type: 'string',
                description: 'Godot project path',
              },
            },
            required: ['projectPath'],
          },
        },
        {
          name: 'editor_bridge',
          description: 'Install, remove or check the editor plugin for live, undoable edits',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Godot project path' },
              action: { type: 'string', enum: ['install', 'uninstall', 'status'], description: 'What to do with the plugin' },
            },
            required: ['projectPath', 'action'],
          },
        },
        {
          name: 'editor_get_state',
          description: 'Read the open editor: scenes, the edited scene tree and the selection',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Godot project path' },
              includeTree: { type: 'boolean', default: true, description: 'Include the node tree of the edited scene' },
              maxNodes: { type: 'integer', minimum: 1, maximum: 2000, default: 200, description: 'Most nodes in the tree' },
            },
            required: ['projectPath'],
          },
        },
        {
          name: 'editor_edit',
          description: 'Edit the scene open in the editor as one undoable step, or undo, save',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Godot project path' },
              action: { type: 'string', enum: EDITOR_ACTIONS, description: 'apply runs operations as one undo step' },
              operations: {
                type: 'array',
                minItems: 1,
                maxItems: MAX_EDITOR_OPERATIONS,
                description: 'For apply: the edits, in order',
                items: {
                  type: 'object',
                  properties: {
                    op: { type: 'string', enum: ['set_property', 'add_node', 'remove_node', 'rename_node'] },
                    nodePath: { type: 'string', description: 'Node relative to the scene root; "." is the root' },
                    parentPath: { type: 'string', description: 'add_node: parent of the new node (default ".")' },
                    name: { type: 'string', description: 'add_node: name of the new node' },
                    type: { type: 'string', description: 'add_node: node class to create' },
                    instanceScenePath: { type: 'string', description: 'add_node: scene to instance instead of a type' },
                    properties: { type: 'object', description: 'add_node: properties of the new node' },
                    property: { type: 'string', description: 'set_property: property name' },
                    value: { description: 'set_property: value; {x, y} for vectors, "#rrggbb" for colors' },
                    newName: { type: 'string', description: 'rename_node: new name' },
                  },
                  required: ['op'],
                },
              },
              actionName: { type: 'string', description: 'Name of the undo step (default "MCP edit")' },
              scenePath: { type: 'string', description: 'Scene to open first (open_scene, apply)' },
              nodePaths: { type: 'array', items: { type: 'string' }, description: 'For select: nodes to select' },
            },
            required: ['projectPath', 'action'],
          },
        },
        {
          name: 'run_project',
          description: 'Run the Godot project and capture output',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: {
                type: 'string',
                description: 'Godot project path',
              },
              scene: {
                type: 'string',
                description: 'Optional: Specific scene to run',
              },
              headless: {
                type: 'boolean',
                description: 'Run without a display or audio output (default false)',
              },
              waitForBridge: { type: 'boolean', description: 'Wait for the running game bridge to answer before returning' },
              bridgeTimeoutMs: { type: 'integer', minimum: 1000, maximum: 30000, description: 'Bridge readiness deadline in milliseconds, default 10000' },
            },
            required: ['projectPath'],
          },
        },
        {
          name: 'get_debug_output',
          description: 'Get new output, errors and exit status for the latest project run',
          inputSchema: {
            type: 'object',
            properties: {
              outputCursor: { type: 'integer', minimum: 0, description: 'Optional output position to read from; 0 rereads retained output' },
              errorCursor: { type: 'integer', minimum: 0, description: 'Optional error position to read from; 0 rereads retained errors' },
              limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Maximum lines per stream, defaults to 200' },
            },
            required: [],
          },
        },
        {
          name: 'stop_project',
          description: 'Stop the currently running Godot project',
          inputSchema: {
            type: 'object',
            properties: {},
            required: [],
          },
        },
        {
          name: 'capture_movie',
          description: 'Record frames of the game at a fixed frame rate with Movie Maker',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Godot project path' },
              scenePath: { type: 'string', description: 'Scene to run (default: the main scene)' },
              frames: { type: 'integer', minimum: 1, maximum: MAX_MOVIE_FRAMES, default: 60, description: 'Frames to record' },
              fps: { type: 'integer', minimum: 1, maximum: MAX_MOVIE_FPS, default: 60, description: 'Frames per second of game time' },
              outputPath: { type: 'string', description: '.png for a PNG per frame, or .avi (default: a new temp folder)' },
              returnFrames: { type: 'integer', minimum: 0, maximum: MAX_RETURNED_FRAMES, default: 3, description: 'PNG frames to return as images, first to last' },
            },
            required: ['projectPath'],
          },
        },
        {
          name: 'get_godot_version',
          description: 'Get the installed Godot version',
          inputSchema: {
            type: 'object',
            properties: {},
            required: [],
          },
        },
        {
          name: 'lookup_godot_api',
          description: 'Search the installed Godot engine API and docs offline',
          inputSchema: {
            type: 'object',
            properties: {
              query: { type: 'string', minLength: 1, maxLength: 160, description: 'Type or member name, for example Node.add_child' },
              kind: { type: 'string', enum: ['class', 'method', 'property', 'signal'], description: 'Filter by symbol kind' },
              className: { type: 'string', minLength: 1, maxLength: 128, description: 'Restrict the lookup to this type and its inherited members' },
              limit: { type: 'integer', minimum: 1, maximum: 25, description: 'Result limit, default 10' },
            },
            required: ['query'],
          },
        },
        {
          name: 'run_project_tests',
          description: 'Run headless Godot project tests and summarize the results',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Godot project path' },
              framework: { type: 'string', enum: ['auto', 'gut', 'gdunit4'], description: 'Installed test framework, default auto' },
              testPaths: { type: 'array', minItems: 1, maxItems: 32, items: { type: 'string' }, description: 'Project-relative test files or directories' },
              timeoutMs: { type: 'integer', minimum: 1000, maximum: 600000, description: 'Total import and test time in milliseconds, default 120000' },
              importProject: { type: 'boolean', description: 'Refresh the Godot import cache first, default true' },
            },
            required: ['projectPath'],
          },
        },
        {
          name: 'get_project_diagnostics',
          description: 'Check imports, scripts and selected scenes, and summarize runtime errors',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Godot project path' },
              importProject: { type: 'boolean', description: 'Run a headless import before checking scripts, default true' },
              scope: { type: 'string', enum: ['changed', 'all'], description: 'GDScript scope, default changed in Git and all outside Git' },
              scenePaths: { type: 'array', minItems: 1, maxItems: MAX_SCENE_DIAGNOSTIC_PATHS, items: { type: 'string', maxLength: MAX_SCENE_DIAGNOSTIC_PATH_LENGTH }, description: 'Up to 12 project-relative or res:// scene paths (.tscn or .scn)' },
              scriptPaths: { type: 'array', minItems: 1, items: { type: 'string' }, description: 'Project-relative GDScript files to check instead of scope' },
              limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Maximum diagnostics per source, default 10' },
            },
            required: ['projectPath'],
          },
        },
        {
          name: 'list_projects',
          description: 'List Godot projects in a directory',
          inputSchema: {
            type: 'object',
            properties: {
              directory: {
                type: 'string',
                description: 'Directory to search for Godot projects',
              },
              recursive: {
                type: 'boolean',
                description: 'Whether to search recursively (default: false)',
              },
            },
            required: ['directory'],
          },
        },
        {
          name: 'get_project_info',
          description: 'Retrieve metadata about a Godot project',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: {
                type: 'string',
                description: 'Godot project path',
              },
            },
            required: ['projectPath'],
          },
        },
        {
          name: 'batch_scene_operations',
          description: 'Run several headless scene and resource edits in one Godot launch',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Godot project path' },
              operations: {
                type: 'array',
                minItems: 1,
                maxItems: MAX_BATCH_OPERATIONS,
                description: 'Edits in order; later ones see what earlier ones saved',
                items: {
                  type: 'object',
                  properties: {
                    tool: { type: 'string', enum: Object.keys(BATCH_TOOLS), description: 'Scene tool to run' },
                    args: { type: 'object', description: "That tool's arguments, without projectPath" },
                  },
                  required: ['tool'],
                },
              },
              stopOnError: { type: 'boolean', default: true, description: 'Skip the remaining edits after one fails' },
            },
            required: ['projectPath', 'operations'],
          },
        },
        {
          name: 'dotnet_build',
          description: 'Build a Godot C# project with dotnet and return compiler errors as data',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Godot project path' },
              buildFile: { type: 'string', description: 'Solution or .csproj to build, relative to the project (default: auto-detect)' },
              configuration: { type: 'string', enum: ['Debug', 'ExportDebug', 'ExportRelease'], default: 'Debug', description: 'Godot build configuration' },
              maxDiagnostics: { type: 'integer', minimum: 1, maximum: 500, default: 100, description: 'Most diagnostics to return, errors first' },
            },
            required: ['projectPath'],
          },
        },
        {
          name: 'create_scene',
          description: 'Create a new Godot scene file',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: {
                type: 'string',
                description: 'Godot project path',
              },
              scenePath: {
                type: 'string',
                description: 'Path where the scene file will be saved (relative to project)',
              },
              rootNodeType: {
                type: 'string',
                description: 'Type of the root node (e.g., Node2D, Node3D)',
              },
            },
            required: ['projectPath', 'scenePath'],
          },
        },
        {
          name: 'add_node',
          description: 'Add a node or linked scene instance to a saved scene',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: {
                type: 'string',
                description: 'Godot project path',
              },
              scenePath: {
                type: 'string',
                description: 'Scene file path (relative to project)',
              },
              parentNodePath: {
                type: 'string',
                description: 'Path to the parent node (e.g., "root" or "root/Player")',
              },
              nodeType: {
                type: 'string',
                description: 'Node class, e.g. Sprite2D. Supply either nodeType or instanceScenePath.',
              },
              instanceScenePath: {
                type: 'string',
                description: 'Source .tscn or .scn path. Supply either instanceScenePath or nodeType.',
              },
              nodeName: {
                type: 'string',
                description: 'Name for the new node',
              },
              properties: {
                type: 'object',
                description: 'Properties to set on the new node or override on the instance root',
              },
            },
            required: ['projectPath', 'scenePath', 'nodeName'],
          },
        },
        {
          name: 'load_sprite',
          description: 'Load a sprite into a Sprite2D node',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: {
                type: 'string',
                description: 'Godot project path',
              },
              scenePath: {
                type: 'string',
                description: 'Scene file path (relative to project)',
              },
              nodePath: {
                type: 'string',
                description: 'Path to the Sprite2D node (e.g., "root/Player/Sprite2D")',
              },
              texturePath: {
                type: 'string',
                description: 'Path to the texture file (relative to project)',
              },
            },
            required: ['projectPath', 'scenePath', 'nodePath', 'texturePath'],
          },
        },
        {
          name: 'export_mesh_library',
          description: 'Export a scene as a MeshLibrary resource',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: {
                type: 'string',
                description: 'Godot project path',
              },
              scenePath: {
                type: 'string',
                description: 'Path to the scene file (.tscn) to export',
              },
              outputPath: {
                type: 'string',
                description: 'Path where the mesh library (.res) will be saved',
              },
              meshItemNames: {
                type: 'array',
                items: {
                  type: 'string',
                },
                description: 'Optional: Names of specific mesh items to include (defaults to all)',
              },
            },
            required: ['projectPath', 'scenePath', 'outputPath'],
          },
        },
        {
          name: 'save_scene',
          description: 'Save changes to a scene file',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: {
                type: 'string',
                description: 'Godot project path',
              },
              scenePath: {
                type: 'string',
                description: 'Scene file path (relative to project)',
              },
              newPath: {
                type: 'string',
                description: 'Optional: New path to save the scene to (for creating variants)',
              },
            },
            required: ['projectPath', 'scenePath'],
          },
        },
        {
          name: 'get_uid',
          description: 'Get the UID for a specific file in a Godot project (for Godot 4.4+)',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: {
                type: 'string',
                description: 'Godot project path',
              },
              filePath: {
                type: 'string',
                description: 'Path to the file (relative to project) for which to get the UID',
              },
            },
            required: ['projectPath', 'filePath'],
          },
        },
        {
          name: 'update_project_uids',
          description: 'Update UID references by resaving resources (4.4+)',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: {
                type: 'string',
                description: 'Godot project path',
              },
            },
            required: ['projectPath'],
          },
        },
        {
          name: 'game_screenshot',
          description: 'Screenshot the running game (returns base64 PNG)',
          inputSchema: {
            type: 'object',
            properties: {},
            required: [],
          },
        },
        {
          name: 'game_click',
          description: 'Click at a position in the running Godot game window',
          inputSchema: {
            type: 'object',
            properties: {
              x: {
                type: 'number',
                description: 'X coordinate to click',
              },
              y: {
                type: 'number',
                description: 'Y coordinate to click',
              },
              button: {
                type: 'number',
                description: 'Mouse button (1=left, 2=right, 3=middle). Default: 1',
              },
            },
            required: ['x', 'y'],
          },
        },
        {
          name: 'game_key_press',
          description: 'Send a key press or input action to the running game',
          inputSchema: {
            type: 'object',
            properties: {
              key: {
                type: 'string',
                description: 'Key name (e.g. "W", "Space", "Escape", "Enter")',
              },
              action: {
                type: 'string',
                description: 'Godot input action name (e.g. "move_forward", "ui_accept")',
              },
              pressed: {
                type: 'boolean',
                description: 'Press (true) or release (false). Default: true (auto-release)',
              },
            },
            required: [],
          },
        },
        {
          name: 'game_mouse_move',
          description: 'Move the mouse in the running Godot game',
          inputSchema: {
            type: 'object',
            properties: {
              x: {
                type: 'number',
                description: 'Absolute X position',
              },
              y: {
                type: 'number',
                description: 'Absolute Y position',
              },
              relative_x: {
                type: 'number',
                description: 'Relative X movement',
              },
              relative_y: {
                type: 'number',
                description: 'Relative Y movement',
              },
            },
            required: ['x', 'y'],
          },
        },
        {
          name: 'game_get_ui',
          description: 'Get visible UI elements from the running game',
          inputSchema: {
            type: 'object',
            properties: {},
            required: [],
          },
        },
        {
          name: 'game_get_scene_tree',
          description: 'Get scene tree structure of the running game',
          inputSchema: {
            type: 'object',
            properties: {},
            required: [],
          },
        },
{
          name: 'game_eval',
          description: 'Execute GDScript in the running game. Use "return" for values.',
          inputSchema: {
            type: 'object',
            properties: {
              code: {
                type: 'string',
                description: 'GDScript code to execute. Use "return" to return values.',
              },
            },
            required: ['code'],
          },
        },
        {
          name: 'game_get_property',
          description: 'Get a property value from any node in the running game by its path',
          inputSchema: {
            type: 'object',
            properties: {
              nodePath: {
                type: 'string',
                description: 'Path to the node (e.g., "/root/Player", "/root/Main/Enemy")',
              },
              property: {
                type: 'string',
                description: 'Property name to get (e.g., "position", "health", "visible")',
              },
            },
            required: ['nodePath', 'property'],
          },
        },
        {
          name: 'game_set_property',
          description: 'Set a property on a node in the running game',
          inputSchema: {
            type: 'object',
            properties: {
              nodePath: {
                type: 'string',
                description: 'Path to the node',
              },
              property: {
                type: 'string',
                description: 'Property name to set',
              },
              value: {
                description: 'Value to set. Use objects for vectors/colors',
              },
              typeHint: {
                type: 'string',
                description: 'Optional type hint: "Vector2", "Vector3", "Color"',
              },
            },
            required: ['nodePath', 'property', 'value'],
          },
        },
        {
          name: 'game_call_method',
          description: 'Call a method on any node in the running game with optional arguments',
          inputSchema: {
            type: 'object',
            properties: {
              nodePath: {
                type: 'string',
                description: 'Path to the node',
              },
              method: {
                type: 'string',
                description: 'Method name to call',
              },
              args: {
                type: 'array',
                items: {},
                description: 'Optional array of arguments to pass to the method',
              },
            },
            required: ['nodePath', 'method'],
          },
        },
        {
          name: 'game_get_node_info',
          description: 'Get node info: class, properties, signals, methods, children',
          inputSchema: {
            type: 'object',
            properties: {
              nodePath: {
                type: 'string',
                description: 'Path to the node (e.g., "/root/Player")',
              },
            },
            required: ['nodePath'],
          },
        },
        {
          name: 'game_instantiate_scene',
          description: 'Load a PackedScene and add it as a child of a node in the running game',
          inputSchema: {
            type: 'object',
            properties: {
              scenePath: {
                type: 'string',
                description: 'Resource path to the scene (e.g., "res://scenes/enemy.tscn")',
              },
              parentPath: {
                type: 'string',
                description: 'Path to the parent node. Default: "/root"',
              },
            },
            required: ['scenePath'],
          },
        },
        {
          name: 'game_remove_node',
          description: 'Remove and free a node from the running game\'s scene tree',
          inputSchema: {
            type: 'object',
            properties: {
              nodePath: {
                type: 'string',
                description: 'Path to the node to remove',
              },
            },
            required: ['nodePath'],
          },
        },
        {
          name: 'game_change_scene',
          description: 'Switch to a different scene file in the running game',
          inputSchema: {
            type: 'object',
            properties: {
              scenePath: {
                type: 'string',
                description: 'Resource path to the scene (e.g., "res://scenes/levels/level2.tscn")',
              },
            },
            required: ['scenePath'],
          },
        },
        {
          name: 'game_pause',
          description: 'Pause or unpause the running game',
          inputSchema: {
            type: 'object',
            properties: {
              paused: {
                type: 'boolean',
                description: 'True to pause, false to unpause. Default: true',
              },
            },
            required: [],
          },
        },
        {
          name: 'game_performance',
          description: 'Get performance metrics (FPS, memory, draw calls)',
          inputSchema: {
            type: 'object',
            properties: {},
            required: [],
          },
        },
        {
          name: 'game_wait',
          description: 'Wait N frames in the running game',
          inputSchema: {
            type: 'object',
            properties: {
              frames: {
                type: 'number',
                description: 'Number of frames to wait. Default: 1',
              },
              frameType: {
                type: 'string',
                enum: ['render', 'physics'],
                description: 'Frame to wait on: "physics" (fixed 60Hz ticks) or "render". Default: render',
              },
            },
            required: [],
          },
        },
{
          name: 'read_scene',
          description: 'Read scene file as JSON node tree (headless)',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: {
                type: 'string',
                description: 'Godot project path',
              },
              scenePath: {
                type: 'string',
                description: 'Scene file path (relative to project)',
              },
            },
            required: ['projectPath', 'scenePath'],
          },
        },
        {
          name: 'modify_scene_node',
          description: 'Modify node properties in a scene file (headless)',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: {
                type: 'string',
                description: 'Godot project path',
              },
              scenePath: {
                type: 'string',
                description: 'Scene file path (relative to project)',
              },
              nodePath: {
                type: 'string',
                description: 'Path to the node within the scene (e.g., "root/Player/Sprite2D")',
              },
              properties: {
                type: 'object',
                description: 'Properties to set on the node as key-value pairs',
              },
            },
            required: ['projectPath', 'scenePath', 'nodePath', 'properties'],
          },
        },
        {
          name: 'remove_scene_node',
          description: 'Remove a node from a scene file (headless)',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: {
                type: 'string',
                description: 'Godot project path',
              },
              scenePath: {
                type: 'string',
                description: 'Scene file path (relative to project)',
              },
              nodePath: {
                type: 'string',
                description: 'Path to the node to remove (e.g., "root/Player/OldNode")',
              },
            },
            required: ['projectPath', 'scenePath', 'nodePath'],
          },
        },
{
          name: 'read_project_settings',
          description: 'Read project.godot as structured JSON',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: {
                type: 'string',
                description: 'Godot project path',
              },
            },
            required: ['projectPath'],
          },
        },
        {
          name: 'modify_project_settings',
          description: 'Modify a project.godot setting',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: {
                type: 'string',
                description: 'Godot project path',
              },
              section: {
                type: 'string',
                description: 'Section in project.godot (e.g., "application", "display", "rendering")',
              },
              key: {
                type: 'string',
                description: 'Setting key (e.g., "run/main_scene", "window/size/viewport_width")',
              },
              value: {
                type: 'string',
                description: 'Value to set (as a string, will be written as-is)',
              },
            },
            required: ['projectPath', 'section', 'key', 'value'],
          },
        },
        {
          name: 'import_project_assets',
          description: 'Import assets and refresh the global script class cache in headless Godot',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Path to the Godot project directory' },
            },
            required: ['projectPath'],
          },
        },
        {
          name: 'search_project_text',
          description: 'Find literal text in Godot source and return paths, lines, columns, and excerpts',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Path to the Godot project directory' },
              query: { type: 'string', minLength: 1, maxLength: 256, description: 'Literal text to find on a single line' },
              subdirectory: { type: 'string', description: 'Optional project-relative folder, such as scripts or res://scenes' },
              extensions: { type: 'array', items: { type: 'string', enum: SOURCE_EXTENSIONS }, minItems: 1, description: 'Optional subset of the supported text file extensions' },
              caseSensitive: { type: 'boolean', default: true, description: 'Match letter case exactly' },
              maxResults: { type: 'integer', minimum: 1, maximum: 200, default: 50, description: 'Maximum number of matching lines to return' },
            },
            required: ['projectPath', 'query'],
          },
        },
        {
          name: 'list_project_files',
          description: 'List project files, optionally filtered by extension',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: {
                type: 'string',
                description: 'Godot project path',
              },
              extensions: {
                type: 'array',
                items: { type: 'string' },
                description: 'Optional file extensions to filter by (e.g., [".gd", ".tscn"]). Include the dot.',
              },
              subdirectory: {
                type: 'string',
                description: 'Optional subdirectory to search in (e.g., "scripts/player")',
              },
            },
            required: ['projectPath'],
          },
        },
{
          name: 'game_connect_signal',
          description: 'Connect a signal from one node to a method on another node in the running game',
          inputSchema: {
            type: 'object',
            properties: {
              nodePath: { type: 'string', description: 'Path to the source node that emits the signal' },
              signalName: { type: 'string', description: 'Name of the signal to connect' },
              targetPath: { type: 'string', description: 'Path to the target node that receives the signal' },
              method: { type: 'string', description: 'Method name to call on the target node' },
            },
            required: ['nodePath', 'signalName', 'targetPath', 'method'],
          },
        },
        {
          name: 'game_disconnect_signal',
          description: 'Disconnect a signal connection in the running game',
          inputSchema: {
            type: 'object',
            properties: {
              nodePath: { type: 'string', description: 'Path to the source node' },
              signalName: { type: 'string', description: 'Name of the signal' },
              targetPath: { type: 'string', description: 'Path to the target node' },
              method: { type: 'string', description: 'Method name on the target' },
            },
            required: ['nodePath', 'signalName', 'targetPath', 'method'],
          },
        },
        {
          name: 'game_emit_signal',
          description: 'Emit a signal on a node in the running game, optionally with arguments',
          inputSchema: {
            type: 'object',
            properties: {
              nodePath: { type: 'string', description: 'Path to the node' },
              signalName: { type: 'string', description: 'Name of the signal to emit' },
              args: { type: 'array', items: {}, description: 'Optional arguments to pass with the signal' },
            },
            required: ['nodePath', 'signalName'],
          },
        },
        {
          name: 'game_play_animation',
          description: 'Control an AnimationPlayer node: play, stop, pause, or list animations',
          inputSchema: {
            type: 'object',
            properties: {
              nodePath: { type: 'string', description: 'Path to the AnimationPlayer node' },
              action: { type: 'string', description: 'Action: "play", "stop", "pause", or "get_list"' },
              animation: { type: 'string', description: 'Animation name (required for "play" action)' },
            },
            required: ['nodePath'],
          },
        },
        {
          name: 'game_tween_property',
          description: 'Tween a node property in the running game',
          inputSchema: {
            type: 'object',
            properties: {
              nodePath: { type: 'string', description: 'Path to the node' },
              property: { type: 'string', description: 'Property to tween (e.g., "position", "modulate")' },
              finalValue: { description: 'Target value. Use {x,y} for Vector2, {x,y,z} for Vector3, {r,g,b,a} for Color' },
              duration: { type: 'number', description: 'Duration in seconds. Default: 1.0' },
              transType: { type: 'number', description: 'Tween.TransitionType enum value. Default: 0 (LINEAR)' },
              easeType: { type: 'number', description: 'Tween.EaseType enum value. Default: 2 (IN_OUT)' },
            },
            required: ['nodePath', 'property', 'finalValue'],
          },
        },
        {
          name: 'game_get_nodes_in_group',
          description: 'Get all nodes belonging to a specific group in the running game',
          inputSchema: {
            type: 'object',
            properties: {
              group: { type: 'string', description: 'Group name (e.g., "enemies", "player", "checkpoints")' },
            },
            required: ['group'],
          },
        },
        {
          name: 'game_find_nodes_by_class',
          description: 'Find all nodes of a specific class type in the running game',
          inputSchema: {
            type: 'object',
            properties: {
              className: { type: 'string', description: 'Class name to search for (e.g., "CharacterBody3D", "Light3D")' },
              rootPath: { type: 'string', description: 'Root node path to start searching from. Default: "/root"' },
            },
            required: ['className'],
          },
        },
        {
          name: 'game_reparent_node',
          description: 'Move a node to a new parent in the running game\'s scene tree',
          inputSchema: {
            type: 'object',
            properties: {
              nodePath: { type: 'string', description: 'Path to the node to move' },
              newParentPath: { type: 'string', description: 'Path to the new parent node' },
              keepGlobalTransform: { type: 'boolean', description: 'Whether to keep the global transform. Default: true' },
            },
            required: ['nodePath', 'newParentPath'],
          },
        },
{
          name: 'attach_script',
          description: 'Attach a GDScript to a scene node (headless)',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Godot project path' },
              scenePath: { type: 'string', description: 'Scene file path (relative to project)' },
              nodePath: { type: 'string', description: 'Path to the node within the scene (e.g., "root/Player")' },
              scriptPath: { type: 'string', description: 'Path to the .gd script file (relative to project)' },
            },
            required: ['projectPath', 'scenePath', 'nodePath', 'scriptPath'],
          },
        },
        {
          name: 'create_resource',
          description: 'Create a .tres resource file (headless)',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Godot project path' },
              resourceType: { type: 'string', description: 'Godot class name (e.g., "StandardMaterial3D", "Theme", "Environment")' },
              resourcePath: { type: 'string', description: 'Where to save the .tres file (relative to project)' },
              properties: { type: 'object', description: 'Optional properties to set on the resource' },
            },
            required: ['projectPath', 'resourceType', 'resourcePath'],
          },
        },
        // File I/O tools
        {
          name: 'read_file',
          description: 'Read a project text file or line range with its original line endings',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Godot project path' },
              filePath: { type: 'string', description: 'Project-relative file path or res:// path' },
              startLine: { type: 'integer', minimum: 1, description: 'First line to return, starting at 1 (default: 1)' },
              lineCount: { type: 'integer', minimum: 1, description: 'Maximum number of lines to return (default: through end of file)' },
            },
            required: ['projectPath', 'filePath'],
          },
        },
        {
          name: 'write_file',
          description: 'Create or overwrite a text file in a Godot project',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Godot project path' },
              filePath: { type: 'string', description: 'Project-relative file path or res:// path' },
              content: { type: 'string', description: 'File content to write' },
            },
            required: ['projectPath', 'filePath', 'content'],
          },
        },
        {
          name: 'delete_file',
          description: 'Delete a file from a Godot project',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Godot project path' },
              filePath: { type: 'string', description: 'Project-relative file path or res:// path' },
            },
            required: ['projectPath', 'filePath'],
          },
        },
        {
          name: 'create_directory',
          description: 'Create a directory inside a Godot project',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Godot project path' },
              directoryPath: { type: 'string', description: 'Project-relative directory path or res:// path' },
            },
            required: ['projectPath', 'directoryPath'],
          },
        },
        // Error/Log capture tools
        {
          name: 'game_get_errors',
          description: 'Get new push_error/push_warning messages since last call',
          inputSchema: {
            type: 'object',
            properties: {
              cursor: { type: 'integer', minimum: 0, description: 'Optional absolute cursor from a previous response' },
              limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Maximum lines returned, defaults to 200' },
            },
            required: [],
          },
        },
        {
          name: 'game_get_logs',
          description: 'Get new print output from the running game since last call',
          inputSchema: {
            type: 'object',
            properties: {
              cursor: { type: 'integer', minimum: 0, description: 'Optional absolute cursor from a previous response' },
              limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Maximum lines returned, defaults to 200' },
            },
            required: [],
          },
        },
        // Enhanced input tools
        {
          name: 'game_key_hold',
          description: 'Hold a key down without auto-releasing',
          inputSchema: {
            type: 'object',
            properties: {
              key: { type: 'string', description: 'Key name (e.g. "W", "Space", "Shift")' },
              action: { type: 'string', description: 'Godot input action name (e.g. "move_forward")' },
            },
            required: [],
          },
        },
        {
          name: 'game_key_release',
          description: 'Release a previously held key',
          inputSchema: {
            type: 'object',
            properties: {
              key: { type: 'string', description: 'Key name to release' },
              action: { type: 'string', description: 'Godot input action name to release' },
            },
            required: [],
          },
        },
        {
          name: 'game_scroll',
          description: 'Send mouse scroll wheel event at position',
          inputSchema: {
            type: 'object',
            properties: {
              x: { type: 'number', description: 'X position for scroll event' },
              y: { type: 'number', description: 'Y position for scroll event' },
              direction: { type: 'string', description: '"up", "down", "left", or "right". Default: "up"' },
              amount: { type: 'number', description: 'Scroll amount (clicks). Default: 1' },
            },
            required: ['x', 'y'],
          },
        },
        {
          name: 'game_mouse_drag',
          description: 'Drag mouse between two points over N frames',
          inputSchema: {
            type: 'object',
            properties: {
              fromX: { type: 'number', description: 'Start X coordinate' },
              fromY: { type: 'number', description: 'Start Y coordinate' },
              toX: { type: 'number', description: 'End X coordinate' },
              toY: { type: 'number', description: 'End Y coordinate' },
              button: { type: 'number', description: 'Mouse button (1=left). Default: 1' },
              steps: { type: 'number', description: 'Number of frames for the drag. Default: 10' },
            },
            required: ['fromX', 'fromY', 'toX', 'toY'],
          },
        },
        {
          name: 'game_gamepad',
          description: 'Send gamepad button or axis input event',
          inputSchema: {
            type: 'object',
            properties: {
              type: { type: 'string', description: '"button" or "axis"' },
              index: { type: 'number', description: 'Button or axis index' },
              value: { type: 'number', description: 'Value: 0/1 for buttons, -1.0 to 1.0 for axes' },
              device: { type: 'number', description: 'Gamepad device index. Default: 0' },
            },
            required: ['type', 'index', 'value'],
          },
        },
        // Project management tools
        {
          name: 'create_project',
          description: 'Create a new Godot project from scratch',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Directory where the project will be created' },
              projectName: { type: 'string', description: 'Name of the project' },
              dotnet: { type: 'boolean', description: 'Scaffold a .NET (C#) project (.csproj + "C#" feature). Default: false' },
            },
            required: ['projectPath', 'projectName'],
          },
        },
        {
          name: 'create_csharp_script',
          description: 'Create a C# script file in a Godot .NET project',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Godot .NET project path (must contain a .csproj)' },
              scriptPath: { type: 'string', description: 'Script file path relative to project (e.g. "scripts/Player.cs")' },
              className: { type: 'string', description: 'C# class name. Default: derived from the file name' },
              baseClass: { type: 'string', description: 'Godot base class to extend. Default: Node' },
              namespaceName: { type: 'string', description: 'Optional C# namespace' },
              methods: { type: 'array', items: { type: 'string' }, description: 'Method stubs (e.g. _Ready, _Process) to include' },
              source: { type: 'string', description: 'Full source code (overrides template)' },
            },
            required: ['projectPath', 'scriptPath'],
          },
        },
        {
          name: 'manage_autoloads',
          description: 'Add, remove, or list autoloads in a Godot project',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Godot project path' },
              action: { type: 'string', description: '"list", "add", or "remove"' },
              name: { type: 'string', description: 'Autoload name (required for add/remove)' },
              path: { type: 'string', description: 'Script/scene path (required for add, e.g. "res://globals.gd")' },
            },
            required: ['projectPath', 'action'],
          },
        },
        {
          name: 'manage_input_map',
          description: 'Add, remove, or list input actions and bindings',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Godot project path' },
              action: { type: 'string', description: '"list", "add", or "remove"' },
              actionName: { type: 'string', description: 'Input action name (required for add/remove)' },
              key: { type: 'string', description: 'Key to bind (for add, e.g. "W", "Space")' },
              deadzone: { type: 'number', description: 'Deadzone for the action. Default: 0.5' },
            },
            required: ['projectPath', 'action'],
          },
        },
        {
          name: 'manage_export_presets',
          description: 'Create or modify export preset configuration',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Godot project path' },
              action: { type: 'string', description: '"list", "add", or "remove"' },
              name: { type: 'string', description: 'Preset name (required for add/remove)' },
              platform: { type: 'string', description: 'Platform (for add, e.g. "Windows Desktop", "Linux", "Web")' },
              runnable: { type: 'boolean', description: 'Whether this preset is runnable. Default: false' },
            },
            required: ['projectPath', 'action'],
          },
        },
        // Advanced runtime tools
        {
          name: 'game_get_camera',
          description: 'Get active camera position, rotation, and size',
          inputSchema: {
            type: 'object',
            properties: {},
            required: [],
          },
        },
        {
          name: 'game_set_camera',
          description: 'Move or rotate the active camera',
          inputSchema: {
            type: 'object',
            properties: {
              position: { type: 'object', description: '{x,y} or {x,y,z} for camera position' },
              rotation: { type: 'object', description: '{x,y,z} rotation in degrees' },
              zoom: { type: 'object', description: '{x,y} zoom for Camera2D' },
              fov: { type: 'number', description: 'Field of view for Camera3D' },
            },
            required: [],
          },
        },
        {
          name: 'game_raycast',
          description: 'Cast a ray and return collision results',
          inputSchema: {
            type: 'object',
            properties: {
              from: { type: 'object', description: 'Start point {x,y} or {x,y,z}' },
              to: { type: 'object', description: 'End point {x,y} or {x,y,z}' },
              collisionMask: { type: 'number', description: 'Collision mask. Default: 0xFFFFFFFF' },
            },
            required: ['from', 'to'],
          },
        },
        {
          name: 'game_get_audio',
          description: 'Get audio bus layout and playing streams',
          inputSchema: {
            type: 'object',
            properties: {},
            required: [],
          },
        },
        {
          name: 'game_spawn_node',
          description: 'Create a new node of any type at runtime',
          inputSchema: {
            type: 'object',
            properties: {
              type: { type: 'string', description: 'Node class name (e.g. "Sprite2D", "CharacterBody3D")' },
              name: { type: 'string', description: 'Name for the new node. Default: auto-generated' },
              parentPath: { type: 'string', description: 'Parent node path. Default: "/root"' },
              properties: { type: 'object', description: 'Properties to set on the new node' },
            },
            required: ['type'],
          },
        },
        // Shader, audio, navigation, tilemap, collision, environment tools
        {
          name: 'game_set_shader_param',
          description: 'Set a shader parameter on a node\'s material',
          inputSchema: {
            type: 'object',
            properties: {
              nodePath: { type: 'string', description: 'Path to the node with a ShaderMaterial' },
              paramName: { type: 'string', description: 'Shader parameter name' },
              value: { description: 'Value to set (number, object, array, etc.)' },
              typeHint: { type: 'string', description: 'Optional type hint (e.g. "Color", "Vector2")' },
            },
            required: ['nodePath', 'paramName', 'value'],
          },
        },
        {
          name: 'game_audio_play',
          description: 'Play, stop, or pause an AudioStreamPlayer node',
          inputSchema: {
            type: 'object',
            properties: {
              nodePath: { type: 'string', description: 'Path to AudioStreamPlayer/2D/3D node' },
              action: { type: 'string', description: 'Action: play, stop, pause, resume' },
              stream: { type: 'string', description: 'Optional res:// path to load a new stream' },
              volume: { type: 'number', description: 'Volume (linear 0-1)' },
              pitch: { type: 'number', description: 'Pitch scale' },
              bus: { type: 'string', description: 'Audio bus name' },
              fromPosition: { type: 'number', description: 'Start position in seconds' },
            },
            required: ['nodePath'],
          },
        },
        {
          name: 'game_audio_bus',
          description: 'Set volume, mute, or solo on an audio bus',
          inputSchema: {
            type: 'object',
            properties: {
              busName: { type: 'string', description: 'Bus name. Default: "Master"' },
              volume: { type: 'number', description: 'Volume (linear 0-1)' },
              mute: { type: 'boolean', description: 'Mute the bus' },
              solo: { type: 'boolean', description: 'Solo the bus' },
            },
            required: [],
          },
        },
        {
          name: 'game_navigate_path',
          description: 'Query a navigation path between two points',
          inputSchema: {
            type: 'object',
            properties: {
              start: { type: 'object', description: 'Start point {x,y} or {x,y,z}' },
              end: { type: 'object', description: 'End point {x,y} or {x,y,z}' },
              optimize: { type: 'boolean', description: 'Use string-pulling optimization. Default: true' },
            },
            required: ['start', 'end'],
          },
        },
        {
          name: 'game_tilemap',
          description: 'Get or set cells in a TileMapLayer node',
          inputSchema: {
            type: 'object',
            properties: {
              nodePath: { type: 'string', description: 'Path to TileMapLayer node' },
              action: { type: 'string', description: 'Action: set_cells, get_cell, erase_cells, get_used_cells' },
              x: { type: 'number', description: 'Cell X coordinate (for get_cell)' },
              y: { type: 'number', description: 'Cell Y coordinate (for get_cell)' },
              cells: { type: 'array', items: { type: 'object' }, description: 'Array of cell objects for set_cells/erase_cells' },
              sourceId: { type: 'number', description: 'Filter by source_id (for get_used_cells)' },
            },
            required: ['nodePath', 'action'],
          },
        },
        {
          name: 'game_add_collision',
          description: 'Add a collision shape to a physics body node',
          inputSchema: {
            type: 'object',
            properties: {
              parentPath: { type: 'string', description: 'Path to CollisionBody/Area node' },
              shapeType: { type: 'string', description: 'Shape: box, sphere/circle, capsule, cylinder, ray, segment' },
              shapeParams: { type: 'object', description: 'Shape dimensions (e.g. {radius, height})' },
              collisionLayer: { type: 'number', description: 'Collision layer bitmask' },
              collisionMask: { type: 'number', description: 'Collision mask bitmask' },
              disabled: { type: 'boolean', description: 'Start disabled' },
            },
            required: ['parentPath', 'shapeType'],
          },
        },
        {
          name: 'game_environment',
          description: 'Get or set environment and post-processing settings',
          inputSchema: {
            type: 'object',
            properties: {
              action: { type: 'string', description: 'Action: get or set. Default: set' },
              backgroundMode: { type: 'number', description: '0=clear, 1=custom_color, 2=sky, 3=canvas' },
              backgroundColor: { type: 'object', description: 'Background color {r,g,b,a}' },
              ambientLightColor: { type: 'object', description: 'Ambient light color {r,g,b,a}' },
              ambientLightEnergy: { type: 'number', description: 'Ambient light energy' },
              fogEnabled: { type: 'boolean', description: 'Enable fog' },
              fogDensity: { type: 'number', description: 'Fog density' },
              fogLightColor: { type: 'object', description: 'Fog light color {r,g,b,a}' },
              glowEnabled: { type: 'boolean', description: 'Enable glow' },
              glowIntensity: { type: 'number', description: 'Glow intensity' },
              glowBloom: { type: 'number', description: 'Glow bloom' },
              tonemapMode: { type: 'number', description: '0=linear, 1=reinhardt, 2=filmic, 3=aces' },
              ssaoEnabled: { type: 'boolean', description: 'Enable SSAO' },
              ssaoRadius: { type: 'number', description: 'SSAO radius' },
              ssaoIntensity: { type: 'number', description: 'SSAO intensity' },
              ssrEnabled: { type: 'boolean', description: 'Enable SSR' },
              brightness: { type: 'number', description: 'Brightness adjustment' },
              contrast: { type: 'number', description: 'Contrast adjustment' },
              saturation: { type: 'number', description: 'Saturation adjustment' },
            },
            required: [],
          },
        },
        // Group, timer, particles, animation, export, state, physics, joint, bone, theme, viewport, debug tools
        {
          name: 'game_manage_group',
          description: 'Add or remove a node from a group, or list groups',
          inputSchema: {
            type: 'object',
            properties: {
              nodePath: { type: 'string', description: 'Path to the node' },
              action: { type: 'string', description: 'Action: add, remove, get_groups, clear_group' },
              group: { type: 'string', description: 'Group name' },
            },
            required: ['action'],
          },
        },
        {
          name: 'game_create_timer',
          description: 'Create a Timer node with configuration',
          inputSchema: {
            type: 'object',
            properties: {
              parentPath: { type: 'string', description: 'Parent node path. Default: "/root"' },
              waitTime: { type: 'number', description: 'Timer duration in seconds. Default: 1.0' },
              oneShot: { type: 'boolean', description: 'One-shot mode. Default: false' },
              autostart: { type: 'boolean', description: 'Auto-start the timer. Default: false' },
              name: { type: 'string', description: 'Optional timer node name' },
            },
            required: [],
          },
        },
        {
          name: 'game_set_particles',
          description: 'Configure GPUParticles2D/3D node properties',
          inputSchema: {
            type: 'object',
            properties: {
              nodePath: { type: 'string', description: 'Path to GPUParticles node' },
              emitting: { type: 'boolean', description: 'Enable/disable emission' },
              amount: { type: 'number', description: 'Number of particles' },
              lifetime: { type: 'number', description: 'Particle lifetime in seconds' },
              oneShot: { type: 'boolean', description: 'One-shot mode' },
              speedScale: { type: 'number', description: 'Speed scale' },
              explosiveness: { type: 'number', description: 'Explosiveness ratio (0-1)' },
              randomness: { type: 'number', description: 'Randomness ratio (0-1)' },
              processMaterial: { type: 'object', description: 'ParticleProcessMaterial settings' },
            },
            required: ['nodePath'],
          },
        },
        {
          name: 'game_create_animation',
          description: 'Create an animation with tracks and keyframes',
          inputSchema: {
            type: 'object',
            properties: {
              nodePath: { type: 'string', description: 'Path to AnimationPlayer node' },
              animationName: { type: 'string', description: 'Name for the new animation' },
              length: { type: 'number', description: 'Animation length in seconds. Default: 1.0' },
              loopMode: { type: 'number', description: '0=none, 1=linear, 2=pingpong' },
              tracks: { type: 'array', items: { type: 'object' }, description: 'Array of track definitions' },
              library: { type: 'string', description: 'Animation library name. Default: ""' },
            },
            required: ['nodePath', 'animationName'],
          },
        },
        {
          name: 'export_project',
          description: 'Export a Godot project using a preset',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Godot project path' },
              presetName: { type: 'string', description: 'Export preset name' },
              outputPath: { type: 'string', description: 'Output file path for the exported build' },
              debug: { type: 'boolean', description: 'Use debug export. Default: false' },
            },
            required: ['projectPath', 'presetName', 'outputPath'],
          },
        },
        {
          name: 'game_serialize_state',
          description: 'Save or load node tree state as JSON',
          inputSchema: {
            type: 'object',
            properties: {
              nodePath: { type: 'string', description: 'Root node path. Default: "/root"' },
              action: { type: 'string', description: 'Action: save or load. Default: save' },
              data: { type: 'object', description: 'State data to restore (for load)' },
              maxDepth: { type: 'number', description: 'Max tree depth to serialize. Default: 5' },
            },
            required: [],
          },
        },
        {
          name: 'game_physics_body',
          description: 'Configure physics body properties (mass, velocity, etc.)',
          inputSchema: {
            type: 'object',
            properties: {
              nodePath: { type: 'string', description: 'Path to physics body node' },
              gravityScale: { type: 'number', description: 'Gravity scale' },
              mass: { type: 'number', description: 'Body mass' },
              linearVelocity: { type: 'object', description: 'Linear velocity {x,y} or {x,y,z}' },
              angularVelocity: { description: 'Angular velocity (float for 2D, {x,y,z} for 3D)' },
              linearDamp: { type: 'number', description: 'Linear damping' },
              angularDamp: { type: 'number', description: 'Angular damping' },
              friction: { type: 'number', description: 'Physics material friction' },
              bounce: { type: 'number', description: 'Physics material bounce' },
              freeze: { type: 'boolean', description: 'Freeze the body' },
              sleeping: { type: 'boolean', description: 'Put body to sleep' },
            },
            required: ['nodePath'],
          },
        },
        {
          name: 'game_create_joint',
          description: 'Create a physics joint between two bodies',
          inputSchema: {
            type: 'object',
            properties: {
              parentPath: { type: 'string', description: 'Parent node path for the joint' },
              jointType: { type: 'string', description: 'Joint type: pin_2d, spring_2d, groove_2d, pin_3d, hinge_3d, cone_3d, slider_3d' },
              nodeAPath: { type: 'string', description: 'Path to first body' },
              nodeBPath: { type: 'string', description: 'Path to second body' },
              stiffness: { type: 'number', description: 'Spring stiffness (spring_2d)' },
              damping: { type: 'number', description: 'Spring damping (spring_2d)' },
              length: { type: 'number', description: 'Length (spring_2d, groove_2d)' },
              softness: { type: 'number', description: 'Softness (pin_2d)' },
            },
            required: ['parentPath', 'jointType'],
          },
        },
        {
          name: 'game_bone_pose',
          description: 'Get or set bone poses on a Skeleton3D node',
          inputSchema: {
            type: 'object',
            properties: {
              nodePath: { type: 'string', description: 'Path to Skeleton3D node' },
              action: { type: 'string', description: 'Action: list, get, or set. Default: list' },
              boneIndex: { type: 'number', description: 'Bone index' },
              boneName: { type: 'string', description: 'Bone name (alternative to index)' },
              position: { type: 'object', description: 'Bone position {x,y,z}' },
              rotation: { type: 'object', description: 'Bone rotation quaternion {x,y,z,w}' },
              scale: { type: 'object', description: 'Bone scale {x,y,z}' },
            },
            required: ['nodePath'],
          },
        },
        {
          name: 'game_ui_theme',
          description: 'Apply theme overrides to a Control node',
          inputSchema: {
            type: 'object',
            properties: {
              nodePath: { type: 'string', description: 'Path to Control node' },
              overrides: { type: 'object', description: 'Theme overrides: {colors, constants, fontSizes}' },
            },
            required: ['nodePath', 'overrides'],
          },
        },
        {
          name: 'game_viewport',
          description: 'Create or configure a SubViewport node',
          inputSchema: {
            type: 'object',
            properties: {
              action: { type: 'string', description: 'Action: create, configure, or get' },
              parentPath: { type: 'string', description: 'Parent path (for create)' },
              nodePath: { type: 'string', description: 'SubViewport path (for configure/get)' },
              width: { type: 'number', description: 'Viewport width' },
              height: { type: 'number', description: 'Viewport height' },
              msaa: { type: 'number', description: 'MSAA level (0=disabled, 1=2x, 2=4x, 3=8x)' },
              transparentBg: { type: 'boolean', description: 'Transparent background' },
              name: { type: 'string', description: 'Viewport name (for create)' },
            },
            required: [],
          },
        },
        {
          name: 'game_debug_draw',
          description: 'Draw debug lines, spheres, or boxes in 3D',
          inputSchema: {
            type: 'object',
            properties: {
              action: { type: 'string', description: 'Action: line, sphere, box, or clear' },
              from: { type: 'object', description: 'Line start {x,y,z}' },
              to: { type: 'object', description: 'Line end {x,y,z}' },
              center: { type: 'object', description: 'Sphere/box center {x,y,z}' },
              radius: { type: 'number', description: 'Sphere radius. Default: 0.5' },
              size: { type: 'object', description: 'Box size {x,y,z}' },
              color: { type: 'object', description: 'Draw color {r,g,b,a}. Default: red' },
              duration: { type: 'number', description: 'Frames to persist (0=permanent)' },
            },
            required: ['action'],
          },
        },
        // Batch 1: Networking + Input + System + Signals + Script
        {
          name: 'game_http_request',
          description: 'HTTP GET/POST/PUT/DELETE with headers and body',
          inputSchema: {
            type: 'object',
            properties: {
              url: { type: 'string', description: 'Request URL' },
              method: { type: 'string', description: 'HTTP method: GET, POST, PUT, DELETE. Default: GET' },
              headers: { type: 'object', description: 'Request headers as key-value pairs' },
              body: { type: 'string', description: 'Request body string' },
              timeout: { type: 'number', description: 'Timeout in seconds. Default: 30' },
            },
            required: ['url'],
          },
        },
        {
          name: 'game_websocket',
          description: 'WebSocket client connect/disconnect/send messages',
          inputSchema: {
            type: 'object',
            properties: {
              action: { type: 'string', description: 'Action: connect, disconnect, send, status' },
              url: { type: 'string', description: 'WebSocket URL (for connect)' },
              message: { type: 'string', description: 'Message to send (for send)' },
            },
            required: ['action'],
          },
        },
        {
          name: 'game_multiplayer',
          description: 'ENet multiplayer create server/client/disconnect',
          inputSchema: {
            type: 'object',
            properties: {
              action: { type: 'string', description: 'Action: create_server, create_client, disconnect, status' },
              port: { type: 'number', description: 'Server port. Default: 7000' },
              address: { type: 'string', description: 'Server address for client. Default: 127.0.0.1' },
              maxClients: { type: 'number', description: 'Max clients for server. Default: 32' },
            },
            required: ['action'],
          },
        },
        {
          name: 'game_rpc',
          description: 'Call or configure RPC methods on nodes',
          inputSchema: {
            type: 'object',
            properties: {
              nodePath: { type: 'string', description: 'Path to the node' },
              action: { type: 'string', description: 'Action: call, configure' },
              method: { type: 'string', description: 'Method name' },
              args: { type: 'array', items: {}, description: 'Arguments for the RPC call' },
              mode: { type: 'string', description: 'RPC mode: any_peer, authority' },
              sync: { type: 'string', description: 'Sync mode: call_local, call_remote' },
              channel: { type: 'number', description: 'Transfer channel' },
            },
            required: ['nodePath', 'action', 'method'],
          },
        },
        {
          name: 'game_touch',
          description: 'Simulate touch press/release/drag and gestures',
          inputSchema: {
            type: 'object',
            properties: {
              action: { type: 'string', description: 'Action: press, release, drag' },
              x: { type: 'number', description: 'Touch X position' },
              y: { type: 'number', description: 'Touch Y position' },
              index: { type: 'number', description: 'Touch index. Default: 0' },
              toX: { type: 'number', description: 'Drag end X (for drag)' },
              toY: { type: 'number', description: 'Drag end Y (for drag)' },
              steps: { type: 'number', description: 'Drag steps. Default: 10' },
            },
            required: ['action', 'x', 'y'],
          },
        },
        {
          name: 'game_input_state',
          description: 'Query pressed keys, mouse position, connected pads',
          inputSchema: {
            type: 'object',
            properties: {
              action: { type: 'string', description: 'Action: query, warp_mouse, set_mouse_mode' },
              x: { type: 'number', description: 'Mouse X (for warp_mouse)' },
              y: { type: 'number', description: 'Mouse Y (for warp_mouse)' },
              mouseMode: { type: 'string', description: 'Mode: visible, hidden, captured, confined' },
            },
            required: [],
          },
        },
        {
          name: 'game_input_action',
          description: 'Manage runtime InputMap actions and strength',
          inputSchema: {
            type: 'object',
            properties: {
              action: { type: 'string', description: 'Action: set_strength, add_action, remove_action, list' },
              actionName: { type: 'string', description: 'Input action name' },
              strength: { type: 'number', description: 'Action strength 0.0-1.0' },
              key: { type: 'string', description: 'Key name (for add_action)' },
            },
            required: ['action'],
          },
        },
        {
          name: 'game_list_signals',
          description: 'List all signals on a node with connections',
          inputSchema: {
            type: 'object',
            properties: {
              nodePath: { type: 'string', description: 'Path to the node' },
            },
            required: ['nodePath'],
          },
        },
        {
          name: 'game_await_signal',
          description: 'Await a signal with timeout and return args',
          inputSchema: {
            type: 'object',
            properties: {
              nodePath: { type: 'string', description: 'Path to the node' },
              signalName: { type: 'string', description: 'Signal name to await' },
              timeout: { type: 'number', exclusiveMinimum: 0, maximum: 120, description: 'Real-time timeout in seconds. Default: 10' },
            },
            required: ['nodePath', 'signalName'],
          },
        },
        {
          name: 'game_script',
          description: 'Attach, detach, or get source of node scripts',
          inputSchema: {
            type: 'object',
            properties: {
              nodePath: { type: 'string', description: 'Path to the node' },
              action: { type: 'string', description: 'Action: attach, detach, get_source' },
              source: { type: 'string', description: 'GDScript source code (for attach)' },
              className: { type: 'string', description: 'Class the script extends' },
            },
            required: ['nodePath', 'action'],
          },
        },
        {
          name: 'game_window',
          description: 'Get/set window size, fullscreen, title, position',
          inputSchema: {
            type: 'object',
            properties: {
              action: { type: 'string', description: 'Action: get or set. Default: get' },
              width: { type: 'number', description: 'Window width' },
              height: { type: 'number', description: 'Window height' },
              fullscreen: { type: 'boolean', description: 'Fullscreen mode' },
              borderless: { type: 'boolean', description: 'Borderless mode' },
              title: { type: 'string', description: 'Window title' },
              position: { type: 'object', description: 'Window position {x, y}' },
              vsync: { type: 'boolean', description: 'Enable vsync' },
            },
            required: [],
          },
        },
        {
          name: 'game_os_info',
          description: 'Get platform, locale, screen, adapter, memory info',
          inputSchema: {
            type: 'object',
            properties: {},
            required: [],
          },
        },
        {
          name: 'game_time_scale',
          description: 'Get/set Engine.time_scale and timing info',
          inputSchema: {
            type: 'object',
            properties: {
              action: { type: 'string', description: 'Action: get or set. Default: get' },
              timeScale: { type: 'number', description: 'Time scale value (for set)' },
            },
            required: [],
          },
        },
        {
          name: 'game_process_mode',
          description: 'Set node process mode (pausable/always/disabled)',
          inputSchema: {
            type: 'object',
            properties: {
              nodePath: { type: 'string', description: 'Path to the node' },
              mode: { type: 'string', description: 'Mode: inherit, pausable, when_paused, always, disabled' },
            },
            required: ['nodePath', 'mode'],
          },
        },
        {
          name: 'game_world_settings',
          description: 'Get/set gravity, physics FPS, and world settings',
          inputSchema: {
            type: 'object',
            properties: {
              action: { type: 'string', description: 'Action: get or set. Default: get' },
              gravity: { type: 'number', description: 'Gravity magnitude' },
              gravityDirection: { type: 'object', description: 'Gravity direction vector {x,y,z}' },
              physicsFps: { type: 'number', description: 'Physics ticks per second' },
            },
            required: [],
          },
        },
        // Batch 2: 3D Rendering + Lighting + Sky + Physics
        {
          name: 'game_csg',
          description: 'Create/configure CSG nodes with boolean operations',
          inputSchema: {
            type: 'object',
            properties: {
              parentPath: { type: 'string', description: 'Parent node path' },
              action: { type: 'string', description: 'Action: create or configure' },
              csgType: { type: 'string', description: 'CSG type: box, sphere, cylinder, mesh, combiner' },
              nodePath: { type: 'string', description: 'Node path (for configure)' },
              operation: { type: 'string', description: 'Boolean op: union, intersection, subtraction' },
              size: { type: 'object', description: 'Size {x,y,z} (box)' },
              radius: { type: 'number', description: 'Radius (sphere/cylinder)' },
              height: { type: 'number', description: 'Height (cylinder)' },
              material: { type: 'string', description: 'Material resource path' },
              name: { type: 'string', description: 'Node name' },
            },
            required: ['action'],
          },
        },
        {
          name: 'game_multimesh',
          description: 'Create/configure MultiMeshInstance3D for instancing',
          inputSchema: {
            type: 'object',
            properties: {
              parentPath: { type: 'string', description: 'Parent node path' },
              action: { type: 'string', description: 'Action: create, set_instance, get_info' },
              nodePath: { type: 'string', description: 'Node path (for set_instance/get_info)' },
              meshType: { type: 'string', description: 'Mesh: box, sphere, cylinder, quad' },
              count: { type: 'number', description: 'Instance count' },
              index: { type: 'number', description: 'Instance index (for set_instance)' },
              transform: { type: 'object', description: 'Transform {origin:{x,y,z}, rotation:{x,y,z}}' },
              name: { type: 'string', description: 'Node name' },
            },
            required: ['action'],
          },
        },
        {
          name: 'game_procedural_mesh',
          description: 'Generate meshes via ArrayMesh from vertex data',
          inputSchema: {
            type: 'object',
            properties: {
              parentPath: { type: 'string', description: 'Parent node path' },
              vertices: { type: 'array', items: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 }, description: 'Vertex positions [[x,y,z],...]' },
              normals: { type: 'array', items: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 }, description: 'Vertex normals [[x,y,z],...]' },
              uvs: { type: 'array', items: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 }, description: 'UV coordinates [[u,v],...]' },
              indices: { type: 'array', items: { type: 'integer' }, description: 'Triangle indices [i0,i1,i2,...]' },
              name: { type: 'string', description: 'Node name' },
            },
            required: ['parentPath', 'vertices'],
          },
        },
        {
          name: 'game_light_3d',
          description: 'Create/configure 3D lights (directional/omni/spot)',
          inputSchema: {
            type: 'object',
            properties: {
              parentPath: { type: 'string', description: 'Parent node path' },
              action: { type: 'string', description: 'Action: create or configure' },
              lightType: { type: 'string', description: 'Type: directional, omni, spot' },
              nodePath: { type: 'string', description: 'Node path (for configure)' },
              color: { type: 'object', description: 'Light color {r,g,b}' },
              energy: { type: 'number', description: 'Light energy/intensity' },
              range: { type: 'number', description: 'Light range (omni/spot)' },
              shadows: { type: 'boolean', description: 'Enable shadow casting' },
              spotAngle: { type: 'number', description: 'Spot cone angle in degrees' },
              name: { type: 'string', description: 'Node name' },
            },
            required: ['action'],
          },
        },
        {
          name: 'game_mesh_instance',
          description: 'Create MeshInstance3D with primitive meshes',
          inputSchema: {
            type: 'object',
            properties: {
              parentPath: { type: 'string', description: 'Parent node path' },
              meshType: { type: 'string', description: 'Mesh: box, sphere, cylinder, capsule, plane, quad' },
              size: { type: 'object', description: 'Mesh size {x,y,z}' },
              radius: { type: 'number', description: 'Mesh radius' },
              height: { type: 'number', description: 'Mesh height' },
              material: { type: 'string', description: 'Material resource path or color hex' },
              name: { type: 'string', description: 'Node name' },
            },
            required: ['parentPath', 'meshType'],
          },
        },
        {
          name: 'game_gridmap',
          description: 'GridMap set/get/clear cells and query used cells',
          inputSchema: {
            type: 'object',
            properties: {
              nodePath: { type: 'string', description: 'Path to GridMap node' },
              action: { type: 'string', description: 'Action: set_cell, get_cell, clear, get_used' },
              x: { type: 'number', description: 'Cell X coordinate' },
              y: { type: 'number', description: 'Cell Y coordinate' },
              z: { type: 'number', description: 'Cell Z coordinate' },
              item: { type: 'number', description: 'MeshLibrary item index' },
              orientation: { type: 'number', description: 'Cell orientation index' },
            },
            required: ['nodePath', 'action'],
          },
        },
        {
          name: 'game_3d_effects',
          description: 'Create ReflectionProbe, Decal, or FogVolume',
          inputSchema: {
            type: 'object',
            properties: {
              parentPath: { type: 'string', description: 'Parent node path' },
              effectType: { type: 'string', description: 'Type: reflection_probe, decal, fog_volume' },
              size: { type: 'object', description: 'Effect size {x,y,z}' },
              intensity: { type: 'number', description: 'Effect intensity' },
              name: { type: 'string', description: 'Node name' },
            },
            required: ['parentPath', 'effectType'],
          },
        },
        {
          name: 'game_gi',
          description: 'Create/configure VoxelGI or LightmapGI',
          inputSchema: {
            type: 'object',
            properties: {
              parentPath: { type: 'string', description: 'Parent node path' },
              giType: { type: 'string', description: 'Type: voxel_gi or lightmap_gi' },
              size: { type: 'object', description: 'Extents size {x,y,z}' },
              name: { type: 'string', description: 'Node name' },
            },
            required: ['parentPath', 'giType'],
          },
        },
        {
          name: 'game_path_3d',
          description: 'Create Path3D/Curve3D and manage curve points',
          inputSchema: {
            type: 'object',
            properties: {
              parentPath: { type: 'string', description: 'Parent node path' },
              action: { type: 'string', description: 'Action: create, add_point, set_points, get_points' },
              nodePath: { type: 'string', description: 'Path3D node path (for add/set/get)' },
              points: { type: 'array', items: { type: 'object' }, description: 'Array of points [{x,y,z},...]' },
              point: { type: 'object', description: 'Single point {x,y,z}' },
              name: { type: 'string', description: 'Node name' },
            },
            required: ['action'],
          },
        },
        {
          name: 'game_sky',
          description: 'Create/configure Sky with procedural/physical sky',
          inputSchema: {
            type: 'object',
            properties: {
              action: { type: 'string', description: 'Action: create or configure' },
              skyType: { type: 'string', description: 'Type: procedural or physical' },
              topColor: { type: 'object', description: 'Sky top color {r,g,b}' },
              bottomColor: { type: 'object', description: 'Horizon bottom color {r,g,b}' },
              sunEnergy: { type: 'number', description: 'Sun energy/brightness' },
              groundColor: { type: 'object', description: 'Ground color {r,g,b}' },
            },
            required: ['action'],
          },
        },
        {
          name: 'game_camera_attributes',
          description: 'Configure DOF, exposure, auto-exposure on camera',
          inputSchema: {
            type: 'object',
            properties: {
              action: { type: 'string', description: 'Action: get or set' },
              dofBlurFar: { type: 'number', description: 'DOF far blur distance' },
              dofBlurNear: { type: 'number', description: 'DOF near blur distance' },
              dofBlurAmount: { type: 'number', description: 'DOF blur amount' },
              exposureMultiplier: { type: 'number', description: 'Exposure multiplier' },
              autoExposure: { type: 'boolean', description: 'Enable auto exposure' },
              autoExposureScale: { type: 'number', description: 'Auto exposure scale' },
            },
            required: [],
          },
        },
        {
          name: 'game_navigation_3d',
          description: 'Create/configure NavigationRegion3D and bake',
          inputSchema: {
            type: 'object',
            properties: {
              parentPath: { type: 'string', description: 'Parent node path' },
              action: { type: 'string', description: 'Action: create, bake, configure' },
              nodePath: { type: 'string', description: 'Node path (for bake/configure)' },
              cellSize: { type: 'number', description: 'Navigation cell size' },
              agentRadius: { type: 'number', description: 'Agent radius' },
              agentHeight: { type: 'number', description: 'Agent height' },
              name: { type: 'string', description: 'Node name' },
            },
            required: ['action'],
          },
        },
        {
          name: 'game_physics_3d',
          description: 'Area3D queries and point/shape intersection tests',
          inputSchema: {
            type: 'object',
            properties: {
              action: { type: 'string', description: 'Action: overlap, point_query, shape_query, ray' },
              nodePath: { type: 'string', description: 'Area3D/node path (for overlap)' },
              from: { type: 'object', description: 'Ray/point origin {x,y,z}' },
              to: { type: 'object', description: 'Ray end {x,y,z}' },
              collisionMask: { type: 'number', description: 'Collision mask bitmask' },
            },
            required: ['action'],
          },
        },
        // Batch 3: 2D Systems + Animation Advanced + Audio Effects
        {
          name: 'game_canvas',
          description: 'Create/configure CanvasLayer and CanvasModulate',
          inputSchema: {
            type: 'object',
            properties: {
              parentPath: { type: 'string', description: 'Parent node path' },
              action: { type: 'string', description: 'Action: create_layer, create_modulate, configure' },
              nodePath: { type: 'string', description: 'Node path (for configure)' },
              layer: { type: 'number', description: 'Canvas layer number' },
              offset: { type: 'object', description: 'CanvasLayer offset {x,y} (for configure)' },
              visible: { type: 'boolean', description: 'CanvasLayer visibility (for configure)' },
              color: { type: 'object', description: 'Modulate color {r,g,b,a}' },
              name: { type: 'string', description: 'Node name' },
            },
            required: ['action'],
          },
        },
        {
          name: 'game_canvas_draw',
          description: '2D drawing: line/rect/circle/polygon/text/clear',
          inputSchema: {
            type: 'object',
            properties: {
              parentPath: { type: 'string', description: 'Parent node path for draw node' },
              action: { type: 'string', description: 'Action: line, rect, circle, polygon, text, clear' },
              from: { type: 'object', description: 'Start point {x,y}' },
              to: { type: 'object', description: 'End point {x,y}' },
              center: { type: 'object', description: 'Center point {x,y}' },
              radius: { type: 'number', description: 'Circle radius' },
              rect: { type: 'object', description: 'Rectangle {x,y,w,h}' },
              points: { type: 'array', items: { type: 'object' }, description: 'Polygon points [{x,y},...]' },
              position: { type: 'object', description: 'Text position {x,y} (baseline, for text)' },
              text: { type: 'string', description: 'Text to draw' },
              fontSize: { type: 'number', description: 'Text font size. Default: 16' },
              color: { type: 'object', description: 'Draw color {r,g,b,a}' },
              width: { type: 'number', description: 'Line width. Default: 2' },
              filled: { type: 'boolean', description: 'Fill shape. Default: true' },
            },
            required: ['action'],
          },
        },
        {
          name: 'game_light_2d',
          description: 'Create/configure 2D lights and light occluders',
          inputSchema: {
            type: 'object',
            properties: {
              parentPath: { type: 'string', description: 'Parent node path' },
              action: { type: 'string', description: 'Action: create_point, create_directional, create_occluder' },
              nodePath: { type: 'string', description: 'Node path (for configure)' },
              color: { type: 'object', description: 'Light color {r,g,b,a}' },
              energy: { type: 'number', description: 'Light energy' },
              range: { type: 'number', description: 'Light texture range' },
              points: { type: 'array', items: { type: 'object' }, description: 'Occluder polygon points [{x,y},...] (for create_occluder)' },
              name: { type: 'string', description: 'Node name' },
            },
            required: ['action'],
          },
        },
        {
          name: 'game_parallax',
          description: 'Create/configure ParallaxBackground and layers',
          inputSchema: {
            type: 'object',
            properties: {
              parentPath: { type: 'string', description: 'Parent node path' },
              action: { type: 'string', description: 'Action: create_background, add_layer, configure' },
              nodePath: { type: 'string', description: 'Node path (for configure)' },
              motionScale: { type: 'object', description: 'Motion scale {x,y} (ParallaxLayer)' },
              motionOffset: { type: 'object', description: 'Motion offset {x,y} (ParallaxLayer)' },
              mirroring: { type: 'object', description: 'Mirroring {x,y} (ParallaxLayer)' },
              scrollOffset: { type: 'object', description: 'Scroll offset {x,y} (ParallaxBackground configure)' },
              scrollBaseOffset: { type: 'object', description: 'Scroll base offset {x,y} (ParallaxBackground configure)' },
              name: { type: 'string', description: 'Node name' },
            },
            required: ['action'],
          },
        },
        {
          name: 'game_shape_2d',
          description: 'Line2D/Polygon2D point manipulation',
          inputSchema: {
            type: 'object',
            properties: {
              nodePath: { type: 'string', description: 'Path to Line2D/Polygon2D node' },
              action: { type: 'string', description: 'Action: add_point, set_points, clear, get_points' },
              points: { type: 'array', items: { type: 'object' }, description: 'Array of points [{x,y},...]' },
              point: { type: 'object', description: 'Single point {x,y}' },
              width: { type: 'number', description: 'Line width' },
              color: { type: 'object', description: 'Color {r,g,b,a}' },
            },
            required: ['nodePath', 'action'],
          },
        },
        {
          name: 'game_path_2d',
          description: 'Path2D/Curve2D management and AnimatedSprite2D',
          inputSchema: {
            type: 'object',
            properties: {
              action: { type: 'string', description: 'Action: create, add_point, set_points, get_points' },
              parentPath: { type: 'string', description: 'Parent node path (for create)' },
              nodePath: { type: 'string', description: 'Path2D node path' },
              points: { type: 'array', items: { type: 'object' }, description: 'Array of points [{x,y},...]' },
              point: { type: 'object', description: 'Single point {x,y}' },
              name: { type: 'string', description: 'Node name' },
            },
            required: ['action'],
          },
        },
        {
          name: 'game_physics_2d',
          description: 'Area2D queries and 2D point/shape intersections',
          inputSchema: {
            type: 'object',
            properties: {
              action: { type: 'string', description: 'Action: overlap, point_query, shape_query, ray' },
              nodePath: { type: 'string', description: 'Area2D/node path (for overlap)' },
              from: { type: 'object', description: 'Origin point {x,y}' },
              to: { type: 'object', description: 'End point {x,y} (for ray)' },
              position: { type: 'object', description: 'Query position {x,y} (point_query/shape_query)' },
              radius: { type: 'number', description: 'Circle radius (shape_query circle)' },
              size: { type: 'object', description: 'Rectangle size {x,y} (shape_query rectangle)' },
              shapeType: { type: 'string', description: 'Shape: circle or rectangle (shape_query)' },
              maxResults: { type: 'number', description: 'Max results. Default: 32' },
              collisionMask: { type: 'number', description: 'Collision mask bitmask' },
            },
            required: ['action'],
          },
        },
        {
          name: 'game_animation_tree',
          description: 'AnimationTree state machine travel and params',
          inputSchema: {
            type: 'object',
            properties: {
              nodePath: { type: 'string', description: 'Path to AnimationTree node' },
              action: { type: 'string', description: 'Action: travel, set_param, get_state, get_params' },
              stateName: { type: 'string', description: 'State name (for travel)' },
              paramName: { type: 'string', description: 'Parameter name' },
              paramValue: { description: 'Parameter value' },
            },
            required: ['nodePath', 'action'],
          },
        },
        {
          name: 'game_animation_control',
          description: 'AnimationPlayer seek/queue/speed/info control',
          inputSchema: {
            type: 'object',
            properties: {
              nodePath: { type: 'string', description: 'Path to AnimationPlayer node' },
              action: { type: 'string', description: 'Action: seek, queue, set_speed, get_info, stop' },
              animationName: { type: 'string', description: 'Animation name' },
              position: { type: 'number', description: 'Seek position in seconds' },
              speed: { type: 'number', description: 'Playback speed scale' },
            },
            required: ['nodePath', 'action'],
          },
        },
        {
          name: 'game_skeleton_ik',
          description: 'SkeletonIK3D start/stop/set target position',
          inputSchema: {
            type: 'object',
            properties: {
              nodePath: { type: 'string', description: 'Path to SkeletonIK3D node' },
              action: { type: 'string', description: 'Action: start, stop, set_target' },
              target: { type: 'object', description: 'Target position {x,y,z}' },
            },
            required: ['nodePath', 'action'],
          },
        },
        {
          name: 'game_audio_effect',
          description: 'Add/remove/configure audio bus effects',
          inputSchema: {
            type: 'object',
            properties: {
              busName: { type: 'string', description: 'Audio bus name. Default: Master' },
              action: { type: 'string', description: 'Action: add, remove, configure, list' },
              effectType: { type: 'string', description: 'Effect: reverb, delay, chorus, eq, compressor, limiter' },
              index: { type: 'number', description: 'Effect index' },
              properties: { type: 'object', description: 'Effect properties to set (for configure)' },
              enabled: { type: 'boolean', description: 'Enable/disable the effect (for configure)' },
            },
            required: ['action'],
          },
        },
        {
          name: 'game_audio_bus_layout',
          description: 'Create/remove audio buses and routing',
          inputSchema: {
            type: 'object',
            properties: {
              action: { type: 'string', description: 'Action: add, remove, set_send, list' },
              busName: { type: 'string', description: 'Bus name' },
              sendTo: { type: 'string', description: 'Send target bus name' },
            },
            required: ['action'],
          },
        },
        {
          name: 'game_audio_spatial',
          description: 'Configure AudioStreamPlayer3D spatial properties',
          inputSchema: {
            type: 'object',
            properties: {
              nodePath: { type: 'string', description: 'Path to AudioStreamPlayer3D' },
              action: { type: 'string', description: 'Action: configure, get_info' },
              maxDistance: { type: 'number', description: 'Maximum audible distance' },
              unitSize: { type: 'number', description: 'Unit size for distance attenuation' },
              maxDb: { type: 'number', description: 'Maximum volume in dB' },
              attenuationModel: { type: 'string', description: 'Model: inverse, inverse_square, logarithmic' },
            },
            required: ['nodePath', 'action'],
          },
        },
        // Batch 4: Editor/Headless + Localization + Resource
        {
          name: 'rename_file',
          description: 'Preview or apply a resource move with its metadata and static references',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Godot project path' },
              filePath: { type: 'string', description: 'Current project-relative file path or res:// path' },
              newPath: { type: 'string', description: 'Destination project-relative file path or res:// path' },
              preview: { type: 'boolean', description: 'List affected resources without changing any files (default false)' },
            },
            required: ['projectPath', 'filePath', 'newPath'],
          },
        },
        {
          name: 'manage_resource',
          description: 'Read or modify .tres/.res resource files',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Godot project path' },
              resourcePath: { type: 'string', description: 'Resource file path (relative to project)' },
              action: { type: 'string', description: 'Action: read or modify' },
              properties: { type: 'object', description: 'Properties to modify' },
            },
            required: ['projectPath', 'resourcePath', 'action'],
          },
        },
        {
          name: 'validate_script',
          description: 'Check a GDScript file for syntax/type errors (headless, no run)',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Godot project path' },
              scriptPath: { type: 'string', description: 'GDScript file path relative to project (e.g. "scripts/player.gd")' },
            },
            required: ['projectPath', 'scriptPath'],
          },
        },
        {
          name: 'validate_scripts',
          description: 'Batch-check GDScript files (git-changed by default, or all)',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Godot project path' },
              scope: { type: 'string', enum: ['changed', 'all'], description: '"changed" = git-changed .gd (default); "all" = every .gd in project' },
              scriptPaths: { type: 'array', items: { type: 'string' }, description: 'Optional explicit list of .gd paths to check (overrides scope)' },
            },
            required: ['projectPath'],
          },
        },
        {
          name: 'gdscript_lsp',
          description: 'Find GDScript definitions, references and docs, or a script outline',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Godot project path' },
              scriptPath: { type: 'string', description: '.gd file to ask about' },
              action: { type: 'string', enum: LSP_ACTIONS, description: 'symbols needs no position; the others need symbol or line' },
              symbol: { type: 'string', description: 'Name to look up; without line, its declaration or first use' },
              line: { type: 'integer', minimum: 1, description: '1-based line of the symbol' },
              column: { type: 'integer', minimum: 1, description: '1-based column, when symbol is not given' },
              maxResults: { type: 'integer', minimum: 1, maximum: 500, default: 100, description: 'Most locations or symbols to return' },
            },
            required: ['projectPath', 'scriptPath', 'action'],
          },
        },
        {
          name: 'gdscript_rename',
          description: 'Rename a GDScript symbol everywhere it is used; previews unless apply',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Godot project path' },
              scriptPath: { type: 'string', description: '.gd file where the symbol appears' },
              symbol: { type: 'string', description: 'Current name; without line, its declaration or first use' },
              line: { type: 'integer', minimum: 1, description: '1-based line of the symbol' },
              column: { type: 'integer', minimum: 1, description: '1-based column, when symbol is not given' },
              newName: { type: 'string', description: 'New identifier' },
              apply: { type: 'boolean', default: false, description: 'Write the edits; false returns a preview' },
            },
            required: ['projectPath', 'scriptPath', 'newName'],
          },
        },
        {
          name: 'create_script',
          description: 'Create a GDScript file from a template',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Godot project path' },
              scriptPath: { type: 'string', description: 'Script file path (relative to project)' },
              extends: { type: 'string', description: 'Base class to extend. Default: Node' },
              className: { type: 'string', description: 'Optional class_name' },
              methods: { type: 'array', items: { type: 'string' }, description: 'Method stubs to include' },
              source: { type: 'string', description: 'Full source code (overrides template)' },
            },
            required: ['projectPath', 'scriptPath'],
          },
        },
        {
          name: 'manage_scene_signals',
          description: 'List/add/remove signal connections in .tscn files',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Godot project path' },
              scenePath: { type: 'string', description: 'Scene file path (relative to project)' },
              action: { type: 'string', description: 'Action: list, add, remove' },
              signalName: { type: 'string', description: 'Signal name' },
              sourcePath: { type: 'string', description: 'Source node path' },
              targetPath: { type: 'string', description: 'Target node path' },
              method: { type: 'string', description: 'Target method name' },
            },
            required: ['projectPath', 'scenePath', 'action'],
          },
        },
        {
          name: 'manage_layers',
          description: 'List/set named layer definitions in project',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Godot project path' },
              action: { type: 'string', description: 'Action: list or set' },
              layerType: { type: 'string', description: 'Type: render, physics_2d, physics_3d, navigation' },
              layer: { type: 'number', description: 'Layer number (1-32)' },
              name: { type: 'string', description: 'Layer name' },
            },
            required: ['projectPath', 'action'],
          },
        },
        {
          name: 'manage_plugins',
          description: 'List/enable/disable editor plugins',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Godot project path' },
              action: { type: 'string', description: 'Action: list, enable, disable' },
              pluginName: { type: 'string', description: 'Addon folder name under addons/' },
            },
            required: ['projectPath', 'action'],
          },
        },
        {
          name: 'manage_shader',
          description: 'Create or read .gdshader files',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Godot project path' },
              shaderPath: { type: 'string', description: 'Shader file path (relative to project)' },
              action: { type: 'string', description: 'Action: create or read' },
              shaderType: { type: 'string', description: 'Type: spatial, canvas_item, particles, sky' },
              source: { type: 'string', description: 'Shader source code (for create)' },
            },
            required: ['projectPath', 'shaderPath', 'action'],
          },
        },
        {
          name: 'manage_theme_resource',
          description: 'Create/read/modify Theme .tres resources',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Godot project path' },
              resourcePath: { type: 'string', description: 'Theme file path (relative to project)' },
              action: { type: 'string', description: 'Action: create, read, modify' },
              properties: { type: 'object', description: 'Theme properties to set' },
            },
            required: ['projectPath', 'resourcePath', 'action'],
          },
        },
        {
          name: 'set_main_scene',
          description: 'Set the main scene in project.godot',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Godot project path' },
              scenePath: { type: 'string', description: 'Scene path (relative to project)' },
            },
            required: ['projectPath', 'scenePath'],
          },
        },
        {
          name: 'manage_scene_structure',
          description: 'Rename/duplicate/move nodes within .tscn scenes',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Godot project path' },
              scenePath: { type: 'string', description: 'Scene file path (relative to project)' },
              action: { type: 'string', description: 'Action: rename, duplicate, move' },
              nodePath: { type: 'string', description: 'Source node path in scene' },
              newName: { type: 'string', description: 'New name (for rename)' },
              newParentPath: { type: 'string', description: 'New parent path (for move)' },
            },
            required: ['projectPath', 'scenePath', 'action', 'nodePath'],
          },
        },
        {
          name: 'manage_translations',
          description: 'List/add/remove translation files in project',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Godot project path' },
              action: { type: 'string', description: 'Action: list, add, remove' },
              translationPath: { type: 'string', description: 'Translation file path' },
            },
            required: ['projectPath', 'action'],
          },
        },
        {
          name: 'game_locale',
          description: 'Set/get locale and translate strings at runtime',
          inputSchema: {
            type: 'object',
            properties: {
              action: { type: 'string', description: 'Action: get, set, translate' },
              locale: { type: 'string', description: 'Locale code (e.g. en, es, fr)' },
              key: { type: 'string', description: 'Translation key (for translate)' },
            },
            required: ['action'],
          },
        },
        // Batch 5: UI Controls + Rendering + Resource Runtime
        {
          name: 'game_ui_control',
          description: 'Set focus, anchors, tooltip, mouse filter on Control',
          inputSchema: {
            type: 'object',
            properties: {
              nodePath: { type: 'string', description: 'Path to Control node' },
              action: { type: 'string', description: 'Action: configure, grab_focus, release_focus, get_info' },
              anchorPreset: { type: 'number', description: 'Anchor preset value' },
              tooltip: { type: 'string', description: 'Tooltip text' },
              mouseFilter: { type: 'string', description: 'Mouse filter: stop, pass, ignore' },
              minSize: { type: 'object', description: 'Minimum size {x,y}' },
            },
            required: ['nodePath', 'action'],
          },
        },
        {
          name: 'game_ui_text',
          description: 'LineEdit/TextEdit/RichTextLabel text operations',
          inputSchema: {
            type: 'object',
            properties: {
              nodePath: { type: 'string', description: 'Path to text control' },
              action: { type: 'string', description: 'Action: get, set, append, clear, select, bbcode' },
              text: { type: 'string', description: 'Text content' },
              caretPosition: { type: 'number', description: 'Caret column position' },
              selectionFrom: { type: 'number', description: 'Selection start' },
              selectionTo: { type: 'number', description: 'Selection end' },
            },
            required: ['nodePath', 'action'],
          },
        },
        {
          name: 'game_ui_popup',
          description: 'Show/hide/popup for Popup/Dialog/Window nodes',
          inputSchema: {
            type: 'object',
            properties: {
              nodePath: { type: 'string', description: 'Path to Popup/Dialog/Window' },
              action: { type: 'string', description: 'Action: popup_centered, popup, hide, get_info' },
              size: { type: 'object', description: 'Popup size {x,y}' },
              title: { type: 'string', description: 'Dialog title text' },
              text: { type: 'string', description: 'Dialog body text' },
            },
            required: ['nodePath', 'action'],
          },
        },
        {
          name: 'game_ui_tree',
          description: 'Tree control: get/select/collapse/add/remove items',
          inputSchema: {
            type: 'object',
            properties: {
              nodePath: { type: 'string', description: 'Path to Tree control' },
              action: { type: 'string', description: 'Action: get_items, select, collapse, expand, add, remove' },
              itemPath: { type: 'string', description: 'Item path (slash-separated indices)' },
              text: { type: 'string', description: 'Item text (for add)' },
              column: { type: 'number', description: 'Column index. Default: 0' },
            },
            required: ['nodePath', 'action'],
          },
        },
        {
          name: 'game_ui_item_list',
          description: 'ItemList/OptionButton: get/select/add/remove items',
          inputSchema: {
            type: 'object',
            properties: {
              nodePath: { type: 'string', description: 'Path to ItemList/OptionButton' },
              action: { type: 'string', description: 'Action: get_items, select, add, remove, clear' },
              index: { type: 'number', description: 'Item index' },
              text: { type: 'string', description: 'Item text (for add)' },
            },
            required: ['nodePath', 'action'],
          },
        },
        {
          name: 'game_ui_tabs',
          description: 'TabContainer/TabBar: get/set current tab',
          inputSchema: {
            type: 'object',
            properties: {
              nodePath: { type: 'string', description: 'Path to TabContainer/TabBar' },
              action: { type: 'string', description: 'Action: get_tabs, set_current, set_title' },
              index: { type: 'number', description: 'Tab index' },
              title: { type: 'string', description: 'Tab title' },
            },
            required: ['nodePath', 'action'],
          },
        },
        {
          name: 'game_ui_menu',
          description: 'PopupMenu/MenuBar: add/remove/get menu items',
          inputSchema: {
            type: 'object',
            properties: {
              nodePath: { type: 'string', description: 'Path to PopupMenu/MenuBar' },
              action: { type: 'string', description: 'Action: get_items, add, remove, set_checked, clear' },
              index: { type: 'number', description: 'Item index' },
              text: { type: 'string', description: 'Item text (for add)' },
              checked: { type: 'boolean', description: 'Checked state' },
              id: { type: 'number', description: 'Item ID' },
            },
            required: ['nodePath', 'action'],
          },
        },
        {
          name: 'game_ui_range',
          description: 'ProgressBar/Slider/SpinBox/ColorPicker get/set',
          inputSchema: {
            type: 'object',
            properties: {
              nodePath: { type: 'string', description: 'Path to Range/ColorPicker node' },
              action: { type: 'string', description: 'Action: get or set' },
              value: { type: 'number', description: 'Value (for Range nodes)' },
              minValue: { type: 'number', description: 'Minimum value' },
              maxValue: { type: 'number', description: 'Maximum value' },
              step: { type: 'number', description: 'Step value' },
              color: { type: 'object', description: 'Color {r,g,b,a} (for ColorPicker)' },
            },
            required: ['nodePath', 'action'],
          },
        },
        {
          name: 'game_render_settings',
          description: 'Get/set MSAA, FXAA, TAA, scaling mode/scale',
          inputSchema: {
            type: 'object',
            properties: {
              action: { type: 'string', description: 'Action: get or set' },
              msaa2d: { type: 'number', description: 'MSAA 2D mode (0-3)' },
              msaa3d: { type: 'number', description: 'MSAA 3D mode (0-3)' },
              fxaa: { type: 'boolean', description: 'Enable FXAA' },
              taa: { type: 'boolean', description: 'Enable TAA' },
              scalingMode: { type: 'number', description: 'Scaling mode (0=bilinear, 1=FSR1, 2=FSR2)' },
              scalingScale: { type: 'number', description: 'Render scale (0.0-1.0)' },
            },
            required: [],
          },
        },
        {
          name: 'game_resource',
          description: 'Runtime resource load, save, or preload',
          inputSchema: {
            type: 'object',
            properties: {
              action: { type: 'string', description: 'Action: load, save, exists' },
              path: { type: 'string', description: 'Resource path (res://)' },
              nodePath: { type: 'string', description: 'Node path (for save - saves node resource)' },
              property: { type: 'string', description: 'Property name holding the resource' },
            },
            required: ['action', 'path'],
          },
        },
        // Batch 6: Visual Shader + Terrain + Video + CI/CD
        {
          name: 'game_visual_shader',
          description: 'Create and edit VisualShader graphs: add/connect/disconnect nodes',
          inputSchema: {
            type: 'object',
            properties: {
              action: { type: 'string', description: 'Action: create, add_node, connect, disconnect, get_nodes, apply' },
              nodePath: { type: 'string', description: 'Target node path (for apply)' },
              shaderType: { type: 'string', description: 'Shader type: spatial, canvas_item, particles, sky, fog' },
              nodeClass: { type: 'string', description: 'VisualShaderNode class name (for add_node)' },
              position: { type: 'object', description: 'Node position {x, y} (for add_node)' },
              fromNode: { type: 'number', description: 'Source node ID (for connect/disconnect)' },
              fromPort: { type: 'number', description: 'Source port index' },
              toNode: { type: 'number', description: 'Destination node ID (for connect/disconnect)' },
              toPort: { type: 'number', description: 'Destination port index' },
              shaderId: { type: 'number', description: 'Shader resource ID (for multi-shader scenes)' },
            },
            required: ['action'],
          },
        },
        {
          name: 'game_terrain',
          description: 'Create/modify terrain meshes from heightmap data',
          inputSchema: {
            type: 'object',
            properties: {
              action: { type: 'string', description: 'Action: create, modify, get_height, paint' },
              parentPath: { type: 'string', description: 'Parent node path' },
              nodePath: { type: 'string', description: 'Terrain node path' },
              heightData: { type: 'array', description: 'Array of float height values (for create)', items: { type: 'number' } },
              width: { type: 'number', description: 'Terrain width in vertices' },
              depth: { type: 'number', description: 'Terrain depth in vertices' },
              maxHeight: { type: 'number', description: 'Maximum terrain height' },
              x: { type: 'number', description: 'X position (for modify/get_height/paint)' },
              z: { type: 'number', description: 'Z position (for modify/get_height/paint)' },
              radius: { type: 'number', description: 'Brush radius (for modify/paint)' },
              heightDelta: { type: 'number', description: 'Height change amount (for modify)' },
              color: { type: 'object', description: 'Vertex color {r,g,b,a} (for paint)' },
              name: { type: 'string', description: 'Node name' },
            },
            required: ['action'],
          },
        },
        {
          name: 'game_video',
          description: 'Video playback control: play, pause, stop, seek on VideoStreamPlayer',
          inputSchema: {
            type: 'object',
            properties: {
              action: { type: 'string', description: 'Action: create, play, pause, stop, seek, get_status' },
              nodePath: { type: 'string', description: 'Path to VideoStreamPlayer node' },
              parentPath: { type: 'string', description: 'Parent node path (for create)' },
              videoPath: { type: 'string', description: 'res:// path to video file' },
              position: { type: 'number', description: 'Seek position in seconds' },
              volume: { type: 'number', description: 'Volume (linear 0-1)' },
              loop: { type: 'boolean', description: 'Enable looping' },
              autoplay: { type: 'boolean', description: 'Auto-play on ready' },
              name: { type: 'string', description: 'Node name (for create)' },
            },
            required: ['action'],
          },
        },
        {
          name: 'manage_ci_pipeline',
          description: 'Create/read a GitHub Actions workflow that exports with official Godot builds',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Absolute path to Godot project' },
              action: { type: 'string', description: 'Action: create or read' },
              platforms: { type: 'array', description: 'Export preset names from export_presets.cfg (default: all)', items: { type: 'string' } },
              godotVersion: { type: 'string', default: DEFAULT_GODOT_VERSION, description: 'Godot version or stable release tag' },
            },
            required: ['projectPath', 'action'],
          },
        },
        {
          name: 'manage_docker_export',
          description: 'Create Dockerfile for headless Godot export',
          inputSchema: {
            type: 'object',
            properties: {
              projectPath: { type: 'string', description: 'Absolute path to Godot project' },
              action: { type: 'string', description: 'Action: create or read' },
              godotVersion: { type: 'string', default: DEFAULT_GODOT_VERSION, description: 'Godot version or release tag' },
              exportPreset: { type: 'string', description: 'Export preset name' },
              baseImage: { type: 'string', description: 'Base Docker image (default: ubuntu:22.04)' },
            },
            required: ['projectPath', 'action'],
          },
        },
      ],
    };
    const tools = annotateTools(definitions.tools);
    this.catalog = new ToolCatalog(tools);

    this.server.setRequestHandler('tools/list', async () => ({
      tools: (this.toolMode === 'compact' ? COMPACT_TOOLS : tools) as ListToolsResult['tools'],
    }));

    // Resources and prompts: context and workflows the user picks by name in the client.
    const engine = async () => {
      if (!this.godotPath) await this.detectGodotPath();
      if (!this.godotPath) throw new ProtocolError(ProtocolErrorCode.InternalError, 'Could not find a valid Godot executable path.');
      return this.engineExecutable();
    };
    this.server.setRequestHandler('resources/list', async () => ({ resources: listResources() }));
    this.server.setRequestHandler('resources/templates/list', async () => ({ resourceTemplates: listResourceTemplates() }));
    this.server.setRequestHandler('resources/read', async request => readResource(request.params.uri, this.toolMode, engine));
    this.server.setRequestHandler('prompts/list', async () => ({ prompts: listPrompts() }));
    this.server.setRequestHandler('prompts/get', async request => {
      try {
        return getPrompt(request.params.name, request.params.arguments, this.toolMode);
      } catch (error: unknown) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, error instanceof Error ? error.message : String(error));
      }
    });
    this.server.setRequestHandler('completion/complete', async request => {
      const { ref, argument } = request.params;
      if (ref.type === 'ref/resource') return completeResourceArgument(ref.uri, argument.name, argument.value, engine);
      return { completion: { values: [], hasMore: false } };
    });

    // Handle tool calls. The two compact tools and the operation names are accepted in both modes.
    this.server.setRequestHandler('tools/call', async (request) => {
      const { name, arguments: toolArgs } = request.params;
      if (name === CATALOG_TOOL) {
        const { text, isError } = this.catalog.describe(toolArgs);
        return { content: [{ type: 'text', text }], ...(isError ? { isError } : {}) };
      }
      if (name === CALL_TOOL) return this.callOperation(toolArgs);
      return this.dispatchTool(name, toolArgs);
    });
  }

  /**
   * Run one operation through godot_call. When the parameters do not fit the
   * operation's schema, the result carries the signature so the caller can retry.
   */
  private async callOperation(args: unknown) {
    const call = this.catalog.resolveCall(args);
    if ('error' in call) return createErrorResponse(call.error);
    const result: any = await this.dispatchTool(call.op, call.params);
    const hint = this.catalog.parameterHint(call.op, call.params, result?.isError === true);
    if (hint && Array.isArray(result?.content)) result.content.push({ type: 'text', text: hint });
    return result;
  }

  /**
   * Check a tool call against the path rules, then route it to its handler.
   */
  private async dispatchTool(name: string, toolArgs: Record<string, unknown> | undefined) {
    this.logDebug(`Handling tool request: ${name}`);
    try {
      const args = normalizeParameters(toolArgs || {});
      const pathError = validateToolPaths(args, ALLOWED_PROJECT_ROOTS);
      if (pathError) return createErrorResponse(pathError);
    } catch (error: unknown) {
      return createErrorResponse(`Unable to validate paths: ${error instanceof Error ? error.message : String(error)}`);
    }
    switch (name) {
      case 'launch_editor':
        return await this.handleLaunchEditor(toolArgs);
      case 'editor_bridge':
        return await this.handleEditorBridge(toolArgs);
      case 'editor_get_state':
        return await this.handleEditorGetState(toolArgs);
      case 'editor_edit':
        return await this.handleEditorEdit(toolArgs);
      case 'run_project':
        return await this.handleRunProject(toolArgs);
      case 'get_debug_output':
        return await this.handleGetDebugOutput(toolArgs);
      case 'stop_project':
        return await this.handleStopProject();
      case 'capture_movie':
        return await this.handleCaptureMovie(toolArgs);
      case 'get_godot_version':
        return await this.handleGetGodotVersion();
      case 'lookup_godot_api':
        return await this.handleLookupGodotApi(toolArgs);
      case 'run_project_tests':
        return await this.handleRunProjectTests(toolArgs);
      case 'dotnet_build':
        return await this.handleDotnetBuild(toolArgs);
      case 'batch_scene_operations':
        return await this.handleBatchSceneOperations(toolArgs);
      case 'get_project_diagnostics':
        return await this.handleGetProjectDiagnostics(toolArgs);
      case 'list_projects':
        return await this.handleListProjects(toolArgs);
      case 'get_project_info':
        return await this.handleGetProjectInfo(toolArgs);
      case 'create_scene':
        return await this.handleCreateScene(toolArgs);
      case 'add_node':
        return await this.handleAddNode(toolArgs);
      case 'load_sprite':
        return await this.handleLoadSprite(toolArgs);
      case 'export_mesh_library':
        return await this.handleExportMeshLibrary(toolArgs);
      case 'save_scene':
        return await this.handleSaveScene(toolArgs);
      case 'get_uid':
        return await this.handleGetUid(toolArgs);
      case 'update_project_uids':
        return await this.handleUpdateProjectUids(toolArgs);
      case 'game_screenshot':
        return await this.handleGameScreenshot();
      case 'game_click':
        return await this.handleGameClick(toolArgs);
      case 'game_key_press':
        return await this.handleGameKeyPress(toolArgs);
      case 'game_mouse_move':
        return await this.handleGameMouseMove(toolArgs);
      case 'game_get_ui':
        return await this.handleGameGetUi();
      case 'game_get_scene_tree':
        return await this.handleGameGetSceneTree();
      // New runtime interaction tools
      case 'game_eval':
        return await this.handleGameEval(toolArgs);
      case 'game_get_property':
        return await this.handleGameGetProperty(toolArgs);
      case 'game_set_property':
        return await this.handleGameSetProperty(toolArgs);
      case 'game_call_method':
        return await this.handleGameCallMethod(toolArgs);
      case 'game_get_node_info':
        return await this.handleGameGetNodeInfo(toolArgs);
      case 'game_instantiate_scene':
        return await this.handleGameInstantiateScene(toolArgs);
      case 'game_remove_node':
        return await this.handleGameRemoveNode(toolArgs);
      case 'game_change_scene':
        return await this.handleGameChangeScene(toolArgs);
      case 'game_pause':
        return await this.handleGamePause(toolArgs);
      case 'game_performance':
        return await this.handleGamePerformance();
      case 'game_wait':
        return await this.handleGameWait(toolArgs);
      // Headless scene tools
      case 'read_scene':
        return await this.handleReadScene(toolArgs);
      case 'modify_scene_node':
        return await this.handleModifySceneNode(toolArgs);
      case 'remove_scene_node':
        return await this.handleRemoveSceneNode(toolArgs);
      // Project management tools
      case 'read_project_settings':
        return await this.handleReadProjectSettings(toolArgs);
      case 'modify_project_settings':
        return await this.handleModifyProjectSettings(toolArgs);
      case 'list_project_files':
        return await this.handleListProjectFiles(toolArgs);
      case 'search_project_text':
        return await this.handleSearchProjectText(toolArgs);
      case 'import_project_assets':
        return await this.handleImportProjectAssets(toolArgs);
      // New runtime signal/animation/group tools
      case 'game_connect_signal':
        return await this.handleGameConnectSignal(toolArgs);
      case 'game_disconnect_signal':
        return await this.handleGameDisconnectSignal(toolArgs);
      case 'game_emit_signal':
        return await this.handleGameEmitSignal(toolArgs);
      case 'game_play_animation':
        return await this.handleGamePlayAnimation(toolArgs);
      case 'game_tween_property':
        return await this.handleGameTweenProperty(toolArgs);
      case 'game_get_nodes_in_group':
        return await this.handleGameGetNodesInGroup(toolArgs);
      case 'game_find_nodes_by_class':
        return await this.handleGameFindNodesByClass(toolArgs);
      case 'game_reparent_node':
        return await this.handleGameReparentNode(toolArgs);
      // Headless resource tools
      case 'attach_script':
        return await this.handleAttachScript(toolArgs);
      case 'create_resource':
        return await this.handleCreateResource(toolArgs);
      // File I/O tools
      case 'read_file':
        return await this.handleReadFile(toolArgs);
      case 'write_file':
        return await this.handleWriteFile(toolArgs);
      case 'delete_file':
        return await this.handleDeleteFile(toolArgs);
      case 'create_directory':
        return await this.handleCreateDirectory(toolArgs);
      // Error/Log capture tools
      case 'game_get_errors':
        return await this.handleGameGetErrors(toolArgs);
      case 'game_get_logs':
        return await this.handleGameGetLogs(toolArgs);
      // Enhanced input tools
      case 'game_key_hold':
        return await this.handleGameKeyHold(toolArgs);
      case 'game_key_release':
        return await this.handleGameKeyRelease(toolArgs);
      case 'game_scroll':
        return await this.handleGameScroll(toolArgs);
      case 'game_mouse_drag':
        return await this.handleGameMouseDrag(toolArgs);
      case 'game_gamepad':
        return await this.handleGameGamepad(toolArgs);
      // Project management tools
      case 'create_project':
        return await this.handleCreateProject(toolArgs);
      case 'create_csharp_script':
        return await this.handleCreateCsharpScript(toolArgs);
      case 'manage_autoloads':
        return await this.handleManageAutoloads(toolArgs);
      case 'manage_input_map':
        return await this.handleManageInputMap(toolArgs);
      case 'manage_export_presets':
        return await this.handleManageExportPresets(toolArgs);
      // Advanced runtime tools
      case 'game_get_camera':
        return await this.handleGameGetCamera();
      case 'game_set_camera':
        return await this.handleGameSetCamera(toolArgs);
      case 'game_raycast':
        return await this.handleGameRaycast(toolArgs);
      case 'game_get_audio':
        return await this.handleGameGetAudio();
      case 'game_spawn_node':
        return await this.handleGameSpawnNode(toolArgs);
      // Shader, audio, navigation, tilemap, collision, environment tools
      case 'game_set_shader_param':
        return await this.handleGameSetShaderParam(toolArgs);
      case 'game_audio_play':
        return await this.handleGameAudioPlay(toolArgs);
      case 'game_audio_bus':
        return await this.handleGameAudioBus(toolArgs);
      case 'game_navigate_path':
        return await this.handleGameNavigatePath(toolArgs);
      case 'game_tilemap':
        return await this.handleGameTilemap(toolArgs);
      case 'game_add_collision':
        return await this.handleGameAddCollision(toolArgs);
      case 'game_environment':
        return await this.handleGameEnvironment(toolArgs);
      // Group, timer, particles, animation, export, state, physics, joint, bone, theme, viewport, debug
      case 'game_manage_group':
        return await this.handleGameManageGroup(toolArgs);
      case 'game_create_timer':
        return await this.handleGameCreateTimer(toolArgs);
      case 'game_set_particles':
        return await this.handleGameSetParticles(toolArgs);
      case 'game_create_animation':
        return await this.handleGameCreateAnimation(toolArgs);
      case 'export_project':
        return await this.handleExportProject(toolArgs);
      case 'game_serialize_state':
        return await this.handleGameSerializeState(toolArgs);
      case 'game_physics_body':
        return await this.handleGamePhysicsBody(toolArgs);
      case 'game_create_joint':
        return await this.handleGameCreateJoint(toolArgs);
      case 'game_bone_pose':
        return await this.handleGameBonePose(toolArgs);
      case 'game_ui_theme':
        return await this.handleGameUiTheme(toolArgs);
      case 'game_viewport':
        return await this.handleGameViewport(toolArgs);
      case 'game_debug_draw':
        return await this.handleGameDebugDraw(toolArgs);
      // Batch 1: Networking + Input + System + Signals + Script
      case 'game_http_request':
        return await this.handleGameHttpRequest(toolArgs);
      case 'game_websocket':
        return await this.handleGameWebsocket(toolArgs);
      case 'game_multiplayer':
        return await this.handleGameMultiplayer(toolArgs);
      case 'game_rpc':
        return await this.handleGameRpc(toolArgs);
      case 'game_touch':
        return await this.handleGameTouch(toolArgs);
      case 'game_input_state':
        return await this.handleGameInputState(toolArgs);
      case 'game_input_action':
        return await this.handleGameInputAction(toolArgs);
      case 'game_list_signals':
        return await this.handleGameListSignals(toolArgs);
      case 'game_await_signal':
        return await this.handleGameAwaitSignal(toolArgs);
      case 'game_script':
        return await this.handleGameScript(toolArgs);
      case 'game_window':
        return await this.handleGameWindow(toolArgs);
      case 'game_os_info':
        return await this.handleGameOsInfo(toolArgs);
      case 'game_time_scale':
        return await this.handleGameTimeScale(toolArgs);
      case 'game_process_mode':
        return await this.handleGameProcessMode(toolArgs);
      case 'game_world_settings':
        return await this.handleGameWorldSettings(toolArgs);
      // Batch 2: 3D Rendering + Lighting + Sky + Physics
      case 'game_csg':
        return await this.handleGameCsg(toolArgs);
      case 'game_multimesh':
        return await this.handleGameMultimesh(toolArgs);
      case 'game_procedural_mesh':
        return await this.handleGameProceduralMesh(toolArgs);
      case 'game_light_3d':
        return await this.handleGameLight3d(toolArgs);
      case 'game_mesh_instance':
        return await this.handleGameMeshInstance(toolArgs);
      case 'game_gridmap':
        return await this.handleGameGridmap(toolArgs);
      case 'game_3d_effects':
        return await this.handleGame3dEffects(toolArgs);
      case 'game_gi':
        return await this.handleGameGi(toolArgs);
      case 'game_path_3d':
        return await this.handleGamePath3d(toolArgs);
      case 'game_sky':
        return await this.handleGameSky(toolArgs);
      case 'game_camera_attributes':
        return await this.handleGameCameraAttributes(toolArgs);
      case 'game_navigation_3d':
        return await this.handleGameNavigation3d(toolArgs);
      case 'game_physics_3d':
        return await this.handleGamePhysics3d(toolArgs);
      // Batch 3: 2D Systems + Animation Advanced + Audio Effects
      case 'game_canvas':
        return await this.handleGameCanvas(toolArgs);
      case 'game_canvas_draw':
        return await this.handleGameCanvasDraw(toolArgs);
      case 'game_light_2d':
        return await this.handleGameLight2d(toolArgs);
      case 'game_parallax':
        return await this.handleGameParallax(toolArgs);
      case 'game_shape_2d':
        return await this.handleGameShape2d(toolArgs);
      case 'game_path_2d':
        return await this.handleGamePath2d(toolArgs);
      case 'game_physics_2d':
        return await this.handleGamePhysics2d(toolArgs);
      case 'game_animation_tree':
        return await this.handleGameAnimationTree(toolArgs);
      case 'game_animation_control':
        return await this.handleGameAnimationControl(toolArgs);
      case 'game_skeleton_ik':
        return await this.handleGameSkeletonIk(toolArgs);
      case 'game_audio_effect':
        return await this.handleGameAudioEffect(toolArgs);
      case 'game_audio_bus_layout':
        return await this.handleGameAudioBusLayout(toolArgs);
      case 'game_audio_spatial':
        return await this.handleGameAudioSpatial(toolArgs);
      // Batch 4: Editor/Headless + Localization + Resource
      case 'rename_file':
        return await this.handleRenameFile(toolArgs);
      case 'manage_resource':
        return await this.handleManageResource(toolArgs);
      case 'validate_script':
        return await this.handleValidateScript(toolArgs);
      case 'validate_scripts':
        return await this.handleValidateScripts(toolArgs);
      case 'gdscript_lsp':
        return await this.handleGdscriptLsp('gdscript_lsp', toolArgs);
      case 'gdscript_rename':
        return await this.handleGdscriptLsp('gdscript_rename', toolArgs);
      case 'create_script':
        return await this.handleCreateScript(toolArgs);
      case 'manage_scene_signals':
        return await this.handleManageSceneSignals(toolArgs);
      case 'manage_layers':
        return await this.handleManageLayers(toolArgs);
      case 'manage_plugins':
        return await this.handleManagePlugins(toolArgs);
      case 'manage_shader':
        return await this.handleManageShader(toolArgs);
      case 'manage_theme_resource':
        return await this.handleManageThemeResource(toolArgs);
      case 'set_main_scene':
        return await this.handleSetMainScene(toolArgs);
      case 'manage_scene_structure':
        return await this.handleManageSceneStructure(toolArgs);
      case 'manage_translations':
        return await this.handleManageTranslations(toolArgs);
      case 'game_locale':
        return await this.handleGameLocale(toolArgs);
      // Batch 5: UI Controls + Rendering + Resource Runtime
      case 'game_ui_control':
        return await this.handleGameUiControl(toolArgs);
      case 'game_ui_text':
        return await this.handleGameUiText(toolArgs);
      case 'game_ui_popup':
        return await this.handleGameUiPopup(toolArgs);
      case 'game_ui_tree':
        return await this.handleGameUiTree(toolArgs);
      case 'game_ui_item_list':
        return await this.handleGameUiItemList(toolArgs);
      case 'game_ui_tabs':
        return await this.handleGameUiTabs(toolArgs);
      case 'game_ui_menu':
        return await this.handleGameUiMenu(toolArgs);
      case 'game_ui_range':
        return await this.handleGameUiRange(toolArgs);
      case 'game_render_settings':
        return await this.handleGameRenderSettings(toolArgs);
      case 'game_resource':
        return await this.handleGameResource(toolArgs);
      // Batch 6: Visual Shader + Terrain + Video + CI/CD
      case 'game_visual_shader':
        return await this.handleGameVisualShader(toolArgs);
      case 'game_terrain':
        return await this.handleGameTerrain(toolArgs);
      case 'game_video':
        return await this.handleGameVideo(toolArgs);
      case 'manage_ci_pipeline':
        return await this.handleManageCiPipeline(toolArgs);
      case 'manage_docker_export':
        return await this.handleManageDockerExport(toolArgs);
      default:
        throw new ProtocolError(
          ProtocolErrorCode.MethodNotFound,
          `Unknown tool: ${name}`
        );
    }
  }

  /**
   * Handle the launch_editor tool
   * @param args Tool arguments
   */
  private async handleLaunchEditor(args: any) {
    // Normalize parameters to camelCase
    args = normalizeParameters(args || {});
    
    if (!args.projectPath) {
      return createErrorResponse(
        'Project path is required'
      );
    }

    if (!validatePath(args.projectPath)) {
      return createErrorResponse(
        'Invalid project path'
      );
    }

    try {
      // Ensure godotPath is set
      if (!this.godotPath) {
        await this.detectGodotPath();
        if (!this.godotPath) {
          return createErrorResponse(
            'Could not find a valid Godot executable path'
          );
        }
      }

      // Check if the project directory exists and contains a project.godot file
      const projectFile = join(args.projectPath, 'project.godot');
      if (!existsSync(projectFile)) {
        return createErrorResponse(
          `Not a valid Godot project: ${args.projectPath}`
        );
      }

      this.logDebug(`Launching Godot editor for project: ${args.projectPath}`);
      const editor = spawn(this.godotPath, ['-e', '--path', args.projectPath], {
        stdio: 'ignore',
        detached: true,
      });
      await once(editor, 'spawn');
      editor.unref();

      return {
        content: [
          {
            type: 'text',
            text: `Godot editor launched successfully for project at ${args.projectPath}.`,
          },
        ],
      };
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      return createErrorResponse(
        `Failed to launch Godot editor: ${errorMessage}`
      );
    }
  }

  /**
   * Handle the run_project tool
   * @param args Tool arguments
   */
  private async handleRunProject(args: any) {
    const options = normalizeParameters(args || {});
    const started = await this.withProjectChange(() => this.startProject(options));
    if ('error' in started) return createErrorResponse(started.error);
    if (!options.waitForBridge) return { content: [{ type: 'text', text: started.message }] };

    const { run, connection, deadline } = started;
    const wait = new AbortController();
    const remaining = () => Math.max(0, Math.ceil(deadline - performance.now()));
    const readiness = async () => {
      if (!(await connection) || this.activeProcess !== run || remaining() === 0) return false;
      try {
        const response = await this.sendGameCommand('get_performance', {}, remaining());
        return this.activeProcess === run && this.gameConnection.connected && response?.success === true && typeof response.fps === 'number';
      } catch {
        return false;
      }
    };
    try {
      const ready = await Promise.race([readiness(), run.closed.then(() => false), delay(remaining(), false, { signal: wait.signal, ref: false })]);
      const running = this.activeProcess === run && !run.connectionAbort.signal.aborted && run.process.exitCode === null && run.process.signalCode === null;
      const interactionReady = ready && running;
      const result = {
        running,
        interactionReady,
        port: run.port,
        exitCode: run.process.exitCode,
        signal: run.process.signalCode,
        ...(interactionReady ? {} : { error: running ? 'The Godot game is running, but its bridge did not become ready. Check get_debug_output or stop_project.' : 'The Godot run ended before its bridge became ready. Check get_debug_output.' }),
      };
      return { content: [{ type: 'text', text: JSON.stringify(result) }], isError: !interactionReady };
    } finally {
      wait.abort();
    }
  }

  private async startProject(args: OperationParams): Promise<
    { run: GodotProcess; connection: Promise<boolean>; deadline: number; message: string } | { error: string }
  > {
    if (this.shuttingDown) return { error: 'The server is shutting down.' };
    if (!args.projectPath || !validatePath(args.projectPath)) return { error: 'Invalid project path.' };
    if (!isPathWithinAllowedRoots(args.projectPath, ALLOWED_PROJECT_ROOTS)) {
      return { error: 'Project path is outside the allowed roots (GODOT_MCP_ALLOWED_DIRS).' };
    }
    if (!existsSync(join(args.projectPath, 'project.godot'))) {
      return { error: 'Not a valid Godot project: ' + args.projectPath };
    }
    if (args.headless !== undefined && typeof args.headless !== 'boolean') {
      return { error: 'headless must be a boolean.' };
    }
    if (args.waitForBridge !== undefined && typeof args.waitForBridge !== 'boolean') {
      return { error: 'waitForBridge must be a boolean.' };
    }
    const bridgeTimeoutMs = args.bridgeTimeoutMs === undefined ? 10000 : args.bridgeTimeoutMs;
    if (!Number.isInteger(bridgeTimeoutMs) || bridgeTimeoutMs < 1000 || bridgeTimeoutMs > 30000) {
      return { error: 'bridgeTimeoutMs must be an integer from 1000 to 30000.' };
    }

    const cmdArgs = ['-d', '--path', args.projectPath];
    if (args.headless) cmdArgs.push('--headless');
    if (args.scene) {
      if (!validatePath(args.scene)) return { error: 'Invalid scene path.' };
      cmdArgs.push(resolve(args.projectPath, args.scene.replace(/^res:\/\//, '')));
    }

    try {
      if (!this.godotPath) await this.detectGodotPath();
      if (!this.godotPath) return { error: 'Could not find a valid Godot executable path.' };
      if (this.activeProcess) await this.terminateProject(this.activeProcess);
      if (this.interactionAutoload) this.removeInteractionServer(this.interactionAutoload.projectPath);

      const projectPath = realpathSync(args.projectPath);
      this.injectInteractionServer(projectPath);
      try {
        const port = await availableInteractionPort(this.interactionAutoload ? 0 : this.INTERACTION_PORT);
        const child = spawn(this.engineExecutable(), cmdArgs, {
          stdio: 'pipe',
          env: { ...process.env, GODOT_MCP_PORT: String(port) },
        });
        const run = this.trackProject(child, projectPath, port);
        try {
          await once(child, 'spawn');
        } catch (error) {
          await run.closed;
          throw error;
        }
        const deadline = performance.now() + bridgeTimeoutMs;
        const connection = this.connectToGame(run, args.waitForBridge ? bridgeTimeoutMs : undefined).catch(error => {
          if (!run.connectionAbort.signal.aborted) this.logDebug('Game connection failed: ' + error);
          return false;
        });
        const message = `Godot project started in debug mode. Use get_debug_output to see output. Game interaction server connecting on port ${port}...`;
        return { run, connection, deadline, message };
      } catch (error) {
        this.removeInteractionServer(projectPath);
        throw error;
      }
    } catch (error) {
      return { error: 'Failed to run Godot project: ' + (error instanceof Error ? error.message : String(error)) };
    }
  }

  private engineExecutable(): string {
    const executable = this.godotPath!;
    if (process.platform === 'win32' && /_console\.exe$/i.test(executable)) {
      // Godot's Windows console wrapper starts a separate engine process.
      const target = realpathSync(executable);
      const engine = target.replace(/_console\.exe$/i, '.exe');
      if (existsSync(engine)) return engine;
    }
    return executable;
  }

  private trackProject(child: ChildProcessWithoutNullStreams, projectPath: string, port: number): GodotProcess {
    const run: GodotProcess = {
      process: child, projectPath, port, output: [], errors: [], outputOffset: 0, errorOffset: 0,
      exitCode: null, signal: null, stopRequested: false, connectionAbort: new AbortController(),
      closed: new Promise<void>(resolveClosed => {
        child.once('close', (code, signal) => {
          run.exitCode = code;
          run.signal = signal;
          if (this.activeProcess === run) {
            run.connectionAbort.abort();
            this.disconnectFromGame();
            this.activeProcess = null;
            const { output, errors, outputOffset, errorOffset, exitCode, stopRequested } = run;
            this.lastOutput = { projectPath, output, errors, outputOffset, errorOffset, exitCode, signal, stopRequested };
            try {
              this.removeInteractionServer(projectPath);
            } catch (error) {
              run.cleanupError = error instanceof Error ? error : new Error(String(error));
              console.error('[SERVER] Failed to restore Godot project:', run.cleanupError.message);
            }
          }
          resolveClosed();
        });
      }),
    };
    this.activeProcess = run;
    this.lastOutput = null;
    this.lastLogIndex = 0;
    this.lastErrorIndex = 0;
    this.debugOutputCursor = 0;
    this.debugErrorCursor = 0;

    captureProcessLines(child.stdout, lines => {
      run.outputOffset += appendBoundedLines(run.output, lines);
      if (DEBUG_MODE) lines.forEach(line => this.logDebug('[Godot stdout] ' + line));
    });
    captureProcessLines(child.stderr, lines => {
      run.errorOffset += appendBoundedLines(run.errors, lines);
      if (DEBUG_MODE) lines.forEach(line => this.logDebug('[Godot stderr] ' + line));
    });
    child.on('error', error => {
      run.errorOffset += appendBoundedLines(run.errors, [error.message]);
    });
    return run;
  }

  /**
   * Handle the get_debug_output tool
   */
  private async handleGetDebugOutput(args: any = {}) {
    args = normalizeParameters(args || {});
    const run = this.activeProcess ?? this.lastOutput;
    if (!run) {
      return createErrorResponse(
        'No active Godot process.'
      );
    }

    try {
      const page = this.readDebugPage(run, args);
      const result = {
        ...page,
        running: !!this.activeProcess,
        interactionConnected: !!this.activeProcess && this.gameConnection.connected,
        exitCode: run.exitCode,
        signal: run.signal,
      };
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    } catch (error: unknown) {
      return createErrorResponse(error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * Read the lines get_debug_output has not returned yet, one bounded page per stream.
   */
  private readDebugPage(run: GodotOutput, args: any = {}) {
    const limit = args.limit ?? 200;
    const output = readLogPage(run.output, run.outputOffset, args.outputCursor ?? this.debugOutputCursor, limit);
    const errors = readLogPage(run.errors, run.errorOffset, args.errorCursor ?? this.debugErrorCursor, limit);
    this.debugOutputCursor = output.nextCursor;
    this.debugErrorCursor = errors.nextCursor;
    return {
      output: output.lines,
      errors: errors.lines,
      outputCursor: output.nextCursor,
      errorCursor: errors.nextCursor,
      hasMore: output.hasMore || errors.hasMore,
      dropped: output.dropped || errors.dropped,
    };
  }

  /**
   * Handle the stop_project tool
   */
  private async handleStopProject() {
    return this.withProjectChange(async () => {
      const run = this.activeProcess;
      if (!run) return createErrorResponse('No active Godot process to stop.');
      try {
        await this.terminateProject(run);
        const page = this.readDebugPage(run);
        const result = {
          message: 'Godot project stopped',
          finalOutput: page.output,
          finalErrors: page.errors,
          hasMore: page.hasMore,
          exitCode: run.exitCode,
          signal: run.signal,
        };
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (error) {
        return createErrorResponse('Failed to stop Godot project: ' + (error instanceof Error ? error.message : String(error)));
      }
    });
  }

  /**
   * Handle the get_godot_version tool
   */
  private async handleGetGodotVersion() {
    try {
      // Ensure godotPath is set
      if (!this.godotPath) {
        await this.detectGodotPath();
        if (!this.godotPath) {
          return createErrorResponse(
            'Could not find a valid Godot executable path'
          );
        }
      }

      this.logDebug('Getting Godot version');
      const version = await this.engineVersion();
      return {
        content: [
          {
            type: 'text',
            text: version,
          },
        ],
      };
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      return createErrorResponse(
        `Failed to get Godot version: ${errorMessage}`
      );
    }
  }

  /**
   * Handle the list_projects tool
   */
  private async handleListProjects(args: any) {
    // Normalize parameters to camelCase
    args = normalizeParameters(args);
    
    if (!args.directory) {
      return createErrorResponse(
        'Directory is required'
      );
    }

    if (!validatePath(args.directory)) {
      return createErrorResponse(
        'Invalid directory path'
      );
    }

    try {
      this.logDebug(`Listing Godot projects in directory: ${args.directory}`);
      if (!existsSync(args.directory)) {
        return createErrorResponse(
          `Directory does not exist: ${args.directory}`
        );
      }

      const recursive = args.recursive === true;
      const projects = this.findGodotProjects(args.directory, recursive);

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(projects),
          },
        ],
      };
    } catch (error: any) {
      return createErrorResponse(
        `Failed to list projects: ${error?.message || 'Unknown error'}`
      );
    }
  }

  /**
   * Get the structure of a Godot project asynchronously by counting files recursively
   * @param projectPath Path to the Godot project
   * @returns Promise resolving to an object with counts of scenes, scripts, assets, and other files
   */
  private getProjectStructureAsync(projectPath: string): Promise<any> {
    return new Promise((resolve) => {
      try {
        const structure = {
          scenes: 0,
          scripts: 0,
          assets: 0,
          other: 0,
        };

        const scanDirectory = (currentPath: string) => {
          const entries = readdirSync(currentPath, { withFileTypes: true });
          
          for (const entry of entries) {
            const entryPath = join(currentPath, entry.name);
            
            // Skip hidden files and directories
            if (entry.name.startsWith('.')) {
              continue;
            }
            
            if (entry.isDirectory()) {
              // Recursively scan subdirectories
              scanDirectory(entryPath);
            } else if (entry.isFile()) {
              // Count file by extension
              const ext = entry.name.split('.').pop()?.toLowerCase();
              
              if (ext === 'tscn') {
                structure.scenes++;
              } else if (ext === 'gd' || ext === 'gdscript' || ext === 'cs') {
                structure.scripts++;
              } else if (['png', 'jpg', 'jpeg', 'webp', 'svg', 'ttf', 'wav', 'mp3', 'ogg'].includes(ext || '')) {
                structure.assets++;
              } else {
                structure.other++;
              }
            }
          }
        };
        
        // Start scanning from the project root
        scanDirectory(projectPath);
        resolve(structure);
      } catch (error) {
        this.logDebug(`Error getting project structure asynchronously: ${error}`);
        resolve({ 
          error: 'Failed to get project structure',
          scenes: 0,
          scripts: 0,
          assets: 0,
          other: 0
        });
      }
    });
  }

  /**
   * Handle the get_project_info tool
   */
  private async handleGetProjectInfo(args: any) {
    // Normalize parameters to camelCase
    args = normalizeParameters(args);
    
    if (!args.projectPath) {
      return createErrorResponse(
        'Project path is required'
      );
    }
  
    if (!validatePath(args.projectPath)) {
      return createErrorResponse(
        'Invalid project path'
      );
    }
  
    try {
      // Ensure godotPath is set
      if (!this.godotPath) {
        await this.detectGodotPath();
        if (!this.godotPath) {
          return createErrorResponse(
            'Could not find a valid Godot executable path'
          );
        }
      }
  
      // Check if the project directory exists and contains a project.godot file
      const projectFile = join(args.projectPath, 'project.godot');
      if (!existsSync(projectFile)) {
        return createErrorResponse(
          `Not a valid Godot project: ${args.projectPath}`
        );
      }
  
      this.logDebug(`Getting project info for: ${args.projectPath}`);
  
      const godotVersion = await this.engineVersion();
  
      // Get project structure using the recursive method
      const projectStructure = await this.getProjectStructureAsync(args.projectPath);
  
      // Extract project name from project.godot file
      let projectName = basename(args.projectPath);
      try {
        const projectFileContent = readFileSync(projectFile, 'utf8');
        const configNameMatch = projectFileContent.match(/config\/name="([^"]+)"/);
        if (configNameMatch && configNameMatch[1]) {
          projectName = configNameMatch[1];
          this.logDebug(`Found project name in config: ${projectName}`);
        }
      } catch (error) {
        this.logDebug(`Error reading project file: ${error}`);
        // Continue with default project name if extraction fails
      }
  
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              name: projectName,
              path: args.projectPath,
              godotVersion,
              isDotnet: this.isDotnetProject(args.projectPath),
              structure: projectStructure,
            }),
          },
        ],
      };
    } catch (error: any) {
      return createErrorResponse(
        `Failed to get project info: ${error?.message || 'Unknown error'}`
      );
    }
  }

  /**
   * Handle the create_scene tool
   */
  private async handleCreateScene(args: any) {
    // Normalize parameters to camelCase
    args = normalizeParameters(args);
    
    if (!args.projectPath || !args.scenePath) {
      return createErrorResponse(
        'Project path and scene path are required'
      );
    }

    if (!validatePath(args.projectPath) || !validatePath(args.scenePath)) {
      return createErrorResponse(
        'Invalid path'
      );
    }

    try {
      // Check if the project directory exists and contains a project.godot file
      const projectFile = join(args.projectPath, 'project.godot');
      if (!existsSync(projectFile)) {
        return createErrorResponse(
          `Not a valid Godot project: ${args.projectPath}`
        );
      }

      // Prepare parameters for the operation (already in camelCase)
      const params = {
        scenePath: args.scenePath,
        rootNodeType: args.rootNodeType || 'Node2D',
      };

      // Execute the operation
      const { stdout } = await this.executeOperation('create_scene', params, args.projectPath);


      return {
        content: [
          {
            type: 'text',
            text: `Scene created successfully at: ${args.scenePath}\n\nOutput: ${stdout}`,
          },
        ],
      };
    } catch (error: any) {
      return createErrorResponse(
        `Failed to create scene: ${error?.message || 'Unknown error'}`
      );
    }
  }

  /**
   * Handle the add_node tool
   */
  private async handleAddNode(args: any) {
    const { projectPath, scenePath, nodeType, instanceScenePath, nodeName, parentNodePath, properties } = normalizeParameters(args || {});
    if ([projectPath, scenePath, nodeName].some(value => typeof value !== 'string' || !value.trim())) {
      return createErrorResponse('projectPath, scenePath, and nodeName are required.');
    }
    if ((nodeType === undefined) === (instanceScenePath === undefined)
      || (nodeType !== undefined && (typeof nodeType !== 'string' || !nodeType.trim()))
      || (instanceScenePath !== undefined && (typeof instanceScenePath !== 'string' || !/\.(?:tscn|scn)$/i.test(instanceScenePath)))) {
      return createErrorResponse('Supply either a nodeType or a source .tscn or .scn file in instanceScenePath.');
    }
    if (!validatePath(projectPath) || !validatePath(scenePath)) return createErrorResponse('Invalid path.');
    if (parentNodePath !== undefined && typeof parentNodePath !== 'string') return createErrorResponse('parentNodePath must be a string.');

    try {
      if (!statSync(join(projectPath, 'project.godot'), { throwIfNoEntry: false })?.isFile()) {
        return createErrorResponse(`Not a valid Godot project: ${projectPath}`);
      }
      const destination = resolveProjectFile(projectPath, scenePath);
      if (!statSync(destination, { throwIfNoEntry: false })?.isFile()) {
        return createErrorResponse(`Scene file does not exist: ${scenePath}`);
      }
      let sourcePath: string | undefined;
      if (instanceScenePath !== undefined) {
        const source = resolveProjectFile(projectPath, instanceScenePath);
        if (!statSync(source, { throwIfNoEntry: false })?.isFile()) {
          return createErrorResponse(`Source scene file does not exist: ${instanceScenePath}`);
        }
        if (realpathSync(source) === realpathSync(destination)) {
          return createErrorResponse('A scene cannot instance itself.');
        }
        sourcePath = `res://${relative(projectPath, source).replace(/\\/g, '/')}`;
      }
      const { stdout } = await this.executeOperation('add_node', {
        scenePath: sourcePath ? `res://${relative(projectPath, destination).replace(/\\/g, '/')}` : scenePath,
        nodeType,
        instanceScenePath: sourcePath,
        nodeName,
        parentNodePath,
        properties,
      }, projectPath);
      const summary = sourcePath
        ? `Scene '${sourcePath}' instanced as '${nodeName}' in '${scenePath}'.`
        : `Node '${nodeName}' of type '${nodeType}' added successfully to '${scenePath}'.`;
      return {
        content: [
          {
            type: 'text',
            text: `${summary}\n\nOutput: ${stdout}`,
          },
        ],
      };
    } catch (error: any) {
      return createErrorResponse(
        `Failed to add node: ${error?.message || 'Unknown error'}`
      );
    }
  }

  /**
   * Handle the load_sprite tool
   */
  private async handleLoadSprite(args: any) {
    // Normalize parameters to camelCase
    args = normalizeParameters(args);
    
    if (!args.projectPath || !args.scenePath || !args.nodePath || !args.texturePath) {
      return createErrorResponse(
        'Missing required parameters'
      );
    }

    if (
      !validatePath(args.projectPath) ||
      !validatePath(args.scenePath) ||
      !validatePath(args.nodePath) ||
      !validatePath(args.texturePath)
    ) {
      return createErrorResponse(
        'Invalid path'
      );
    }

    try {
      // Check if the project directory exists and contains a project.godot file
      const projectFile = join(args.projectPath, 'project.godot');
      if (!existsSync(projectFile)) {
        return createErrorResponse(
          `Not a valid Godot project: ${args.projectPath}`
        );
      }

      // Check if the scene file exists
      const scenePath = resolveProjectFile(args.projectPath, args.scenePath);
      if (!existsSync(scenePath)) {
        return createErrorResponse(
          `Scene file does not exist: ${args.scenePath}`
        );
      }

      // Check if the texture file exists
      const texturePath = resolveProjectFile(args.projectPath, args.texturePath);
      if (!existsSync(texturePath)) {
        return createErrorResponse(
          `Texture file does not exist: ${args.texturePath}`
        );
      }

      // Prepare parameters for the operation (already in camelCase)
      const params = {
        scenePath: args.scenePath,
        nodePath: args.nodePath,
        texturePath: args.texturePath,
      };

      // Execute the operation
      const { stdout } = await this.executeOperation('load_sprite', params, args.projectPath);


      return {
        content: [
          {
            type: 'text',
            text: `Sprite loaded successfully with texture: ${args.texturePath}\n\nOutput: ${stdout}`,
          },
        ],
      };
    } catch (error: any) {
      return createErrorResponse(
        `Failed to load sprite: ${error?.message || 'Unknown error'}`
      );
    }
  }

  /**
   * Handle the export_mesh_library tool
   */
  private async handleExportMeshLibrary(args: any) {
    // Normalize parameters to camelCase
    args = normalizeParameters(args);
    
    if (!args.projectPath || !args.scenePath || !args.outputPath) {
      return createErrorResponse(
        'Missing required parameters'
      );
    }

    if (
      !validatePath(args.projectPath) ||
      !validatePath(args.scenePath) ||
      !validatePath(args.outputPath)
    ) {
      return createErrorResponse(
        'Invalid path'
      );
    }

    try {
      // Check if the project directory exists and contains a project.godot file
      const projectFile = join(args.projectPath, 'project.godot');
      if (!existsSync(projectFile)) {
        return createErrorResponse(
          `Not a valid Godot project: ${args.projectPath}`
        );
      }

      // Check if the scene file exists
      const scenePath = resolveProjectFile(args.projectPath, args.scenePath);
      if (!existsSync(scenePath)) {
        return createErrorResponse(
          `Scene file does not exist: ${args.scenePath}`
        );
      }

      // Prepare parameters for the operation (already in camelCase)
      const params: any = {
        scenePath: args.scenePath,
        outputPath: args.outputPath,
      };

      // Add optional parameters
      if (args.meshItemNames && Array.isArray(args.meshItemNames)) {
        params.meshItemNames = args.meshItemNames;
      }

      // Execute the operation
      const { stdout } = await this.executeOperation('export_mesh_library', params, args.projectPath);


      return {
        content: [
          {
            type: 'text',
            text: `MeshLibrary exported successfully to: ${args.outputPath}\n\nOutput: ${stdout}`,
          },
        ],
      };
    } catch (error: any) {
      return createErrorResponse(
        `Failed to export mesh library: ${error?.message || 'Unknown error'}`
      );
    }
  }

  /**
   * Handle the save_scene tool
   */
  private async handleSaveScene(args: any) {
    // Normalize parameters to camelCase
    args = normalizeParameters(args);
    
    if (!args.projectPath || !args.scenePath) {
      return createErrorResponse(
        'Missing required parameters'
      );
    }

    if (!validatePath(args.projectPath) || !validatePath(args.scenePath)) {
      return createErrorResponse(
        'Invalid path'
      );
    }

    // If newPath is provided, validate it
    if (args.newPath && !validatePath(args.newPath)) {
      return createErrorResponse(
        'Invalid new path'
      );
    }

    try {
      // Check if the project directory exists and contains a project.godot file
      const projectFile = join(args.projectPath, 'project.godot');
      if (!existsSync(projectFile)) {
        return createErrorResponse(
          `Not a valid Godot project: ${args.projectPath}`
        );
      }

      // Check if the scene file exists
      const scenePath = resolveProjectFile(args.projectPath, args.scenePath);
      if (!existsSync(scenePath)) {
        return createErrorResponse(
          `Scene file does not exist: ${args.scenePath}`
        );
      }

      // Prepare parameters for the operation (already in camelCase)
      const params: any = {
        scenePath: args.scenePath,
      };

      // Add optional parameters
      if (args.newPath) {
        params.newPath = args.newPath;
      }

      // Execute the operation
      const { stdout } = await this.executeOperation('save_scene', params, args.projectPath);


      const savePath = args.newPath || args.scenePath;
      return {
        content: [
          {
            type: 'text',
            text: `Scene saved successfully to: ${savePath}\n\nOutput: ${stdout}`,
          },
        ],
      };
    } catch (error: any) {
      return createErrorResponse(
        `Failed to save scene: ${error?.message || 'Unknown error'}`
      );
    }
  }

  /**
   * Handle the get_uid tool
   */
  private async handleGetUid(args: any) {
    // Normalize parameters to camelCase
    args = normalizeParameters(args);
    
    if (!args.projectPath || !args.filePath) {
      return createErrorResponse(
        'Missing required parameters'
      );
    }

    if (!validatePath(args.projectPath) || !validatePath(args.filePath)) {
      return createErrorResponse(
        'Invalid path'
      );
    }

    try {
      // Ensure godotPath is set
      if (!this.godotPath) {
        await this.detectGodotPath();
        if (!this.godotPath) {
          return createErrorResponse(
            'Could not find a valid Godot executable path'
          );
        }
      }

      // Check if the project directory exists and contains a project.godot file
      const projectFile = join(args.projectPath, 'project.godot');
      if (!existsSync(projectFile)) {
        return createErrorResponse(
          `Not a valid Godot project: ${args.projectPath}`
        );
      }

      // Check if the file exists
      const filePath = resolveProjectFile(args.projectPath, args.filePath);
      if (!existsSync(filePath)) {
        return createErrorResponse(
          `File does not exist: ${args.filePath}`
        );
      }

      // Get Godot version to check if UIDs are supported
      const version = await this.engineVersion();

      if (!isGodot44OrLater(version)) {
        return createErrorResponse(
          `UIDs are only supported in Godot 4.4 or later. Current version: ${version}`
        );
      }

      const resourcePath = relative(args.projectPath, filePath).replace(/\\/g, '/');
      const { stdout } = await this.executeOperation('get_uid', { filePath: resourcePath }, args.projectPath);
      return { content: [{ type: 'text', text: this.readUidResult(stdout) }] };
    } catch (error: any) {
      return createErrorResponse(
        `Failed to get UID: ${error?.message || 'Unknown error'}`
      );
    }
  }


  /**
   * Handle the game_screenshot tool
   */
  private async handleGameScreenshot() {
    if (!this.activeProcess) {
      return createErrorResponse('No active Godot process. Use run_project first.');
    }
    if (!this.gameConnection.connected) {
      return createErrorResponse('Not connected to game interaction server. Wait a moment and try again.');
    }

    try {
      const response = await this.sendGameCommand('screenshot');
      if (response.error) {
        return createErrorResponse(`Screenshot failed: ${response.error}`);
      }
      return {
        content: [
          {
            type: 'image',
            data: response.data,
            mimeType: 'image/png',
          },
          {
            type: 'text',
            text: `Screenshot captured: ${response.width}x${response.height}`,
          },
        ],
      };
    } catch (error: any) {
      return createErrorResponse(`Screenshot failed: ${error?.message || 'Unknown error'}`);
    }
  }

  private async handleGameClick(args: any) {
    return this.gameCommand('click', args, a => ({ x: a.x ?? 0, y: a.y ?? 0, button: a.button ?? 1 }));
  }

  private async handleGameKeyPress(args: any) {
    args = args || {};
    if (!args.key && !args.action) return createErrorResponse('Must provide either "key" or "action" parameter.');
    const params: Record<string, any> = {};
    if (args.key) params.key = args.key;
    if (args.action) params.action = args.action;
    if (args.pressed !== undefined) params.pressed = args.pressed;
    return this.gameCommand('key_press', args, () => params);
  }

  private async handleGameMouseMove(args: any) {
    return this.gameCommand('mouse_move', args, a => ({
      x: a.x ?? 0, y: a.y ?? 0, relative_x: a.relative_x ?? 0, relative_y: a.relative_y ?? 0,
    }));
  }

  private async handleGameGetUi() {
    return this.gameCommand('get_ui_elements', {}, () => ({}));
  }

  private async handleGameGetSceneTree() {
    return this.gameCommand('get_scene_tree', {}, () => ({}));
  }

  private async handleGameEval(args: any) {
    args = normalizeParameters(args || {});
    if (!args.code) return createErrorResponse('code parameter is required.');
    return this.gameCommand('eval', args, a => ({ code: a.code }), 30000);
  }

  private async handleGameGetProperty(args: any) {
    args = normalizeParameters(args || {});
    if (!args.nodePath || !args.property) return createErrorResponse('nodePath and property are required.');
    return this.gameCommand('get_property', args, a => ({ node_path: a.nodePath, property: a.property }));
  }

  private async handleGameSetProperty(args: any) {
    args = normalizeParameters(args || {});
    if (!args.nodePath || !args.property) return createErrorResponse('nodePath and property are required.');
    return this.gameCommand('set_property', args, a => ({
      node_path: a.nodePath, property: a.property, value: a.value, type_hint: a.typeHint || '',
    }));
  }

  private async handleGameCallMethod(args: any) {
    args = normalizeParameters(args || {});
    if (!args.nodePath || !args.method) return createErrorResponse('nodePath and method are required.');
    return this.gameCommand('call_method', args, a => ({
      node_path: a.nodePath, method: a.method, args: a.args || [],
    }));
  }

  private async handleGameGetNodeInfo(args: any) {
    args = normalizeParameters(args || {});
    if (!args.nodePath) return createErrorResponse('nodePath is required.');
    return this.gameCommand('get_node_info', args, a => ({ node_path: a.nodePath }));
  }

  private async handleGameInstantiateScene(args: any) {
    args = normalizeParameters(args || {});
    if (!args.scenePath) return createErrorResponse('scenePath is required.');
    return this.gameCommand('instantiate_scene', args, a => ({
      scene_path: a.scenePath, parent_path: a.parentPath || '/root',
    }));
  }

  private async handleGameRemoveNode(args: any) {
    args = normalizeParameters(args || {});
    if (!args.nodePath) return createErrorResponse('nodePath is required.');
    return this.gameCommand('remove_node', args, a => ({ node_path: a.nodePath }));
  }

  private async handleGameChangeScene(args: any) {
    args = normalizeParameters(args || {});
    if (!args.scenePath) return createErrorResponse('scenePath is required.');
    return this.gameCommand('change_scene', args, a => ({ scene_path: a.scenePath }));
  }

  private async handleGamePause(args: any) {
    return this.gameCommand('pause', args, a => ({ paused: a.paused !== undefined ? a.paused : true }));
  }

  private async handleGamePerformance() {
    return this.gameCommand('get_performance', {}, () => ({}));
  }

  private async handleGameWait(args: any) {
    return this.gameCommand('wait', args, a => ({ frames: a.frames || 1, frame_type: a.frameType || 'render' }), 30000);
  }


  /**
   * Handle the read_scene tool - Read a scene file structure
   */
  private async handleReadScene(args: any) {
    args = normalizeParameters(args || {});
    if (!args.projectPath || !args.scenePath) {
      return createErrorResponse('projectPath and scenePath are required.');
    }

    if (!validatePath(args.projectPath) || !validatePath(args.scenePath)) {
      return createErrorResponse('Invalid path.');
    }

    const projectFile = join(args.projectPath, 'project.godot');
    if (!existsSync(projectFile)) {
      return createErrorResponse(`Not a valid Godot project: ${args.projectPath}`);
    }

    const scenePath = resolveProjectFile(args.projectPath, args.scenePath);
    if (!existsSync(scenePath)) {
      return createErrorResponse(`Scene file does not exist: ${args.scenePath}`);
    }

    try {
      const { stdout, stderr } = await this.executeOperation('read_scene', {
        scenePath: args.scenePath,
      }, args.projectPath);

      // Extract JSON from the SCENE_JSON_START/END markers
      const startMarker = 'SCENE_JSON_START';
      const endMarker = 'SCENE_JSON_END';
      const startIdx = stdout.indexOf(startMarker);
      const endIdx = stdout.indexOf(endMarker);

      if (startIdx !== -1 && endIdx !== -1) {
        const jsonStr = stdout.substring(startIdx + startMarker.length, endIdx).trim();
        try {
          const parsed = JSON.parse(jsonStr);
          return {
            content: [{ type: 'text', text: JSON.stringify(parsed) }],
          };
        } catch {
          return {
            content: [{ type: 'text', text: `Raw scene data:\n${jsonStr}` }],
          };
        }
      }

      return {
        content: [{ type: 'text', text: `Scene read output:\n${stdout}\n${stderr ? 'Errors:\n' + stderr : ''}` }],
      };
    } catch (error: any) {
      return createErrorResponse(`Failed to read scene: ${error?.message || 'Unknown error'}`);
    }
  }

  /**
   * Handle the modify_scene_node tool
   */
  private async handleModifySceneNode(args: any) {
    args = normalizeParameters(args || {});
    if (!args.projectPath || !args.scenePath || !args.nodePath || !args.properties)
      return createErrorResponse('projectPath, scenePath, nodePath, and properties are required.');
    return this.headlessOp('modify_node', args, a => ({
      projectPath: a.projectPath,
      params: { scenePath: a.scenePath, nodePath: a.nodePath, properties: a.properties },
    }));
  }

  private async handleRemoveSceneNode(args: any) {
    args = normalizeParameters(args || {});
    if (!args.projectPath || !args.scenePath || !args.nodePath)
      return createErrorResponse('projectPath, scenePath, and nodePath are required.');
    return this.headlessOp('remove_node', args, a => ({
      projectPath: a.projectPath,
      params: { scenePath: a.scenePath, nodePath: a.nodePath },
    }));
  }


  /**
   * Handle the read_project_settings tool - Parse project.godot as JSON
   */
  private async handleReadProjectSettings(args: any) {
    args = normalizeParameters(args || {});
    if (!args.projectPath) {
      return createErrorResponse('projectPath is required.');
    }

    if (!validatePath(args.projectPath)) {
      return createErrorResponse('Invalid path.');
    }

    const projectFile = join(args.projectPath, 'project.godot');
    if (!existsSync(projectFile)) {
      return createErrorResponse(`Not a valid Godot project: ${args.projectPath}`);
    }

    try {
      const content = readFileSync(projectFile, 'utf8');
      const sections: Record<string, Record<string, string>> = Object.create(null);
      for (const section of configSections(content)) {
        if (!section.name) continue;
        const values = sections[section.name] ??= Object.create(null);
        for (const [key, setting] of section.settings) values[key] = setting.value;
      }

      return {
        content: [{ type: 'text', text: JSON.stringify(sections) }],
      };
    } catch (error: any) {
      return createErrorResponse(`Failed to read project settings: ${error?.message || 'Unknown error'}`);
    }
  }

  /**
   * Handle the modify_project_settings tool - Change a project.godot setting
   */
  private async handleModifyProjectSettings(args: any) {
    args = normalizeParameters(args || {});
    if (!args.projectPath || !args.section || !args.key || args.value === undefined) {
      return createErrorResponse('projectPath, section, key, and value are required.');
    }

    if (!validatePath(args.projectPath)) {
      return createErrorResponse('Invalid path.');
    }

    const projectFile = join(args.projectPath, 'project.godot');
    if (!existsSync(projectFile)) {
      return createErrorResponse(`Not a valid Godot project: ${args.projectPath}`);
    }

    try {
      if (typeof args.section !== 'string' || /[\]\r\n]/.test(args.section) || typeof args.key !== 'string')
        return createErrorResponse('Invalid section or key.');
      const content = readFileSync(projectFile, 'utf8');
      const sections = configSections(content).filter(section => section.name === args.section).reverse();
      const setting = sections.find(section => section.settings.has(args.key))?.settings.get(args.key);
      let updated: string;
      if (setting) {
        updated = content.slice(0, setting.valueStart) + args.value + content.slice(setting.valueStart + setting.value.length);
      } else {
        const eol = content.includes('\r\n') ? '\r\n' : '\n';
        const key = /^[\w./-]+$/.test(args.key) ? args.key : JSON.stringify(args.key);
        const section = sections[0];
        const insertAt = section?.end ?? content.length;
        const prefix = content.slice(0, insertAt);
        const separator = prefix && !prefix.endsWith('\n') ? eol : '';
        const header = section ? '' : `${eol}[${args.section}]${eol}${eol}`;
        updated = prefix + separator + header + `${key}=${args.value}${eol}` + content.slice(insertAt);
      }
      if (updated !== content) writeConfigFile(projectFile, updated);
      return {
        content: [{ type: 'text', text: `Setting updated: [${args.section}] ${args.key}=${args.value}` }],
      };
    } catch (error: any) {
      return createErrorResponse(`Failed to modify project settings: ${error?.message || 'Unknown error'}`);
    }
  }

  /**
   * Handle the list_project_files tool - List files with extension filtering
   */
  private async handleListProjectFiles(args: any) {
    args = normalizeParameters(args || {});
    if (!args.projectPath) {
      return createErrorResponse('projectPath is required.');
    }

    if (!validatePath(args.projectPath)) {
      return createErrorResponse('Invalid path.');
    }

    if (!existsSync(args.projectPath)) {
      return createErrorResponse(`Directory does not exist: ${args.projectPath}`);
    }

    try {
      const baseDir = args.subdirectory
        ? join(args.projectPath, args.subdirectory)
        : args.projectPath;

      if (!existsSync(baseDir)) {
        return createErrorResponse(`Subdirectory does not exist: ${args.subdirectory}`);
      }

      const files: string[] = [];
      const extensions: string[] | undefined = args.extensions;

      const scanDir = (dir: string, relativeTo: string) => {
        const entries = readdirSync(dir, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.name.startsWith('.')) continue;
          const fullPath = join(dir, entry.name);
          const relativePath = fullPath.substring(relativeTo.length + 1).replace(/\\/g, '/');

          if (entry.isDirectory()) {
            scanDir(fullPath, relativeTo);
          } else if (entry.isFile()) {
            if (extensions && extensions.length > 0) {
              const ext = '.' + entry.name.split('.').pop();
              if (extensions.includes(ext)) {
                files.push(relativePath);
              }
            } else {
              files.push(relativePath);
            }
          }
        }
      };

      scanDir(baseDir, args.projectPath);

      return {
        content: [{ type: 'text', text: JSON.stringify({ count: files.length, files }) }],
      };
    } catch (error: any) {
      return createErrorResponse(`Failed to list project files: ${error?.message || 'Unknown error'}`);
    }
  }

  private async handleImportProjectAssets(args: any) {
    const { projectPath } = normalizeParameters(args || {});
    if (typeof projectPath !== 'string' || !validatePath(projectPath)) return createErrorResponse('Invalid projectPath.');
    try {
      if (!statSync(join(projectPath, 'project.godot'), { throwIfNoEntry: false })?.isFile())
        return createErrorResponse(`Not a valid Godot project: ${projectPath}`);
      if (!this.godotPath) await this.detectGodotPath();
      if (!this.godotPath) return createErrorResponse('Could not find a valid Godot executable path.');
      const result = await this.importProjectAssets(projectPath);
      return { content: [{ type: 'text', text: JSON.stringify(result) }], isError: result.error !== null };
    } catch (error) {
      return createErrorResponse(`Failed to start Godot import: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async handleLookupGodotApi(args: OperationParams = {}) {
    const { query, kind, className, limit } = normalizeParameters(args);
    try {
      if (!this.godotPath) await this.detectGodotPath();
      if (!this.godotPath) return createErrorResponse('Could not find a valid Godot executable path.');
      const result = await lookupGodotApi(this.engineExecutable(), { query, kind, className, limit });
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    } catch (error) {
      return createErrorResponse(`Godot API lookup failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async handleBatchSceneOperations(args: any) {
    args = normalizeParameters(args || {});
    if (typeof args.projectPath !== 'string' || !args.projectPath) return createErrorResponse('projectPath is required.');
    if (!existsSync(join(args.projectPath, 'project.godot'))) return createErrorResponse(`Not a valid Godot project: ${args.projectPath}`);
    if (args.stopOnError !== undefined && typeof args.stopOnError !== 'boolean') return createErrorResponse('stopOnError must be true or false.');
    let plan;
    try {
      plan = planBatch(args.projectPath, args.operations, ALLOWED_PROJECT_ROOTS);
    } catch (error: unknown) {
      return createErrorResponse(error instanceof Error ? error.message : String(error));
    }
    try {
      const run = await this.runOperationProcess('batch', {
        // convertCamelToSnakeCase does not enter arrays, so each operation's params are converted here.
        operations: plan.map(entry => ({ operation: entry.operation, params: convertCamelToSnakeCase(entry.params) })),
        stopOnError: args.stopOnError ?? true,
      }, args.projectPath, 120_000 + plan.length * 15_000);
      const results = readBatchResults(plan, run.stdout, run.stderr);
      const count = (status: string) => results.filter(result => result.status === status).length;
      const report = { success: count('ok') === results.length, completed: count('ok'), failed: count('failed'), notRun: count('not_run'), results };
      return { content: [{ type: 'text', text: JSON.stringify(report) }], ...(report.success ? {} : { isError: true }) };
    } catch (error: unknown) {
      return createErrorResponse(`batch_scene_operations failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private editorProject(args: any): string | { error: ReturnType<typeof createErrorResponse> } {
    if (typeof args.projectPath !== 'string' || !args.projectPath) return { error: createErrorResponse('projectPath is required.') };
    if (!existsSync(join(args.projectPath, 'project.godot'))) return { error: createErrorResponse(`Not a valid Godot project: ${args.projectPath}`) };
    return args.projectPath;
  }

  private async handleEditorBridge(args: any) {
    args = normalizeParameters(args || {});
    const projectPath = this.editorProject(args);
    if (typeof projectPath !== 'string') return projectPath.error;
    try {
      let result;
      if (args.action === 'install') result = installEditorPlugin(projectPath, join(dirname(this.operationsScriptPath), 'editor_plugin'));
      else if (args.action === 'uninstall') result = uninstallEditorPlugin(projectPath);
      else if (args.action === 'status') result = await editorBridgeStatus(projectPath);
      else return createErrorResponse('action must be install, uninstall or status.');
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    } catch (error: unknown) {
      return createErrorResponse(`editor_bridge failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async handleEditorGetState(args: any) {
    args = normalizeParameters(args || {});
    const projectPath = this.editorProject(args);
    if (typeof projectPath !== 'string') return projectPath.error;
    if (args.includeTree !== undefined && typeof args.includeTree !== 'boolean') return createErrorResponse('includeTree must be true or false.');
    const maxNodes = args.maxNodes ?? 200;
    if (!Number.isInteger(maxNodes) || maxNodes < 1 || maxNodes > 2000) return createErrorResponse('maxNodes must be an integer from 1 to 2000.');
    try {
      const state = await sendEditorCommand(projectPath, 'get_state', { includeTree: args.includeTree ?? true, maxNodes });
      return { content: [{ type: 'text', text: JSON.stringify(state) }] };
    } catch (error: unknown) {
      return createErrorResponse(`editor_get_state failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async handleEditorEdit(args: any) {
    args = normalizeParameters(args || {});
    const projectPath = this.editorProject(args);
    if (typeof projectPath !== 'string') return projectPath.error;
    if (!EDITOR_ACTIONS.includes(args.action)) return createErrorResponse(`action must be one of ${EDITOR_ACTIONS.join(', ')}.`);
    try {
      const scenePath = args.scenePath === undefined ? undefined : bridgeResPath(projectPath, args.scenePath, 'scenePath');
      let result: unknown;
      switch (args.action) {
        case 'open_scene':
          if (!scenePath) return createErrorResponse('open_scene needs scenePath.');
          result = await sendEditorCommand(projectPath, 'open_scene', { scenePath });
          break;
        case 'apply': {
          const operations = args.operations;
          if (!Array.isArray(operations) || operations.length < 1 || operations.length > MAX_EDITOR_OPERATIONS) {
            return createErrorResponse(`apply needs 1 to ${MAX_EDITOR_OPERATIONS} operations.`);
          }
          const prepared = operations.map((operation: any, index: number) => {
            if (!operation || typeof operation !== 'object' || Array.isArray(operation)) throw new Error(`operations[${index}] must be an object.`);
            return operation.instanceScenePath === undefined ? operation
              : { ...operation, instanceScenePath: bridgeResPath(projectPath, operation.instanceScenePath, `operations[${index}].instanceScenePath`) };
          });
          if (scenePath) await sendEditorCommand(projectPath, 'open_scene', { scenePath });
          result = await sendEditorCommand(projectPath, 'apply', { operations: prepared, ...(args.actionName ? { actionName: String(args.actionName) } : {}) });
          break;
        }
        case 'select':
          if (!Array.isArray(args.nodePaths) || !args.nodePaths.every((path: unknown) => typeof path === 'string')) {
            return createErrorResponse('select needs nodePaths, an array of node paths.');
          }
          result = await sendEditorCommand(projectPath, 'select', { nodePaths: args.nodePaths });
          break;
        default:
          result = await sendEditorCommand(projectPath, args.action, {});
      }
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    } catch (error: unknown) {
      return createErrorResponse(`editor_edit failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async handleGdscriptLsp(toolName: string, args: any) {
    args = normalizeParameters(args || {});
    if (typeof args.projectPath !== 'string' || !args.projectPath) return createErrorResponse('projectPath is required.');
    if (!existsSync(join(args.projectPath, 'project.godot'))) return createErrorResponse(`Not a valid Godot project: ${args.projectPath}`);
    try {
      if (!this.godotPath) await this.detectGodotPath();
      if (!this.godotPath) return createErrorResponse('Could not find a valid Godot executable path.');
      const result = toolName === 'gdscript_rename'
        ? await renameGdscriptSymbol(this.lspSessions, this.engineExecutable(), args)
        : await queryGdscript(this.lspSessions, this.engineExecutable(), args);
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    } catch (error: unknown) {
      return createErrorResponse(`${toolName} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async handleCaptureMovie(args: any) {
    args = normalizeParameters(args || {});
    let plan;
    try {
      plan = planMovie(args, ALLOWED_PROJECT_ROOTS);
    } catch (error: unknown) {
      return createErrorResponse(error instanceof Error ? error.message : String(error));
    }
    try {
      if (!this.godotPath) await this.detectGodotPath();
      if (!this.godotPath) return createErrorResponse('Could not find a valid Godot executable path.');
      prepareMovieOutput(plan);
      const { result, returned } = readMovieResult(plan, await runMovie(this.engineExecutable(), plan));
      const content: ({ type: 'text'; text: string } | ReturnType<typeof frameImage>)[] = [{ type: 'text', text: JSON.stringify(result) }];
      for (const frame of returned) {
        content.push({ type: 'text', text: `Frame ${frame.index} (${(frame.index / plan.fps).toFixed(3)} s)` }, frameImage(frame));
      }
      return { content, ...(result.success ? {} : { isError: true }) };
    } catch (error: unknown) {
      return createErrorResponse(`capture_movie failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async handleDotnetBuild(args: any) {
    args = normalizeParameters(args || {});
    if (typeof args.projectPath !== 'string' || !args.projectPath) return createErrorResponse('projectPath is required.');
    if (!existsSync(join(args.projectPath, 'project.godot'))) return createErrorResponse(`Not a valid Godot project: ${args.projectPath}`);
    if (args.buildFile !== undefined && (typeof args.buildFile !== 'string' || !/\.(?:slnx?|csproj)$/i.test(args.buildFile))) {
      return createErrorResponse('buildFile must be a .sln, .slnx or .csproj file.');
    }
    if (args.configuration !== undefined && !['Debug', 'ExportDebug', 'ExportRelease'].includes(args.configuration)) {
      return createErrorResponse('configuration must be Debug, ExportDebug or ExportRelease.');
    }
    const maxDiagnostics = args.maxDiagnostics ?? 100;
    if (!Number.isInteger(maxDiagnostics) || maxDiagnostics < 1 || maxDiagnostics > 500) {
      return createErrorResponse('maxDiagnostics must be an integer from 1 to 500.');
    }
    try {
      const result = await runDotnetBuild({
        projectPath: args.projectPath,
        buildFile: args.buildFile?.replace(/^res:\/\//, ''),
        configuration: args.configuration,
        dotnetPath: process.env.DOTNET_PATH,
        maxDiagnostics,
      });
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    } catch (error: unknown) {
      return createErrorResponse(`dotnet_build failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async handleRunProjectTests(args: OperationParams = {}) {
    const options = normalizeParameters(args);
    if (typeof options.projectPath !== 'string' || !validatePath(options.projectPath)) return createErrorResponse('Invalid projectPath.');
    try {
      if (!this.godotPath) await this.detectGodotPath();
      if (!this.godotPath) return createErrorResponse('Could not find a valid Godot executable path.');
      const result = await runProjectTests({ ...options, projectPath: options.projectPath }, this.engineExecutable(), ALLOWED_PROJECT_ROOTS);
      const isError = !['passed', 'failed', 'no_tests'].includes(result.status);
      return { content: [{ type: 'text', text: JSON.stringify(result) }], isError };
    } catch (error) {
      return createErrorResponse(`Godot test run failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async handleGetProjectDiagnostics(args: OperationParams = {}) {
    const { projectPath, scope, scriptPaths, scenePaths, importProject = true, limit = 10 } = normalizeParameters(args);
    if (typeof projectPath !== 'string' || !validatePath(projectPath)) return createErrorResponse('Invalid projectPath.');
    if (typeof importProject !== 'boolean') return createErrorResponse('importProject must be a boolean.');
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) return createErrorResponse('limit must be an integer from 1 to 50.');
    if (scope !== undefined && scope !== 'changed' && scope !== 'all') return createErrorResponse('scope must be "changed" or "all".');
    if (scenePaths !== undefined && (!Array.isArray(scenePaths) || scenePaths.length < 1 || scenePaths.length > MAX_SCENE_DIAGNOSTIC_PATHS
      || !scenePaths.every(path => typeof path === 'string' && path.length <= MAX_SCENE_DIAGNOSTIC_PATH_LENGTH
        && /\.(?:tscn|scn)$/i.test(path) && !/^(?:[\\/]|[a-z]:)/i.test(path.replace(/^res:\/\//, ''))))) {
      return createErrorResponse(`scenePaths must contain 1 to ${MAX_SCENE_DIAGNOSTIC_PATHS} project-relative or res:// .tscn or .scn paths of at most ${MAX_SCENE_DIAGNOSTIC_PATH_LENGTH} characters each.`);
    }
    if (scriptPaths !== undefined && (!Array.isArray(scriptPaths) || scriptPaths.length < 1 || !scriptPaths.every(path => typeof path === 'string' && path.length > 0))) {
      return createErrorResponse('scriptPaths must contain nonempty paths.');
    }

    const summarize = (diagnostics: ScriptDiagnostic[], truncated = false, diagnosticCount = diagnostics.length) => {
      const picked = diagnostics.slice(0, limit);
      return {
        diagnosticCount,
        diagnostics: picked.map(({ message, file, line }) => ({ message: message.slice(0, 800), file: file?.slice(0, 1024), line })),
        truncated: truncated || diagnosticCount > limit || picked.some(({ message, file }) => message.length > 800 || (file?.length ?? 0) > 1024),
      };
    };
    try {
      if (!statSync(join(projectPath, 'project.godot'), { throwIfNoEntry: false })?.isFile()) return createErrorResponse(`Not a valid Godot project: ${projectPath}`);
      if (!this.godotPath) await this.detectGodotPath();
      if (!this.godotPath) return createErrorResponse('Could not find a valid Godot executable path.');
      const canonical = realpathSync(projectPath);
      let imported;
      if (importProject) {
        try {
          const result = await this.importProjectAssets(canonical);
          const diagnostics = parseGodotScriptDiagnostics(result.stderr, true).concat(parseGodotScriptDiagnostics(result.stdout, true));
          imported = { status: result.error || diagnostics.length ? 'errors' : 'ok', exitCode: result.exitCode, signal: result.signal, error: result.error, ...summarize(diagnostics, result.outputTruncated) };
        } catch (error) {
          imported = { status: 'unavailable', error: error instanceof Error ? error.message : String(error) };
        }
      } else {
        imported = { status: 'skipped' };
      }

      const checks = await this.checkProjectScripts({ projectPath: canonical, scope, scriptPaths }, limit, scope === undefined);
      const scripts = 'error' in checks ? { status: 'unavailable', error: checks.error } : {
        status: checks.filesWithErrors > 0 ? 'errors' : checks.allValid ? 'ok' : 'incomplete',
        scope: checks.scope,
        fileCount: checks.fileCount,
        checkedCount: checks.checkedCount,
        uncheckedCount: checks.uncheckedCount,
        filesWithErrors: checks.filesWithErrors,
        ...summarize(checks.results.flatMap(result => {
          if (!result.checked) return [{ file: result.scriptPath, message: result.error ?? 'Script check did not complete.' }];
          return (result.errors ?? []).map(diagnostic => ({ ...diagnostic, file: diagnostic.file ?? result.scriptPath }));
        }), false, checks.results.reduce((count, result) => count + (result.errorCount ?? Number(!result.checked)), 0)),
      };

      const run = this.activeProcess ?? this.lastOutput;
      let runtime;
      if (run?.projectPath === canonical) {
        const diagnostics = parseGodotScriptDiagnostics(run.errors, true).concat(parseGodotScriptDiagnostics(run.output, true));
        runtime = {
          status: diagnostics.length > 0 || (!run.stopRequested && (run.signal !== null || (run.exitCode !== null && run.exitCode !== 0))) ? 'errors' : 'ok',
          running: run === this.activeProcess,
          exitCode: run.exitCode,
          signal: run.signal,
          ...summarize(diagnostics, run.errorOffset > 0 || run.outputOffset > 0),
        };
      } else {
        runtime = { status: 'unavailable', reason: 'No retained run for this project.' };
      }
      let scenes;
      if (scenePaths !== undefined) {
        const paths = scenePaths.map((path: string) => `res://${relative(canonical, resolveProjectFile(canonical, path)).replace(/\\/g, '/')}`);
        try {
          scenes = await diagnoseProjectScenes(canonical, this.engineExecutable(), paths, limit);
        } catch (error) {
          scenes = { status: 'unavailable', checkedCount: 0, failedCount: 0, skippedCount: paths.length,
            error: (error instanceof Error ? error.message : String(error)).slice(0, 800) };
        }
      }
      return { content: [{ type: 'text', text: JSON.stringify({ import: imported, scripts, runtime, scenes }) }] };
    } catch (error) {
      return createErrorResponse(`Project diagnostics failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private importProjectAssets(projectPath: string) {
    const path = realpathSync(projectPath);
    let pending = this.activeImports.get(path);
    if (!pending) {
      pending = this.runProjectImport(path).finally(() => this.activeImports.delete(path));
      this.activeImports.set(path, pending);
    }
    return pending;
  }

  private async runProjectImport(projectPath: string) {
    const child = spawn(this.engineExecutable(), ['--headless', '--quiet', '--path', projectPath, '--import'], {
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 120_000, killSignal: 'SIGKILL',
    });
    const output = { stdout: '', stderr: '' };
    let outputTruncated = false;
    let engineError = false;
    // An offline Windows certificate store can log this even on successful imports.
    const unrelatedError = GODOT_ROOT_CERTIFICATE_ERROR;
    function hasImportError(text: string, final: boolean) {
      for (const match of text.matchAll(/^(?:SCRIPT )?ERROR:[^\r\n]*/gm)) {
        const line = match[0].trimEnd();
        if (line === unrelatedError) continue;
        const incomplete = !final && match.index + match[0].length === text.length;
        if (!incomplete || !unrelatedError.startsWith(line)) return true;
      }
      return false;
    }
    for (const stream of ['stdout', 'stderr'] as const) {
      child[stream].setEncoding('utf8').on('data', (chunk: string) => {
        const combined = output[stream] + chunk;
        if (hasImportError(combined, false)) engineError = true;
        if (combined.length > 8192) outputTruncated = true;
        output[stream] = combined.slice(-8192);
      });
    }
    const [exitCode, signal] = await once(child, 'close') as [number | null, NodeJS.Signals | null];
    let error: string | null = null;
    if (child.killed) error = 'Godot import timed out after 120 seconds.';
    else if (signal) error = `Godot import terminated by ${signal}.`;
    else if (exitCode !== 0) error = `Godot import exited with code ${exitCode}.`;
    else if (engineError || hasImportError(output.stderr, true) || hasImportError(output.stdout, true)) error = 'Godot reported errors during import.';
    return { exitCode, signal, ...output, outputTruncated, error };
  }

  private async handleSearchProjectText(args: any) {
    try {
      const result = await searchProjectText(normalizeParameters(args || {}));
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    } catch (error) {
      return createErrorResponse(`Failed to search project text: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async handleGameConnectSignal(args: any) {
    args = normalizeParameters(args || {});
    if (!args.nodePath || !args.signalName || !args.targetPath || !args.method)
      return createErrorResponse('nodePath, signalName, targetPath, and method are required.');
    return this.gameCommand('connect_signal', args, a => ({
      node_path: a.nodePath, signal_name: a.signalName, target_path: a.targetPath, method: a.method,
    }));
  }

  private async handleGameDisconnectSignal(args: any) {
    args = normalizeParameters(args || {});
    if (!args.nodePath || !args.signalName || !args.targetPath || !args.method)
      return createErrorResponse('nodePath, signalName, targetPath, and method are required.');
    return this.gameCommand('disconnect_signal', args, a => ({
      node_path: a.nodePath, signal_name: a.signalName, target_path: a.targetPath, method: a.method,
    }));
  }

  private async handleGameEmitSignal(args: any) {
    args = normalizeParameters(args || {});
    if (!args.nodePath || !args.signalName) return createErrorResponse('nodePath and signalName are required.');
    return this.gameCommand('emit_signal', args, a => ({
      node_path: a.nodePath, signal_name: a.signalName, args: a.args || [],
    }));
  }

  private async handleGamePlayAnimation(args: any) {
    args = normalizeParameters(args || {});
    if (!args.nodePath) return createErrorResponse('nodePath is required.');
    return this.gameCommand('play_animation', args, a => ({
      node_path: a.nodePath, action: a.action || 'play', animation: a.animation || '',
    }));
  }

  private async handleGameTweenProperty(args: any) {
    args = normalizeParameters(args || {});
    if (!args.nodePath || !args.property || args.finalValue === undefined)
      return createErrorResponse('nodePath, property, and finalValue are required.');
    return this.gameCommand('tween_property', args, a => ({
      node_path: a.nodePath, property: a.property, final_value: a.finalValue,
      duration: a.duration || 1.0, trans_type: a.transType || 0, ease_type: a.easeType || 2,
    }));
  }

  private async handleGameGetNodesInGroup(args: any) {
    args = normalizeParameters(args || {});
    if (!args.group) return createErrorResponse('group is required.');
    return this.gameCommand('get_nodes_in_group', args, a => ({ group: a.group }));
  }

  private async handleGameFindNodesByClass(args: any) {
    args = normalizeParameters(args || {});
    if (!args.className) return createErrorResponse('className is required.');
    return this.gameCommand('find_nodes_by_class', args, a => ({
      class_name: a.className, root_path: a.rootPath || '/root',
    }));
  }

  private async handleGameReparentNode(args: any) {
    args = normalizeParameters(args || {});
    if (!args.nodePath || !args.newParentPath) return createErrorResponse('nodePath and newParentPath are required.');
    return this.gameCommand('reparent_node', args, a => ({
      node_path: a.nodePath, new_parent_path: a.newParentPath, keep_global_transform: a.keepGlobalTransform !== false,
    }));
  }

  private async handleAttachScript(args: any) {
    args = normalizeParameters(args || {});
    if (!args.projectPath || !args.scenePath || !args.nodePath || !args.scriptPath)
      return createErrorResponse('projectPath, scenePath, nodePath, and scriptPath are required.');
    return this.headlessOp('attach_script', args, a => ({
      projectPath: a.projectPath,
      params: { scenePath: a.scenePath, nodePath: a.nodePath, scriptPath: a.scriptPath },
    }));
  }

  private async handleCreateResource(args: any) {
    args = normalizeParameters(args || {});
    if (!args.projectPath || !args.resourceType || !args.resourcePath)
      return createErrorResponse('projectPath, resourceType, and resourcePath are required.');
    return this.headlessOp('create_resource', args, a => ({
      projectPath: a.projectPath,
      params: { resourceType: a.resourceType, resourcePath: a.resourcePath, ...(a.properties ? { properties: a.properties } : {}) },
    }));
  }

  // --- File I/O handlers ---

  private async handleReadFile(args: any) {
    args = normalizeParameters(args || {});
    if (!args.projectPath || !args.filePath)
      return createErrorResponse('projectPath and filePath are required.');
    if (!validatePath(args.projectPath) || !validatePath(args.filePath))
      return createErrorResponse('Invalid path.');
    for (const key of ['startLine', 'lineCount']) {
      if (args[key] !== undefined && (!Number.isSafeInteger(args[key]) || args[key] < 1))
        return createErrorResponse(`${key} must be a positive safe integer.`);
    }
    const projectFile = join(args.projectPath, 'project.godot');
    if (!existsSync(projectFile))
      return createErrorResponse(`Not a valid Godot project: ${args.projectPath}`);
    const fullPath = resolveProjectFile(args.projectPath, args.filePath);
    if (!existsSync(fullPath))
      return createErrorResponse(`File does not exist: ${args.filePath}`);
    try {
      const content = await readFileText(fullPath, args.startLine, args.lineCount);
      return { content: [{ type: 'text', text: content }] };
    } catch (error: any) {
      return createErrorResponse(`Failed to read file: ${error?.message || 'Unknown error'}`);
    }
  }

  private async handleWriteFile(args: any) {
    args = normalizeParameters(args || {});
    if (!args.projectPath || !args.filePath || args.content === undefined)
      return createErrorResponse('projectPath, filePath, and content are required.');
    if (!validatePath(args.projectPath) || !validatePath(args.filePath))
      return createErrorResponse('Invalid path.');
    const projectFile = join(args.projectPath, 'project.godot');
    if (!existsSync(projectFile))
      return createErrorResponse(`Not a valid Godot project: ${args.projectPath}`);
    try {
      const fullPath = resolveProjectFile(args.projectPath, args.filePath);
      const parentDir = dirname(fullPath);
      if (!existsSync(parentDir)) {
        mkdirSync(parentDir, { recursive: true });
      }
      writeFileSync(fullPath, args.content, 'utf8');
      return { content: [{ type: 'text', text: `File written: ${args.filePath}` }] };
    } catch (error: any) {
      return createErrorResponse(`Failed to write file: ${error?.message || 'Unknown error'}`);
    }
  }

  private async handleDeleteFile(args: any) {
    args = normalizeParameters(args || {});
    if (!args.projectPath || !args.filePath)
      return createErrorResponse('projectPath and filePath are required.');
    if (!validatePath(args.projectPath) || !validatePath(args.filePath))
      return createErrorResponse('Invalid path.');
    const projectFile = join(args.projectPath, 'project.godot');
    if (!existsSync(projectFile))
      return createErrorResponse(`Not a valid Godot project: ${args.projectPath}`);
    const fullPath = resolveProjectFile(args.projectPath, args.filePath);
    if (!existsSync(fullPath))
      return createErrorResponse(`File does not exist: ${args.filePath}`);
    try {
      unlinkSync(fullPath);
      return { content: [{ type: 'text', text: `File deleted: ${args.filePath}` }] };
    } catch (error: any) {
      return createErrorResponse(`Failed to delete file: ${error?.message || 'Unknown error'}`);
    }
  }

  private async handleCreateDirectory(args: any) {
    args = normalizeParameters(args || {});
    if (!args.projectPath || !args.directoryPath)
      return createErrorResponse('projectPath and directoryPath are required.');
    if (!validatePath(args.projectPath) || !validatePath(args.directoryPath))
      return createErrorResponse('Invalid path.');
    const projectFile = join(args.projectPath, 'project.godot');
    if (!existsSync(projectFile))
      return createErrorResponse(`Not a valid Godot project: ${args.projectPath}`);
    try {
      const fullPath = resolveProjectFile(args.projectPath, args.directoryPath);
      mkdirSync(fullPath, { recursive: true });
      return { content: [{ type: 'text', text: `Directory created: ${args.directoryPath}` }] };
    } catch (error: any) {
      return createErrorResponse(`Failed to create directory: ${error?.message || 'Unknown error'}`);
    }
  }

  // --- Error/Log capture handlers ---

  private async handleGameGetErrors(args: any = {}) {
    const run = this.activeProcess ?? this.lastOutput;
    if (!run)
      return createErrorResponse('No active Godot process. Use run_project first.');
    try {
      const { lines: errors, ...page } = readLogPage(run.errors, run.errorOffset, args.cursor ?? this.lastErrorIndex, args.limit ?? 200);
      this.lastErrorIndex = page.nextCursor;
      return { content: [{ type: 'text', text: JSON.stringify({ count: errors.length, errors, ...page }) }] };
    } catch (error: unknown) {
      return createErrorResponse(error instanceof Error ? error.message : String(error));
    }
  }

  private async handleGameGetLogs(args: any = {}) {
    const run = this.activeProcess ?? this.lastOutput;
    if (!run)
      return createErrorResponse('No active Godot process. Use run_project first.');
    try {
      const { lines: logs, ...page } = readLogPage(run.output, run.outputOffset, args.cursor ?? this.lastLogIndex, args.limit ?? 200);
      this.lastLogIndex = page.nextCursor;
      return { content: [{ type: 'text', text: JSON.stringify({ count: logs.length, logs, ...page }) }] };
    } catch (error: unknown) {
      return createErrorResponse(error instanceof Error ? error.message : String(error));
    }
  }

  // --- Enhanced input handlers ---

  private async handleGameKeyHold(args: any) {
    args = args || {};
    if (!args.key && !args.action) return createErrorResponse('Must provide either "key" or "action" parameter.');
    const params: Record<string, any> = {};
    if (args.key) params.key = args.key;
    if (args.action) params.action = args.action;
    return this.gameCommand('key_hold', args, () => params);
  }

  private async handleGameKeyRelease(args: any) {
    args = args || {};
    if (!args.key && !args.action) return createErrorResponse('Must provide either "key" or "action" parameter.');
    const params: Record<string, any> = {};
    if (args.key) params.key = args.key;
    if (args.action) params.action = args.action;
    return this.gameCommand('key_release', args, () => params);
  }

  private async handleGameScroll(args: any) {
    return this.gameCommand('scroll', args, a => ({
      x: a.x ?? 0, y: a.y ?? 0, direction: a.direction || 'up', amount: a.amount || 1,
    }));
  }

  private async handleGameMouseDrag(args: any) {
    args = normalizeParameters(args || {});
    if (args.fromX === undefined || args.fromY === undefined || args.toX === undefined || args.toY === undefined)
      return createErrorResponse('fromX, fromY, toX, and toY are required.');
    return this.gameCommand('mouse_drag', args, a => ({
      from_x: a.fromX, from_y: a.fromY, to_x: a.toX, to_y: a.toY,
      button: a.button || 1, steps: a.steps || 10,
    }), 30000);
  }

  private async handleGameGamepad(args: any) {
    args = normalizeParameters(args || {});
    if (!args.type || args.index === undefined || args.value === undefined)
      return createErrorResponse('type, index, and value are required.');
    return this.gameCommand('gamepad', args, a => ({
      type: a.type, index: a.index, value: a.value, device: a.device || 0,
    }));
  }

  // --- Project management handlers ---

  private async handleCreateProject(args: any) {
    args = normalizeParameters(args || {});
    if (!args.projectPath || !args.projectName)
      return createErrorResponse('projectPath and projectName are required.');
    if (!validatePath(args.projectPath))
      return createErrorResponse('Invalid path.');
    try {
      if (!existsSync(args.projectPath)) {
        mkdirSync(args.projectPath, { recursive: true });
      }
      const projectFile = join(args.projectPath, 'project.godot');
      if (existsSync(projectFile))
        return createErrorResponse('A project.godot already exists at this path.');
      const isDotnet = args.dotnet === true;
      const assemblyName = toDotnetIdentifier(args.projectName);
      const sdkVersion = (await this.detectGodotNetSdkVersion()) ?? undefined;
      const features = generateGodotProjectFeatures(isDotnet, sdkVersion);
      let content = `; Engine configuration file.\n; Generated by Godot MCP.\n\nconfig_version=5\n\n[application]\n\nconfig/name="${args.projectName}"\nconfig/features=${features}\n`;
      if (isDotnet) {
        content += `\n[dotnet]\n\nproject/assembly_name="${assemblyName}"\n`;
      }
      writeFileSync(projectFile, content, 'utf8');
      if (isDotnet) {
        writeFileSync(join(args.projectPath, `${assemblyName}.csproj`), generateCsprojContent(args.projectName, sdkVersion), 'utf8');
      }
      return { content: [{ type: 'text', text: `Project "${args.projectName}" created at ${args.projectPath}${isDotnet ? ' (Godot .NET / C#)' : ''}` }] };
    } catch (error: any) {
      return createErrorResponse(`Failed to create project: ${error?.message || 'Unknown error'}`);
    }
  }

  private isDotnetProject(projectPath: string): boolean {
    try {
      return readdirSync(projectPath).some(entry => entry.toLowerCase().endsWith('.csproj'));
    } catch {
      return false;
    }
  }

  private async detectGodotNetSdkVersion(): Promise<string | null> {
    try {
      if (!this.godotPath) await this.detectGodotPath();
      if (!this.godotPath) return null;
      return parseGodotNetSdkVersion(await this.engineVersion());
    } catch {
      return null;
    }
  }

  private async handleCreateCsharpScript(args: any) {
    args = normalizeParameters(args || {});
    if (!args.projectPath || !args.scriptPath) return createErrorResponse('projectPath and scriptPath are required.');
    if (!validatePath(args.projectPath) || !validatePath(args.scriptPath)) return createErrorResponse('Invalid path.');
    const projectFile = join(args.projectPath, 'project.godot');
    if (!existsSync(projectFile)) return createErrorResponse(`Not a valid Godot project: ${args.projectPath}`);
    if (!this.isDotnetProject(args.projectPath))
      return createErrorResponse('Not a Godot .NET project (no .csproj found). Use create_project with dotnet: true first.');
    if (!/\.cs$/i.test(args.scriptPath))
      return createErrorResponse('scriptPath must end with .cs');
    const fileBase = basename(args.scriptPath).replace(/\.cs$/i, '');
    if (!isValidCsharpIdentifier(fileBase))
      return createErrorResponse(`Invalid C# script file name "${fileBase}.cs": the name must be a valid class name (letters, digits, underscore; not starting with a digit), because Godot requires the class name to match the file name.`);
    if (args.className && args.className !== fileBase)
      return createErrorResponse(`className "${args.className}" must match the script file name "${fileBase}" for Godot to attach the script.`);
    try {
      const fullPath = join(args.projectPath, args.scriptPath);
      const dir = dirname(fullPath);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      let source = args.source;
      if (!source) {
        source = generateCsharpScriptSource({
          className: fileBase,
          baseClass: args.baseClass,
          namespaceName: args.namespaceName,
          methods: Array.isArray(args.methods) ? args.methods : undefined,
        });
      }
      writeFileSync(fullPath, source, 'utf8');
      return { content: [{ type: 'text', text: `C# script created at ${args.scriptPath}` }] };
    } catch (error: any) {
      return createErrorResponse(`create_csharp_script failed: ${error?.message || 'Unknown error'}`);
    }
  }

  private async handleManageAutoloads(args: any) {
    args = normalizeParameters(args || {});
    if (!args.projectPath || !args.action)
      return createErrorResponse('projectPath and action are required.');
    if (!validatePath(args.projectPath))
      return createErrorResponse('Invalid path.');
    const projectFile = join(args.projectPath, 'project.godot');
    if (!existsSync(projectFile))
      return createErrorResponse(`Not a valid Godot project: ${args.projectPath}`);
    try {
      let content = readFileSync(projectFile, 'utf8');
      if (args.action === 'list') {
        const autoloads: Record<string, string> = {};
        const autoloadMatch = content.match(/\[autoload\]([\s\S]*?)(?=\n\[|$)/);
        if (autoloadMatch) {
          for (const line of autoloadMatch[1].split('\n')) {
            const kv = line.trim().match(/^([^=]+)=(.*)$/);
            if (kv) autoloads[kv[1].trim()] = kv[2].trim();
          }
        }
        return { content: [{ type: 'text', text: JSON.stringify(autoloads) }] };
      } else if (args.action === 'add') {
        if (!args.name || !args.path)
          return createErrorResponse('name and path are required for add action.');
        const autoloadLine = `${args.name}="*${args.path}"`;
        if (content.includes('[autoload]')) {
          content = content.replace('[autoload]', `[autoload]\n\n${autoloadLine}`);
        } else {
          content += `\n[autoload]\n\n${autoloadLine}\n`;
        }
        writeFileSync(projectFile, content, 'utf8');
        return { content: [{ type: 'text', text: `Autoload "${args.name}" added: ${args.path}` }] };
      } else if (args.action === 'remove') {
        if (!args.name)
          return createErrorResponse('name is required for remove action.');
        const pattern = new RegExp(`\\n?${args.name}\\s*=.*\\n?`, 'g');
        content = content.replace(pattern, '\n');
        writeFileSync(projectFile, content, 'utf8');
        return { content: [{ type: 'text', text: `Autoload "${args.name}" removed.` }] };
      }
      return createErrorResponse('Invalid action. Use "list", "add", or "remove".');
    } catch (error: any) {
      return createErrorResponse(`Failed to manage autoloads: ${error?.message || 'Unknown error'}`);
    }
  }

  private async handleManageInputMap(args: any) {
    args = normalizeParameters(args || {});
    if (!args.projectPath || !args.action)
      return createErrorResponse('projectPath and action are required.');
    if (!validatePath(args.projectPath))
      return createErrorResponse('Invalid path.');
    const projectFile = join(args.projectPath, 'project.godot');
    if (!existsSync(projectFile))
      return createErrorResponse(`Not a valid Godot project: ${args.projectPath}`);
    try {
      if (!isPathWithinRoot(projectFile, args.projectPath))
        return createErrorResponse('project.godot is outside the project directory.');
      const content = readFileSync(projectFile, 'utf8');
      const input = configSections(content).find(section => section.name === 'input');
      if (args.action === 'list') {
        const actions = Object.fromEntries(Array.from(input?.settings ?? [], ([name, setting]) => [name, setting.value]));
        return { content: [{ type: 'text', text: JSON.stringify(actions) }] };
      }
      if (!['add', 'remove'].includes(args.action))
        return createErrorResponse('Invalid action. Use "list", "add", or "remove".');
      if (typeof args.actionName !== 'string' || !args.actionName)
        return createErrorResponse(`actionName is required for ${args.action} action.`);
      const setting = input?.settings.get(args.actionName);
      if (args.action === 'remove') {
        if (setting) writeConfigFile(projectFile, content.slice(0, setting.start) + content.slice(setting.end));
        return { content: [{ type: 'text', text: `Input action "${args.actionName}" removed.` }] };
      }
      const keycode = args.key ? this.keyNameToScancode(args.key) : 0;
      if (args.key && !keycode) return createErrorResponse(`Unknown input key: ${args.key}`);
      const event = keycode ? `Object(InputEventKey,"device":-1,"physical_keycode":${keycode})` : '';
      if (setting) {
        const value = addInputEvent(setting.value, event, keycode);
        if (value !== setting.value) {
          writeConfigFile(projectFile, content.slice(0, setting.valueStart) + value +
            content.slice(setting.valueStart + setting.value.length));
        }
        return { content: [{ type: 'text', text: `Input action "${args.actionName}" updated.` }] };
      }
      const deadzone = args.deadzone ?? 0.5;
      if (!Number.isFinite(deadzone) || deadzone < 0 || deadzone > 1)
        return createErrorResponse('deadzone must be a number from 0 to 1.');
      const name = /^[\w./-]+$/.test(args.actionName) ? args.actionName : JSON.stringify(args.actionName);
      const eol = content.includes('\r\n') ? '\r\n' : '\n';
      const line = `${name}={"deadzone": ${deadzone}, "events": [${event}]}`;
      const insertAt = input?.end ?? content.length;
      const prefix = content.slice(0, insertAt);
      const append = (prefix.endsWith('\n') ? '' : eol) + (input ? '' : eol + '[input]' + eol + eol);
      writeConfigFile(projectFile, prefix + append + line + eol + content.slice(insertAt));
      return { content: [{ type: 'text', text: `Input action "${args.actionName}" added.` }] };
    } catch (error: any) {
      return createErrorResponse(`Failed to manage input map: ${error?.message || 'Unknown error'}`);
    }
  }

  private keyNameToScancode(key: string): number {
    const upper = key.toUpperCase();
    if (upper === 'SPACE') return 32;
    if (upper.length === 1) return upper.charCodeAt(0);
    const special = 1 << 22;
    const functionKey = /^F([1-9]|1[0-2])$/.exec(upper);
    if (functionKey) return special + 27 + Number(functionKey[1]);
    const offsets: Record<string, number> = {
      ESCAPE: 1, TAB: 2, BACKSPACE: 4, ENTER: 5, LEFT: 15, UP: 16, RIGHT: 17, DOWN: 18,
      SHIFT: 21, CTRL: 22, ALT: 24,
    };
    return offsets[upper] ? special + offsets[upper] : 0;
  }

  private async handleManageExportPresets(args: any) {
    args = normalizeParameters(args || {});
    if (!args.projectPath || !args.action)
      return createErrorResponse('projectPath and action are required.');
    if (!validatePath(args.projectPath))
      return createErrorResponse('Invalid path.');
    if (!existsSync(join(args.projectPath, 'project.godot')))
      return createErrorResponse(`Not a valid Godot project: ${args.projectPath}`);
    const presetsFile = join(args.projectPath, 'export_presets.cfg');
    try {
      if (!isPathWithinRoot(presetsFile, args.projectPath))
        return createErrorResponse('export_presets.cfg is outside the project directory.');
      const content = existsSync(presetsFile) ? readFileSync(presetsFile, 'utf8') : '';
      const sections = configSections(content);
      const presets = exportPresets(sections);
      if (args.action === 'list') {
        const result = { presets: presets.map(({ name, platform }) => ({ name, platform })) };
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      }
      if (!['add', 'remove'].includes(args.action))
        return createErrorResponse('Invalid action. Use "list", "add", or "remove".');
      if (typeof args.name !== 'string' || !args.name)
        return createErrorResponse(`name is required for ${args.action} action.`);
      const existing = presets.find(preset => preset.name === args.name);
      if (args.action === 'add') {
        if (typeof args.platform !== 'string' || !args.platform)
          return createErrorResponse('platform is required for add action.');
        if (existing) return createErrorResponse(`Export preset "${args.name}" already exists.`);
      } else if (!existing) {
        return createErrorResponse(`Export preset "${args.name}" was not found.`);
      }
      const indices = new Map<string, number | null>();
      let next = 0;
      for (const preset of presets) {
        indices.set(preset.id, preset === existing ? null : next++);
      }
      let updated = reindexPresets(content, sections, indices);
      if (args.action === 'add') {
        const eol = content.includes('\r\n') ? '\r\n' : '\n';
        if (updated && !updated.endsWith('\n')) updated += eol;
        updated += [
          '', `[preset.${next}]`, '', `name=${JSON.stringify(args.name)}`, `platform=${JSON.stringify(args.platform)}`,
          `runnable=${Boolean(args.runnable)}`, 'export_filter="all_resources"', 'include_filter=""', 'exclude_filter=""',
          '', `[preset.${next}.options]`, '', 'custom_template/debug=""', 'custom_template/release=""', '',
        ].join(eol);
      }
      // Godot pairs its separate credentials file with presets by numeric index.
      const credentialsFile = join(args.projectPath, '.godot', 'export_credentials.cfg');
      let originalCredentials: string | undefined;
      if ([...indices].some(([id, index]) => id !== String(index)) && existsSync(credentialsFile)) {
        if (!isPathWithinRoot(credentialsFile, args.projectPath))
          return createErrorResponse('export_credentials.cfg is outside the project directory.');
        const credentials = readFileSync(credentialsFile, 'utf8');
        const reindexed = reindexPresets(credentials, configSections(credentials), indices);
        if (credentials !== reindexed) {
          writeConfigFile(credentialsFile, reindexed);
          originalCredentials = credentials;
        }
      }
      try {
        writeConfigFile(presetsFile, updated);
      } catch (error) {
        if (originalCredentials !== undefined) writeConfigFile(credentialsFile, originalCredentials);
        throw error;
      }
      const result = args.action === 'add' ? `added for platform "${args.platform}"` : 'removed';
      return { content: [{ type: 'text', text: `Export preset "${args.name}" ${result}.` }] };
    } catch (error: any) {
      return createErrorResponse(`Failed to manage export presets: ${error?.message || 'Unknown error'}`);
    }
  }

  // --- Advanced runtime handlers ---

  private async handleGameGetCamera() {
    return this.gameCommand('get_camera', {}, () => ({}));
  }

  private async handleGameSetCamera(args: any) {
    return this.gameCommand('set_camera', args, a => ({
      ...(a.position ? { position: a.position } : {}),
      ...(a.rotation ? { rotation: a.rotation } : {}),
      ...(a.zoom ? { zoom: a.zoom } : {}),
      ...(a.fov !== undefined ? { fov: a.fov } : {}),
    }));
  }

  private async handleGameRaycast(args: any) {
    args = normalizeParameters(args || {});
    if (!args.from || !args.to)
      return createErrorResponse('from and to are required.');
    return this.gameCommand('raycast', args, a => ({
      from: a.from, to: a.to, collision_mask: a.collisionMask ?? 0xFFFFFFFF,
    }));
  }

  private async handleGameGetAudio() {
    return this.gameCommand('get_audio', {}, () => ({}));
  }

  private async handleGameSpawnNode(args: any) {
    args = normalizeParameters(args || {});
    if (!args.type)
      return createErrorResponse('type is required.');
    return this.gameCommand('spawn_node', args, a => ({
      type: a.type, name: a.name || '', parent_path: a.parentPath || '/root',
      ...(a.properties ? { properties: a.properties } : {}),
    }));
  }

  private async handleGameSetShaderParam(args: any) {
    args = normalizeParameters(args || {});
    if (!args.nodePath || !args.paramName)
      return createErrorResponse('nodePath and paramName are required.');
    return this.gameCommand('set_shader_param', args, a => ({
      node_path: a.nodePath, param_name: a.paramName, value: a.value,
      ...(a.typeHint ? { type_hint: a.typeHint } : {}),
    }));
  }

  private async handleGameAudioPlay(args: any) {
    args = normalizeParameters(args || {});
    if (!args.nodePath)
      return createErrorResponse('nodePath is required.');
    return this.gameCommand('audio_play', args, a => ({
      node_path: a.nodePath, action: a.action || 'play',
      ...(a.stream ? { stream: a.stream } : {}),
      ...(a.volume !== undefined ? { volume: a.volume } : {}),
      ...(a.pitch !== undefined ? { pitch: a.pitch } : {}),
      ...(a.bus ? { bus: a.bus } : {}),
      ...(a.fromPosition !== undefined ? { from_position: a.fromPosition } : {}),
    }));
  }

  private async handleGameAudioBus(args: any) {
    return this.gameCommand('audio_bus', args, a => ({
      bus_name: a.busName || 'Master',
      ...(a.volume !== undefined ? { volume: a.volume } : {}),
      ...(a.mute !== undefined ? { mute: a.mute } : {}),
      ...(a.solo !== undefined ? { solo: a.solo } : {}),
    }));
  }

  private async handleGameNavigatePath(args: any) {
    args = normalizeParameters(args || {});
    if (!args.start || !args.end)
      return createErrorResponse('start and end are required.');
    return this.gameCommand('navigate_path', args, a => ({
      start: a.start, end: a.end, optimize: a.optimize ?? true,
    }));
  }

  private async handleGameTilemap(args: any) {
    args = normalizeParameters(args || {});
    if (!args.nodePath)
      return createErrorResponse('nodePath is required.');
    if (!args.action)
      return createErrorResponse('action is required.');
    return this.gameCommand('tilemap', args, a => ({
      node_path: a.nodePath, action: a.action,
      ...(a.x !== undefined ? { x: a.x } : {}),
      ...(a.y !== undefined ? { y: a.y } : {}),
      ...(a.cells ? { cells: a.cells } : {}),
      ...(a.sourceId !== undefined ? { source_id: a.sourceId } : {}),
    }));
  }

  private async handleGameAddCollision(args: any) {
    args = normalizeParameters(args || {});
    if (!args.parentPath || !args.shapeType)
      return createErrorResponse('parentPath and shapeType are required.');
    return this.gameCommand('add_collision', args, a => ({
      parent_path: a.parentPath, shape_type: a.shapeType,
      ...(a.shapeParams ? { shape_params: a.shapeParams } : {}),
      ...(a.collisionLayer !== undefined ? { collision_layer: a.collisionLayer } : {}),
      ...(a.collisionMask !== undefined ? { collision_mask: a.collisionMask } : {}),
      ...(a.disabled !== undefined ? { disabled: a.disabled } : {}),
    }));
  }

  private async handleGameEnvironment(args: any) {
    args = normalizeParameters(args || {});
    const params: Record<string, any> = { action: args.action || 'set' };
    // Pass through all environment settings
    const envKeys = [
      'backgroundMode', 'backgroundColor', 'ambientLightColor', 'ambientLightEnergy',
      'fogEnabled', 'fogDensity', 'fogLightColor',
      'glowEnabled', 'glowIntensity', 'glowBloom',
      'tonemapMode', 'ssaoEnabled', 'ssaoRadius', 'ssaoIntensity', 'ssrEnabled',
      'brightness', 'contrast', 'saturation',
    ];
    const snakeMap: Record<string, string> = {
      backgroundMode: 'background_mode', backgroundColor: 'background_color',
      ambientLightColor: 'ambient_light_color', ambientLightEnergy: 'ambient_light_energy',
      fogEnabled: 'fog_enabled', fogDensity: 'fog_density', fogLightColor: 'fog_light_color',
      glowEnabled: 'glow_enabled', glowIntensity: 'glow_intensity', glowBloom: 'glow_bloom',
      tonemapMode: 'tonemap_mode', ssaoEnabled: 'ssao_enabled', ssaoRadius: 'ssao_radius',
      ssaoIntensity: 'ssao_intensity', ssrEnabled: 'ssr_enabled',
      brightness: 'brightness', contrast: 'contrast', saturation: 'saturation',
    };
    for (const key of envKeys) {
      if (args[key] !== undefined) {
        params[snakeMap[key]] = args[key];
      }
    }
    return this.gameCommand('environment', { ...args }, () => params);
  }

  private async handleGameManageGroup(args: any) {
    args = normalizeParameters(args || {});
    if (!args.action)
      return createErrorResponse('action is required.');
    return this.gameCommand('manage_group', args, a => ({
      action: a.action,
      ...(a.nodePath ? { node_path: a.nodePath } : {}),
      ...(a.group ? { group: a.group } : {}),
    }));
  }

  private async handleGameCreateTimer(args: any) {
    return this.gameCommand('create_timer', args, a => ({
      parent_path: a.parentPath || '/root',
      wait_time: a.waitTime ?? 1.0,
      one_shot: a.oneShot ?? false,
      autostart: a.autostart ?? false,
      ...(a.name ? { name: a.name } : {}),
    }));
  }

  private async handleGameSetParticles(args: any) {
    args = normalizeParameters(args || {});
    if (!args.nodePath)
      return createErrorResponse('nodePath is required.');
    return this.gameCommand('set_particles', args, a => ({
      node_path: a.nodePath,
      ...(a.emitting !== undefined ? { emitting: a.emitting } : {}),
      ...(a.amount !== undefined ? { amount: a.amount } : {}),
      ...(a.lifetime !== undefined ? { lifetime: a.lifetime } : {}),
      ...(a.oneShot !== undefined ? { one_shot: a.oneShot } : {}),
      ...(a.speedScale !== undefined ? { speed_scale: a.speedScale } : {}),
      ...(a.explosiveness !== undefined ? { explosiveness: a.explosiveness } : {}),
      ...(a.randomness !== undefined ? { randomness: a.randomness } : {}),
      ...(a.processMaterial ? { process_material: a.processMaterial } : {}),
    }));
  }

  private async handleGameCreateAnimation(args: any) {
    args = normalizeParameters(args || {});
    if (!args.nodePath || !args.animationName)
      return createErrorResponse('nodePath and animationName are required.');
    return this.gameCommand('create_animation', args, a => ({
      node_path: a.nodePath,
      animation_name: a.animationName,
      length: a.length ?? 1.0,
      loop_mode: a.loopMode ?? 0,
      tracks: a.tracks || [],
      ...(a.library !== undefined ? { library: a.library } : {}),
    }));
  }

  private async handleExportProject(args: any) {
    args = normalizeParameters(args || {});
    if (!args.projectPath || !args.presetName || !args.outputPath)
      return createErrorResponse('projectPath, presetName, and outputPath are required.');
    if (!validatePath(args.projectPath))
      return createErrorResponse('Invalid project path.');
    const projectFile = join(args.projectPath, 'project.godot');
    if (!existsSync(projectFile))
      return createErrorResponse(`Not a valid Godot project: ${args.projectPath}`);
    if (!this.godotPath) {
      await this.detectGodotPath();
      if (!this.godotPath) return createErrorResponse('Could not find Godot executable.');
    }
    try {
      const exportFlag = args.debug ? '--export-debug' : '--export-release';
      const exportArgs = ['--headless', '--path', args.projectPath, exportFlag, args.presetName, args.outputPath];
      const { stdout, stderr } = await execFileAsync(this.engineExecutable(), exportArgs, { timeout: 120000, windowsHide: true });
      if (stderr && stderr.includes('ERROR'))
        return createErrorResponse(`Export failed: ${stderr}`);
      return { content: [{ type: 'text', text: `Export succeeded.\n\nOutput: ${stdout || args.outputPath}` }] };
    } catch (error: any) {
      return createErrorResponse(`Export failed: ${error?.message || 'Unknown error'}`);
    }
  }

  private async handleGameSerializeState(args: any) {
    args = normalizeParameters(args || {});
    return this.gameCommand('serialize_state', args, a => ({
      node_path: a.nodePath || '/root',
      action: a.action || 'save',
      max_depth: a.maxDepth ?? 5,
      ...(a.data ? { data: a.data } : {}),
    }));
  }

  private async handleGamePhysicsBody(args: any) {
    args = normalizeParameters(args || {});
    if (!args.nodePath)
      return createErrorResponse('nodePath is required.');
    return this.gameCommand('physics_body', args, a => ({
      node_path: a.nodePath,
      ...(a.gravityScale !== undefined ? { gravity_scale: a.gravityScale } : {}),
      ...(a.mass !== undefined ? { mass: a.mass } : {}),
      ...(a.linearVelocity ? { linear_velocity: a.linearVelocity } : {}),
      ...(a.angularVelocity !== undefined ? { angular_velocity: a.angularVelocity } : {}),
      ...(a.linearDamp !== undefined ? { linear_damp: a.linearDamp } : {}),
      ...(a.angularDamp !== undefined ? { angular_damp: a.angularDamp } : {}),
      ...(a.friction !== undefined ? { friction: a.friction } : {}),
      ...(a.bounce !== undefined ? { bounce: a.bounce } : {}),
      ...(a.freeze !== undefined ? { freeze: a.freeze } : {}),
      ...(a.sleeping !== undefined ? { sleeping: a.sleeping } : {}),
    }));
  }

  private async handleGameCreateJoint(args: any) {
    args = normalizeParameters(args || {});
    if (!args.parentPath || !args.jointType)
      return createErrorResponse('parentPath and jointType are required.');
    return this.gameCommand('create_joint', args, a => ({
      parent_path: a.parentPath,
      joint_type: a.jointType,
      ...(a.nodeAPath ? { node_a_path: a.nodeAPath } : {}),
      ...(a.nodeBPath ? { node_b_path: a.nodeBPath } : {}),
      ...(a.stiffness !== undefined ? { stiffness: a.stiffness } : {}),
      ...(a.damping !== undefined ? { damping: a.damping } : {}),
      ...(a.length !== undefined ? { length: a.length } : {}),
      ...(a.restLength !== undefined ? { rest_length: a.restLength } : {}),
      ...(a.softness !== undefined ? { softness: a.softness } : {}),
      ...(a.initialOffset !== undefined ? { initial_offset: a.initialOffset } : {}),
    }));
  }

  private async handleGameBonePose(args: any) {
    args = normalizeParameters(args || {});
    if (!args.nodePath)
      return createErrorResponse('nodePath is required.');
    return this.gameCommand('bone_pose', args, a => ({
      node_path: a.nodePath,
      action: a.action || 'list',
      ...(a.boneIndex !== undefined ? { bone_index: a.boneIndex } : {}),
      ...(a.boneName ? { bone_name: a.boneName } : {}),
      ...(a.position ? { position: a.position } : {}),
      ...(a.rotation ? { rotation: a.rotation } : {}),
      ...(a.scale ? { scale: a.scale } : {}),
    }));
  }

  private async handleGameUiTheme(args: any) {
    args = normalizeParameters(args || {});
    if (!args.nodePath || !args.overrides)
      return createErrorResponse('nodePath and overrides are required.');
    return this.gameCommand('ui_theme', args, a => ({
      node_path: a.nodePath,
      overrides: a.overrides,
    }));
  }

  private async handleGameViewport(args: any) {
    args = normalizeParameters(args || {});
    return this.gameCommand('viewport', args, a => ({
      action: a.action || 'create',
      ...(a.parentPath ? { parent_path: a.parentPath } : {}),
      ...(a.nodePath ? { node_path: a.nodePath } : {}),
      ...(a.width !== undefined ? { width: a.width } : {}),
      ...(a.height !== undefined ? { height: a.height } : {}),
      ...(a.msaa !== undefined ? { msaa: a.msaa } : {}),
      ...(a.transparentBg !== undefined ? { transparent_bg: a.transparentBg } : {}),
      ...(a.name ? { name: a.name } : {}),
    }));
  }

  private async handleGameDebugDraw(args: any) {
    args = normalizeParameters(args || {});
    if (!args.action)
      return createErrorResponse('action is required.');
    return this.gameCommand('debug_draw', args, a => ({
      action: a.action,
      ...(a.from ? { from: a.from } : {}),
      ...(a.to ? { to: a.to } : {}),
      ...(a.center ? { center: a.center } : {}),
      ...(a.radius !== undefined ? { radius: a.radius } : {}),
      ...(a.size ? { size: a.size } : {}),
      ...(a.color ? { color: a.color } : {}),
      ...(a.duration !== undefined ? { duration: a.duration } : {}),
    }));
  }

  // --- Batch 1: Networking + Input + System + Signals + Script ---
  private async handleGameHttpRequest(args: any) {
    args = normalizeParameters(args || {});
    if (!args.url) return createErrorResponse('url is required.');
    return this.gameCommand('http_request', args, a => ({
      url: a.url, method: a.method || 'GET',
      ...(a.headers ? { headers: a.headers } : {}),
      ...(a.body ? { body: a.body } : {}),
      ...(a.timeout !== undefined ? { timeout: a.timeout } : {}),
    }), 35000);
  }

  private async handleGameWebsocket(args: any) {
    args = normalizeParameters(args || {});
    if (!args.action) return createErrorResponse('action is required.');
    return this.gameCommand('websocket', args, a => ({
      action: a.action,
      ...(a.url ? { url: a.url } : {}),
      ...(a.message ? { message: a.message } : {}),
    }), 15000);
  }

  private async handleGameMultiplayer(args: any) {
    args = normalizeParameters(args || {});
    if (!args.action) return createErrorResponse('action is required.');
    return this.gameCommand('multiplayer', args, a => ({
      action: a.action,
      ...(a.port !== undefined ? { port: a.port } : {}),
      ...(a.address ? { address: a.address } : {}),
      ...(a.maxClients !== undefined ? { max_clients: a.maxClients } : {}),
    }));
  }

  private async handleGameRpc(args: any) {
    args = normalizeParameters(args || {});
    if (!args.nodePath || !args.action || !args.method) return createErrorResponse('nodePath, action, and method are required.');
    return this.gameCommand('rpc', args, a => ({
      node_path: a.nodePath, action: a.action, method: a.method,
      ...(a.args ? { args: a.args } : {}),
      ...(a.mode ? { mode: a.mode } : {}),
      ...(a.sync !== undefined ? { sync: a.sync } : {}),
      ...(a.channel !== undefined ? { channel: a.channel } : {}),
    }));
  }

  private async handleGameTouch(args: any) {
    args = normalizeParameters(args || {});
    if (!args.action) return createErrorResponse('action is required.');
    return this.gameCommand('touch', args, a => ({
      action: a.action, x: a.x ?? 0, y: a.y ?? 0,
      ...(a.index !== undefined ? { index: a.index } : {}),
      ...(a.toX !== undefined ? { to_x: a.toX } : {}),
      ...(a.toY !== undefined ? { to_y: a.toY } : {}),
      ...(a.steps !== undefined ? { steps: a.steps } : {}),
    }), 15000);
  }

  private async handleGameInputState(args: any) {
    args = normalizeParameters(args || {});
    return this.gameCommand('input_state', args, a => ({
      action: a.action || 'query',
      ...(a.x !== undefined ? { x: a.x } : {}),
      ...(a.y !== undefined ? { y: a.y } : {}),
      ...(a.mouseMode ? { mouse_mode: a.mouseMode } : {}),
    }));
  }

  private async handleGameInputAction(args: any) {
    args = normalizeParameters(args || {});
    if (!args.action) return createErrorResponse('action is required.');
    return this.gameCommand('input_action', args, a => ({
      action: a.action,
      ...(a.actionName ? { action_name: a.actionName } : {}),
      ...(a.strength !== undefined ? { strength: a.strength } : {}),
      ...(a.key ? { key: a.key } : {}),
    }));
  }

  private async handleGameListSignals(args: any) {
    args = normalizeParameters(args || {});
    if (!args.nodePath) return createErrorResponse('nodePath is required.');
    return this.gameCommand('list_signals', args, a => ({ node_path: a.nodePath }));
  }

  private async handleGameAwaitSignal(args: any) {
    args = normalizeParameters(args || {});
    if (!args.nodePath || !args.signalName) return createErrorResponse('nodePath and signalName are required.');
    const seconds = args.timeout === undefined ? 10 : args.timeout;
    if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 120) return createErrorResponse('timeout must be greater than 0 and at most 120 seconds.');
    return this.gameCommand('await_signal', args, a => ({
      node_path: a.nodePath, signal_name: a.signalName, timeout: seconds,
    }), seconds * 1000 + 2000);
  }

  private async handleGameScript(args: any) {
    args = normalizeParameters(args || {});
    if (!args.nodePath || !args.action) return createErrorResponse('nodePath and action are required.');
    return this.gameCommand('script', args, a => ({
      node_path: a.nodePath, action: a.action,
      ...(a.source ? { source: a.source } : {}),
      ...(a.className ? { class_name: a.className } : {}),
    }));
  }

  private async handleGameWindow(args: any) {
    args = normalizeParameters(args || {});
    return this.gameCommand('window', args, a => ({
      action: a.action || 'get',
      ...(a.width !== undefined ? { width: a.width } : {}),
      ...(a.height !== undefined ? { height: a.height } : {}),
      ...(a.fullscreen !== undefined ? { fullscreen: a.fullscreen } : {}),
      ...(a.borderless !== undefined ? { borderless: a.borderless } : {}),
      ...(a.title ? { title: a.title } : {}),
      ...(a.position ? { position: a.position } : {}),
      ...(a.vsync !== undefined ? { vsync: a.vsync } : {}),
    }));
  }

  private async handleGameOsInfo(_args: any) {
    return this.gameCommand('os_info', {}, () => ({}));
  }

  private async handleGameTimeScale(args: any) {
    args = normalizeParameters(args || {});
    return this.gameCommand('time_scale', args, a => ({
      action: a.action || 'get',
      ...(a.timeScale !== undefined ? { time_scale: a.timeScale } : {}),
    }));
  }

  private async handleGameProcessMode(args: any) {
    args = normalizeParameters(args || {});
    if (!args.nodePath || !args.mode) return createErrorResponse('nodePath and mode are required.');
    return this.gameCommand('process_mode', args, a => ({
      node_path: a.nodePath, mode: a.mode,
    }));
  }

  private async handleGameWorldSettings(args: any) {
    args = normalizeParameters(args || {});
    return this.gameCommand('world_settings', args, a => ({
      action: a.action || 'get',
      ...(a.gravity !== undefined ? { gravity: a.gravity } : {}),
      ...(a.gravityDirection ? { gravity_direction: a.gravityDirection } : {}),
      ...(a.physicsFps !== undefined ? { physics_fps: a.physicsFps } : {}),
    }));
  }

  // --- Batch 2: 3D Rendering + Lighting + Sky + Physics ---
  private async handleGameCsg(args: any) {
    args = normalizeParameters(args || {});
    if (!args.action) return createErrorResponse('action is required.');
    return this.gameCommand('csg', args, a => ({
      action: a.action,
      ...(a.parentPath ? { parent_path: a.parentPath } : {}),
      ...(a.csgType ? { csg_type: a.csgType } : {}),
      ...(a.nodePath ? { node_path: a.nodePath } : {}),
      ...(a.operation ? { operation: a.operation } : {}),
      ...(a.size ? { size: a.size } : {}),
      ...(a.radius !== undefined ? { radius: a.radius } : {}),
      ...(a.height !== undefined ? { height: a.height } : {}),
      ...(a.material ? { material: a.material } : {}),
      ...(a.name ? { name: a.name } : {}),
    }));
  }

  private async handleGameMultimesh(args: any) {
    args = normalizeParameters(args || {});
    if (!args.action) return createErrorResponse('action is required.');
    return this.gameCommand('multimesh', args, a => ({
      action: a.action,
      ...(a.parentPath ? { parent_path: a.parentPath } : {}),
      ...(a.nodePath ? { node_path: a.nodePath } : {}),
      ...(a.meshType ? { mesh_type: a.meshType } : {}),
      ...(a.count !== undefined ? { count: a.count } : {}),
      ...(a.index !== undefined ? { index: a.index } : {}),
      ...(a.transform ? { transform: a.transform } : {}),
      ...(a.name ? { name: a.name } : {}),
    }));
  }

  private async handleGameProceduralMesh(args: any) {
    args = normalizeParameters(args || {});
    if (!args.parentPath || !args.vertices) return createErrorResponse('parentPath and vertices are required.');
    return this.gameCommand('procedural_mesh', args, a => ({
      parent_path: a.parentPath, vertices: a.vertices,
      ...(a.normals ? { normals: a.normals } : {}),
      ...(a.uvs ? { uvs: a.uvs } : {}),
      ...(a.indices ? { indices: a.indices } : {}),
      ...(a.name ? { name: a.name } : {}),
    }));
  }

  private async handleGameLight3d(args: any) {
    args = normalizeParameters(args || {});
    if (!args.action) return createErrorResponse('action is required.');
    return this.gameCommand('light_3d', args, a => ({
      action: a.action,
      ...(a.parentPath ? { parent_path: a.parentPath } : {}),
      ...(a.lightType ? { light_type: a.lightType } : {}),
      ...(a.nodePath ? { node_path: a.nodePath } : {}),
      ...(a.color ? { color: a.color } : {}),
      ...(a.energy !== undefined ? { energy: a.energy } : {}),
      ...(a.range !== undefined ? { range: a.range } : {}),
      ...(a.shadows !== undefined ? { shadows: a.shadows } : {}),
      ...(a.spotAngle !== undefined ? { spot_angle: a.spotAngle } : {}),
      ...(a.name ? { name: a.name } : {}),
    }));
  }

  private async handleGameMeshInstance(args: any) {
    args = normalizeParameters(args || {});
    if (!args.parentPath || !args.meshType) return createErrorResponse('parentPath and meshType are required.');
    return this.gameCommand('mesh_instance', args, a => ({
      parent_path: a.parentPath, mesh_type: a.meshType,
      ...(a.size ? { size: a.size } : {}),
      ...(a.radius !== undefined ? { radius: a.radius } : {}),
      ...(a.height !== undefined ? { height: a.height } : {}),
      ...(a.material ? { material: a.material } : {}),
      ...(a.name ? { name: a.name } : {}),
    }));
  }

  private async handleGameGridmap(args: any) {
    args = normalizeParameters(args || {});
    if (!args.nodePath || !args.action) return createErrorResponse('nodePath and action are required.');
    return this.gameCommand('gridmap', args, a => ({
      node_path: a.nodePath, action: a.action,
      ...(a.x !== undefined ? { x: a.x } : {}),
      ...(a.y !== undefined ? { y: a.y } : {}),
      ...(a.z !== undefined ? { z: a.z } : {}),
      ...(a.item !== undefined ? { item: a.item } : {}),
      ...(a.orientation !== undefined ? { orientation: a.orientation } : {}),
    }));
  }

  private async handleGame3dEffects(args: any) {
    args = normalizeParameters(args || {});
    if (!args.parentPath || !args.effectType) return createErrorResponse('parentPath and effectType are required.');
    return this.gameCommand('3d_effects', args, a => ({
      parent_path: a.parentPath, effect_type: a.effectType,
      ...(a.size ? { size: a.size } : {}),
      ...(a.intensity !== undefined ? { intensity: a.intensity } : {}),
      ...(a.name ? { name: a.name } : {}),
    }));
  }

  private async handleGameGi(args: any) {
    args = normalizeParameters(args || {});
    if (!args.parentPath || !args.giType) return createErrorResponse('parentPath and giType are required.');
    return this.gameCommand('gi', args, a => ({
      parent_path: a.parentPath, gi_type: a.giType,
      ...(a.size ? { size: a.size } : {}),
      ...(a.name ? { name: a.name } : {}),
    }));
  }

  private async handleGamePath3d(args: any) {
    args = normalizeParameters(args || {});
    if (!args.action) return createErrorResponse('action is required.');
    return this.gameCommand('path_3d', args, a => ({
      action: a.action,
      ...(a.parentPath ? { parent_path: a.parentPath } : {}),
      ...(a.nodePath ? { node_path: a.nodePath } : {}),
      ...(a.points ? { points: a.points } : {}),
      ...(a.point ? { point: a.point } : {}),
      ...(a.name ? { name: a.name } : {}),
    }));
  }

  private async handleGameSky(args: any) {
    args = normalizeParameters(args || {});
    if (!args.action) return createErrorResponse('action is required.');
    return this.gameCommand('sky', args, a => ({
      action: a.action,
      ...(a.skyType ? { sky_type: a.skyType } : {}),
      ...(a.topColor ? { top_color: a.topColor } : {}),
      ...(a.bottomColor ? { bottom_color: a.bottomColor } : {}),
      ...(a.sunEnergy !== undefined ? { sun_energy: a.sunEnergy } : {}),
      ...(a.groundColor ? { ground_color: a.groundColor } : {}),
    }));
  }

  private async handleGameCameraAttributes(args: any) {
    args = normalizeParameters(args || {});
    return this.gameCommand('camera_attributes', args, a => ({
      action: a.action || 'get',
      ...(a.dofBlurFar !== undefined ? { dof_blur_far: a.dofBlurFar } : {}),
      ...(a.dofBlurNear !== undefined ? { dof_blur_near: a.dofBlurNear } : {}),
      ...(a.dofBlurAmount !== undefined ? { dof_blur_amount: a.dofBlurAmount } : {}),
      ...(a.exposureMultiplier !== undefined ? { exposure_multiplier: a.exposureMultiplier } : {}),
      ...(a.autoExposure !== undefined ? { auto_exposure: a.autoExposure } : {}),
      ...(a.autoExposureScale !== undefined ? { auto_exposure_scale: a.autoExposureScale } : {}),
    }));
  }

  private async handleGameNavigation3d(args: any) {
    args = normalizeParameters(args || {});
    if (!args.action) return createErrorResponse('action is required.');
    return this.gameCommand('navigation_3d', args, a => ({
      action: a.action,
      ...(a.parentPath ? { parent_path: a.parentPath } : {}),
      ...(a.nodePath ? { node_path: a.nodePath } : {}),
      ...(a.cellSize !== undefined ? { cell_size: a.cellSize } : {}),
      ...(a.agentRadius !== undefined ? { agent_radius: a.agentRadius } : {}),
      ...(a.agentHeight !== undefined ? { agent_height: a.agentHeight } : {}),
      ...(a.name ? { name: a.name } : {}),
    }), 30000);
  }

  private async handleGamePhysics3d(args: any) {
    args = normalizeParameters(args || {});
    if (!args.action) return createErrorResponse('action is required.');
    return this.gameCommand('physics_3d', args, a => ({
      action: a.action,
      ...(a.nodePath ? { node_path: a.nodePath } : {}),
      ...(a.from ? { from: a.from } : {}),
      ...(a.to ? { to: a.to } : {}),
      ...(a.collisionMask !== undefined ? { collision_mask: a.collisionMask } : {}),
    }), 15000);
  }

  // --- Batch 3: 2D Systems + Animation Advanced + Audio Effects ---
  private async handleGameCanvas(args: any) {
    args = normalizeParameters(args || {});
    if (!args.action) return createErrorResponse('action is required.');
    return this.gameCommand('canvas', args, a => ({
      action: a.action,
      ...(a.parentPath ? { parent_path: a.parentPath } : {}),
      ...(a.nodePath ? { node_path: a.nodePath } : {}),
      ...(a.layer !== undefined ? { layer: a.layer } : {}),
      ...(a.offset ? { offset: a.offset } : {}),
      ...(a.visible !== undefined ? { visible: a.visible } : {}),
      ...(a.color ? { color: a.color } : {}),
      ...(a.name ? { name: a.name } : {}),
    }));
  }

  private async handleGameCanvasDraw(args: any) {
    args = normalizeParameters(args || {});
    if (!args.action) return createErrorResponse('action is required.');
    return this.gameCommand('canvas_draw', args, a => ({
      action: a.action,
      ...(a.parentPath ? { parent_path: a.parentPath } : {}),
      ...(a.from ? { from: a.from } : {}),
      ...(a.to ? { to: a.to } : {}),
      ...(a.center ? { center: a.center } : {}),
      ...(a.radius !== undefined ? { radius: a.radius } : {}),
      ...(a.rect ? { rect: a.rect } : {}),
      ...(a.points ? { points: a.points } : {}),
      ...(a.position ? { position: a.position } : {}),
      ...(a.text ? { text: a.text } : {}),
      ...(a.fontSize !== undefined ? { font_size: a.fontSize } : {}),
      ...(a.color ? { color: a.color } : {}),
      ...(a.width !== undefined ? { width: a.width } : {}),
      ...(a.filled !== undefined ? { filled: a.filled } : {}),
    }));
  }

  private async handleGameLight2d(args: any) {
    args = normalizeParameters(args || {});
    if (!args.action) return createErrorResponse('action is required.');
    return this.gameCommand('light_2d', args, a => ({
      action: a.action,
      ...(a.parentPath ? { parent_path: a.parentPath } : {}),
      ...(a.nodePath ? { node_path: a.nodePath } : {}),
      ...(a.color ? { color: a.color } : {}),
      ...(a.energy !== undefined ? { energy: a.energy } : {}),
      ...(a.range !== undefined ? { range: a.range } : {}),
      ...(a.points ? { points: a.points } : {}),
      ...(a.name ? { name: a.name } : {}),
    }));
  }

  private async handleGameParallax(args: any) {
    args = normalizeParameters(args || {});
    if (!args.action) return createErrorResponse('action is required.');
    return this.gameCommand('parallax', args, a => ({
      action: a.action,
      ...(a.parentPath ? { parent_path: a.parentPath } : {}),
      ...(a.nodePath ? { node_path: a.nodePath } : {}),
      ...(a.motionScale ? { motion_scale: a.motionScale } : {}),
      ...(a.motionOffset ? { motion_offset: a.motionOffset } : {}),
      ...(a.mirroring ? { mirroring: a.mirroring } : {}),
      ...(a.scrollOffset ? { scroll_offset: a.scrollOffset } : {}),
      ...(a.scrollBaseOffset ? { scroll_base_offset: a.scrollBaseOffset } : {}),
      ...(a.name ? { name: a.name } : {}),
    }));
  }

  private async handleGameShape2d(args: any) {
    args = normalizeParameters(args || {});
    if (!args.nodePath || !args.action) return createErrorResponse('nodePath and action are required.');
    return this.gameCommand('shape_2d', args, a => ({
      node_path: a.nodePath, action: a.action,
      ...(a.points ? { points: a.points } : {}),
      ...(a.point ? { point: a.point } : {}),
      ...(a.width !== undefined ? { width: a.width } : {}),
      ...(a.color ? { color: a.color } : {}),
    }));
  }

  private async handleGamePath2d(args: any) {
    args = normalizeParameters(args || {});
    if (!args.action) return createErrorResponse('action is required.');
    return this.gameCommand('path_2d', args, a => ({
      action: a.action,
      ...(a.parentPath ? { parent_path: a.parentPath } : {}),
      ...(a.nodePath ? { node_path: a.nodePath } : {}),
      ...(a.points ? { points: a.points } : {}),
      ...(a.point ? { point: a.point } : {}),
      ...(a.name ? { name: a.name } : {}),
    }));
  }

  private async handleGamePhysics2d(args: any) {
    args = normalizeParameters(args || {});
    if (!args.action) return createErrorResponse('action is required.');
    return this.gameCommand('physics_2d', args, a => ({
      action: a.action,
      ...(a.nodePath ? { node_path: a.nodePath } : {}),
      ...(a.from ? { from: a.from } : {}),
      ...(a.to ? { to: a.to } : {}),
      ...(a.position ? { position: a.position } : {}),
      ...(a.point ? { point: a.point } : {}),
      ...(a.radius !== undefined ? { radius: a.radius } : {}),
      ...(a.size ? { size: a.size } : {}),
      ...(a.shapeType ? { shape_type: a.shapeType } : {}),
      ...(a.maxResults !== undefined ? { max_results: a.maxResults } : {}),
      ...(a.collideWithAreas !== undefined ? { collide_with_areas: a.collideWithAreas } : {}),
      ...(a.collideWithBodies !== undefined ? { collide_with_bodies: a.collideWithBodies } : {}),
      ...(a.collisionMask !== undefined ? { collision_mask: a.collisionMask } : {}),
    }), 15000);
  }

  private async handleGameAnimationTree(args: any) {
    args = normalizeParameters(args || {});
    if (!args.nodePath || !args.action) return createErrorResponse('nodePath and action are required.');
    return this.gameCommand('animation_tree', args, a => ({
      node_path: a.nodePath, action: a.action,
      ...(a.stateName ? { state_name: a.stateName } : {}),
      ...(a.paramName ? { param_name: a.paramName } : {}),
      ...(a.paramValue !== undefined ? { param_value: a.paramValue } : {}),
    }));
  }

  private async handleGameAnimationControl(args: any) {
    args = normalizeParameters(args || {});
    if (!args.nodePath || !args.action) return createErrorResponse('nodePath and action are required.');
    return this.gameCommand('animation_control', args, a => ({
      node_path: a.nodePath, action: a.action,
      ...(a.animationName ? { animation_name: a.animationName } : {}),
      ...(a.position !== undefined ? { position: a.position } : {}),
      ...(a.speed !== undefined ? { speed: a.speed } : {}),
    }));
  }

  private async handleGameSkeletonIk(args: any) {
    args = normalizeParameters(args || {});
    if (!args.nodePath || !args.action) return createErrorResponse('nodePath and action are required.');
    return this.gameCommand('skeleton_ik', args, a => ({
      node_path: a.nodePath, action: a.action,
      ...(a.target ? { target: a.target } : {}),
    }));
  }

  private async handleGameAudioEffect(args: any) {
    args = normalizeParameters(args || {});
    if (!args.action) return createErrorResponse('action is required.');
    return this.gameCommand('audio_effect', args, a => ({
      action: a.action, bus_name: a.busName || 'Master',
      ...(a.effectType ? { effect_type: a.effectType } : {}),
      ...(a.index !== undefined ? { index: a.index } : {}),
      ...(a.properties ? { properties: a.properties } : {}),
      ...(a.enabled !== undefined ? { enabled: a.enabled } : {}),
    }));
  }

  private async handleGameAudioBusLayout(args: any) {
    args = normalizeParameters(args || {});
    if (!args.action) return createErrorResponse('action is required.');
    return this.gameCommand('audio_bus_layout', args, a => ({
      action: a.action,
      ...(a.busName ? { bus_name: a.busName } : {}),
      ...(a.sendTo ? { send_to: a.sendTo } : {}),
      ...(a.index !== undefined ? { index: a.index } : {}),
    }));
  }

  private async handleGameAudioSpatial(args: any) {
    args = normalizeParameters(args || {});
    if (!args.nodePath || !args.action) return createErrorResponse('nodePath and action are required.');
    return this.gameCommand('audio_spatial', args, a => ({
      node_path: a.nodePath, action: a.action,
      ...(a.maxDistance !== undefined ? { max_distance: a.maxDistance } : {}),
      ...(a.unitSize !== undefined ? { unit_size: a.unitSize } : {}),
      ...(a.maxDb !== undefined ? { max_db: a.maxDb } : {}),
      ...(a.attenuationModel ? { attenuation_model: a.attenuationModel } : {}),
    }));
  }

  // --- Batch 4: Editor/Headless + Localization + Resource ---
  private async handleRenameFile(args: any) {
    args = normalizeParameters(args || {});
    try {
      const result = await moveProjectResource(args, async () => {
        if (!this.godotPath) await this.detectGodotPath();
        return this.engineExecutable();
      });
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    } catch (error: any) {
      return createErrorResponse(`rename_file failed: ${error?.message || 'Unknown error'}`);
    }
  }

  private async handleManageResource(args: any) {
    args = normalizeParameters(args || {});
    if (!args.projectPath || !args.resourcePath || !args.action) return createErrorResponse('projectPath, resourcePath, and action are required.');
    return this.headlessOp('manage_resource', args, a => ({
      projectPath: a.projectPath,
      params: { resourcePath: a.resourcePath, action: a.action, ...(a.properties ? { properties: a.properties } : {}) },
    }));
  }

  private async handleValidateScript(args: any) {
    args = normalizeParameters(args || {});
    if (!args.projectPath || !args.scriptPath) return createErrorResponse('projectPath and scriptPath are required.');
    if (!validatePath(args.projectPath) || !validatePath(args.scriptPath)) return createErrorResponse('Invalid path.');
    if (!/\.gd$/i.test(args.scriptPath)) return createErrorResponse('validate_script only checks GDScript (.gd) files.');
    const projectFile = join(args.projectPath, 'project.godot');
    if (!existsSync(projectFile)) return createErrorResponse(`Not a valid Godot project: ${args.projectPath}`);
    const scriptFull = resolveProjectFile(args.projectPath, args.scriptPath);
    if (!existsSync(scriptFull)) return createErrorResponse(`Script does not exist: ${args.scriptPath}`);
    if (!this.godotPath) {
      await this.detectGodotPath();
      if (!this.godotPath) return createErrorResponse('Could not find a valid Godot executable path');
    }
    const [check] = await checkGdScripts(this.engineExecutable(), this.validateScriptPath, args.projectPath, [args.scriptPath]);
    if (!check.checked)
      return createErrorResponse(`validate_script could not check the script; ${check.error}`);
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({ valid: check.valid, scriptPath: args.scriptPath, errorCount: check.errorCount, errors: check.errors, hint: check.hint }),
        },
      ],
    };
  }

  private async listChangedGdFiles(projectPath: string): Promise<{ files?: string[]; error?: string; unavailable?: boolean }> {
    const git = (gitArgs: string[]) =>
      execFileAsync('git', ['-c', 'core.quotepath=false', '-C', projectPath, ...gitArgs], { timeout: 15000, maxBuffer: 16 * 1024 * 1024 });
    try {
      await git(['rev-parse', '--is-inside-work-tree']);
    } catch {
      return { error: 'Not a git repository (or git is unavailable). Use scope: "all" or pass scriptPaths.', unavailable: true };
    }
    try {
      const outputs = await Promise.all([
        git(['diff', '--name-only', '--relative']),
        git(['diff', '--name-only', '--relative', '--cached']),
        git(['ls-files', '--others', '--exclude-standard']),
      ]);
      return { files: collectGdPaths(outputs.map(o => o.stdout ?? '')) };
    } catch (error: any) {
      return { error: `Failed to list changed files: ${error?.message || 'Unknown error'}` };
    }
  }

  private listAllGdFiles(projectPath: string): string[] {
    const results: string[] = [];
    const skipDirs = new Set(['.godot', '.git', 'node_modules', '.import']);
    const walk = (dir: string) => {
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.isDirectory()) {
          if (skipDirs.has(entry.name) || entry.name.startsWith('.')) continue;
          walk(join(dir, entry.name));
        } else if (entry.isFile() && /\.gd$/i.test(entry.name)) {
          results.push(relative(projectPath, join(dir, entry.name)).replace(/\\/g, '/'));
        }
      }
    };
    walk(projectPath);
    return results;
  }

  private async handleValidateScripts(args: any) {
    args = normalizeParameters(args || {});
    if (!args.projectPath) return createErrorResponse('projectPath is required.');
    if (!validatePath(args.projectPath)) return createErrorResponse('Invalid path.');
    const projectFile = join(args.projectPath, 'project.godot');
    if (!existsSync(projectFile)) return createErrorResponse(`Not a valid Godot project: ${args.projectPath}`);
    if (!this.godotPath) {
      await this.detectGodotPath();
      if (!this.godotPath) return createErrorResponse('Could not find a valid Godot executable path');
    }
    const result = await this.checkProjectScripts(args);
    if ('error' in result) return createErrorResponse(result.error);
    return { content: [{ type: 'text', text: JSON.stringify(result) }] };
  }

  private async checkProjectScripts(args: OperationParams, diagnosticLimit?: number, fallbackToAll = false): Promise<
    { scope: string; fileCount: number; checkedCount: number; uncheckedCount: number; filesWithErrors: number; allValid: boolean; results: ProjectScriptCheck[] } | { error: string }
  > {
    let scope: string;
    let candidates: string[];
    const explicit = Array.isArray(args.scriptPaths) && args.scriptPaths.length > 0;
    if (explicit) {
      scope = 'explicit';
      candidates = args.scriptPaths.map((p: any) => String(p));
    } else if (args.scope === undefined || args.scope === 'changed') {
      const changed = await this.listChangedGdFiles(args.projectPath);
      if (changed.unavailable && fallbackToAll) {
        scope = 'all';
        candidates = this.listAllGdFiles(args.projectPath);
      } else {
        if (changed.error) return { error: changed.error };
        scope = 'changed';
        candidates = changed.files!;
      }
    } else if (args.scope === 'all') {
      scope = 'all';
      candidates = this.listAllGdFiles(args.projectPath);
    } else {
      return { error: `Invalid scope "${args.scope}". Use "changed" or "all", or pass scriptPaths.` };
    }

    const results: ProjectScriptCheck[] = [];
    const toCheck: string[] = [];
    for (const rel of candidates) {
      if (!/\.gd$/i.test(rel) || !validatePath(rel)) {
        if (explicit) results.push({ scriptPath: rel, checked: false, error: 'Not a valid .gd path' });
        continue;
      }
      const scriptFull = resolveProjectFile(args.projectPath, rel);
      if (!existsSync(scriptFull)) {
        if (explicit) results.push({ scriptPath: rel, checked: false, error: 'Script does not exist' });
        continue;
      }
      if (!isPathWithinRoot(scriptFull, args.projectPath)) {
        results.push({ scriptPath: rel, checked: false, error: 'Script is outside the project directory' });
        continue;
      }
      toCheck.push(rel);
    }

    const checks = await checkGdScripts(this.engineExecutable(), this.validateScriptPath, args.projectPath, toCheck, diagnosticLimit);
    for (const check of checks) results.push(check);
    const checkedCount = checks.filter(check => check.checked).length;
    const uncheckedCount = results.length - checkedCount;
    const filesWithErrors = checks.filter(check => check.valid === false).length;
    return { scope, fileCount: results.length, checkedCount, uncheckedCount, filesWithErrors, allValid: !filesWithErrors && !uncheckedCount, results };
  }

  private async handleCreateScript(args: any) {
    args = normalizeParameters(args || {});
    if (!args.projectPath || !args.scriptPath) return createErrorResponse('projectPath and scriptPath are required.');
    if (!validatePath(args.projectPath) || !validatePath(args.scriptPath)) return createErrorResponse('Invalid path.');
    const projectFile = join(args.projectPath, 'project.godot');
    if (!existsSync(projectFile)) return createErrorResponse(`Not a valid Godot project: ${args.projectPath}`);
    try {
      const fullPath = join(args.projectPath, args.scriptPath);
      const dir = dirname(fullPath);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      let source = args.source;
      if (!source) {
        const ext = args.extends || 'Node';
        const lines = [`extends ${ext}`, ''];
        if (args.className) lines.splice(1, 0, `class_name ${args.className}`);
        if (args.methods && Array.isArray(args.methods)) {
          for (const m of args.methods) {
            lines.push('', `func ${m}():`);
            lines.push('\tpass');
          }
        }
        source = lines.join('\n') + '\n';
      }
      writeFileSync(fullPath, source, 'utf8');
      return { content: [{ type: 'text', text: `Script created at ${args.scriptPath}` }] };
    } catch (error: any) {
      return createErrorResponse(`create_script failed: ${error?.message || 'Unknown error'}`);
    }
  }

  private async handleManageSceneSignals(args: any) {
    args = normalizeParameters(args || {});
    if (!args.projectPath || !args.scenePath || !args.action) return createErrorResponse('projectPath, scenePath, and action are required.');
    return this.headlessOp('manage_scene_signals', args, a => ({
      projectPath: a.projectPath,
      params: {
        scenePath: a.scenePath, action: a.action,
        ...(a.signalName ? { signalName: a.signalName } : {}),
        ...(a.sourcePath ? { sourcePath: a.sourcePath } : {}),
        ...(a.targetPath ? { targetPath: a.targetPath } : {}),
        ...(a.method ? { method: a.method } : {}),
      },
    }));
  }

  private async handleManageLayers(args: any) {
    args = normalizeParameters(args || {});
    if (!args.projectPath || !args.action) return createErrorResponse('projectPath and action are required.');
    if (!validatePath(args.projectPath)) return createErrorResponse('Invalid path.');
    const projectFile = join(args.projectPath, 'project.godot');
    if (!existsSync(projectFile)) return createErrorResponse(`Not a valid Godot project: ${args.projectPath}`);
    try {
      let content = readFileSync(projectFile, 'utf8');
      if (args.action === 'list') {
        const layerRegex = /layer_names\/([\w_]+)\/layer_(\d+)="([^"]+)"/g;
        const layers: any[] = [];
        let match;
        while ((match = layerRegex.exec(content)) !== null) {
          layers.push({ type: match[1], layer: parseInt(match[2]), name: match[3] });
        }
        return { content: [{ type: 'text', text: JSON.stringify({ layers }) }] };
      } else if (args.action === 'set') {
        if (!args.layerType || !args.layer || !args.name) return createErrorResponse('layerType, layer, and name are required for set.');
        const key = `layer_names/${args.layerType}/layer_${args.layer}`;
        const settingLine = `${key}="${args.name}"`;
        const existingRegex = new RegExp(`${key.replace(/\//g, '\\/')}="[^"]*"`);
        if (existingRegex.test(content)) {
          content = content.replace(existingRegex, settingLine);
        } else {
          if (!content.includes('[layer_names]')) content += '\n[layer_names]\n';
          content = content.replace('[layer_names]', `[layer_names]\n${settingLine}`);
        }
        writeFileSync(projectFile, content, 'utf8');
        return { content: [{ type: 'text', text: `Layer set: ${settingLine}` }] };
      }
      return createErrorResponse(`Unknown action: ${args.action}`);
    } catch (error: any) {
      return createErrorResponse(`manage_layers failed: ${error?.message || 'Unknown error'}`);
    }
  }

  private async handleManagePlugins(args: any) {
    args = normalizeParameters(args || {});
    if (!args.projectPath || !args.action) return createErrorResponse('projectPath and action are required.');
    if (!validatePath(args.projectPath)) return createErrorResponse('Invalid path.');
    const projectFile = join(args.projectPath, 'project.godot');
    if (!existsSync(projectFile)) return createErrorResponse(`Not a valid Godot project: ${args.projectPath}`);
    try {
      const config = readFileSync(projectFile, 'utf8');
      const addonsDir = join(args.projectPath, 'addons');
      if (args.action === 'list') {
        const available = existsSync(addonsDir)
          ? readdirSync(addonsDir, { withFileTypes: true })
            .filter(entry => entry.isDirectory() && existsSync(join(addonsDir, entry.name, 'plugin.cfg')))
            .map(entry => entry.name).sort()
          : [];
        const enabled = enabledEditorPlugins(config).map(addonName);
        return { content: [{ type: 'text', text: JSON.stringify({ enabled, available }) }] };
      } else if (args.action === 'enable' || args.action === 'disable') {
        if (!args.pluginName) return createErrorResponse('pluginName is required.');
        const pluginName = String(args.pluginName);
        const pluginCfg = addonPluginCfg(pluginName);
        const enable = args.action === 'enable';
        if (enable && !existsSync(join(addonsDir, pluginName, 'plugin.cfg'))) {
          return createErrorResponse(`No plugin.cfg in addons/${pluginName}. Install the addon first.`);
        }
        const updated = setEditorPluginEnabled(removeLegacyPluginSetting(config, pluginName), pluginCfg, enable);
        if (updated !== config) writeConfigFile(projectFile, updated);
        return {
          content: [{
            type: 'text',
            text: `Plugin ${pluginName} ${args.action}d (${pluginCfg}). An open editor applies this after Project > Reload Current Project.`,
          }],
        };
      }
      return createErrorResponse(`Unknown action: ${args.action}`);
    } catch (error: any) {
      return createErrorResponse(`manage_plugins failed: ${error?.message || 'Unknown error'}`);
    }
  }

  private async handleManageShader(args: any) {
    args = normalizeParameters(args || {});
    if (!args.projectPath || !args.shaderPath || !args.action) return createErrorResponse('projectPath, shaderPath, and action are required.');
    if (!validatePath(args.projectPath) || !validatePath(args.shaderPath)) return createErrorResponse('Invalid path.');
    const projectFile = join(args.projectPath, 'project.godot');
    if (!existsSync(projectFile)) return createErrorResponse(`Not a valid Godot project: ${args.projectPath}`);
    const fullPath = join(args.projectPath, args.shaderPath);
    try {
      if (args.action === 'read') {
        if (!existsSync(fullPath)) return createErrorResponse(`Shader not found: ${args.shaderPath}`);
        const source = readFileSync(fullPath, 'utf8');
        return { content: [{ type: 'text', text: source }] };
      } else if (args.action === 'create') {
        const dir = dirname(fullPath);
        if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
        let source = args.source;
        if (!source) {
          const type = args.shaderType || 'spatial';
          source = `shader_type ${type};\n\nvoid fragment() {\n\t// Called for every pixel the material is visible on.\n}\n`;
        }
        writeFileSync(fullPath, source, 'utf8');
        return { content: [{ type: 'text', text: `Shader created at ${args.shaderPath}` }] };
      }
      return createErrorResponse(`Unknown action: ${args.action}`);
    } catch (error: any) {
      return createErrorResponse(`manage_shader failed: ${error?.message || 'Unknown error'}`);
    }
  }

  private async handleManageThemeResource(args: any) {
    args = normalizeParameters(args || {});
    if (!args.projectPath || !args.resourcePath || !args.action) return createErrorResponse('projectPath, resourcePath, and action are required.');
    return this.headlessOp('manage_theme_resource', args, a => ({
      projectPath: a.projectPath,
      params: { resourcePath: a.resourcePath, action: a.action, ...(a.properties ? { properties: a.properties } : {}) },
    }));
  }

  private async handleSetMainScene(args: any) {
    args = normalizeParameters(args || {});
    if (!args.projectPath || !args.scenePath) return createErrorResponse('projectPath and scenePath are required.');
    if (!validatePath(args.projectPath)) return createErrorResponse('Invalid path.');
    const projectFile = join(args.projectPath, 'project.godot');
    if (!existsSync(projectFile)) return createErrorResponse(`Not a valid Godot project: ${args.projectPath}`);
    try {
      let content = readFileSync(projectFile, 'utf8');
      const resPath = args.scenePath.startsWith('res://') ? args.scenePath : `res://${args.scenePath}`;
      const settingLine = `run/main_scene="${resPath}"`;
      const existingRegex = /run\/main_scene="[^"]*"/;
      if (existingRegex.test(content)) {
        content = content.replace(existingRegex, settingLine);
      } else {
        if (content.includes('[application]')) {
          content = content.replace('[application]', `[application]\n\n${settingLine}`);
        } else {
          content += `\n[application]\n\n${settingLine}\n`;
        }
      }
      writeFileSync(projectFile, content, 'utf8');
      return { content: [{ type: 'text', text: `Main scene set to ${resPath}` }] };
    } catch (error: any) {
      return createErrorResponse(`set_main_scene failed: ${error?.message || 'Unknown error'}`);
    }
  }

  private async handleManageSceneStructure(args: any) {
    args = normalizeParameters(args || {});
    if (!args.projectPath || !args.scenePath || !args.action || !args.nodePath)
      return createErrorResponse('projectPath, scenePath, action, and nodePath are required.');
    return this.headlessOp('manage_scene_structure', args, a => ({
      projectPath: a.projectPath,
      params: {
        scenePath: a.scenePath, action: a.action, nodePath: a.nodePath,
        ...(a.newName ? { newName: a.newName } : {}),
        ...(a.newParentPath ? { newParentPath: a.newParentPath } : {}),
      },
    }));
  }

  private async handleManageTranslations(args: any) {
    args = normalizeParameters(args || {});
    if (!args.projectPath || !args.action) return createErrorResponse('projectPath and action are required.');
    if (!validatePath(args.projectPath)) return createErrorResponse('Invalid path.');
    const projectFile = join(args.projectPath, 'project.godot');
    if (!existsSync(projectFile)) return createErrorResponse(`Not a valid Godot project: ${args.projectPath}`);
    try {
      let content = readFileSync(projectFile, 'utf8');
      if (args.action === 'list') {
        const match = content.match(/translations=PackedStringArray\(([^)]*)\)/);
        const translations = match ? match[1].split(',').map(s => s.trim().replace(/"/g, '')).filter(Boolean) : [];
        return { content: [{ type: 'text', text: JSON.stringify({ translations }) }] };
      } else if (args.action === 'add') {
        if (!args.translationPath) return createErrorResponse('translationPath is required.');
        const resPath = args.translationPath.startsWith('res://') ? args.translationPath : `res://${args.translationPath}`;
        const match = content.match(/translations=PackedStringArray\(([^)]*)\)/);
        if (match) {
          const existing = match[1];
          const newVal = existing ? `${existing}, "${resPath}"` : `"${resPath}"`;
          content = content.replace(/translations=PackedStringArray\([^)]*\)/, `translations=PackedStringArray(${newVal})`);
        } else {
          if (!content.includes('[internationalization]')) content += '\n[internationalization]\n';
          content = content.replace('[internationalization]', `[internationalization]\n\ntranslations=PackedStringArray("${resPath}")`);
        }
        writeFileSync(projectFile, content, 'utf8');
        return { content: [{ type: 'text', text: `Translation added: ${resPath}` }] };
      } else if (args.action === 'remove') {
        if (!args.translationPath) return createErrorResponse('translationPath is required.');
        const resPath = args.translationPath.startsWith('res://') ? args.translationPath : `res://${args.translationPath}`;
        content = content.replace(new RegExp(`,?\\s*"${resPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`), '');
        writeFileSync(projectFile, content, 'utf8');
        return { content: [{ type: 'text', text: `Translation removed: ${resPath}` }] };
      }
      return createErrorResponse(`Unknown action: ${args.action}`);
    } catch (error: any) {
      return createErrorResponse(`manage_translations failed: ${error?.message || 'Unknown error'}`);
    }
  }

  private async handleGameLocale(args: any) {
    args = normalizeParameters(args || {});
    if (!args.action) return createErrorResponse('action is required.');
    return this.gameCommand('locale', args, a => ({
      action: a.action,
      ...(a.locale ? { locale: a.locale } : {}),
      ...(a.key ? { key: a.key } : {}),
    }));
  }

  // --- Batch 5: UI Controls + Rendering + Resource Runtime ---
  private async handleGameUiControl(args: any) {
    args = normalizeParameters(args || {});
    if (!args.nodePath || !args.action) return createErrorResponse('nodePath and action are required.');
    return this.gameCommand('ui_control', args, a => ({
      node_path: a.nodePath, action: a.action,
      ...(a.anchorPreset !== undefined ? { anchor_preset: a.anchorPreset } : {}),
      ...(a.tooltip ? { tooltip: a.tooltip } : {}),
      ...(a.mouseFilter ? { mouse_filter: a.mouseFilter } : {}),
      ...(a.minSize ? { min_size: a.minSize } : {}),
    }));
  }

  private async handleGameUiText(args: any) {
    args = normalizeParameters(args || {});
    if (!args.nodePath || !args.action) return createErrorResponse('nodePath and action are required.');
    return this.gameCommand('ui_text', args, a => ({
      node_path: a.nodePath, action: a.action,
      ...(a.text !== undefined ? { text: a.text } : {}),
      ...(a.caretPosition !== undefined ? { caret_position: a.caretPosition } : {}),
      ...(a.selectionFrom !== undefined ? { selection_from: a.selectionFrom } : {}),
      ...(a.selectionTo !== undefined ? { selection_to: a.selectionTo } : {}),
    }));
  }

  private async handleGameUiPopup(args: any) {
    args = normalizeParameters(args || {});
    if (!args.nodePath || !args.action) return createErrorResponse('nodePath and action are required.');
    return this.gameCommand('ui_popup', args, a => ({
      node_path: a.nodePath, action: a.action,
      ...(a.size ? { size: a.size } : {}),
      ...(a.title ? { title: a.title } : {}),
      ...(a.text ? { text: a.text } : {}),
    }));
  }

  private async handleGameUiTree(args: any) {
    args = normalizeParameters(args || {});
    if (!args.nodePath || !args.action) return createErrorResponse('nodePath and action are required.');
    return this.gameCommand('ui_tree', args, a => ({
      node_path: a.nodePath, action: a.action,
      ...(a.itemPath ? { item_path: a.itemPath } : {}),
      ...(a.text ? { text: a.text } : {}),
      ...(a.column !== undefined ? { column: a.column } : {}),
    }));
  }

  private async handleGameUiItemList(args: any) {
    args = normalizeParameters(args || {});
    if (!args.nodePath || !args.action) return createErrorResponse('nodePath and action are required.');
    return this.gameCommand('ui_item_list', args, a => ({
      node_path: a.nodePath, action: a.action,
      ...(a.index !== undefined ? { index: a.index } : {}),
      ...(a.text ? { text: a.text } : {}),
    }));
  }

  private async handleGameUiTabs(args: any) {
    args = normalizeParameters(args || {});
    if (!args.nodePath || !args.action) return createErrorResponse('nodePath and action are required.');
    return this.gameCommand('ui_tabs', args, a => ({
      node_path: a.nodePath, action: a.action,
      ...(a.index !== undefined ? { index: a.index } : {}),
      ...(a.title ? { title: a.title } : {}),
    }));
  }

  private async handleGameUiMenu(args: any) {
    args = normalizeParameters(args || {});
    if (!args.nodePath || !args.action) return createErrorResponse('nodePath and action are required.');
    return this.gameCommand('ui_menu', args, a => ({
      node_path: a.nodePath, action: a.action,
      ...(a.index !== undefined ? { index: a.index } : {}),
      ...(a.text ? { text: a.text } : {}),
      ...(a.checked !== undefined ? { checked: a.checked } : {}),
      ...(a.id !== undefined ? { id: a.id } : {}),
    }));
  }

  private async handleGameUiRange(args: any) {
    args = normalizeParameters(args || {});
    if (!args.nodePath || !args.action) return createErrorResponse('nodePath and action are required.');
    return this.gameCommand('ui_range', args, a => ({
      node_path: a.nodePath, action: a.action,
      ...(a.value !== undefined ? { value: a.value } : {}),
      ...(a.minValue !== undefined ? { min_value: a.minValue } : {}),
      ...(a.maxValue !== undefined ? { max_value: a.maxValue } : {}),
      ...(a.step !== undefined ? { step: a.step } : {}),
      ...(a.color ? { color: a.color } : {}),
    }));
  }

  private async handleGameRenderSettings(args: any) {
    args = normalizeParameters(args || {});
    return this.gameCommand('render_settings', args, a => ({
      action: a.action || 'get',
      ...(a.msaa2d !== undefined ? { msaa_2d: a.msaa2d } : {}),
      ...(a.msaa3d !== undefined ? { msaa_3d: a.msaa3d } : {}),
      ...(a.fxaa !== undefined ? { fxaa: a.fxaa } : {}),
      ...(a.taa !== undefined ? { taa: a.taa } : {}),
      ...(a.scalingMode !== undefined ? { scaling_mode: a.scalingMode } : {}),
      ...(a.scalingScale !== undefined ? { scaling_scale: a.scalingScale } : {}),
    }));
  }

  private async handleGameResource(args: any) {
    args = normalizeParameters(args || {});
    if (!args.action || !args.path) return createErrorResponse('action and path are required.');
    return this.gameCommand('resource', args, a => ({
      action: a.action, path: a.path,
      ...(a.nodePath ? { node_path: a.nodePath } : {}),
      ...(a.property ? { property: a.property } : {}),
    }));
  }

  // --- Batch 6: Visual Shader + Terrain + Video + CI/CD ---
  private async handleGameVisualShader(args: any) {
    args = normalizeParameters(args || {});
    if (!args.action) return createErrorResponse('action is required.');
    return this.gameCommand('visual_shader', args, a => ({
      action: a.action,
      ...(a.nodePath ? { node_path: a.nodePath } : {}),
      ...(a.shaderType ? { shader_type: a.shaderType } : {}),
      ...(a.nodeClass ? { node_class: a.nodeClass } : {}),
      ...(a.position ? { position: a.position } : {}),
      ...(a.fromNode !== undefined ? { from_node: a.fromNode } : {}),
      ...(a.fromPort !== undefined ? { from_port: a.fromPort } : {}),
      ...(a.toNode !== undefined ? { to_node: a.toNode } : {}),
      ...(a.toPort !== undefined ? { to_port: a.toPort } : {}),
      ...(a.shaderId !== undefined ? { shader_id: a.shaderId } : {}),
    }));
  }

  private async handleGameTerrain(args: any) {
    args = normalizeParameters(args || {});
    if (!args.action) return createErrorResponse('action is required.');
    return this.gameCommand('terrain', args, a => ({
      action: a.action,
      ...(a.parentPath ? { parent_path: a.parentPath } : {}),
      ...(a.nodePath ? { node_path: a.nodePath } : {}),
      ...(a.heightData ? { height_data: a.heightData } : {}),
      ...(a.width !== undefined ? { width: a.width } : {}),
      ...(a.depth !== undefined ? { depth: a.depth } : {}),
      ...(a.maxHeight !== undefined ? { max_height: a.maxHeight } : {}),
      ...(a.x !== undefined ? { x: a.x } : {}),
      ...(a.z !== undefined ? { z: a.z } : {}),
      ...(a.radius !== undefined ? { radius: a.radius } : {}),
      ...(a.heightDelta !== undefined ? { height_delta: a.heightDelta } : {}),
      ...(a.color ? { color: a.color } : {}),
      ...(a.name ? { name: a.name } : {}),
    }));
  }

  private async handleGameVideo(args: any) {
    args = normalizeParameters(args || {});
    if (!args.action) return createErrorResponse('action is required.');
    return this.gameCommand('video', args, a => ({
      action: a.action,
      ...(a.nodePath ? { node_path: a.nodePath } : {}),
      ...(a.parentPath ? { parent_path: a.parentPath } : {}),
      ...(a.videoPath ? { video_path: a.videoPath } : {}),
      ...(a.position !== undefined ? { position: a.position } : {}),
      ...(a.volume !== undefined ? { volume: a.volume } : {}),
      ...(a.loop !== undefined ? { loop: a.loop } : {}),
      ...(a.autoplay !== undefined ? { autoplay: a.autoplay } : {}),
      ...(a.name ? { name: a.name } : {}),
    }));
  }

  private async handleManageCiPipeline(args: any) {
    args = normalizeParameters(args || {});
    if (!args.projectPath || !args.action) return createErrorResponse('projectPath and action are required.');
    if (!validatePath(args.projectPath)) return createErrorResponse('Invalid path.');
    const projectFile = join(args.projectPath, 'project.godot');
    if (!existsSync(projectFile)) return createErrorResponse(`Not a valid Godot project: ${args.projectPath}`);
    const workflowDir = join(args.projectPath, '.github', 'workflows');
    const workflowPath = join(workflowDir, 'godot-export.yml');
    try {
      if (args.action === 'read') {
        if (!existsSync(workflowPath)) return createErrorResponse('No workflow file found at .github/workflows/godot-export.yml');
        const content = readFileSync(workflowPath, 'utf8');
        return { content: [{ type: 'text', text: content }] };
      } else if (args.action === 'create') {
        let plan;
        try {
          plan = planCiPipeline(args.projectPath, args, DEFAULT_GODOT_VERSION);
        } catch (error: unknown) {
          return createErrorResponse(error instanceof Error ? error.message : String(error));
        }
        if (!existsSync(workflowDir)) mkdirSync(workflowDir, { recursive: true });
        writeFileSync(workflowPath, buildWorkflow(plan), 'utf8');
        const summary = {
          workflow: WORKFLOW_PATH,
          godot: plan.release.tag + (plan.dotnet.length ? ' (.NET)' : ''),
          exports: plan.presets.map(preset => ({ preset: preset.name, platform: preset.platform, output: preset.output })),
          ...(plan.skipped.length ? { skipped: plan.skipped } : {}),
          ...(plan.presets.some(preset => preset.android) ? { secrets: ANDROID_SECRETS } : {}),
          ...(plan.notes.length ? { notes: plan.notes } : {}),
        };
        return { content: [{ type: 'text', text: JSON.stringify(summary) }] };
      }
      return createErrorResponse(`Unknown action: ${args.action}`);
    } catch (error: any) {
      return createErrorResponse(`manage_ci_pipeline failed: ${error?.message || 'Unknown error'}`);
    }
  }

  private async handleManageDockerExport(args: any) {
    args = normalizeParameters(args || {});
    if (!args.projectPath || !args.action) return createErrorResponse('projectPath and action are required.');
    if (!validatePath(args.projectPath)) return createErrorResponse('Invalid path.');
    const projectFile = join(args.projectPath, 'project.godot');
    if (!existsSync(projectFile)) return createErrorResponse(`Not a valid Godot project: ${args.projectPath}`);
    const dockerfilePath = join(args.projectPath, 'Dockerfile');
    try {
      if (args.action === 'read') {
        if (!existsSync(dockerfilePath)) return createErrorResponse('No Dockerfile found in project root.');
        const content = readFileSync(dockerfilePath, 'utf8');
        return { content: [{ type: 'text', text: content }] };
      } else if (args.action === 'create') {
        const version = args.godotVersion || DEFAULT_GODOT_VERSION;
        const releaseTag = /^\d+\.\d+(?:\.\d+)?$/.test(version) ? `${version}-stable` : version;
        const baseImage = args.baseImage || 'ubuntu:22.04';
        const exportPreset = args.exportPreset || 'Linux';
        const dockerfile = `FROM ${baseImage}

ARG GODOT_VERSION=${releaseTag}

RUN apt-get update && apt-get install -y wget unzip ca-certificates \\
    && rm -rf /var/lib/apt/lists/*

RUN wget -q https://github.com/godotengine/godot-builds/releases/download/\${GODOT_VERSION}/Godot_v\${GODOT_VERSION}_linux.x86_64.zip \\
    && unzip Godot_v\${GODOT_VERSION}_linux.x86_64.zip \\
    && mv Godot_v\${GODOT_VERSION}_linux.x86_64 /usr/local/bin/godot \\
    && rm Godot_v\${GODOT_VERSION}_linux.x86_64.zip

RUN wget -q https://github.com/godotengine/godot-builds/releases/download/\${GODOT_VERSION}/Godot_v\${GODOT_VERSION}_export_templates.tpz \\
    && unzip Godot_v\${GODOT_VERSION}_export_templates.tpz \\
    && template_dir="/root/.local/share/godot/export_templates/$(cat templates/version.txt)" \\
    && mkdir -p "$template_dir" \\
    && mv templates/* "$template_dir/" \\
    && rm -rf templates Godot_v\${GODOT_VERSION}_export_templates.tpz

WORKDIR /game
COPY . .

RUN mkdir -p build
CMD ["godot", "--headless", "--export-release", ${JSON.stringify(exportPreset)}, "build/game"]
`;
        writeFileSync(dockerfilePath, dockerfile, 'utf8');
        return { content: [{ type: 'text', text: `Dockerfile created for headless Godot export (preset: ${exportPreset})` }] };
      }
      return createErrorResponse(`Unknown action: ${args.action}`);
    } catch (error: any) {
      return createErrorResponse(`manage_docker_export failed: ${error?.message || 'Unknown error'}`);
    }
  }

  /**
   * Handle the update_project_uids tool
   */
  private async handleUpdateProjectUids(args: any) {
    // Normalize parameters to camelCase
    args = normalizeParameters(args);
    
    if (!args.projectPath) {
      return createErrorResponse(
        'Project path is required'
      );
    }

    if (!validatePath(args.projectPath)) {
      return createErrorResponse(
        'Invalid project path'
      );
    }

    try {
      // Ensure godotPath is set
      if (!this.godotPath) {
        await this.detectGodotPath();
        if (!this.godotPath) {
          return createErrorResponse(
            'Could not find a valid Godot executable path'
          );
        }
      }

      // Check if the project directory exists and contains a project.godot file
      const projectFile = join(args.projectPath, 'project.godot');
      if (!existsSync(projectFile)) {
        return createErrorResponse(
          `Not a valid Godot project: ${args.projectPath}`
        );
      }

      // Get Godot version to check if UIDs are supported
      const version = await this.engineVersion();

      if (!isGodot44OrLater(version)) {
        return createErrorResponse(
          `UIDs are only supported in Godot 4.4 or later. Current version: ${version}`
        );
      }

      const path = realpathSync(args.projectPath);
      let update = this.uidUpdates.get(path);
      if (!update) {
        update = this.updateProjectUids(path).finally(() => this.uidUpdates.delete(path));
        this.uidUpdates.set(path, update);
      }
      return { content: [{ type: 'text', text: await update }] };
    } catch (error: any) {
      return createErrorResponse(
        `Failed to update project UIDs: ${error?.message || 'Unknown error'}`
      );
    }
  }

  private readUidResult(stdout: string): string {
    const result = stdout.split(/\r?\n/).find(line => line.startsWith('UID_RESULT '));
    if (!result) throw new Error('Godot did not report the UID result.');
    return result.slice('UID_RESULT '.length);
  }

  private async updateProjectUids(projectPath: string): Promise<string> {
    // The editor import generates and registers script, shader and imported asset UIDs.
    const imported = await this.importProjectAssets(projectPath);
    if (imported.error) throw new Error([imported.error, imported.stderr].filter(Boolean).join('\n'));
    const { stdout } = await this.executeOperation('resave_resources', {}, projectPath);
    return this.readUidResult(stdout);
  }

  /**
   * Run the MCP server
   */
  async run() {
    try {
      // Detect Godot path before starting the server
      await this.detectGodotPath();

      if (!this.godotPath) {
        console.error('[SERVER] Failed to find a valid Godot executable path');
        console.error('[SERVER] Please set GODOT_PATH environment variable or provide a valid path');
        process.exit(1);
      }

      // Check if the path is valid
      const isValid = await this.isValidGodotPath(this.godotPath);

      if (!isValid) {
        if (this.strictPathValidation) {
          // In strict mode, exit if the path is invalid
          console.error(`[SERVER] Invalid Godot path: ${this.godotPath}`);
          console.error('[SERVER] Please set a valid GODOT_PATH environment variable or provide a valid path');
          process.exit(1);
        } else {
          // In compatibility mode, warn but continue with the default path
          console.error(`[SERVER] Warning: Using potentially invalid Godot path: ${this.godotPath}`);
          console.error('[SERVER] This may cause issues when executing Godot commands');
          console.error('[SERVER] This fallback behavior will be removed in a future version. Set strictPathValidation: true to opt-in to the new behavior.');
        }
      }

      console.error(`[SERVER] Using Godot at: ${this.godotPath}`);

      const transport = new StdioServerTransport();
      let closing = false;
      const shutdown = async () => {
        if (closing) return;
        closing = true;
        try {
          await this.cleanup();
        } catch (error) {
          console.error('[SERVER] Failed to shut down:', error);
          process.exitCode = 1;
        } finally {
          process.off('SIGINT', shutdown);
          process.off('SIGTERM', shutdown);
          process.stdin.off('end', shutdown);
          process.stdin.off('close', shutdown);
        }
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
      process.stdin.on('end', shutdown);
      process.stdin.on('close', shutdown);
      this.server.onclose = shutdown;
      await this.server.connect(transport);
      console.error('Godot MCP server running on stdio');
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      console.error('[SERVER] Failed to start:', errorMessage);
      process.exit(1);
    }
  }
}

// Create and run the server
if (isCliEntry(process.argv[1])) {
  const server = new GodotServer();
  server.run().catch((error: unknown) => {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    console.error('Failed to run server:', errorMessage);
    process.exit(1);
  });
}
