import { spawn } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { basename, dirname, extname, join, relative } from 'path';
import { stripVTControlCharacters } from 'util';
import { isPathWithinAllowedRoots, isPathWithinRoot, resolveProjectFile } from './security.js';

/**
 * capture_movie records a run of the project with Godot's Movie Maker. The engine runs at a
 * fixed frame rate, so game time follows the frame count rather than the wall clock, and each
 * frame is written as a PNG (with a WAV of the audio) or into an MJPEG .avi.
 *
 * Movie Maker needs a real renderer: under --headless, Godot 4.8 crashes on the first frame
 * because the dummy renderer has no viewport texture. The game therefore runs in a window,
 * which Node starts hidden on Windows; frames are still rendered.
 *
 * Frames have the project's window size (display/window/size/viewport_width and _height, or
 * window_width_override and _height_override). Godot 4.8 ignores --resolution in this mode.
 */

export const MAX_MOVIE_FRAMES = 3600;
export const MAX_MOVIE_FPS = 240;
export const MAX_RETURNED_FRAMES = 8;
const MAX_RETURNED_BYTES = 6 * 1024 * 1024;
const LOG_LENGTH = 64 * 1024;
const MAX_ERRORS = 20;

export interface MoviePlan {
  projectPath: string;
  /** The movie file; empty until prepareMovieOutput picks a temp folder when none was given. */
  outputPath: string;
  format: 'png' | 'avi';
  /** The scene to run as res://, or undefined for the main scene. */
  scene?: string;
  frames: number;
  fps: number;
  returnFrames: number;
  /** A note for the result, such as frames that the editor will import. */
  note?: string;
  timeoutMs: number;
}

function integer(value: unknown, name: string, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer from ${min} to ${max}.`);
  }
  return value;
}

/** PNG output names frames <base>00000000.png, <base>00000001.png, ... and the audio <base>.wav. */
function pngBase(outputPath: string): string {
  return outputPath.slice(0, -extname(outputPath).length);
}

export function pngFramePath(outputPath: string, index: number): string {
  return `${pngBase(outputPath)}${String(index).padStart(8, '0')}.png`;
}

/** Check the arguments without touching the disk. Nothing is ever written over. */
export function planMovie(args: Record<string, unknown>, roots: string[], platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env): MoviePlan {
  const projectPath = args.projectPath;
  if (typeof projectPath !== 'string' || !projectPath) throw new Error('projectPath is required.');
  if (!existsSync(join(projectPath, 'project.godot'))) throw new Error(`Not a valid Godot project: ${projectPath}`);
  if (platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY) {
    throw new Error('Movie Maker needs a display and cannot run headless. On a server, start the MCP server under xvfb-run.');
  }
  const frames = integer(args.frames, 'frames', 60, 1, MAX_MOVIE_FRAMES);
  const fps = integer(args.fps, 'fps', 60, 1, MAX_MOVIE_FPS);
  const returnFrames = integer(args.returnFrames, 'returnFrames', 3, 0, MAX_RETURNED_FRAMES);

  let scene: string | undefined;
  if (args.scenePath !== undefined) {
    if (typeof args.scenePath !== 'string' || !/\.(?:tscn|scn)$/i.test(args.scenePath)) throw new Error('scenePath must be a .tscn or .scn file.');
    const file = resolveProjectFile(projectPath, args.scenePath);
    if (!isPathWithinRoot(file, projectPath)) throw new Error('scenePath is outside the project directory.');
    if (!existsSync(file)) throw new Error(`Scene not found: ${args.scenePath}`);
    scene = `res://${relative(projectPath, file).replace(/\\/g, '/')}`;
  } else if (!/^[\t ]*run\/main_scene[\t ]*=/m.test(readFileSync(join(projectPath, 'project.godot'), 'utf8'))) {
    throw new Error('The project has no main scene. Pass scenePath, or set one with set_main_scene.');
  }

  let outputPath = '';
  if (args.outputPath !== undefined) {
    if (typeof args.outputPath !== 'string' || !/\.(?:png|avi)$/i.test(args.outputPath)) {
      throw new Error('outputPath must end in .png (a PNG per frame) or .avi (MJPEG video).');
    }
    outputPath = resolveProjectFile(projectPath, args.outputPath);
    if (!isPathWithinAllowedRoots(outputPath, roots)) throw new Error('outputPath is outside the allowed roots (GODOT_MCP_ALLOWED_DIRS).');
    if (basename(pngBase(outputPath)) === '') throw new Error('outputPath needs a file name before its extension.');
    const taken = (extname(outputPath).toLowerCase() === '.avi' ? [outputPath] : [pngFramePath(outputPath, 0), `${pngBase(outputPath)}.wav`])
      .find(path => existsSync(path));
    if (taken) throw new Error(`${taken} already exists. Choose a new outputPath; captures are never written over.`);
  }
  const format = extname(outputPath).toLowerCase() === '.avi' ? 'avi' : 'png';
  return {
    projectPath, outputPath, format, scene, frames, fps,
    returnFrames: format === 'avi' ? 0 : returnFrames,
    timeoutMs: Math.min(600_000, 60_000 + frames * 250),
  };
}

