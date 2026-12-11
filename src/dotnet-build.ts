import { execFile } from 'child_process';
import { readdirSync, readFileSync, realpathSync } from 'fs';
import { isAbsolute, relative, resolve } from 'path';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

export interface DotnetDiagnostic {
  file?: string;
  line?: number;
  column?: number;
  severity: 'error' | 'warning';
  /** Absent for MSBuild messages without a code, such as SDK resolver details. */
  code?: string;
  message: string;
}

export interface DotnetBuildResult {
  success: boolean;
  exitCode: number | null;
  buildFile: string;
  configuration: string;
  errorCount: number;
  warningCount: number;
  diagnostics: DotnetDiagnostic[];
  diagnosticsTruncated: boolean;
  /** The end of the build output, included only when the build failed without a parsed error. */
  outputTail?: string;
  /** What to do next, for failures with a known cause. */
  hint?: string;
}

// path(line,col[,endLine,endCol]): error CS0029: message [project]
const POSITIONED = /^(.+?)\((\d+),(\d+)(?:,\d+,\d+)?\): (error|warning)(?: ([A-Za-z]+\d+))?\s*: (.*?)(?: \[[^\]]+\])?$/;
// path : error NU1101: message [project]  or  MSBUILD : error MSB1009: message  or  path : error :   message
const UNPOSITIONED = /^(.+?) : (error|warning)(?: ([A-Za-z]+\d+))?\s*:\s+(.*?)(?: \[[^\]]+\])?$/;

/** Godot.NET.Sdk comes from NuGet; MSBuild cannot find it when nuget.org is not a package source. */
export function restoreHint(diagnostics: DotnetDiagnostic[]): string | undefined {
  const sdkMissing = diagnostics.some(item => /Godot\.NET\.Sdk/.test(item.message)
    && (item.code === 'MSB4236' || /Unable to find package|could not be found|Could not resolve SDK/i.test(item.message)));
  if (!sdkMissing) return undefined;
  return 'Godot.NET.Sdk could not be restored from NuGet. List the package sources with `dotnet nuget list source`; '
    + 'if nuget.org is missing, add it with `dotnet nuget add source https://api.nuget.org/v3/index.json -n nuget.org` '
    + 'or add a nuget.config with that source to the project.';
}

/**
 * The forms of the project path MSBuild may report. It prints full long paths, while the path given
 * can be a Windows 8.3 short path (GitHub's runners use C:\Users\RUNNER~1\... for TEMP) or go
 * through a link; the native realpath resolves both.
 */
function projectRoots(projectPath: string): string[] {
  try {
    return [...new Set([projectPath, realpathSync.native(projectPath)])];
  } catch {
    return [projectPath];
  }
}

function displayPath(file: string, roots: string[]): string {
  for (const root of roots) {
    const absolute = isAbsolute(file) ? file : resolve(root, file);
    const location = relative(root, absolute);
    if (!location.startsWith('..') && !isAbsolute(location)) return location.replace(/\\/g, '/');
  }
  return file;
}

/**
 * Read MSBuild console diagnostics. MSBuild repeats every diagnostic in its closing summary,
 * so identical entries are kept once. File paths inside the project become project-relative.
 */
export function parseMsbuildDiagnostics(output: string, projectPath: string): DotnetDiagnostic[] {
  const roots = projectRoots(projectPath);
  const seen = new Set<string>();
  const diagnostics: DotnetDiagnostic[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    let diagnostic: DotnetDiagnostic | null = null;
    const positioned = POSITIONED.exec(line);
    if (positioned) {
      diagnostic = {
        file: displayPath(positioned[1], roots),
        line: Number(positioned[2]),
        column: Number(positioned[3]),
        severity: positioned[4] as 'error' | 'warning',
        ...(positioned[5] ? { code: positioned[5] } : {}),
        message: positioned[6],
      };
    } else {
      const unpositioned = UNPOSITIONED.exec(line);
      if (unpositioned) {
        const source = unpositioned[1];
        diagnostic = {
          ...(source === 'MSBUILD' ? {} : { file: displayPath(source, roots) }),
          severity: unpositioned[2] as 'error' | 'warning',
          ...(unpositioned[3] ? { code: unpositioned[3] } : {}),
          message: unpositioned[4],
        };
      }
    }
    if (!diagnostic) continue;
    const key = JSON.stringify(diagnostic);
    if (seen.has(key)) continue;
    seen.add(key);
    diagnostics.push(diagnostic);
  }
  return diagnostics;
}

/**
 * Pick what to build: one .sln (or .slnx) in the project root, otherwise one .csproj.
 * Godot creates both for C# projects; the solution covers every project it lists.
 */
export function findBuildFile(projectPath: string): string {
  const files = readdirSync(projectPath);
  for (const pattern of [/\.slnx?$/i, /\.csproj$/i]) {
    const matches = files.filter(file => pattern.test(file)).sort();
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      throw new Error(`Several build files match in the project root (${matches.join(', ')}). Pass buildFile to choose one.`);
    }
  }
  throw new Error('No .sln or .csproj file in the project root. Create a C# project with create_project (dotnet: true) first.');
}

