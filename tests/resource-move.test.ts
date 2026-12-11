import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { diagnoseProjectScenes } from '../src/project-scene-diagnostics.js';
import { moveProjectResource } from '../src/resource-move.js';

const engine = process.env.GODOT_SMOKE_PATH;
const uid = 'uid://c82an6j6sl6mw';
const filesystemFailure = vi.hoisted(() => ({ destination: '', unsupportedLinks: false, collision: '', changedFile: '' }));

vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    copyFileSync: (source: string, destination: string, mode?: number) => {
      if (destination === filesystemFailure.collision) {
        filesystemFailure.collision = '';
        actual.writeFileSync(destination, 'concurrent file', { flag: 'wx' });
      }
      actual.copyFileSync(source, destination, mode);
    },
    linkSync: (source: string, destination: string) => {
      if (filesystemFailure.unsupportedLinks) throw Object.assign(new Error('Hard links are unsupported'), { code: 'ENOTSUP' });
      if (destination === filesystemFailure.destination && /[/\\]edited-\d+$/.test(source)) {
        filesystemFailure.destination = '';
        if (filesystemFailure.changedFile) actual.writeFileSync(filesystemFailure.changedFile, 'concurrent edit with a different size');
        throw new Error('Injected publication failure');
      }
      actual.linkSync(source, destination);
    },
  };
});

