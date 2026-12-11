import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/client';
import { GodotServer } from '../src/index.js';
import { findBuildFile, parseInstalledSdks, parseMsbuildDiagnostics, restoreHint, targetDotnetMajors } from '../src/dotnet-build.js';

const root = mkdtempSync(join(tmpdir(), 'godot-mcp-dotnet-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function installedSdkMajor(): number | null {
  try {
    const versions = parseInstalledSdks(execFileSync('dotnet', ['--list-sdks'], { encoding: 'utf8' }));
    return versions.length ? Math.max(...versions.map(version => Number(version.split('.')[0]))) : null;
  } catch {
    return null;
  }
}
const sdkMajor = installedSdkMajor();

describe('parseMsbuildDiagnostics', () => {
  const project = join(root, 'parse');
  const file = join(project, 'Sub Dir', 'A.cs');
  const output = [
    '  Determining projects to restore...',
    `${file}(3,13): error CS0029: Cannot implicitly convert type 'string' to 'int' [${join(project, 'Lib.csproj')}]`,
    `${file}(4,13): warning CS0219: The variable 's' is assigned but its value is never used [${join(project, 'Lib.csproj')}]`,
    `${join(project, 'Lib.csproj')} : error NU1101: Unable to find package Missing.Package. [${join(project, 'Lib.csproj')}]`,
    'MSBUILD : error MSB1009: Project file does not exist.',
    `/elsewhere/Shared.cs(1,2,1,9): warning CS8618: Non-nullable field 'x' must contain a non-null value.`,
    '',
    'Build FAILED.',
    `${file}(3,13): error CS0029: Cannot implicitly convert type 'string' to 'int' [${join(project, 'Lib.csproj')}]`,
    '    1 Error(s)',
  ].join('\r\n');

  it('reads positioned and project-level diagnostics once each, with project-relative paths', () => {
    expect(parseMsbuildDiagnostics(output, project)).toEqual([
      { file: 'Sub Dir/A.cs', line: 3, column: 13, severity: 'error', code: 'CS0029', message: "Cannot implicitly convert type 'string' to 'int'" },
      { file: 'Sub Dir/A.cs', line: 4, column: 13, severity: 'warning', code: 'CS0219', message: "The variable 's' is assigned but its value is never used" },
      { file: 'Lib.csproj', severity: 'error', code: 'NU1101', message: 'Unable to find package Missing.Package.' },
      { severity: 'error', code: 'MSB1009', message: 'Project file does not exist.' },
      { file: '/elsewhere/Shared.cs', line: 1, column: 2, severity: 'warning', code: 'CS8618', message: "Non-nullable field 'x' must contain a non-null value." },
    ]);
  });

  // GitHub's Windows runners set TEMP to C:\Users\RUNNER~1\..., while MSBuild reports long paths.
  it.skipIf(process.platform !== 'win32')('makes paths project-relative when the project is given by its 8.3 short path', () => {
    // MSBuild prints the long form of every folder, even when TEMP itself is a short path.
    const long = realpathSync.native(mkdtempSync(join(root, 'project-with-a-long-folder-name-')));
    const short = execFileSync('cmd.exe', ['/d', '/c', `for %I in ("${long}") do @echo %~sI`], { encoding: 'utf8', windowsVerbatimArguments: true }).trim();
    if (short.toLowerCase() === long.toLowerCase()) return; // This volume does not create short names.
    const line = `${join(long, 'scripts', 'Player.cs')}(3,13): error CS0029: Cannot implicitly convert type 'string' to 'int' [${join(long, 'Lib.csproj')}]`;
    expect(parseMsbuildDiagnostics(line, short)).toEqual([
      { file: 'scripts/Player.cs', line: 3, column: 13, severity: 'error', code: 'CS0029', message: "Cannot implicitly convert type 'string' to 'int'" },
    ]);
  });
});

describe('restore failures', () => {
  it('keeps code-less MSBuild errors, which carry the reason a package was not found', () => {
    const project = join(root, 'restore');
    const csproj = join(project, 'Game.csproj');
    const output = [
      `${csproj} : error : Could not resolve SDK "Godot.NET.Sdk".`,
      `${csproj} : error :   Unable to find package Godot.NET.Sdk. No packages exist with this id in source(s): Offline Packages`,
      `${csproj} : error MSB4236: The SDK 'Godot.NET.Sdk/4.8.0' specified could not be found.`,
    ].join('\n');
    expect(parseMsbuildDiagnostics(output, project)).toEqual([
      { file: 'Game.csproj', severity: 'error', message: 'Could not resolve SDK "Godot.NET.Sdk".' },
      { file: 'Game.csproj', severity: 'error', message: 'Unable to find package Godot.NET.Sdk. No packages exist with this id in source(s): Offline Packages' },
      { file: 'Game.csproj', severity: 'error', code: 'MSB4236', message: "The SDK 'Godot.NET.Sdk/4.8.0' specified could not be found." },
    ]);
    expect(restoreHint(parseMsbuildDiagnostics(output, project))).toContain('dotnet nuget add source https://api.nuget.org/v3/index.json');
    expect(restoreHint([{ severity: 'error', code: 'CS0029', message: 'Cannot convert' }])).toBeUndefined();
  });
});

describe('build file and SDK detection', () => {
  it('prefers the one solution, then the one project, and asks when several match', () => {
    const dir = mkdtempSync(join(root, 'find-'));
    expect(() => findBuildFile(dir)).toThrow(/No \.sln or \.csproj/);
    writeFileSync(join(dir, 'A.csproj'), '');
    expect(findBuildFile(dir)).toBe('A.csproj');
    writeFileSync(join(dir, 'B.csproj'), '');
    expect(() => findBuildFile(dir)).toThrow(/A\.csproj, B\.csproj/);
    writeFileSync(join(dir, 'Game.sln'), '');
    expect(findBuildFile(dir)).toBe('Game.sln');
  });

  it('reads target frameworks and ignores conditional ones such as the Android override', () => {
    const godot47 = `<Project Sdk="Godot.NET.Sdk/4.7.2"><PropertyGroup>
      <TargetFramework>net8.0</TargetFramework>
      <TargetFramework Condition="'$(GodotTargetPlatform)' == 'android'">net9.0</TargetFramework>
    </PropertyGroup></Project>`;
    expect(targetDotnetMajors(godot47)).toEqual([8]);
    expect(targetDotnetMajors('<TargetFrameworks>net8.0;net10.0-windows</TargetFrameworks>')).toEqual([8, 10]);
    expect(parseInstalledSdks('8.0.404 [C:\\sdk]\r\n10.0.302 [C:\\sdk]\r\n')).toEqual(['8.0.404', '10.0.302']);
  });
});

describe('dotnet_build over MCP', () => {
  const client = new Client({ name: 'dotnet-build-test', version: '1.0.0' });
  let server: any;
  let added: NodeJS.SignalsListener[];

  beforeAll(async () => {
    vi.stubEnv('GODOT_MCP_ALLOWED_DIRS', root);
    const listeners = process.listeners('SIGINT');
    server = new GodotServer();
    added = process.listeners('SIGINT').filter(listener => !listeners.includes(listener));
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.server.connect(serverTransport), client.connect(clientTransport)]);
  });

  afterAll(async () => {
    await client.close();
    await server.server.close();
    for (const listener of added) process.removeListener('SIGINT', listener);
    vi.unstubAllEnvs();
  });

  function project(framework: string, source: string): string {
    const dir = mkdtempSync(join(root, 'project-'));
    writeFileSync(join(dir, 'project.godot'), 'config_version=5\n');
    writeFileSync(join(dir, 'Lib.csproj'), `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup><TargetFramework>${framework}</TargetFramework><Nullable>enable</Nullable></PropertyGroup>
</Project>
`);
    mkdirSync(join(dir, 'scripts'));
    writeFileSync(join(dir, 'scripts', 'Player.cs'), source);
    return dir;
  }

  async function build(args: Record<string, unknown>) {
    return client.callTool({ name: 'dotnet_build', arguments: args }, undefined, { timeout: 300_000 });
  }

  it('rejects a build file outside the project', async () => {
    const dir = project('net8.0', 'public class P {}\n');
    const result = await build({ projectPath: dir, buildFile: '../outside.csproj' });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('buildFile is outside the project directory');
  });

  it.skipIf(sdkMajor === null)('reports compiler errors as data and succeeds once they are fixed', async () => {
    const framework = `net${sdkMajor}.0`;
    const dir = project(framework, 'public class Player {\n  public int F() {\n    int x = "s";\n    return Missing();\n  }\n}\n');
    const failed = await build({ projectPath: dir });
    expect(failed.isError).not.toBe(true);
    const report = JSON.parse((failed.content as { text: string }[])[0].text);
    expect(report).toMatchObject({ success: false, buildFile: 'Lib.csproj', configuration: 'Debug', errorCount: 2 });
    expect(report.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ file: 'scripts/Player.cs', line: 3, code: 'CS0029', severity: 'error' }),
      expect.objectContaining({ file: 'scripts/Player.cs', line: 4, code: 'CS0103', severity: 'error' }),
    ]));

    writeFileSync(join(dir, 'scripts', 'Player.cs'), 'public class Player {\n  public int F() => 1;\n}\n');
    const fixed = JSON.parse(((await build({ projectPath: dir })).content as { text: string }[])[0].text);
    expect(fixed).toMatchObject({ success: true, exitCode: 0, errorCount: 0 });
  }, 300_000);

  it.skipIf(sdkMajor === null)('names the missing SDK before running MSBuild', async () => {
    const dir = project('net99.0', 'public class P {}\n');
    const result = await build({ projectPath: dir });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/targets \.NET 99, but the newest installed \.NET SDK is \d+/);
  });

  // Restores Godot.NET.Sdk from NuGet, so it runs only when asked for.
  it.skipIf(!process.env.GODOT_MCP_DOTNET_GODOT_TEST || sdkMajor === null || sdkMajor < 10)(
    'builds a scaffolded Godot 4.8 C# project and reports its compiler errors', async () => {
      const dir = join(root, 'godot48');
      const version = vi.spyOn(server, 'detectGodotNetSdkVersion').mockResolvedValue('4.8.0');
      try {
        const created = await client.callTool({ name: 'create_project', arguments: { projectPath: dir, projectName: 'Game48', dotnet: true } });
        expect(created.isError).not.toBe(true);
      } finally {
        version.mockRestore();
      }
      // Machines whose global NuGet config lacks nuget.org still restore Godot.NET.Sdk for this project.
      writeFileSync(join(dir, 'nuget.config'), '<?xml version="1.0" encoding="utf-8"?>\n<configuration><packageSources>' +
        '<add key="nuget.org" value="https://api.nuget.org/v3/index.json" /></packageSources></configuration>\n');
      writeFileSync(join(dir, 'Player.cs'), 'using Godot;\npublic partial class Player : Node2D\n{\n\tpublic override void _Ready() { Position = 3; }\n}\n');
      const failed = JSON.parse(((await build({ projectPath: dir })).content as { text: string }[])[0].text);
      expect(failed).toMatchObject({ success: false, buildFile: 'Game48.csproj' });
      expect(failed.diagnostics).toContainEqual(expect.objectContaining({ file: 'Player.cs', line: 4, code: 'CS0029' }));
      writeFileSync(join(dir, 'Player.cs'), 'using Godot;\npublic partial class Player : Node2D\n{\n\tpublic override void _Ready() { Position = Vector2.One; }\n}\n');
      const fixed = JSON.parse(((await build({ projectPath: dir })).content as { text: string }[])[0].text);
      expect(fixed).toMatchObject({ success: true, errorCount: 0 });
    }, 600_000);
});