/** The .NET major versions a project file targets, for example [10] for net10.0. */
export function targetDotnetMajors(projectFileText: string): number[] {
  const majors = new Set<number>();
  for (const match of projectFileText.matchAll(/<TargetFrameworks?(\s[^>]*)?>([^<]+)</g)) {
    // Conditional frameworks, such as Godot's Android override, do not apply to every build.
    if (match[1] && /\bCondition\s*=/.test(match[1])) continue;
    for (const framework of match[2].split(';')) {
      const version = /^net(\d+)\.\d+/.exec(framework.trim());
      if (version) majors.add(Number(version[1]));
    }
  }
  return [...majors].sort((a, b) => a - b);
}

/** Installed SDK versions from `dotnet --list-sdks` output, for example ["8.0.404", "10.0.302"]. */
export function parseInstalledSdks(output: string): string[] {
  return output.split(/\r?\n/).map(line => /^(\d+\.\d+\.\d+\S*)/.exec(line.trim())?.[1]).filter((v): v is string => !!v);
}

/** Project files a build file covers: itself for a .csproj, the listed projects for a solution. */
function projectFilesFor(projectPath: string, buildFile: string): string[] {
  const absolute = resolve(projectPath, buildFile);
  if (/\.csproj$/i.test(buildFile)) return [absolute];
  const text = readFileSync(absolute, 'utf8');
  const listed = [...text.matchAll(/"([^"]+\.csproj)"/gi)].map(match => resolve(projectPath, match[1].replace(/\\/g, '/')));
  return listed.length ? listed : [];
}

function sdkProblem(projectPath: string, buildFile: string, installed: string[]): string | null {
  const installedMajors = new Set(installed.map(version => Number(version.split('.')[0])));
  const required = new Set<number>();
  for (const projectFile of projectFilesFor(projectPath, buildFile)) {
    try {
      for (const major of targetDotnetMajors(readFileSync(projectFile, 'utf8'))) required.add(major);
    } catch {
      // A listed project that cannot be read is reported by MSBuild itself.
    }
  }
  const newest = Math.max(0, ...installedMajors);
  const missing = [...required].filter(major => major > newest);
  if (missing.length === 0) return null;
  const sdks = installed.length ? installed.join(', ') : 'none';
  const godotHint = missing.includes(10) ? ' Godot 4.8 C# projects need the .NET 10 SDK.' : '';
  return `The project targets .NET ${missing.join(', ')}, but the newest installed .NET SDK is ${newest || 'missing'} (installed: ${sdks}).${godotHint} Install it from https://dotnet.microsoft.com/download.`;
}

export interface DotnetBuildOptions {
  projectPath: string;
  buildFile?: string;
  configuration?: string;
  dotnetPath?: string;
  timeoutMs?: number;
  maxDiagnostics?: number;
}

const BUILD_ENV = {
  DOTNET_CLI_TELEMETRY_OPTOUT: '1',
  DOTNET_NOLOGO: '1',
  DOTNET_SKIP_FIRST_TIME_EXPERIENCE: '1',
  MSBUILDTERMINALLOGGER: 'off',
};

export async function runDotnetBuild(options: DotnetBuildOptions): Promise<DotnetBuildResult> {
  const dotnet = options.dotnetPath || 'dotnet';
  const configuration = options.configuration || 'Debug';
  const buildFile = options.buildFile || findBuildFile(options.projectPath);
  const env = { ...process.env, ...BUILD_ENV };

  let installed: string[];
  try {
    const { stdout } = await execFileAsync(dotnet, ['--list-sdks'], { env, windowsHide: true, timeout: 30_000 });
    installed = parseInstalledSdks(stdout);
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not run the .NET SDK (${dotnet} --list-sdks): ${reason}. Install it from https://dotnet.microsoft.com/download or set DOTNET_PATH.`);
  }
  const problem = sdkProblem(options.projectPath, buildFile, installed);
  if (problem) throw new Error(problem);

  const args = [
    'build', buildFile, '--configuration', configuration,
    '-nologo', '-tl:off', '-v:minimal', '-clp:NoSummary;ForceNoAlign',
  ];
  let stdout = '';
  let stderr = '';
  let exitCode: number | null = 0;
  try {
    ({ stdout, stderr } = await execFileAsync(dotnet, args, {
      cwd: options.projectPath, env, windowsHide: true,
      timeout: options.timeoutMs ?? 600_000, maxBuffer: 32 * 1024 * 1024,
    }));
  } catch (error: any) {
    if (error?.killed) throw new Error(`dotnet build did not finish within ${Math.round((options.timeoutMs ?? 600_000) / 1000)} seconds.`);
    if (typeof error?.code !== 'number') throw error;
    stdout = error.stdout ?? '';
    stderr = error.stderr ?? '';
    exitCode = error.code;
  }
  const output = `${stdout}\n${stderr}`;
  const all = parseMsbuildDiagnostics(output, options.projectPath);
  // Errors first, so a truncated list still shows what broke the build.
  all.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'error' ? -1 : 1));
  const limit = options.maxDiagnostics ?? 100;
  const errorCount = all.filter(item => item.severity === 'error').length;
  const success = exitCode === 0;
  const result: DotnetBuildResult = {
    success,
    exitCode,
    buildFile: buildFile.replace(/\\/g, '/'),
    configuration,
    errorCount,
    warningCount: all.length - errorCount,
    diagnostics: all.slice(0, limit),
    diagnosticsTruncated: all.length > limit,
  };
  if (!success && errorCount === 0) {
    result.outputTail = output.trim().split(/\r?\n/).slice(-40).join('\n');
  }
  const hint = success ? undefined : restoreHint(all);
  if (hint) result.hint = hint;
  return result;
}
