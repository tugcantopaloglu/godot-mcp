import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { spawnSync } from 'child_process';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/client';

describe('Godot project configuration over MCP', () => {
  const directory = mkdtempSync(join(tmpdir(), 'godot-mcp-config-'));
  const client = new Client({ name: 'project-config-tests', version: '1.0.0' });
  let instance: any;
  let addedListeners: NodeJS.SignalsListener[];

  beforeAll(async () => {
    vi.stubEnv('GODOT_MCP_ALLOWED_DIRS', directory);
    const { GodotServer } = await import('../src/index.js');
    const listeners = process.listeners('SIGINT');
    instance = new GodotServer();
    addedListeners = process.listeners('SIGINT').filter(listener => !listeners.includes(listener));
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([instance.server.connect(serverTransport), client.connect(clientTransport)]);
  });

  afterAll(async () => {
    await client.close();
    await instance.server.close();
    for (const listener of addedListeners) process.removeListener('SIGINT', listener);
    vi.unstubAllEnvs();
    rmSync(directory, { recursive: true, force: true });
  });

  function project(config = 'config_version=5\n') {
    const projectPath = mkdtempSync(join(directory, 'project-'));
    writeFileSync(join(projectPath, 'project.godot'), config);
    return projectPath;
  }

  async function call(name: string, projectPath: string, args: Record<string, unknown>) {
    const result: any = await client.callTool({ name, arguments: { projectPath, ...args } });
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    return result.content[0].text as string;
  }

  it.each([
    [undefined, '4.8'],
    ['4.4.1-stable', '4.4.1'],
    ['4.5', '4.5'],
  ])('generates matching export assets for version %s', async (godotVersion, version) => {
    const projectPath = project();
    writeFileSync(join(projectPath, 'export_presets.cfg'), '[preset.0]\n\nname="Desktop Linux"\nplatform="Linux"\n\n[preset.1]\n\nname="Phone"\nplatform="Android"\n');
    const request = { action: 'create', godotVersion };
    const created = JSON.parse(await call('manage_ci_pipeline', projectPath, { ...request, platforms: ['Desktop Linux'] }));
    expect(created).toEqual({
      workflow: '.github/workflows/godot-export.yml',
      godot: `${version}-stable`,
      exports: [{ preset: 'Desktop Linux', platform: 'Linux', output: 'build/Desktop-Linux/game.x86_64' }],
    });
    const workflow = await call('manage_ci_pipeline', projectPath, { action: 'read' });
    expect(workflow).toContain(`GODOT_VERSION: ${version}-stable\n`);
    expect(workflow).toContain('godot-builds/releases/download/$GODOT_VERSION');
    expect(workflow).toContain('PRESET: "Desktop Linux"');
    expect(workflow).not.toContain('barichello');
    expect(workflow).not.toContain('setup-java');

    await call('manage_docker_export', projectPath, { ...request, exportPreset: 'Desktop Linux' });
    const dockerfile = await call('manage_docker_export', projectPath, { action: 'read' });
    expect(dockerfile).toContain(`ARG GODOT_VERSION=${version}-stable\n`);
    expect(dockerfile).toContain('godot-builds/releases/download/${GODOT_VERSION}/Godot_v${GODOT_VERSION}_linux.x86_64.zip');
    expect(dockerfile).toContain('godot-builds/releases/download/${GODOT_VERSION}/Godot_v${GODOT_VERSION}_export_templates.tpz');
    expect(dockerfile).toContain('export_templates/$(cat templates/version.txt)');
    expect(dockerfile).toContain('"--export-release", "Desktop Linux", "build/game"');
  });

  it('reports Android signing secrets and refuses presets it cannot export', async () => {
    const projectPath = project();
    writeFileSync(join(projectPath, 'export_presets.cfg'), '[preset.0]\n\nname="Phone"\nplatform="Android"\n\n[preset.1]\n\nname="iPhone"\nplatform="iOS"\n');
    const created = JSON.parse(await call('manage_ci_pipeline', projectPath, { action: 'create' }));
    expect(created.exports).toEqual([{ preset: 'Phone', platform: 'Android', output: 'build/Phone/game.apk' }]);
    expect(created.skipped).toEqual([expect.objectContaining({ name: 'iPhone', platform: 'iOS' })]);
    expect(created.secrets).toEqual(['ANDROID_KEYSTORE_BASE64', 'ANDROID_KEYSTORE_ALIAS', 'ANDROID_KEYSTORE_PASSWORD']);
    const workflow = await call('manage_ci_pipeline', projectPath, { action: 'read' });
    expect(workflow).toContain('"build-tools;36.1.0" "platforms;android-36"');

    for (const [args, message] of [
      [{ platforms: ['iPhone'] }, /needs? macOS with Xcode/],
      [{ platforms: ['Console'] }, /No export preset named "Console"/],
      [{ godotVersion: 'latest' }, /Godot 4 version/],
    ] as const) {
      const result: any = await client.callTool({ name: 'manage_ci_pipeline', arguments: { projectPath, action: 'create', ...args } });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(message);
    }
    const bare = project();
    const missing: any = await client.callTool({ name: 'manage_ci_pipeline', arguments: { projectPath: bare, action: 'create' } });
    expect(missing.content[0].text).toMatch(/No export_presets.cfg/);
    expect(existsSync(join(bare, '.github'))).toBe(false);
  });

  it('merges keys into input actions that Godot 4.8 saved with one Object property per line', async () => {
    // Godot 4.8 writes a newline between Object properties and a space after each colon.
    const jump = 'jump={\n"deadzone": 0.2,\n"events": [Object(InputEventKey,\n"resource_local_to_scene": false,\n' +
      '"resource_name": "",\n"device": 16,\n"physical_keycode": 32,\n"script": null\n), Object(InputEventJoypadButton,\n' +
      '"device": 0,\n"button_index": 0,\n"script": null\n)]\n}\n';
    const config = 'config_version=5\n\n[input]\n\n' + jump + '\n[rendering]\n\nx=1\n';
    const projectPath = project(config);
    const file = () => readFileSync(join(projectPath, 'project.godot'), 'utf8');
    await call('manage_input_map', projectPath, { action: 'add', actionName: 'jump', key: 'SPACE' });
    expect(file()).toBe(config);
    await call('manage_input_map', projectPath, { action: 'add', actionName: 'jump', key: 'E' });
    expect(file()).toBe(config.replace('"script": null\n)]', '"script": null\n), Object(InputEventKey,"device":-1,"physical_keycode":69)]'));
    const listed = JSON.parse(await call('manage_input_map', projectPath, { action: 'list' }));
    expect(Object.keys(listed)).toEqual(['jump']);
    expect(listed.jump).toContain('Object(InputEventJoypadButton,\n"device": 0');
    await call('manage_input_map', projectPath, { action: 'remove', actionName: 'jump' });
    expect(file()).toBe('config_version=5\n\n[input]\n\n\n[rendering]\n\nx=1\n');
  });

  it('reads complete Variant values and changes only the requested value', async () => {
    const initial = '{\r\n"events": [\r\nObject(InputEventKey,"resource_name":"[ui]; =")\r\n],\r\n"other": 3\r\n}';
    const updated = '{\r\n"format": "$& $1 $$",\r\n"events": []\r\n}';
    const before = '; [ui] is mentioned in a comment\r\nconfig_version=5\r\n\r\n[other]\r\nbind=12\r\n\r\n[ui] ; section comment\r\n  bind  = ';
    const after = '  ; retain inline comment\r\nconstructor=9\r\n\r\n[next]\r\nbind=13\r\n';
    const projectPath = project(before + initial + after);
    const read = async () => JSON.parse(await call('read_project_settings', projectPath, {}));
    expect(await read()).toEqual({ other: { bind: '12' }, ui: { bind: initial, constructor: '9' }, next: { bind: '13' } });
    await call('modify_project_settings', projectPath, { section: 'ui', key: 'bind', value: updated });
    expect(readFileSync(join(projectPath, 'project.godot'), 'utf8')).toBe(before + updated + after);
    expect((await read()).ui.bind).toBe(updated);
  });

  it('inserts missing settings and sections with the existing line endings', async () => {
    const prefix = '[ui] ; keep header\r\nkey=1\r\n';
    const suffix = '[next]\r\nkey=2';
    const projectPath = project(prefix + suffix);
    const modify = (section: string, key: string, value: string) =>
      call('modify_project_settings', projectPath, { section, key, value });
    await modify('ui', 'display name', '"$1"');
    await modify('new', 'flags', '[1, 2]');
    expect(readFileSync(join(projectPath, 'project.godot'), 'utf8')).toBe(
      prefix + '"display name"="$1"\r\n' + suffix + '\r\n\r\n[new]\r\n\r\nflags=[1, 2]\r\n',
    );
    expect(JSON.parse(await call('read_project_settings', projectPath, {}))).toEqual({
      ui: { key: '1', 'display name': '"$1"' }, next: { key: '2' }, new: { flags: '[1, 2]' },
    });
  });

  it('lists, merges and removes complete input actions within [input]', async () => {
    const keyA = 'Object(InputEventKey,"resource_name":"key A","physical_keycode":65)';
    const mouse = 'Object(InputEventMouseButton,"button_index":1)';
    const prefix = 'config_version=5\n\n[application]\n\njump.fast={"deadzone": 1, "events": []}\n\n';
    const neighbor = 'jumpXfast={"deadzone": 0.6, "events": []}';
    const suffix = '[rendering]\n\njump.fast="keep rendering value"\n';
    const projectPath = project(prefix + '[input]\n\njump.fast={\n"deadzone": 0.25,\n"events": ['
      + keyA + ',\n' + mouse + '\n]\n}\n\n' + neighbor + '\n\n' + suffix);
    const config = () => readFileSync(join(projectPath, 'project.godot'), 'utf8');
    const input = (args: Record<string, unknown>) => call('manage_input_map', projectPath, args);

    const initial = JSON.parse(await input({ action: 'list' }));
    expect(Object.keys(initial).sort()).toEqual(['jump.fast', 'jumpXfast']);
    expect(initial['jump.fast']).toContain(keyA);
    expect(initial['jump.fast']).toContain(mouse);

    await input({ action: 'add', actionName: 'jump.fast', key: 'B' });
    const merged = config();
    expect(merged).toContain(prefix);
    expect(merged).toContain(neighbor);
    expect(merged).toContain(suffix);
    const updated = JSON.parse(await input({ action: 'list' }))['jump.fast'];
    expect(updated).toContain(keyA);
    expect(updated).toContain(mouse);
    expect(updated).toMatch(/"deadzone"\s*:\s*0\.25\b/);
    expect(updated).toMatch(/"physical_keycode"\s*:\s*66\b/);
    await input({ action: 'add', actionName: 'jump.fast', key: 'B' });
    expect(config()).toBe(merged);

    await input({ action: 'remove', actionName: 'jump.fast' });
    expect(config()).toContain(prefix);
    expect(config()).toContain(neighbor);
    expect(config()).toContain(suffix);
    expect(config()).not.toContain(keyA);
    expect(config()).not.toContain(mouse);
    expect(Object.keys(JSON.parse(await input({ action: 'list' })))).toEqual(['jumpXfast']);
  });

  it('creates a usable unbound action when the input section is absent', async () => {
    const projectPath = project();
    await call('manage_input_map', projectPath, { action: 'add', actionName: 'interact' });
    const actions = JSON.parse(await call('manage_input_map', projectPath, { action: 'list' }));
    expect(actions.interact).toMatch(/"events"\s*:\s*\[\s*\]/);
    expect(actions.interact).toMatch(/"deadzone"\s*:\s*0\.5\b/);
  });

  it('removes an editor-written multiline action before any merge', async () => {
    const projectPath = project('config_version=5\n[input]\n'
      + 'run={\n"deadzone": 0.2,\n"events": [Object(InputEventKey,"physical_keycode":82)\n]\n}\n'
      + 'walk={"deadzone": 0.7, "events": []}\n[physics]\nrun=4\n');
    await call('manage_input_map', projectPath, { action: 'remove', actionName: 'run' });
    const content = readFileSync(join(projectPath, 'project.godot'), 'utf8');
    expect(content.split(/\r?\n/).filter(line => line.trim())).toEqual([
      'config_version=5', '[input]', 'walk={"deadzone": 0.7, "events": []}', '[physics]', 'run=4',
    ]);
  });

  it('starts new export presets at zero and increments sequentially', async () => {
    const projectPath = project();
    const presets = (args: Record<string, unknown>) => call('manage_export_presets', projectPath, args);
    expect(JSON.parse(await presets({ action: 'list' }))).toEqual({ presets: [] });
    await presets({ action: 'add', name: 'Debug', platform: 'Web', runnable: true });
    await presets({ action: 'add', name: 'Release', platform: 'Linux' });
    const file = readFileSync(join(projectPath, 'export_presets.cfg'), 'utf8');
    expect(file.match(/^\[preset\.\d+\]$/gm)).toEqual(['[preset.0]', '[preset.1]']);
    expect(JSON.parse(await presets({ action: 'list' })).presets).toEqual([
      { name: 'Debug', platform: 'Web' }, { name: 'Release', platform: 'Linux' },
    ]);
  });

  it.skipIf(!process.env.GODOT_SMOKE_PATH)('loads public tool edits in Godot and exports the remaining preset', async () => {
    const projectPath = project();
    const input = (args: Record<string, unknown>) => call('manage_input_map', projectPath, args);
    const presets = (args: Record<string, unknown>) => call('manage_export_presets', projectPath, args);
    await input({ action: 'add', actionName: 'open door', key: 'Enter', deadzone: 0.25 });
    await input({ action: 'add', actionName: 'open door', key: 'B' });
    await input({ action: 'add', actionName: 'unbound' });
    await presets({ action: 'add', name: 'Discard', platform: 'Linux' });
    await presets({ action: 'add', name: 'Remaining', platform: 'Web' });
    await presets({ action: 'remove', name: 'Discard' });
    writeFileSync(join(projectPath, 'check.gd'), [
      'extends SceneTree',
      'func _initialize():',
      '    var events = InputMap.action_get_events("open door")',
      '    if events.size() != 2 or events[0].physical_keycode != KEY_ENTER or events[1].physical_keycode != KEY_B:',
      '        quit(1)',
      '        return',
      '    if InputMap.action_get_deadzone("open door") != 0.25 or not InputMap.has_action("unbound"):',
      '        quit(2)',
      '        return',
      '    print("INPUTS VERIFIED")',
      '    quit()',
    ].join('\n'));
    const run = (...args: string[]) => {
      const result = spawnSync(process.env.GODOT_SMOKE_PATH!, [
        '--headless', '--path', projectPath, '--log-file', join(directory, 'check.log'), ...args,
      ], { encoding: 'utf8', timeout: 60000, windowsHide: true });
      expect(result.status, result.stderr || result.error?.message).toBe(0);
      expect(result.stderr).not.toMatch(/^(?:SCRIPT )?ERROR:/m);
      return result.stdout;
    };
    expect(run('--script', 'res://check.gd')).toContain('INPUTS VERIFIED');
    const pack = join(directory, 'remaining.pck');
    run('--export-pack', 'Remaining', pack);
    expect(readFileSync(pack).subarray(0, 4).toString()).toBe('GDPC');
  }, 120000);

  it('keeps legacy presets and their options paired when adding and removing', async () => {
    const projectPath = project();
    const path = join(projectPath, 'export_presets.cfg');
    const credentialsPath = join(projectPath, '.godot', 'export_credentials.cfg');
    mkdirSync(join(projectPath, '.godot'));
    writeFileSync(credentialsPath, '[preset.0]\nscript_encryption_key="fixture-first"\n\n'
      + '[preset.1700000000000.options]\nkeystore/release_password="fixture-removed"\n\n'
      + '[preset.1700000000001.options]\nkeystore/release_password="fixture-last"\n');
    const firstOptions = 'application/product_name="First product"\nplatform="Option A"';
    const lastOptions = 'application/product_name="Last product"\nplatform="Option C"';
    const unrelated = '[metadata]\nname="unrelated"\nplatform="untouched"\n';
    writeFileSync(path, '; project presets\n\n[preset.0]\nname="First"\nplatform="Linux"\n\n'
      + '[preset.0.options]\n' + firstOptions + '\n\n'
      + '[preset.1700000000000]\nname="Middle"\nplatform="Web"\n\n'
      + '[preset.1700000000000.options]\napplication/product_name="Removed option"\n\n'
      + '[preset.1700000000001]\nname="Last"\nplatform="Windows Desktop"\n\n'
      + '[preset.1700000000001.options]\n' + lastOptions + '\n\n' + unrelated);
    const presets = (args: Record<string, unknown>) => call('manage_export_presets', projectPath, args);
    const first = { name: 'First', platform: 'Linux' };
    const middle = { name: 'Middle', platform: 'Web' };
    const last = { name: 'Last', platform: 'Windows Desktop' };
    const added = { name: 'Added', platform: 'Android' };
    expect(JSON.parse(await presets({ action: 'list' })).presets).toEqual([first, middle, last]);
    expect(await presets({ action: 'add', ...added })).not.toContain('fixture-');
    expect(readFileSync(path, 'utf8').match(/^\[preset\.\d+\]$/gm)).toEqual([
      '[preset.0]', '[preset.1]', '[preset.2]', '[preset.3]',
    ]);
    expect(readFileSync(credentialsPath, 'utf8')).toContain('[preset.2.options]\nkeystore/release_password="fixture-last"');
    expect(await presets({ action: 'remove', name: middle.name })).not.toContain('fixture-');
    const file = readFileSync(path, 'utf8');
    expect(file.match(/^\[preset\.\d+\]$/gm)).toEqual(['[preset.0]', '[preset.1]', '[preset.2]']);
    expect(file).toContain('[preset.0.options]\n' + firstOptions);
    expect(file).toContain('[preset.1.options]\n' + lastOptions);
    expect(file).toContain(unrelated);
    expect(file).toContain('; project presets');
    expect(file).not.toContain('Removed option');
    const credentials = readFileSync(credentialsPath, 'utf8');
    expect(credentials).toContain('[preset.0]\nscript_encryption_key="fixture-first"');
    expect(credentials).toContain('[preset.1.options]\nkeystore/release_password="fixture-last"');
    expect(credentials).not.toContain('fixture-removed');
    expect(file).not.toContain('fixture-');
    const listed = await presets({ action: 'list' });
    expect(listed).not.toContain('fixture-');
    expect(JSON.parse(listed).presets).toEqual([first, last, added]);
  });
});
