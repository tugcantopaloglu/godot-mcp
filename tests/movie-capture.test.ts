import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/client';
import { GodotServer } from '../src/index.js';
import { movieArgs, planMovie, pngFramePath, prepareMovieOutput, readMovieResult, sampleFrames, type MoviePlan } from '../src/movie-capture.js';

const root = mkdtempSync(join(tmpdir(), 'godot-mcp-movie-test-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const MOVER = `extends ColorRect

func _process(delta: float) -> void:
	position.x += 240.0 * delta
`;

function project(mainScene = true): string {
  const dir = mkdtempSync(join(root, 'project-'));
  writeFileSync(join(dir, 'project.godot'), `config_version=5\n\n[application]\n\n${mainScene ? 'run/main_scene="res://main.tscn"\n' : ''}`);
  writeFileSync(join(dir, 'mover.gd'), MOVER);
  writeFileSync(join(dir, 'main.tscn'), `[gd_scene load_steps=2 format=3]

[ext_resource type="Script" path="res://mover.gd" id="1"]

[node name="Mover" type="ColorRect"]
offset_right = 64.0
offset_bottom = 64.0
color = Color(1, 0.2, 0.2, 1)
script = ExtResource("1")
`);
  return dir;
}

// On Linux, planning refuses to start without a display. Tests about everything else provide one,
// so they also pass on a headless runner; the check itself is tested with an explicit environment.
function withDisplay(): void {
  beforeEach(() => {
    if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) vi.stubEnv('DISPLAY', ':99');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });
}

describe('planMovie', () => {
  withDisplay();
  const dir = project();

  it('defaults to 60 frames at 60 FPS as PNGs in a temp folder chosen later', () => {
    expect(planMovie({ projectPath: dir }, [])).toEqual({
      projectPath: dir, outputPath: '', format: 'png', scene: undefined, frames: 60, fps: 60, returnFrames: 3, timeoutMs: 75_000,
    });
  });

  it('runs a named scene, writes .avi without returning frames, and builds the Godot arguments', () => {
    const plan = planMovie({ projectPath: dir, scenePath: 'main.tscn', frames: 10, fps: 30, outputPath: 'captures/clip.avi', returnFrames: 5 }, [root]);
    expect(plan).toMatchObject({ format: 'avi', scene: 'res://main.tscn', returnFrames: 0, outputPath: join(dir, 'captures', 'clip.avi') });
    expect(movieArgs(plan)).toEqual(['--path', dir, 'res://main.tscn', '--write-movie', join(dir, 'captures', 'clip.avi').replace(/\\/g, '/'),
      '--fixed-fps', '30', '--quit-after', '10', '--disable-vsync']);
  });

  it.each([
    [{ frames: 0 }, /frames must be an integer from 1 to 3600/],
    [{ frames: 2.5 }, /frames must be an integer/],
    [{ fps: 241 }, /fps must be an integer from 1 to 240/],
    [{ returnFrames: 9 }, /returnFrames must be an integer from 0 to 8/],
    [{ scenePath: 'main.gd' }, /scenePath must be a .tscn or .scn file/],
    [{ scenePath: '../other/main.tscn' }, /outside the project directory/],
    [{ scenePath: 'missing.tscn' }, /Scene not found/],
    [{ outputPath: 'clip.mp4' }, /must end in .png .* or .avi/],
    [{ outputPath: join(tmpdir(), 'elsewhere', 'clip.avi') }, /outside the allowed roots/],
    [{ outputPath: 'captures/.png' }, /needs a file name/],
  ])('rejects %j', (args, message) => {
    expect(() => planMovie({ projectPath: dir, ...args }, [root])).toThrow(message);
  });

  it('never writes over an earlier capture', () => {
    const taken = project();
    writeFileSync(join(taken, 'shot00000000.png'), '');
    writeFileSync(join(taken, 'take.wav'), '');
    writeFileSync(join(taken, 'clip.avi'), '');
    for (const outputPath of ['shot.png', 'take.png', 'clip.avi']) {
      expect(() => planMovie({ projectPath: taken, outputPath }, [])).toThrow(/already exists/);
    }
  });

  it('needs a main scene or a scenePath', () => {
    expect(() => planMovie({ projectPath: project(false) }, [])).toThrow(/no main scene/);
    expect(planMovie({ projectPath: project(false), scenePath: 'main.tscn' }, []).scene).toBe('res://main.tscn');
  });

  it('refuses to start on Linux without a display', () => {
    expect(() => planMovie({ projectPath: dir }, [], 'linux', {})).toThrow(/xvfb-run/);
    expect(planMovie({ projectPath: dir }, [], 'linux', { DISPLAY: ':99' }).frames).toBe(60);
  });
});

describe('prepareMovieOutput', () => {
  withDisplay();
  it('creates a temp folder when no output was given', () => {
    const plan = planMovie({ projectPath: project() }, []);
    prepareMovieOutput(plan);
    expect(plan.outputPath).toMatch(/godot-mcp-movie-.+[\\/]frame\.png$/);
    expect(existsSync(dirname(plan.outputPath))).toBe(true);
    rmSync(dirname(plan.outputPath), { recursive: true });
  });

  it('keeps PNG frames out of the import: a new folder gets a .gdignore, an existing one a note', () => {
    const dir = project();
    const created = planMovie({ projectPath: dir, outputPath: 'captures/walk/frame.png' }, []);
    prepareMovieOutput(created);
    expect(existsSync(join(dir, 'captures', '.gdignore'))).toBe(true);
    expect(created.note).toBeUndefined();

    mkdirSync(join(dir, 'art'));
    const existing = planMovie({ projectPath: dir, outputPath: 'art/frame.png' }, []);
    prepareMovieOutput(existing);
    expect(existsSync(join(dir, 'art', '.gdignore'))).toBe(false);
    expect(existing.note).toMatch(/import these frames/);

    const ignored = planMovie({ projectPath: dir, outputPath: 'captures/walk/second.png' }, []);
    prepareMovieOutput(ignored);
    expect(ignored.note).toBeUndefined();

    const video = planMovie({ projectPath: dir, outputPath: 'videos/clip.avi' }, []);
    prepareMovieOutput(video);
    expect(existsSync(join(dir, 'videos'))).toBe(true);
    expect(existsSync(join(dir, 'videos', '.gdignore'))).toBe(false);
  });
});

describe('sampleFrames', () => {
  it.each([
    [10, 3, [0, 5, 9]],
    [10, 1, [9]],
    [2, 3, [0, 1]],
    [1, 3, [0]],
    [0, 3, []],
    [5, 0, []],
  ])('picks %i frames down to %i', (count, wanted, expected) => {
    expect(sampleFrames(count, wanted)).toEqual(expected);
  });
});

describe('readMovieResult', () => {
  function capture(frames: number): MoviePlan {
    const folder = mkdtempSync(join(root, 'frames-'));
    const plan: MoviePlan = { projectPath: folder, outputPath: join(folder, 'frame.png'), format: 'png', frames: 10, fps: 30, returnFrames: 3, timeoutMs: 1000 };
    for (let index = 0; index < frames; index++) writeFileSync(pngFramePath(plan.outputPath, index), 'png');
    writeFileSync(join(folder, 'frame.wav'), '');
    return plan;
  }
  const done = (frames: number) => [
    'Movie Maker mode enabled, recording movie in 1152\u00d7648 @ 30 FPS...',
    `Done recording movie at path: C:/x/frame.png`,
    `${frames} frames at 30 FPS (movie length: 00:00:00:${frames}), recorded in 00:00:01 (50% of real-time speed).`,
  ].join('\r\n');

  it('reports the frames, their files and the samples to return', () => {
    const plan = capture(10);
    const { result, returned } = readMovieResult(plan, { exitCode: 0, signal: null, output: done(10), timedOut: false });
    expect(result).toEqual({
      success: true, outputPath: plan.outputPath, format: 'png', framesRequested: 10, framesWritten: 10, fps: 30, durationSeconds: 0.333,
      resolution: '1152x648', firstFrame: pngFramePath(plan.outputPath, 0), lastFrame: pngFramePath(plan.outputPath, 9),
      audioPath: join(plan.projectPath, 'frame.wav'), exitCode: 0,
    });
    expect(returned.map(frame => frame.index)).toEqual([0, 5, 9]);
  });

  it('notes a game that quit before the last frame', () => {
    const { result } = readMovieResult(capture(4), { exitCode: 0, signal: null, output: done(4), timedOut: false });
    expect(result).toMatchObject({ success: true, framesWritten: 4, note: 'The game quit after 4 of 10 frames.' });
  });

  it('explains a headless crash and counts the frames left on disk', () => {
    const output = [
      'ERROR: Parameter "t" is null.',
      '   at: texture_2d_get (./servers/rendering/dummy/storage/texture_storage.h:110)',
      'CrashHandlerException: Program crashed with signal 11',
    ].join('\n');
    const { result, returned } = readMovieResult(capture(0), { exitCode: 3221225477, signal: null, output, timedOut: false });
    expect(result).toMatchObject({ success: false, framesWritten: 0, hint: expect.stringMatching(/cannot run headless/) });
    expect(result.errors).toEqual([
      'ERROR: Parameter "t" is null. (at: texture_2d_get (./servers/rendering/dummy/storage/texture_storage.h:110))',
      'CrashHandlerException: Program crashed with signal 11',
    ]);
    expect(returned).toEqual([]);
  });

  it('reports a timeout with the frames written so far', () => {
    const { result } = readMovieResult(capture(3), { exitCode: null, signal: 'SIGKILL', output: '', timedOut: true });
    expect(result).toMatchObject({ success: false, timedOut: true, framesWritten: 3, hint: expect.stringMatching(/longer than 1 s/) });
  });

  it('points at script errors when nothing was written', () => {
    const output = 'SCRIPT ERROR: Parse Error: Unexpected "Indent".\n   at: GDScript::reload (res://mover.gd:3)';
    const { result } = readMovieResult(capture(0), { exitCode: 1, signal: null, output, timedOut: false });
    expect(result).toMatchObject({ success: false, hint: expect.stringMatching(/wrote no frames/) });
  });
});

const hasDisplay = process.platform !== 'linux' || Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);

describe('capture_movie over MCP', () => {
  const client = new Client({ name: 'movie-test', version: '1.0.0' });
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
    await client.close();
    await server.server.close();
    for (const listener of added) process.removeListener('SIGINT', listener);
  });

  const capture = (args: Record<string, unknown>) =>
    client.callTool({ name: 'capture_movie', arguments: args }, undefined, { timeout: 300_000 }) as Promise<{ content: any[]; isError?: boolean }>;

  describe('without the engine', () => {
    withDisplay();

    it('returns planning errors without starting Godot', async () => {
      const result = await capture({ projectPath: project(), frames: 0 });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/frames must be an integer/);
    });
  });

  describe.skipIf(!process.env.GODOT_SMOKE_PATH || !hasDisplay)('with the engine', () => {
    it('records the main scene at a fixed frame rate and returns sampled frames', async () => {
      const result = await capture({ projectPath: project(), frames: 12, fps: 30 });
      const report = JSON.parse(result.content[0].text);
      expect(result.isError, result.content[0].text).not.toBe(true);
      expect(report).toMatchObject({ success: true, format: 'png', framesRequested: 12, framesWritten: 12, fps: 30, durationSeconds: 0.4, resolution: '1152x648' });
      expect(existsSync(report.firstFrame) && existsSync(report.lastFrame) && existsSync(report.audioPath)).toBe(true);
      const images = result.content.filter(block => block.type === 'image');
      expect(result.content.filter(block => block.type === 'text').slice(1).map(block => block.text)).toEqual(['Frame 0 (0.000 s)', 'Frame 6 (0.200 s)', 'Frame 11 (0.367 s)']);
      expect(images).toHaveLength(3);
      // The square moves, so the first and last frames differ.
      expect(images[0].data).not.toBe(images[2].data);
      expect(Buffer.from(images[2].data, 'base64').equals(readFileSync(report.lastFrame))).toBe(true);
      rmSync(dirname(report.outputPath), { recursive: true });
    }, 300_000);

    it('writes a chosen scene into the project at the project window size, and never over an earlier capture', async () => {
      const dir = project(false);
      writeFileSync(join(dir, 'project.godot'), 'config_version=5\n\n[display]\n\nwindow/size/viewport_width=320\nwindow/size/viewport_height=240\n');
      const args = { projectPath: dir, scenePath: 'main.tscn', frames: 4, fps: 20, outputPath: 'captures/run.png', returnFrames: 1 };
      const result = await capture(args);
      const report = JSON.parse(result.content[0].text);
      expect(report).toMatchObject({ success: true, framesWritten: 4, resolution: '320x240', lastFrame: join(dir, 'captures', 'run00000003.png') });
      expect(existsSync(join(dir, 'captures', '.gdignore'))).toBe(true);
      expect(result.content.filter(block => block.type === 'image')).toHaveLength(1);

      const again = await capture(args);
      expect(again.isError).toBe(true);
      expect(again.content[0].text).toMatch(/already exists/);
    }, 300_000);

    it('writes an MJPEG .avi', async () => {
      const dir = project();
      const result = await capture({ projectPath: dir, frames: 5, fps: 30, outputPath: 'clip.avi' });
      const report = JSON.parse(result.content[0].text);
      expect(report).toMatchObject({ success: true, format: 'avi', framesWritten: 5 });
      expect(readFileSync(join(dir, 'clip.avi')).subarray(0, 4).toString()).toBe('RIFF');
      expect(result.content.some(block => block.type === 'image')).toBe(false);
    }, 300_000);

    it('reports a game that quits early, and keeps the MCP bridge off', async () => {
      const dir = project();
      writeFileSync(join(dir, 'mover.gd'), `extends ColorRect

var frame := 0

func _ready() -> void:
	if OS.get_environment("GODOT_MCP_BRIDGE") != "off":
		push_error("capture_movie must turn the MCP bridge off")

func _process(_delta: float) -> void:
	frame += 1
	if frame == 3:
		get_tree().quit()
`);
      const result = await capture({ projectPath: dir, frames: 30, fps: 30, returnFrames: 0 });
      const report = JSON.parse(result.content[0].text);
      expect(report.errors).toBeUndefined();
      expect(report.framesWritten).toBeLessThan(30);
      expect(report.framesWritten).toBeGreaterThan(0);
      expect(report.note).toMatch(/quit after/);
    }, 300_000);
  });
});