/** Create the output folder: a new temp folder when none was given. */
export function prepareMovieOutput(plan: MoviePlan): void {
  if (!plan.outputPath) {
    plan.outputPath = join(mkdtempSync(join(tmpdir(), 'godot-mcp-movie-')), 'frame.png');
    return;
  }
  const folder = dirname(plan.outputPath);
  const created = mkdirSync(folder, { recursive: true });
  if (plan.format !== 'png' || !isPathWithinRoot(folder, plan.projectPath)) return;
  // Godot imports every PNG it finds in the project. A folder made here gets a .gdignore so it does not.
  if (created) writeFileSync(join(created, '.gdignore'), '');
  else if (!hasGdignore(folder, plan.projectPath)) {
    plan.note = 'The editor will import these frames on its next scan. Add a .gdignore file to the folder to prevent that.';
  }
}

export function movieArgs(plan: MoviePlan): string[] {
  // Godot reads forward slashes on every platform.
  return ['--path', plan.projectPath, ...(plan.scene ? [plan.scene] : []),
    '--write-movie', plan.outputPath.replace(/\\/g, '/'), '--fixed-fps', String(plan.fps), '--quit-after', String(plan.frames), '--disable-vsync'];
}

function hasGdignore(folder: string, projectPath: string): boolean {
  for (let current = folder; isPathWithinRoot(current, projectPath); current = dirname(current)) {
    if (existsSync(join(current, '.gdignore'))) return true;
    if (dirname(current) === current) break;
  }
  return false;
}

export interface MovieRun {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  output: string;
  timedOut: boolean;
  processError?: string;
}

export function runMovie(executable: string, plan: MoviePlan): Promise<MovieRun> {
  return new Promise(resolveRun => {
    // GODOT_MCP_BRIDGE=off keeps an installed MCP bridge from listening next to a game run_project started.
    const child = spawn(executable, movieArgs(plan), {
      cwd: plan.projectPath, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, GODOT_MCP_BRIDGE: 'off' },
    });
    let output = '';
    let timedOut = false;
    let processError: string | undefined;
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8').on('data', (chunk: string) => { output = (output + chunk).slice(-LOG_LENGTH); });
    }
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, plan.timeoutMs);
    child.once('error', error => { processError = error.message; });
    child.once('close', (exitCode, signal) => {
      clearTimeout(timer);
      resolveRun({ exitCode, signal, output: stripVTControlCharacters(output), timedOut, processError });
    });
  });
}

export interface MovieResult {
  success: boolean;
  outputPath: string;
  format: 'png' | 'avi';
  framesRequested: number;
  framesWritten: number;
  fps: number;
  durationSeconds: number;
  resolution?: string;
  firstFrame?: string;
  lastFrame?: string;
  audioPath?: string;
  exitCode: number | null;
  timedOut?: boolean;
  errors?: string[];
  hint?: string;
  note?: string;
}

export interface ReturnedFrame {
  index: number;
  path: string;
}