describe('Godot resource moves', () => {
  let projectPath: string;
  const write = (path: string, content: string) => {
    const file = join(projectPath, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  };
  const read = (path: string) => readFileSync(join(projectPath, path), 'utf8');
  const exists = (path: string) => existsSync(join(projectPath, path));
  const unavailableEngine = vi.fn(async () => { throw new Error('Godot unavailable'); });
  const move = (filePath: string, newPath: string, preview = false, executable: () => Promise<string> = unavailableEngine) =>
    moveProjectResource({ projectPath, filePath, newPath, preview }, executable);

  beforeEach(() => {
    projectPath = mkdtempSync(join(tmpdir(), 'resource-move-test-'));
    write('project.godot', 'config_version=5\n');
    unavailableEngine.mockClear();
  });

  afterEach(() => {
    Object.assign(filesystemFailure, { destination: '', unsupportedLinks: false, collision: '', changedFile: '' });
    rmSync(projectPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('previews direct, UID-only and transitive dependencies without writing files', async () => {
    write('scripts/main.gd', 'extends Node\n');
    write('scripts/main.gd.uid', uid + '\n');
    const resource = '[gd_scene format=3]\n[ext_resource type="Script" path="res://scripts/main.gd" id="1"]\n' +
      '[node name="Root" type="Node"]\nscript = ExtResource("1")\n';
    write('main.tscn', resource);
    write('outer.tscn', '[gd_scene format=3]\n[ext_resource type="PackedScene" path="main.tscn" id="1"]\n' +
      '[node name="Outer" instance=ExtResource("1")]\n');
    write('by_uid.gd', 'extends Node\nconst MAIN = preload("' + uid + '")\n');
    write('stale.tscn', '[gd_scene format=3]\n[ext_resource type="Script" path="res://old.gd" uid="' + uid + '" id="1"]\n' +
      '[node name="Root" type="Node"]\nscript = ExtResource("1")\n');
    write('unknown.res', 'opaque bytes');

    const result = await move('res://scripts/main.gd', 'players/player.gd', true);
    expect(result).toMatchObject({
      preview: true,
      preservedUids: [uid],
      affectedResources: ['res://by_uid.gd', 'res://main.tscn', 'res://outer.tscn', 'res://scripts/main.gd', 'res://stale.tscn'],
      updatedResources: ['res://main.tscn', 'res://stale.tscn'],
      scenesToReload: ['res://main.tscn', 'res://outer.tscn', 'res://stale.tscn'],
      reloadedScenes: [],
      sidecars: [{ from: 'res://scripts/main.gd.uid', to: 'res://players/player.gd.uid' }],
      unscannedResources: ['res://unknown.res'],
    });
    expect(read('main.tscn')).toBe(resource);
    expect(read('scripts/main.gd.uid')).toBe(uid + '\n');
    expect(exists('players')).toBe(false);
    expect(unavailableEngine).not.toHaveBeenCalled();
  });

  it('updates supported static references while preserving comments, unrelated strings and line endings', async () => {
    write('scripts/main.gd', 'extends "base.gd"\r\nconst RESOURCE = preload("../item.tres")\r\n' +
      'func read_item():\r\n\treturn load("item.tres")\r\n');
    write('scripts/main.gd.uid', uid + '\r\n');
    write('scripts/base.gd', 'extends Node\n');
    write('item.tres', '[gd_resource type="Resource" format=3]\n[resource]\n');
    write('scripts/ref.gd', '\uFEFFextends Node\r\nconst A = preload(\r\n\t\'main.gd\'\r\n)\r\n' +
      'const TEXT = "res://scripts/main.gd"\r\n# preload("res://scripts/main.gd")\r\n' +
      'func use_it():\r\n\treturn ResourceLoader.load("scripts/main.gd")\r\n');
    write('project.godot', 'config_version=5\n[autoload]\nPlayer="*res://scripts/main.gd"\n');

    const result = await move('scripts/main.gd', 'players/local/player.gd');
    expect(result.updatedResources).toEqual(['res://project.godot', 'res://scripts/main.gd', 'res://scripts/ref.gd']);
    expect(read('players/local/player.gd')).toBe('extends "../../scripts/base.gd"\r\n' +
      'const RESOURCE = preload("../../item.tres")\r\nfunc read_item():\r\n\treturn load("item.tres")\r\n');
    expect(read('players/local/player.gd.uid')).toBe(uid + '\r\n');
    expect(read('scripts/ref.gd')).toContain("preload(\r\n\t'../players/local/player.gd'\r\n)");
    expect(read('scripts/ref.gd')).toContain('ResourceLoader.load("players/local/player.gd")');
    expect(read('scripts/ref.gd')).toContain('# preload("res://scripts/main.gd")\r\n');
    expect(read('scripts/ref.gd')).toContain('const TEXT = "res://scripts/main.gd"\r\n');
    expect(read('scripts/ref.gd').startsWith('\uFEFF')).toBe(true);
    expect(read('project.godot')).toContain('Player="*res://players/local/player.gd"');
    expect(exists('scripts/main.gd')).toBe(false);
    expect(exists('scripts/main.gd.uid')).toBe(false);
    expect(unavailableEngine).not.toHaveBeenCalled();
  });

  it('keeps imported asset metadata and shader UIDs while updating their textual references', async () => {
    write('shader/shared.gdshaderinc', 'const float FACTOR = 1.0;\n');
    write('shader/shared.gdshaderinc.uid', uid + '\n');
    write('shader/read.gdshader', 'shader_type canvas_item;\n#include "shared.gdshaderinc"\n' +
      '// #include "shared.gdshaderinc"\n');
    await move('shader/shared.gdshaderinc', 'common/shared.gdshaderinc');
    expect(read('shader/read.gdshader')).toContain('#include "../common/shared.gdshaderinc"');
    expect(read('shader/read.gdshader')).toContain('// #include "shared.gdshaderinc"');
    expect(read('common/shared.gdshaderinc.uid')).toBe(uid + '\n');

    write('art/icon.svg', '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>');
    const metadata = '[remap]\nimporter="texture"\nuid="uid://dqmll6ycuu57w"\n\n[deps]\n' +
      'source_file="res://art/icon.svg"\n\n[params]\ncompress/mode=2\n';
    write('art/icon.svg.import', metadata);
    await move('art/icon.svg', 'new/icon.svg');
    expect(read('new/icon.svg.import')).toBe(metadata.replace('res://art/icon.svg', 'res://new/icon.svg'));
    expect(exists('art/icon.svg.import')).toBe(false);
  });

  it('rejects occupied targets, orphaned metadata, and paths outside the project', async () => {
    write('main.gd', 'extends Node\n');
    write('main.gd.uid', uid + '\n');
    write('target.gd', 'extends Node2D\n');
    write('orphan.gd.uid', 'uid://dqmll6ycuu57w\n');
    await expect(move('main.gd', 'target.gd')).rejects.toThrow('Destination already exists');
    await expect(move('main.gd', 'orphan.gd')).rejects.toThrow('orphan.gd.uid');
    await expect(move('main.gd', '../escaped.gd')).rejects.toThrow('inside the project');
    expect(read('main.gd.uid')).toBe(uid + '\n');
    expect(read('target.gd')).toBe('extends Node2D\n');
    expect(exists('orphan.gd')).toBe(false);
  });

  it('handles case-only renames', async () => {
    write('Main.gd', 'extends Node\n');
    write('Main.gd.uid', uid + '\n');
    await move('Main.gd', 'main.gd');
    expect(readdirSync(projectPath).sort()).toEqual(['main.gd', 'main.gd.uid', 'project.godot']);
    expect(read('main.gd.uid')).toBe(uid + '\n');
  });

  it('retains ordinary renames for hidden files and extension changes', async () => {
    write('.config/notes.txt', 'project notes\r\n');
    const result = await move('.config/notes.txt', '.config/.notes.md');
    expect(result.reloadedScenes).toEqual([]);
    expect(read('.config/.notes.md')).toBe('project notes\r\n');
    expect(exists('.config/notes.txt')).toBe(false);
  });

  it('leaves originals unchanged when required scene verification cannot start', async () => {
    write('main.gd', 'extends Node\n');
    const source = '[gd_scene format=3]\n[ext_resource type="Script" path="res://main.gd" id="1"]\n' +
      '[node name="Root" type="Node"]\nscript = ExtResource("1")\n';
    write('main.tscn', source);
    await expect(move('main.gd', 'nested/player.gd')).rejects.toThrow('Godot unavailable');
    expect(read('main.tscn')).toBe(source);
    expect(exists('main.gd')).toBe(true);
    expect(exists('nested')).toBe(false);
  });

  it('restores the original resource, metadata and references if commit fails partway through', async () => {
    write('main.gd', 'extends Resource\n');
    write('main.gd.uid', uid + '\n');
    const resource = '[gd_resource type="Resource" format=3]\n' +
      '[ext_resource type="Script" path="res://main.gd" id="1"]\n[resource]\nscript = ExtResource("1")\n';
    write('referencing.tres', resource);
    filesystemFailure.destination = join(projectPath, 'referencing.tres');
    try {
      await expect(move('main.gd', 'new/player.gd')).rejects.toThrow('Injected publication failure');
    } finally {
      filesystemFailure.destination = '';
    }
    expect(read('main.gd')).toBe('extends Resource\n');
    expect(read('main.gd.uid')).toBe(uid + '\n');
    expect(read('referencing.tres')).toBe(resource);
    expect(readdirSync(projectPath).sort()).toEqual(['main.gd', 'main.gd.uid', 'project.godot', 'referencing.tres']);
  });

  it('moves resources with exclusive copies when hard links are unavailable', async () => {
    filesystemFailure.unsupportedLinks = true;
    write('main.gd', 'extends Node\n');
    write('main.gd.uid', uid + '\n');
    await move('main.gd', 'new/player.gd');
    expect(read('new/player.gd')).toBe('extends Node\n');
    expect(read('new/player.gd.uid')).toBe(uid + '\n');
    expect(exists('main.gd')).toBe(false);
    expect(exists('main.gd.uid')).toBe(false);
  });

  it('rolls back copied resources without replacing a concurrently created destination', async () => {
    filesystemFailure.unsupportedLinks = true;
    filesystemFailure.collision = join(projectPath, 'new/player.gd.uid');
    write('main.gd', 'extends Node\n');
    write('main.gd.uid', uid + '\n');
    await expect(move('main.gd', 'new/player.gd')).rejects.toMatchObject({ code: 'EEXIST' });
    expect(read('main.gd')).toBe('extends Node\n');
    expect(read('main.gd.uid')).toBe(uid + '\n');
    expect(read('new/player.gd.uid')).toBe('concurrent file');
    expect(readdirSync(join(projectPath, 'new'))).toEqual(['player.gd.uid']);
  });

  it('rolls back the source without removing concurrent edits to an installed hard link', async () => {
    filesystemFailure.destination = join(projectPath, 'new/player.gd.uid');
    filesystemFailure.changedFile = join(projectPath, 'new/player.gd');
    write('main.gd', 'extends Node\n');
    write('main.gd.uid', uid + '\n');
    await expect(move('main.gd', 'new/player.gd')).rejects.toThrow('Kept concurrently changed files: res://new/player.gd');
    expect(read('main.gd')).toBe('extends Node\n');
    expect(read('main.gd.uid')).toBe(uid + '\n');
    expect(read('new/player.gd')).toBe('concurrent edit with a different size');
    expect(readdirSync(join(projectPath, 'new'))).toEqual(['player.gd']);
  });

  it.skipIf(!engine)('reloads affected scenes with Godot before committing script and imported asset moves', async () => {
    const executable = async () => engine!;
    write('old/main.gd', 'extends Node2D\n');
    write('old/main.gd.uid', uid + '\n');
    write('old/icon.svg', '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8">' +
      '<rect width="8" height="8" fill="red"/></svg>');
    write('main.tscn', '[gd_scene format=3]\n[ext_resource type="Script" uid="' + uid + '" path="res://old/main.gd" id="1"]\n' +
      '[ext_resource type="Texture2D" path="res://old/icon.svg" id="2"]\n' +
      '[node name="Root" type="Node2D"]\nscript = ExtResource("1")\n' +
      '[node name="Sprite" type="Sprite2D" parent="."]\ntexture = ExtResource("2")\n');
    write('outer.tscn', '[gd_scene format=3]\n[ext_resource type="PackedScene" path="main.tscn" id="1"]\n' +
      '[node name="Outer" instance=ExtResource("1")]\n');
    execFileSync(engine!, ['--headless', '--path', projectPath, '--import'], { timeout: 30_000, windowsHide: true });
    const assetUid = read('old/icon.svg.import').match(/^uid="(uid:\/\/[a-z0-9]+)"/m)?.[1];
    expect(assetUid).toMatch(/^uid:\/\//);

    const movedScript = await move('old/main.gd', 'new/player.gd', false, executable);
    expect(movedScript.reloadedScenes).toEqual(['res://main.tscn', 'res://outer.tscn']);
    expect(read('new/player.gd.uid')).toBe(uid + '\n');
    expect(read('main.tscn')).toContain('path="res://new/player.gd"');
    const movedAsset = await move('old/icon.svg', 'new/icon.svg', false, executable);
    expect(movedAsset.reloadedScenes).toEqual(['res://main.tscn', 'res://outer.tscn']);
    expect(read('new/icon.svg.import')).toContain('uid="' + assetUid + '"');
    expect(read('new/icon.svg.import')).toContain('source_file="res://new/icon.svg"');
    expect(read('main.tscn')).toContain('res://new/icon.svg');
    expect(exists('old/icon.svg.import')).toBe(false);
    execFileSync(engine!, ['--headless', '--path', projectPath, '--import'], { timeout: 30_000, windowsHide: true });
    expect(read('new/icon.svg.import')).toContain('uid="' + assetUid + '"');
    const live = await diagnoseProjectScenes(projectPath, engine!, movedAsset.reloadedScenes, 5);
    expect(live.status).toBe('ok');
  }, 120_000);

  it.skipIf(!engine)('keeps originals when an affected scene cannot reload', async () => {
    write('main.gd', 'extends Node\n');
    write('main.gd.uid', uid + '\n');
    const scene = '[gd_scene format=3]\n[ext_resource type="Script" path="res://main.gd" id="1"]\n' +
      '[ext_resource type="Script" path="res://missing.gd" id="2"]\n' +
      '[node name="Root" type="Node"]\nscript = ExtResource("2")\n';
    write('broken.tscn', scene);
    await expect(move('main.gd', 'new/player.gd', false, async () => engine!))
      .rejects.toThrow(/staged|reload/i);
    expect(read('broken.tscn')).toBe(scene);
    expect(read('main.gd.uid')).toBe(uid + '\n');
    expect(exists('new')).toBe(false);
  }, 120_000);
});
