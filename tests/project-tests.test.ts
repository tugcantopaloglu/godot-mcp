import { spawn } from 'child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runProjectTests } from '../src/project-tests.js';

vi.mock('child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('child_process')>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

const { spawn: spawnNode } = await vi.importActual<typeof import('child_process')>('child_process');
const spawnGodot = vi.mocked(spawn);
const engine = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(1);
const options = JSON.parse(fs.readFileSync('engine-options.json', 'utf8'));
if (args.includes('--import')) {
  console.log('import ran');
  if (options.importError) console.error('ERROR: Unable to import test resource.');
} else if (options.hang) {
  setInterval(() => {}, 60_000);
} else {
  if (options.parseError) console.error('SCRIPT ERROR: Parse Error: Invalid test script');
  if (options.largeLogs) {
    console.log('x'.repeat(16_000) + 'stdout tail');
    console.error('x'.repeat(16_000) + 'stderr tail');
  }
  if (options.noTests) console.log('\x1b[33mNo test cases found, abort test run!\x1b[0m');
  if (options.xml !== undefined) {
    let output;
    if (args.includes('-rd')) {
      const reportDir = path.join(args[args.indexOf('-rd') + 1], 'report_1');
      fs.mkdirSync(reportDir);
      output = path.join(reportDir, 'results.xml');
    } else {
      output = args[args.indexOf('-gjunit_xml_file') + 1];
      if (options.timestamp) output = output.replace(/\.xml$/, '_123456.7.xml');
    }
    fs.writeFileSync(output, options.xml);
  }
  process.exitCode = options.exitCode || 0;
}
`;

const greenReport = '<testsuites tests="1"><testsuite><testcase name="test_pass"/></testsuite></testsuites>';
const gutReport = `<?xml version="1.0"?><testsuites tests="4" failures="1"><testsuite name="test/core.gd" failures="2">
<testcase name="test_passing" status="pass"/><testcase name="test_pending"><skipped/></testcase>
<testcase name="test_risky" status="no asserts"/><testcase name="test_failing"><failure message="failed &amp; stopped"><![CDATA[Expected <5>, got <4>]]></failure></testcase>
</testsuite></testsuites>`;
const gdunitReport = `<testsuites tests="2" failures="2"><testsuite name="NodeTest">
<testcase name="test_failing"><failure message="line 2">failure 1</failure><failure message="line 3">failure 2</failure></testcase>
<testcase name="test_error"><error>Unexpected node state</error></testcase></testsuite></testsuites>`;

describe('headless project tests', () => {
  let root: string;
  let project: string;

  function configure(options: Record<string, unknown>) {
    return writeFile(join(project, 'engine-options.json'), JSON.stringify(options));
  }

  function run(args: Record<string, unknown> = {}, allowedRoots = [root]) {
    return runProjectTests({ projectPath: project, ...args }, 'mock-godot', allowedRoots);
  }

  async function installGdunit() {
    await mkdir(join(project, 'addons', 'gdUnit4', 'bin'), { recursive: true });
    await writeFile(join(project, 'addons', 'gdUnit4', 'bin', 'GdUnitCmdTool.gd'), '');
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'mcp test project '));
    project = join(root, 'project');
    await mkdir(join(project, 'addons', 'gut'), { recursive: true });
    await mkdir(join(project, 'tests', 'sub suite'), { recursive: true });
    await writeFile(join(project, 'project.godot'), 'config_version=5');
    await writeFile(join(project, 'addons', 'gut', 'gut_cmdln.gd'), '');
    await writeFile(join(project, 'tests', 'sub suite', 'test_example.gd'), 'extends GutTest');
    await configure({ xml: greenReport });
    spawnGodot.mockClear();
    spawnGodot.mockImplementation((_command, args, options) =>
      spawnNode(process.execPath, ['-e', engine, '--', ...(args ?? [])], options));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('imports first and passes individual GUT suites and folders as literal arguments', async () => {
    await configure({ xml: gutReport, exitCode: 1 });
    const result = await run({ testPaths: ['res://tests/sub suite/test_example.gd', 'tests'] });

    expect(spawnGodot.mock.calls[0][1]).toEqual(['--headless', '--path', project, '--quiet', '--import']);
    expect((spawnGodot.mock.calls[1][1] as string[]).slice(-6)).toEqual([
      '-gconfig=', '-ginclude_subdirs', '-gtest', 'res://tests/sub suite/test_example.gd', '-gdir', 'res://tests',
    ]);
    expect(spawnGodot.mock.calls[1][2]).toMatchObject({ cwd: project, stdio: ['ignore', 'pipe', 'pipe'] });
    expect(result).toMatchObject({
      framework: 'gut', phase: 'test', status: 'failed', reportStatus: 'available', exitCode: 1, error: null,
      counts: { tests: 4, passed: 1, failed: 1, errors: 0, skipped: 1, risky: 1 },
      failures: [{ suite: 'test/core.gd', name: 'test_failing', kind: 'failure', message: 'failed & stopped', details: 'Expected <5>, got <4>' }],
      importLogs: { stdout: 'import ran\n' },
    });
  });

  it('lets GUT use project configuration and discovers a timestamped report within the private output directory', async () => {
    await writeFile(join(project, '.gutconfig.json'), '{}');
    await configure({ xml: greenReport, timestamp: true });

    expect(await run({ importProject: false })).toMatchObject({ status: 'passed', counts: { tests: 1, passed: 1 }, importLogs: null });
    const call = spawnGodot.mock.calls[0][1] as string[];
    expect(call).not.toContain('-gconfig=');
    expect(call).not.toContain('-gdir');
  });

  it('asks callers to select an installed framework when both exist and collects all gdUnit4 failure details', async () => {
    await installGdunit();
    await expect(run()).rejects.toThrow('Both GUT and gdUnit4');
    await configure({ xml: gdunitReport, exitCode: 100 });
    const result = await run({ framework: 'gdunit4', testPaths: ['tests'], importProject: false });

    expect(result).toMatchObject({
      framework: 'gdunit4', status: 'failed', reportStatus: 'available', exitCode: 100,
      counts: { tests: 2, failed: 1, errors: 1 },
      failures: [{ kind: 'failure', details: 'failure 1' }, { kind: 'failure', details: 'failure 2' }, { kind: 'error', details: 'Unexpected node state' }],
    });
    expect(spawnGodot.mock.calls[0][1]).toContain('--ignoreHeadlessMode');
  });

  it('distinguishes confirmed gdUnit4 empty discovery from an unexpectedly absent report', async () => {
    await installGdunit();
    await configure({ noTests: true });
    const args = { framework: 'gdunit4', importProject: false };
    expect(await run(args)).toMatchObject({ status: 'no_tests', reportStatus: 'missing', counts: { tests: 0 } });
    await configure({});
    expect(await run(args)).toMatchObject({ status: 'missing_report', reportStatus: 'missing', counts: null });
  });

  it.each([
    { xml: '<testsuites tests="0"/>', status: 'no_tests', reportStatus: 'available' },
    { xml: '<testsuites tests="1"><testsuite>', status: 'invalid_report', reportStatus: 'invalid' },
    { xml: '<!DOCTYPE testsuites [<!ENTITY external SYSTEM "file:///outside.txt">]><testsuites tests="0"/>', status: 'invalid_report', reportStatus: 'invalid' },
    { xml: '<testsuite tests="3"><testcase name="test_only"/></testsuite>', status: 'invalid_report', reportStatus: 'invalid' },
  ])('distinguishes zero, incomplete or unsafe XML ($status)', async ({ xml, status, reportStatus }) => {
    await configure({ xml });
    expect(await run({ importProject: false })).toMatchObject({ status, reportStatus });
  });

  it('recognizes compile errors outside the retained logs even if the process emits passing XML', async () => {
    await configure({ xml: greenReport, parseError: true, largeLogs: true });
    const result = await run({ importProject: false });

    expect(result).toMatchObject({ status: 'error', reportStatus: 'available', outputTruncated: true, error: 'SCRIPT ERROR: Parse Error: Invalid test script' });
    expect(result.stdout).toContain('stdout tail');
    expect(result.stderr).toContain('stderr tail');
    expect(result.stdout.length).toBeLessThanOrEqual(8192);
    expect(result.stderr.length).toBeLessThanOrEqual(8192);
  });

  it('stops on import diagnostics and kills timed-out test runs', async () => {
    await configure({ importError: true });
    expect(await run()).toMatchObject({ status: 'error', phase: 'import', reportStatus: 'not_checked' });
    expect(spawnGodot).toHaveBeenCalledTimes(1);

    await configure({ hang: true });
    expect(await run({ importProject: false, timeoutMs: 1000 })).toMatchObject({ status: 'timed_out', phase: 'test' });
    await configure({ xml: greenReport });
    expect(await run({ importProject: false })).toMatchObject({ status: 'passed' });
  });

  it('validates project and test paths before starting Godot', async () => {
    const outside = join(root, 'outside');
    await mkdir(outside);
    await symlink(outside, join(project, 'external'), process.platform === 'win32' ? 'junction' : 'dir');
    const options = [
      { framework: 'custom' }, { timeoutMs: 999 }, { importProject: 'false' }, { testPaths: [] },
      { testPaths: ['../outside'] }, { testPaths: ['external'] }, { testPaths: ['C:/outside'] },
      { testPaths: ['tests,../outside'] }, { testPaths: ['/outside'] }, { testPaths: ['tests/not-found.gd'] },
    ];
    for (const args of options) await expect(run(args)).rejects.toThrow();
    await expect(run({}, [outside])).rejects.toThrow('outside the allowed roots');
    expect(spawnGodot).not.toHaveBeenCalled();
  });
});
