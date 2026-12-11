import { existsSync, readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { targetDotnetMajors } from './dotnet-build.js';
import { configSections, exportPresets } from './project-config.js';
import { dotnetTargetFrameworkFor } from './utils.js';

/**
 * The GitHub Actions workflow manage_ci_pipeline writes. It downloads the official Godot
 * build and export templates from godotengine/godot-builds, checks them against the
 * release's SHA512-SUMS.txt, and exports each preset to build/<preset>/ with the file
 * name its platform needs. Android presets also get a JDK, the SDK packages that Godot
 * release checks for, and signing: a release keystore from repository secrets when they
 * are set, otherwise a debug export signed with a throwaway key.
 */

export const WORKFLOW_PATH = '.github/workflows/godot-export.yml';

// The Android command-line tools that runners without an Android SDK download, with the
// SHA-1 Google lists for the archive in https://dl.google.com/android/repository/repository2-3.xml.
export const ANDROID_CMDLINE_TOOLS = {
  url: 'https://dl.google.com/android/repository/commandlinetools-linux-17093898_latest.zip',
  sha1: '004febf4fc1c08a429c3a8bb9811ce5b48c69652',
};

export const ANDROID_SECRETS = ['ANDROID_KEYSTORE_BASE64', 'ANDROID_KEYSTORE_ALIAS', 'ANDROID_KEYSTORE_PASSWORD'];

const ACTIONS = {
  checkout: 'actions/checkout@v7',
  cache: 'actions/cache@v6',
  setupJava: 'actions/setup-java@v6',
  setupDotnet: 'actions/setup-dotnet@v6',
  uploadArtifact: 'actions/upload-artifact@v7',
};

export interface GodotRelease {
  /** The release tag in godotengine/godot-builds, such as 4.8-stable or 4.9-beta2. */
  tag: string;
  minor: number;
}

const VERSION = /^4\.(\d+)(?:\.(\d+))?(?:-(stable|(?:dev|alpha|beta|rc)\d+))?$/;

export function godotRelease(version: string): GodotRelease {
  const match = VERSION.exec(version.trim());
  if (!match) throw new Error(`godotVersion must be a Godot 4 version such as 4.8, 4.4.1 or 4.9-beta2: ${version}`);
  const minor = Number(match[1]);
  // Godot tags drop a zero patch: 4.4.0 is published as 4.4-stable.
  const patch = match[2] && match[2] !== '0' ? `.${match[2]}` : '';
  return { tag: `4.${minor}${patch}-${match[3] ?? 'stable'}`, minor };
}

/** The SDK packages a Godot release's Android exporter checks for, from its config.gradle. */
export function androidSdkFor(release: GodotRelease): { buildTools: string; platform: number } {
  if (release.minor >= 7) return { buildTools: '36.1.0', platform: 36 };
  if (release.minor === 6) return { buildTools: '35.0.1', platform: 35 };
  if (release.minor === 5) return { buildTools: '35.0.0', platform: 35 };
  return { buildTools: '34.0.0', platform: 34 };
}

export interface PresetPlan {
  name: string;
  platform: string;
  /** Folder under build/ and the artifact name. */
  slug: string;
  /** Export path, relative to the project. */
  output: string;
  android?: { gradle: boolean };
}

export interface CiPlan {
  release: GodotRelease;
  presets: PresetPlan[];
  /** .NET SDK channels to install for a C# project, such as ["10.0.x"]; empty for GDScript. */
  dotnet: string[];
  lfs: boolean;
  /** Whether the project already has an Android build template (android/build). */
  androidBuildTemplate: boolean;
  skipped: { name: string; platform: string; reason: string }[];
  notes: string[];
}

const APPLE_ONLY = new Set(['iOS', 'visionOS']);

function option(options: Map<string, { value: string }> | undefined, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = options?.get(key)?.value;
    if (value !== undefined) return value.replace(/^"(.*)"$/, '$1');
  }
  return undefined;
}

/** The file Godot should write for a preset's platform, relative to its build folder. */
function outputFile(platform: string, options: Map<string, { value: string }> | undefined, exportPath: string): string {
  switch (platform) {
    case 'Windows Desktop':
      return 'game.exe';
    case 'Linux':
    case 'Linux/X11':
    case 'Linux/BSD':
      return `game.${option(options, 'binary_format/architecture') || 'x86_64'}`;
    case 'macOS':
      return 'game.zip';
    case 'Web':
      return 'index.html';
    case 'Android': {
      const format = option(options, 'gradle_build/export_format', 'custom_template/export_format', 'custom_build/export_format');
      return format === '1' ? 'game.aab' : format === '2' ? 'game.aar' : 'game.apk';
    }
    default: {
      const name = exportPath.split('/').pop();
      if (!name) throw new Error(`Preset platform "${platform}" is not one manage_ci_pipeline knows. Set its export_path in export_presets.cfg so the workflow knows what file to write.`);
      return name;
    }
  }
}

