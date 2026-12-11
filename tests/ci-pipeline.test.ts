import { afterAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import { ANDROID_CMDLINE_TOOLS, androidSdkFor, buildWorkflow, godotRelease, planCiPipeline } from '../src/ci-pipeline.js';

const root = mkdtempSync(join(tmpdir(), 'godot-mcp-ci-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

interface Preset { name: string; platform: string; options?: Record<string, string | number | boolean>; exportPath?: string }

function project(presets: Preset[] | null, files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(root, 'project-'));
  writeFileSync(join(dir, 'project.godot'), 'config_version=5\n');
  if (presets) {
    writeFileSync(join(dir, 'export_presets.cfg'), presets.map((preset, index) => {
      const options = Object.entries(preset.options ?? {}).map(([key, value]) => `${key}=${typeof value === 'string' ? JSON.stringify(value) : value}`);
      return `[preset.${index}]\n\nname=${JSON.stringify(preset.name)}\nplatform=${JSON.stringify(preset.platform)}\n`
        + `export_path=${JSON.stringify(preset.exportPath ?? '')}\n\n[preset.${index}.options]\n\n${options.join('\n')}\n`;
    }).join('\n'));
  }
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(join(dir, file, '..'), { recursive: true });
    writeFileSync(join(dir, file), text);
  }
  return dir;
}

const desktop: Preset[] = [
  { name: 'Linux', platform: 'Linux', options: { 'binary_format/architecture': 'arm64' } },
  { name: 'Windows Desktop', platform: 'Windows Desktop' },
  { name: 'macOS', platform: 'macOS' },
  { name: 'Web', platform: 'Web' },
];
const apk: Preset = { name: 'Android', platform: 'Android', options: { 'gradle_build/use_gradle_build': false, 'gradle_build/export_format': 0 } };
const aab: Preset = { name: 'Play Store', platform: 'Android', options: { 'gradle_build/use_gradle_build': true, 'gradle_build/export_format': 1 } };

function workflow(dir: string, args: { godotVersion?: string; platforms?: unknown } = {}) {
  const text = buildWorkflow(planCiPipeline(dir, args, '4.8'));
  const parsed = parse(text);
  const steps: any[] = parsed.jobs.export.steps;
  const step = (name: string) => steps.find(entry => entry.name === name);
  const index = (match: (entry: any) => boolean) => steps.findIndex(match);
  return { text, parsed, steps, step, index };
}

describe('Godot release tags', () => {
  it('maps versions to godot-builds release tags', () => {
    expect(godotRelease('4.8').tag).toBe('4.8-stable');
    expect(godotRelease('4.4.1-stable').tag).toBe('4.4.1-stable');
    expect(godotRelease('4.4.0').tag).toBe('4.4-stable');
    expect(godotRelease(' 4.9-beta2 ').tag).toBe('4.9-beta2');
    expect(godotRelease('4.10.1').minor).toBe(10);
  });

  it('refuses anything that is not a Godot 4 version', () => {
    for (const version of ['3.6', '5.0', 'latest', '4.8-stable; curl evil', '4.8\nrun: x', '4']) {
      expect(() => godotRelease(version), version).toThrow(/Godot 4 version/);
    }
  });

  it('asks for the SDK packages each release checks for', () => {
    expect(androidSdkFor(godotRelease('4.3'))).toEqual({ buildTools: '34.0.0', platform: 34 });
    expect(androidSdkFor(godotRelease('4.5.1'))).toEqual({ buildTools: '35.0.0', platform: 35 });
    expect(androidSdkFor(godotRelease('4.6'))).toEqual({ buildTools: '35.0.1', platform: 35 });
    expect(androidSdkFor(godotRelease('4.8'))).toEqual({ buildTools: '36.1.0', platform: 36 });
  });
});

describe('planning exports', () => {
  it('needs export_presets.cfg and known preset names', () => {
    expect(() => planCiPipeline(project(null), {}, '4.8')).toThrow(/No export_presets.cfg/);
    expect(() => planCiPipeline(project(desktop), { platforms: ['Linux', 'Switch'] }, '4.8'))
      .toThrow('No export preset named "Switch". Presets in export_presets.cfg: "Linux", "Windows Desktop", "macOS", "Web".');
    expect(() => planCiPipeline(project(desktop), { platforms: 'Linux' }, '4.8')).toThrow(/array of export preset names/);
  });

  it('gives every platform the file name Godot needs', () => {
    const plan = planCiPipeline(project([...desktop, apk, aab, { name: 'Custom', platform: 'Switch', exportPath: 'out/game.nsp' }]), {}, '4.8');
    expect(plan.presets.map(preset => preset.output)).toEqual([
      'build/Linux/game.arm64',
      'build/Windows-Desktop/game.exe',
      'build/macOS/game.zip',
      'build/Web/index.html',
      'build/Android/game.apk',
      'build/Play-Store/game.aab',
      'build/Custom/game.nsp',
    ]);
    expect(plan.presets.find(preset => preset.name === 'Play Store')?.android).toEqual({ gradle: true });
    expect(plan.dotnet).toEqual([]);
  });

  it('exports every preset by default, skipping the ones Linux cannot build', () => {
    const presets = [...desktop, { name: 'iPhone', platform: 'iOS' }];
    const plan = planCiPipeline(project(presets), {}, '4.8');
    expect(plan.presets.map(preset => preset.name)).toEqual(['Linux', 'Windows Desktop', 'macOS', 'Web']);
    expect(plan.skipped).toEqual([{ name: 'iPhone', platform: 'iOS', reason: expect.stringMatching(/macOS with Xcode/) }]);
    expect(() => planCiPipeline(project(presets), { platforms: ['iPhone'] }, '4.8')).toThrow(/Cannot export "iPhone"/);
    expect(() => planCiPipeline(project([{ name: 'iPhone', platform: 'iOS' }]), {}, '4.8')).toThrow(/No export preset this workflow can run/);
  });

  it('refuses Android settings Godot would reject, and unknown platforms without an export path', () => {
    const noGradle = { ...aab, options: { 'gradle_build/use_gradle_build': false, 'gradle_build/export_format': 1 } };
    expect(() => planCiPipeline(project([noGradle]), {}, '4.8')).toThrow(/exports an AAB, which needs gradle_build\/use_gradle_build=true/);
    expect(() => planCiPipeline(project([apk]), { godotVersion: '4.1' }, '4.8')).toThrow(/Godot 4.2 or later/);
    expect(() => planCiPipeline(project([{ name: 'Custom', platform: 'Switch' }]), {}, '4.8')).toThrow(/Set its export_path/);
  });

  it('keeps artifact names distinct and preset names out of expressions', () => {
    const plan = planCiPipeline(project([{ name: 'Linux', platform: 'Linux' }, { name: 'Linux!', platform: 'Linux' }]), {}, '4.8');
    expect(plan.presets.map(preset => preset.slug)).toEqual(['Linux', 'Linux-2']);
    expect(() => planCiPipeline(project([{ name: '${{ secrets.TOKEN }}', platform: 'Linux' }]), {}, '4.8')).toThrow(/cannot hold/);
  });

  it('notices C# projects, Git LFS, an ignored export_presets.cfg and Gradle builds before 4.3', () => {
    const dir = project([aab], {
      'Game.csproj': '<Project Sdk="Godot.NET.Sdk/4.8.0"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>',
      '.gitattributes': '*.png filter=lfs diff=lfs merge=lfs -text\n',
      '.gitignore': '.godot/\nexport_presets.cfg\n',
    });
    const plan = planCiPipeline(dir, {}, '4.8');
    expect(plan.dotnet).toEqual(['10.0.x']);
    expect(plan.lfs).toBe(true);
    expect(plan.notes.join('\n')).toMatch(/\.gitignore excludes export_presets\.cfg/);
    expect(planCiPipeline(dir, { godotVersion: '4.2.2' }, '4.8').notes.join('\n')).toMatch(/commit android\/build/);
  });
});

describe('the generated workflow', () => {
  it('downloads and checks the official build, then exports each preset', () => {
    const { parsed, steps, step, index } = workflow(project(desktop));
    expect(parsed.env.GODOT_VERSION).toBe('4.8-stable');
    expect(parsed.jobs.export['runs-on']).toBe('ubuntu-latest');
    expect(parsed.jobs.export.defaults.run.shell).toBe('bash');
    expect(steps[0]).toEqual({ uses: 'actions/checkout@v7' });
    const install = step('Install Godot').run;
    expect(install).toContain('https://github.com/godotengine/godot-builds/releases/download/$GODOT_VERSION');
    expect(install).toContain('"Godot_v${GODOT_VERSION}_linux.x86_64.zip" "Godot_v${GODOT_VERSION}_export_templates.tpz" SHA512-SUMS.txt');
    expect(install).toContain('sha512sum -c checksums.txt');
    expect(install).toContain('export_templates/$(cat templates/version.txt)');
    expect(step('Import assets').run.trim()).toBe('godot --headless --import');
    expect(step('Export Windows Desktop').env).toEqual({ PRESET: 'Windows Desktop', OUTPUT: 'build/Windows-Desktop/game.exe' });
    expect(step('Export Windows Desktop').run).toContain('godot --headless --export-release "$PRESET" "$OUTPUT"\ntest -s "$OUTPUT"');
    expect(index(entry => entry.name === 'Import assets')).toBeLessThan(index(entry => entry.name === 'Export Linux'));
    expect(steps.filter(entry => entry.uses === 'actions/upload-artifact@v7').map(entry => entry.with))
      .toEqual(['Linux', 'Windows-Desktop', 'macOS', 'Web'].map(name => ({ name, path: `build/${name}/`, 'if-no-files-found': 'error' })));
    expect(steps.some(entry => entry.uses?.startsWith('actions/setup-java') || entry.name === 'Set up the Android SDK')).toBe(false);
    expect(JSON.stringify(parsed)).not.toContain('barichello');
  });

  it('sets up Java, the SDK and signing before Godot first runs, for Android presets', () => {
    const { steps, step, index } = workflow(project([apk]));
    const java = index(entry => entry.uses === 'actions/setup-java@v6');
    expect(steps[java].with).toEqual({ distribution: 'temurin', 'java-version': '17' });
    expect(java).toBeLessThan(index(entry => entry.name === 'Import assets'));
    expect(index(entry => entry.name === 'Prepare Android signing')).toBeLessThan(index(entry => entry.name === 'Import assets'));
    const sdk = step('Set up the Android SDK').run;
    expect(sdk).toContain(`curl -fsSL --retry 3 -o "$archive" ${ANDROID_CMDLINE_TOOLS.url}`);
    expect(sdk).toContain(`echo "${ANDROID_CMDLINE_TOOLS.sha1}  $archive" | sha1sum -c -`);
    expect(sdk).toContain('--install "platform-tools" "build-tools;36.1.0" "platforms;android-36"');
    expect(sdk).toContain('echo "ANDROID_HOME=$sdk" >> "$GITHUB_ENV"');
    const signing = step('Prepare Android signing');
    expect(signing.env).toEqual({ ANDROID_KEYSTORE_BASE64: '${{ secrets.ANDROID_KEYSTORE_BASE64 }}' });
    expect(signing.run).toContain('GODOT_ANDROID_KEYSTORE_DEBUG_PATH=$keystores/debug.keystore');
    expect(signing.run).toContain('GODOT_ANDROID_KEYSTORE_RELEASE_PATH=$keystores/release.keystore');
    const exported = step('Export Android');
    expect(exported.env).toEqual({
      PRESET: 'Android',
      OUTPUT: 'build/Android/game.apk',
      GODOT_ANDROID_KEYSTORE_RELEASE_USER: '${{ secrets.ANDROID_KEYSTORE_ALIAS }}',
      GODOT_ANDROID_KEYSTORE_RELEASE_PASSWORD: '${{ secrets.ANDROID_KEYSTORE_PASSWORD }}',
    });
    expect(exported.run).toContain('if [ -n "${GODOT_ANDROID_KEYSTORE_RELEASE_PATH:-}" ]; then mode=release; fi');
    expect(exported.run).toContain('godot --headless "--export-$mode" "$PRESET" "$OUTPUT"');
    expect(exported.run).not.toContain('install-android-build-template');
  });

  it('installs the Android build template for Gradle presets where Godot can', () => {
    expect(workflow(project([aab])).step('Export Play Store').run)
      .toContain('if [ ! -d android/build ]; then extra=(--install-android-build-template); fi\ngodot --headless "${extra[@]}" "--export-$mode"');
    const old = workflow(project([aab]), { godotVersion: '4.2.2' });
    expect(old.parsed.env.GODOT_VERSION).toBe('4.2.2-stable');
    expect(old.step('Export Play Store').run).toContain('::error::Commit android/build');
    expect(old.step('Set up the Android SDK').run).toContain('"build-tools;34.0.0" "platforms;android-34"');
  });

  it('uses the .NET build and SDK for C# projects', () => {
    const csproj = '<Project Sdk="Godot.NET.Sdk/4.8.0"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>';
    const { steps, step, index } = workflow(project(desktop, { 'Game.csproj': csproj }));
    const install = step('Install Godot').run;
    expect(install).toContain('editor="$dist/Godot_v${GODOT_VERSION}_mono_linux_x86_64/Godot_v${GODOT_VERSION}_mono_linux.x86_64"');
    expect(install).toContain('"Godot_v${GODOT_VERSION}_mono_linux_x86_64.zip" "Godot_v${GODOT_VERSION}_mono_export_templates.tpz"');
    const dotnet = index(entry => entry.uses === 'actions/setup-dotnet@v6');
    expect(steps[dotnet].with).toEqual({ 'dotnet-version': '10.0.x\n' });
    expect(dotnet).toBeLessThan(index(entry => entry.name === 'Import assets'));
    expect(steps.find(entry => entry.name === 'Cache Godot').with.key).toBe('godot-${{ env.GODOT_VERSION }}-mono-${{ runner.os }}');
  });

  it('checks out LFS files when the project uses Git LFS', () => {
    expect(workflow(project(desktop, { '.gitattributes': '*.wav filter=lfs diff=lfs merge=lfs -text\n' })).steps[0])
      .toEqual({ uses: 'actions/checkout@v7', with: { lfs: true } });
  });

  // Every run script must at least parse as bash.
  const bash = spawnSync('bash', ['--version']).status === 0;
  it.skipIf(!bash)('writes run scripts bash can parse', () => {
    const csproj = '<Project><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>';
    for (const [dir, version] of [[project([...desktop, apk, aab]), '4.8'], [project([apk, aab], { 'Game.csproj': csproj }), '4.2.2']] as const) {
      for (const step of workflow(dir, { godotVersion: version }).steps.filter(entry => entry.run)) {
        const check = spawnSync('bash', ['-n'], { input: step.run, encoding: 'utf8' });
        expect(check.status, `${step.name}: ${check.stderr}`).toBe(0);
      }
    }
  }, 60_000);
});
