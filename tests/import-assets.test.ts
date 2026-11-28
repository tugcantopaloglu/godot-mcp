import { spawnSync } from 'child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { expect, it } from 'vitest';
import { GodotServer } from '../src/index.js';

it.skipIf(!process.env.GODOT_SMOKE_PATH)('imports textures and registers global classes on a fresh project via MCP', async () => {
  const executable = process.env.GODOT_SMOKE_PATH!;
  const projectPath = mkdtempSync(join(tmpdir(), 'godot-import-assets-'));
  const client = new Client({ name: 'import-assets-smoke', version: '1.0.0' });
  const previousListeners = process.listeners('SIGINT');
  const instance: any = new GodotServer({ godotPath: executable });
  const addedListeners = process.listeners('SIGINT').filter(listener => !previousListeners.includes(listener));

  try {
    writeFileSync(join(projectPath, 'project.godot'),
      'config_version=5\n[application]\nconfig/name="Fresh Import"\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n');
    writeFileSync(join(projectPath, 'badge.gd'), 'class_name ImportBadge\nextends Resource\n');
    writeFileSync(join(projectPath, 'badge.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="5"><rect width="8" height="5" fill="red"/></svg>');
    expect(existsSync(join(projectPath, '.godot'))).toBe(false);

    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([instance.server.connect(serverTransport), client.connect(clientTransport)]);
    const result = await client.callTool({ name: 'import_project_assets', arguments: { projectPath } });
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    expect(JSON.parse((result.content as { text: string }[])[0].text).exitCode).toBe(0);
    const cache = readFileSync(join(projectPath, '.godot', 'global_script_class_cache.cfg'), 'utf8');
    expect(cache).toContain('ImportBadge');
    expect(cache).toContain('res://badge.gd');

    writeFileSync(join(projectPath, 'verify.gd'), [
      'extends SceneTree',
      'func _initialize():',
      '    var badge := ImportBadge.new()',
      '    var texture := load("res://badge.svg") as Texture2D',
      '    if badge != null and texture != null and texture.get_size() == Vector2(8, 5):',
      '        print("IMPORTED_BADGE_LOADED")',
      '        quit(0)',
      '    else:',
      '        quit(1)',
    ].join('\n'));
    const loaded = spawnSync(executable, ['--headless', '--path', projectPath, '--script', 'res://verify.gd'],
      { encoding: 'utf8', timeout: 30_000, windowsHide: true });
    expect(loaded.status, loaded.stderr).toBe(0);
    expect(loaded.stdout).toContain('IMPORTED_BADGE_LOADED');
  } finally {
    await client.close();
    await instance.server.close();
    for (const listener of addedListeners) process.removeListener('SIGINT', listener);
    rmSync(projectPath, { recursive: true, force: true });
  }
}, 120_000);