/** Engine errors with the "at:" line that follows each. */
function engineErrors(output: string): string[] {
  const lines = output.split(/\r?\n/);
  const errors: string[] = [];
  lines.forEach((line, index) => {
    if (!/^(?:SCRIPT )?ERROR:|^CrashHandlerException/.test(line)) return;
    const at = lines[index + 1]?.trim().startsWith('at:') ? ` (${lines[index + 1].trim()})` : '';
    errors.push(`${line.trim()}${at}`.slice(0, 500));
  });
  return errors.length > MAX_ERRORS ? [...errors.slice(0, MAX_ERRORS), `... ${errors.length - MAX_ERRORS} more errors`] : errors;
}

/** Evenly spaced frame indexes from first to last; a single sample is the last frame. */
export function sampleFrames(count: number, wanted: number): number[] {
  const steps = Math.min(count, wanted);
  if (steps <= 0) return [];
  if (steps === 1) return [count - 1];
  return [...new Set(Array.from({ length: steps }, (_, step) => Math.round(step * (count - 1) / (steps - 1))))];
}

export function readMovieResult(plan: MoviePlan, run: MovieRun): { result: MovieResult; returned: ReturnedFrame[] } {
  const summary = /^(\d+) frames at \d+ FPS/m.exec(run.output);
  const size = /recording movie in (\d+)\D{1,3}(\d+) @/.exec(run.output);
  let framesWritten = summary ? Number(summary[1]) : 0;
  const result: MovieResult = {
    success: false,
    outputPath: plan.outputPath,
    format: plan.format,
    framesRequested: plan.frames,
    framesWritten,
    fps: plan.fps,
    durationSeconds: 0,
    exitCode: run.exitCode,
  };
  if (size) result.resolution = `${size[1]}x${size[2]}`;
  const returned: ReturnedFrame[] = [];
  if (plan.format === 'png') {
    const base = basename(pngBase(plan.outputPath)).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp('^' + base + '\\d{8}\\.png$');
    const folder = dirname(plan.outputPath);
    const count = existsSync(folder) ? readdirSync(folder).filter(name => pattern.test(name)).length : 0;
    // A crash or timeout leaves no summary line; the files on disk are then the record.
    if (!summary) framesWritten = count;
    if (framesWritten > 0) {
      result.firstFrame = pngFramePath(plan.outputPath, 0);
      result.lastFrame = pngFramePath(plan.outputPath, framesWritten - 1);
      let bytes = 0;
      for (const index of sampleFrames(framesWritten, plan.returnFrames)) {
        const path = pngFramePath(plan.outputPath, index);
        if (!existsSync(path)) continue;
        bytes += statSync(path).size;
        if (bytes > MAX_RETURNED_BYTES) break;
        returned.push({ index, path });
      }
    }
    const audio = `${pngBase(plan.outputPath)}.wav`;
    if (existsSync(audio)) result.audioPath = audio;
  }
  result.framesWritten = framesWritten;
  result.durationSeconds = Math.round(framesWritten / plan.fps * 1000) / 1000;
  const done = /^Done recording movie at path:/m.test(run.output);
  result.success = !run.timedOut && !run.processError && run.exitCode === 0 && done && framesWritten > 0;
  if (run.timedOut) result.timedOut = true;
  const errors = engineErrors(run.output);
  if (run.processError) errors.unshift(run.processError);
  if (errors.length) result.errors = errors;
  if (!result.success) {
    if (run.timedOut) result.hint = `The capture took longer than ${plan.timeoutMs / 1000} s. Capture fewer frames, or check that the game reaches its first frame.`;
    else if (/servers[\\/]rendering[\\/]dummy|--headless/.test(run.output)) result.hint = 'Movie Maker needs a GPU renderer and a display; it cannot run headless.';
    else if (!done && framesWritten === 0) result.hint = 'Godot wrote no frames. Check errors for a script or scene that failed to load.';
  } else if (framesWritten < plan.frames) {
    result.note = [plan.note, `The game quit after ${framesWritten} of ${plan.frames} frames.`].filter(Boolean).join(' ');
  }
  if (plan.note && !result.note) result.note = plan.note;
  return { result, returned };
}

export function frameImage(frame: ReturnedFrame): { type: 'image'; data: string; mimeType: 'image/png' } {
  return { type: 'image', data: readFileSync(frame.path).toString('base64'), mimeType: 'image/png' };
}