function slugFor(name: string, used: Set<string>): string {
  const base = name.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '') || 'preset';
  let slug = base;
  for (let n = 2; used.has(slug.toLowerCase()); n++) slug = `${base}-${n}`;
  used.add(slug.toLowerCase());
  return slug;
}

function dotnetChannels(projectPath: string, release: GodotRelease): string[] {
  const projects = readdirSync(projectPath).filter(file => /\.csproj$/i.test(file)).sort();
  if (!projects.length) return [];
  const majors = new Set<number>();
  for (const file of projects) for (const major of targetDotnetMajors(readFileSync(join(projectPath, file), 'utf8'))) majors.add(major);
  if (!majors.size) majors.add(Number(/^net(\d+)/.exec(dotnetTargetFrameworkFor(`4.${release.minor}`))![1]));
  return [...majors].sort((a, b) => a - b).map(major => `${major}.0.x`);
}

function ignoresExportPresets(projectPath: string): boolean {
  const gitignore = join(projectPath, '.gitignore');
  if (!existsSync(gitignore)) return false;
  return readFileSync(gitignore, 'utf8').split(/\r?\n/).map(line => line.trim())
    .some(line => ['export_presets.cfg', '/export_presets.cfg', '*.cfg'].includes(line));
}

export function planCiPipeline(projectPath: string, args: { godotVersion?: string; platforms?: unknown }, defaultVersion: string): CiPlan {
  const release = godotRelease(args.godotVersion || defaultVersion);
  const presetsFile = join(projectPath, 'export_presets.cfg');
  if (!existsSync(presetsFile)) {
    throw new Error('No export_presets.cfg in the project. Add export presets with manage_export_presets first; the workflow exports those presets.');
  }
  const sections = configSections(readFileSync(presetsFile, 'utf8'));
  const presets = exportPresets(sections);
  if (args.platforms !== undefined && (!Array.isArray(args.platforms) || args.platforms.some(name => typeof name !== 'string'))) {
    throw new Error('platforms must be an array of export preset names.');
  }
  const requested = args.platforms as string[] | undefined;
  const missing = (requested ?? []).filter(name => !presets.some(preset => preset.name === name));
  if (missing.length) {
    throw new Error(`No export preset named ${missing.map(name => JSON.stringify(name)).join(', ')}. Presets in export_presets.cfg: ${presets.map(preset => JSON.stringify(preset.name)).join(', ') || 'none'}.`);
  }

  const plan: CiPlan = {
    release, presets: [], dotnet: dotnetChannels(projectPath, release),
    lfs: existsSync(join(projectPath, '.gitattributes')) && /filter=lfs/.test(readFileSync(join(projectPath, '.gitattributes'), 'utf8')),
    androidBuildTemplate: existsSync(join(projectPath, 'android', 'build')),
    skipped: [], notes: [],
  };
  const used = new Set<string>();
  for (const preset of presets.filter(entry => !requested || requested.includes(entry.name))) {
    if (/\$\{\{|[\r\n]/.test(preset.name)) throw new Error(`Preset name ${JSON.stringify(preset.name)} contains characters a workflow cannot hold.`);
    if (APPLE_ONLY.has(preset.platform)) {
      const reason = `${preset.platform} exports need macOS with Xcode, and this workflow runs on Linux.`;
      if (requested) throw new Error(`Cannot export "${preset.name}": ${reason}`);
      plan.skipped.push({ name: preset.name, platform: preset.platform, reason });
      continue;
    }
    const section = sections.find(entry => entry.name === `preset.${preset.id}`);
    const options = sections.find(entry => entry.name === `preset.${preset.id}.options`)?.settings;
    const exportPath = option(section?.settings, 'export_path') ?? '';
    const slug = slugFor(preset.name, used);
    const entry: PresetPlan = { name: preset.name, platform: preset.platform, slug, output: `build/${slug}/${outputFile(preset.platform, options, exportPath)}` };
    if (preset.platform === 'Android') {
      if (release.minor < 2) throw new Error('Android exports in CI need Godot 4.2 or later.');
      const gradle = option(options, 'gradle_build/use_gradle_build', 'custom_template/use_custom_build', 'custom_build/use_custom_build') === 'true';
      if (!gradle && !entry.output.endsWith('.apk')) {
        throw new Error(`Preset "${preset.name}" exports an ${entry.output.endsWith('.aab') ? 'AAB' : 'AAR'}, which needs gradle_build/use_gradle_build=true.`);
      }
      if (gradle && release.minor < 3 && !plan.androidBuildTemplate) {
        plan.notes.push(`"${preset.name}" uses a Gradle build. Godot before 4.3 cannot install the Android build template from the command line, so commit android/build (Project > Install Android Build Template).`);
      }
      entry.android = { gradle };
    }
    plan.presets.push(entry);
  }
  if (!plan.presets.length) throw new Error('No export preset this workflow can run on Linux. Add a Windows, Linux, macOS, Web or Android preset.');
  if (ignoresExportPresets(projectPath)) plan.notes.push('.gitignore excludes export_presets.cfg. Commit it, or the workflow has no presets to export.');
  if (plan.presets.some(preset => preset.android)) {
    plan.notes.push(`Android exports are release builds when the repository secrets ${ANDROID_SECRETS.join(', ')} are set (the keystore as base64), and debug builds signed with a throwaway key when they are not.`);
  }
  return plan;
}

const quote = (value: string) => JSON.stringify(value);

function indent(text: string, spaces: number): string {
  const pad = ' '.repeat(spaces);
  return text.split('\n').map(line => (line ? pad + line : line)).join('\n');
}

function runStep(name: string, script: string, env: Record<string, string> = {}): string {
  const envLines = Object.entries(env).map(([key, value]) => `    ${key}: ${value}`);
  return [`- name: ${name}`, ...(envLines.length ? ['  env:', ...envLines] : []), '  run: |', indent(script.trim(), 4)].join('\n');
}

export function buildWorkflow(plan: CiPlan): string {
  const mono = plan.dotnet.length > 0;
  const editorZip = mono ? 'Godot_v${GODOT_VERSION}_mono_linux_x86_64.zip' : 'Godot_v${GODOT_VERSION}_linux.x86_64.zip';
  const editorExe = mono
    ? '$dist/Godot_v${GODOT_VERSION}_mono_linux_x86_64/Godot_v${GODOT_VERSION}_mono_linux.x86_64'
    : '$dist/Godot_v${GODOT_VERSION}_linux.x86_64';
  const templates = mono ? 'Godot_v${GODOT_VERSION}_mono_export_templates.tpz' : 'Godot_v${GODOT_VERSION}_export_templates.tpz';
  const android = plan.presets.some(preset => preset.android);
  const steps: string[] = [];

  steps.push([`- uses: ${ACTIONS.checkout}`, ...(plan.lfs ? ['  with:', '    lfs: true'] : [])].join('\n'));
  steps.push([
    '- name: Cache Godot',
    `  uses: ${ACTIONS.cache}`,
    '  with:',
    '    path: |',
    '      ~/.local/share/godot-dist',
    '      ~/.local/share/godot/export_templates',
    `    key: godot-\${{ env.GODOT_VERSION }}${mono ? '-mono' : ''}-\${{ runner.os }}`,
  ].join('\n'));
  steps.push(runStep('Install Godot', `
dist="$HOME/.local/share/godot-dist"
editor="${editorExe}"
if [ ! -x "$editor" ]; then
  base="https://github.com/godotengine/godot-builds/releases/download/$GODOT_VERSION"
  cd "$RUNNER_TEMP"
  for file in "${editorZip}" "${templates}" SHA512-SUMS.txt; do
    curl -fsSL --retry 3 -o "$file" "$base/$file"
  done
  awk -v a="${editorZip}" -v b="${templates}" '$2 == a || $2 == b' SHA512-SUMS.txt > checksums.txt
  test "$(wc -l < checksums.txt)" -eq 2
  sha512sum -c checksums.txt
  mkdir -p "$dist"
  unzip -q "${editorZip}" -d "$dist"
  unzip -q "${templates}"
  installed="$HOME/.local/share/godot/export_templates/$(cat templates/version.txt)"
  mkdir -p "$installed"
  mv templates/* "$installed/"
  rm -rf templates "${editorZip}" "${templates}" SHA512-SUMS.txt checksums.txt
fi
mkdir -p "$HOME/.local/bin"
ln -sf "$editor" "$HOME/.local/bin/godot"
echo "$HOME/.local/bin" >> "$GITHUB_PATH"`));

  if (mono) {
    steps.push([`- uses: ${ACTIONS.setupDotnet}`, '  with:', '    dotnet-version: |', ...plan.dotnet.map(channel => `      ${channel}`)].join('\n'));
  }

  if (android) {
    const sdk = androidSdkFor(plan.release);
    steps.push([`- uses: ${ACTIONS.setupJava}`, '  with:', '    distribution: temurin', "    java-version: '17'"].join('\n'));
    // The SDK must be in place before Godot first runs: Godot stores ANDROID_HOME and
    // JAVA_HOME in its editor settings when it creates them.
    steps.push(runStep('Set up the Android SDK', `
sdk="\${ANDROID_HOME:-\${ANDROID_SDK_ROOT:-$HOME/.android-sdk}}"
sdkmanager="$sdk/cmdline-tools/latest/bin/sdkmanager"
if [ ! -x "$sdkmanager" ]; then
  archive="$RUNNER_TEMP/commandlinetools.zip"
  curl -fsSL --retry 3 -o "$archive" ${ANDROID_CMDLINE_TOOLS.url}
  echo "${ANDROID_CMDLINE_TOOLS.sha1}  $archive" | sha1sum -c -
  rm -rf "$RUNNER_TEMP/cmdline-tools" "$sdk/cmdline-tools/latest"
  unzip -q "$archive" -d "$RUNNER_TEMP"
  mkdir -p "$sdk/cmdline-tools"
  mv "$RUNNER_TEMP/cmdline-tools" "$sdk/cmdline-tools/latest"
fi
(yes || true) | "$sdkmanager" --sdk_root="$sdk" --licenses > /dev/null
"$sdkmanager" --sdk_root="$sdk" --install "platform-tools" "build-tools;${sdk.buildTools}" "platforms;android-${sdk.platform}" > /dev/null
echo "ANDROID_HOME=$sdk" >> "$GITHUB_ENV"`));
    steps.push(runStep('Prepare Android signing', `
keystores="$RUNNER_TEMP/android-keystores"
rm -rf "$keystores"
mkdir -p "$keystores"
keytool -genkeypair -noprompt -keystore "$keystores/debug.keystore" -storepass android -keypass android \\
  -alias androiddebugkey -keyalg RSA -keysize 2048 -validity 10000 -dname "CN=Android Debug,O=Android,C=US"
{
  echo "GODOT_ANDROID_KEYSTORE_DEBUG_PATH=$keystores/debug.keystore"
  echo "GODOT_ANDROID_KEYSTORE_DEBUG_USER=androiddebugkey"
  echo "GODOT_ANDROID_KEYSTORE_DEBUG_PASSWORD=android"
} >> "$GITHUB_ENV"
if [ -n "$ANDROID_KEYSTORE_BASE64" ]; then
  printf '%s' "$ANDROID_KEYSTORE_BASE64" | base64 --decode > "$keystores/release.keystore"
  echo "GODOT_ANDROID_KEYSTORE_RELEASE_PATH=$keystores/release.keystore" >> "$GITHUB_ENV"
else
  echo "::warning title=Android signing::ANDROID_KEYSTORE_BASE64 is not set, so Android presets export debug builds signed with a throwaway key."
fi`, { ANDROID_KEYSTORE_BASE64: '${{ secrets.ANDROID_KEYSTORE_BASE64 }}' }));
  }

  steps.push(runStep('Import assets', plan.release.minor >= 2 ? 'godot --headless --import' : 'godot --headless --editor --quit'));

  for (const preset of plan.presets) {
    const env: Record<string, string> = { PRESET: quote(preset.name), OUTPUT: quote(preset.output) };
    let script = 'mkdir -p "$(dirname "$OUTPUT")"\ngodot --headless --export-release "$PRESET" "$OUTPUT"\ntest -s "$OUTPUT"';
    if (preset.android) {
      env.GODOT_ANDROID_KEYSTORE_RELEASE_USER = '${{ secrets.ANDROID_KEYSTORE_ALIAS }}';
      env.GODOT_ANDROID_KEYSTORE_RELEASE_PASSWORD = '${{ secrets.ANDROID_KEYSTORE_PASSWORD }}';
      const template = !preset.android.gradle ? ''
        : plan.release.minor >= 3
          ? 'extra=()\nif [ ! -d android/build ]; then extra=(--install-android-build-template); fi\n'
          : 'extra=()\nif [ ! -d android/build ]; then\n  echo "::error::Commit android/build: Godot before 4.3 cannot install the Android build template here."\n  exit 1\nfi\n';
      script = 'mkdir -p "$(dirname "$OUTPUT")"\n'
        + 'mode=debug\nif [ -n "${GODOT_ANDROID_KEYSTORE_RELEASE_PATH:-}" ]; then mode=release; fi\n'
        + template
        + `godot --headless ${template ? '"${extra[@]}" ' : ''}"--export-$mode" "$PRESET" "$OUTPUT"\ntest -s "$OUTPUT"`;
    }
    steps.push(runStep(`Export ${preset.name}`, script, env));
  }
  for (const preset of plan.presets) {
    steps.push([`- uses: ${ACTIONS.uploadArtifact}`, '  with:', `    name: ${preset.slug}`, `    path: build/${preset.slug}/`, '    if-no-files-found: error'].join('\n'));
  }

  return `name: Godot Export

on:
  push:
    branches: [main]
  pull_request:
    branches: [main]
  workflow_dispatch:

permissions:
  contents: read

env:
  GODOT_VERSION: ${plan.release.tag}

jobs:
  export:
    runs-on: ubuntu-latest
    defaults:
      run:
        shell: bash
    steps:
${indent(steps.join('\n'), 6)}
`;
}
