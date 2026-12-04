import { spawn } from 'child_process';
import { lstat, mkdtemp, open, readdir, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { isAbsolute, join, relative, resolve, sep } from 'path';
import { stripVTControlCharacters } from 'util';
import { parseProjectTestReport } from './project-test-report.js';
import { canonicalPath, isPathWithinAllowedRoots, isPathWithinRoot } from './security.js';
import { validatePath } from './utils.js';

const RUNNER_SCRIPTS = {
  gut: 'addons/gut/gut_cmdln.gd',
  gdunit4: 'addons/gdUnit4/bin/GdUnitCmdTool.gd',
} as const;
const LOG_LENGTH = 8192;
const MAX_REPORT_BYTES = 8 * 1024 * 1024;
const activeRuns = new Set<string>();

type Framework = keyof typeof RUNNER_SCRIPTS;
type Phase = 'import' | 'test';
type TestStatus = 'passed' | 'failed' | 'no_tests' | 'timed_out' | 'missing_report' | 'invalid_report' | 'error';
type ReportStatus = 'available' | 'missing' | 'invalid' | 'not_checked';

async function getEntry(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw error;
  }
}

async function projectEntry(root: string, path: string) {
  if (!isPathWithinRoot(path, root)) throw new Error(`${relative(root, path)} is outside the project directory.`);
  return getEntry(canonicalPath(path));
}

async function getTestPaths(root: string, values: unknown[], framework: Framework) {
  const paths = new Map<string, boolean>();
  for (const value of values) {
    if (typeof value !== 'string' || !value.trim() || value.length > 512 || /[\x00-\x1f\x7f]/.test(value)) {
      throw new Error('Each testPaths entry must be a project-relative path of 1 to 512 characters.');
    }
    const resource = value.replace(/^res:\/\//, '').replace(/\\/g, '/');
    if (isAbsolute(resource) || resource.includes(':') || resource.split('/').includes('..')) {
      throw new Error('testPaths must stay inside the project directory.');
    }
    const fullPath = canonicalPath(resolve(root, resource));
    const entry = await projectEntry(root, fullPath);
    const relativePath = relative(root, fullPath).split(sep).join('/');
    if (framework === 'gut' && relativePath.includes(',')) throw new Error('GUT test paths cannot contain commas.');
    const supportedScript = /\.gd$/i.test(relativePath) || (framework === 'gdunit4' && /\.cs$/i.test(relativePath));
    if (!entry?.isDirectory() && (!entry?.isFile() || !supportedScript)) {
      throw new Error(`Test path is not an existing directory or supported ${framework} test script: ${value}`);
    }
    paths.set(`res://${relativePath}`, entry.isDirectory());
  }
  return paths;
}

async function getRunnerArgs(root: string, framework: Framework, requestedPaths: unknown[] | undefined) {
  if (!requestedPaths) {
    if (framework === 'gut' && (await projectEntry(root, join(root, '.gutconfig.json')))?.isFile()) return [];
    if (framework === 'gdunit4') {
      for (const config of ['addons/gdUnit4/GdUnitRunner.cfg', 'GdUnitRunner.cfg']) {
        if ((await projectEntry(root, join(root, config)))?.isFile()) return ['-conf', `res://${config}`];
      }
    }
  }

  const defaults: string[] = [];
  if (!requestedPaths) {
    for (const directory of ['test', 'tests']) {
      if ((await projectEntry(root, join(root, directory)))?.isDirectory()) defaults.push(directory);
    }
  }
  const paths = await getTestPaths(root, requestedPaths ?? defaults, framework);
  if (framework === 'gdunit4') return Array.from(paths.keys()).flatMap(path => ['-a', path]);
  return ['-gconfig=', '-ginclude_subdirs', ...Array.from(paths).flatMap(([path, directory]) => [directory ? '-gdir' : '-gtest', path])];
}

function runGodot(executable: string, args: string[], cwd: string, timeoutMs: number, phase: Phase) {
  return new Promise<{
    exitCode: number | null;
    signal: NodeJS.Signals | null;
    stdout: string;
    stderr: string;
    outputTruncated: boolean;
    timedOut: boolean;
    processError: string | null;
    engineError: string | null;
    gdunitNoTests: boolean;
  }>(resolveRun => {
    const child = spawn(executable, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const output = { stdout: '', stderr: '' };
    const partial = { stdout: '', stderr: '' };
    let outputTruncated = false;
    let timedOut = false;
    let processError: string | null = null;
    let engineError: string | null = null;
    let gdunitNoTests = false;

    function inspect(line: string, stream: 'stdout' | 'stderr') {
      const message = stripVTControlCharacters(line).trim();
      if (message === 'No test cases found, abort test run!') gdunitNoTests = true;
      const compileError = /^SCRIPT ERROR: (?:Parse|Compile) Error\b|^ERROR: Failed to load script\b|^Script errors were detected during test discovery!/i.test(message);
      const importError = phase === 'import' && stream === 'stderr' && /^(?:SCRIPT )?ERROR:/.test(message) && message !== 'ERROR: Failed to read the root certificate store.';
      if (compileError || importError) engineError ??= message.slice(0, 1000);
    }

    for (const stream of ['stdout', 'stderr'] as const) {
      child[stream].setEncoding('utf8').on('data', (chunk: string) => {
        const combined = output[stream] + chunk;
        outputTruncated ||= combined.length > LOG_LENGTH;
        output[stream] = combined.slice(-LOG_LENGTH);
        const lines = (partial[stream] + chunk).split(/\r\n?|\n/);
        partial[stream] = lines.pop()!.slice(0, LOG_LENGTH);
        for (const line of lines) inspect(line, stream);
      });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
      child.stdout.destroy();
      child.stderr.destroy();
    }, timeoutMs);
    child.once('error', error => { processError = error.message; });
    child.once('close', (exitCode, signal) => {
      clearTimeout(timer);
      for (const stream of ['stdout', 'stderr'] as const) inspect(partial[stream], stream);
      resolveRun({
        exitCode, signal, stdout: stripVTControlCharacters(output.stdout), stderr: stripVTControlCharacters(output.stderr),
        outputTruncated, timedOut, processError, engineError, gdunitNoTests,
      });
    });
  });
}

async function readReport(directory: string, framework: Framework) {
  let path = join(directory, 'report_1', 'results.xml');
  if (framework === 'gut') {
    const matches = (await readdir(directory)).filter(name => /^results(?:_[^/\\]+)?\.xml$/.test(name));
    if (!matches.length) return null;
    if (matches.length > 1) throw new Error('GUT produced more than one JUnit report.');
    path = join(directory, matches[0]);
  }
  if (!isPathWithinRoot(path, directory)) throw new Error('The JUnit report is outside its temporary directory.');
  const entry = await getEntry(path);
  if (!entry) return null;
  if (!entry.isFile()) throw new Error('The JUnit report is not a regular file.');
  if (entry.size > MAX_REPORT_BYTES) throw new Error('The JUnit report exceeds 8 MiB.');
  const file = await open(path, 'r');
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of file.createReadStream({ autoClose: false, end: MAX_REPORT_BYTES })) chunks.push(chunk);
    const buffer = Buffer.concat(chunks);
    if (buffer.length > MAX_REPORT_BYTES) throw new Error('The JUnit report exceeds 8 MiB.');
    return parseProjectTestReport(new TextDecoder('utf-8', { fatal: true }).decode(buffer));
  } finally {
    await file.close();
  }
}

function processProblem(run: Awaited<ReturnType<typeof runGodot>>) {
  if (run.processError) return run.processError;
  if (run.signal) return `Godot terminated by ${run.signal}.`;
  return run.engineError;
}

export async function runProjectTests(args: Record<string, unknown>, executable: string, allowedRoots: string[] = []) {
  const { projectPath, framework = 'auto', testPaths, timeoutMs = 120_000, importProject = true } = args;
  if (typeof projectPath !== 'string' || !validatePath(projectPath) || /[\x00-\x1f\x7f]/.test(projectPath)) throw new Error('Invalid projectPath.');
  if (!isPathWithinAllowedRoots(projectPath, allowedRoots)) throw new Error('projectPath is outside the allowed roots (GODOT_MCP_ALLOWED_DIRS).');
  if (framework !== 'auto' && framework !== 'gut' && framework !== 'gdunit4') throw new Error('framework must be auto, gut, or gdunit4.');
  if (testPaths !== undefined && (!Array.isArray(testPaths) || testPaths.length < 1 || testPaths.length > 32)) throw new Error('testPaths must contain 1 to 32 paths.');
  if (typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 600_000) throw new Error('timeoutMs must be an integer from 1000 to 600000.');
  if (typeof importProject !== 'boolean') throw new Error('importProject must be a boolean.');

  const root = canonicalPath(projectPath);
  if (!(await projectEntry(root, join(root, 'project.godot')))?.isFile()) throw new Error('projectPath does not contain a project.godot file.');
  const installed: Framework[] = framework === 'auto' ? (Object.keys(RUNNER_SCRIPTS) as Framework[]) : [framework];
  const available: Framework[] = [];
  for (const candidate of installed) {
    if ((await projectEntry(root, join(root, RUNNER_SCRIPTS[candidate])))?.isFile()) available.push(candidate);
  }
  if (!available.length) throw new Error(framework === 'auto' ? 'No GUT or gdUnit4 command-line runner was found in the project.' : `The ${framework} command-line runner was not found in the project.`);
  if (available.length > 1) throw new Error('Both GUT and gdUnit4 are installed. Choose a framework.');
  const selected = available[0];
  const runnerArgs = await getRunnerArgs(root, selected, testPaths);
  if (activeRuns.has(root)) throw new Error('A test run is already active for this project.');
  activeRuns.add(root);
  let reportDirectory: string | undefined;
  try {
    reportDirectory = canonicalPath(await mkdtemp(join(tmpdir(), 'godot-mcp-tests-')));
    const reportRoot = reportDirectory.split(sep).join('/');
    const cli = ['--headless', '--path', root];
    const deadline = performance.now() + timeoutMs;
    const imported = importProject ? await runGodot(executable, [...cli, '--quiet', '--import'], root, timeoutMs, 'import') : null;
    const importLogs = imported && { stdout: imported.stdout, stderr: imported.stderr, outputTruncated: imported.outputTruncated };
    const remaining = Math.ceil(deadline - performance.now());

    function result(status: TestStatus, phase: Phase, run: Awaited<ReturnType<typeof runGodot>>, error: string | null, reportStatus: ReportStatus = 'not_checked', report: Awaited<ReturnType<typeof readReport>> = null) {
      return {
        framework: selected, status, phase, reportStatus, exitCode: run.exitCode, signal: run.signal, error,
        warnings: phase === 'test' && selected === 'gdunit4' && run.exitCode === 101,
        counts: report?.counts ?? (status === 'no_tests' ? { tests: 0, passed: 0, failed: 0, errors: 0, skipped: 0, risky: 0 } : null),
        failures: report?.failures ?? [], failuresTruncated: report?.failuresTruncated ?? false,
        stdout: run.stdout, stderr: run.stderr, outputTruncated: run.outputTruncated,
        importLogs: phase === 'test' ? importLogs : null,
      };
    }

    const timeoutError = `Godot exceeded the ${timeoutMs} ms test run timeout.`;
    if (imported) {
      if (imported.timedOut || remaining <= 0) return result('timed_out', 'import', imported, timeoutError);
      const problem = processProblem(imported);
      if (problem || imported.exitCode !== 0) return result('error', 'import', imported, problem ?? `Godot import exited with code ${imported.exitCode}.`);
    }

    const script = `res://${RUNNER_SCRIPTS[selected]}`;
    const frameworkArgs = selected === 'gut'
      ? ['--', '-gexit', '-gdisable_colors', '-gjunit_xml_file', `${reportRoot}/results.xml`]
      : ['-c', '-rd', reportRoot, '-rc', '1', '--ignoreHeadlessMode'];
    const tested = await runGodot(executable, [...cli, '--script', script, ...frameworkArgs, ...runnerArgs], root, Math.max(1, remaining), 'test');
    if (tested.timedOut) return result('timed_out', 'test', tested, timeoutError);
    if (tested.processError || tested.signal) return result('error', 'test', tested, processProblem(tested));

    let report: Awaited<ReturnType<typeof readReport>>;
    try {
      report = await readReport(reportDirectory, selected);
    } catch (error) {
      return result('invalid_report', 'test', tested, `Invalid JUnit report: ${(error as Error).message.slice(0, 1000)}`, 'invalid');
    }

    const failureExitCode = selected === 'gut' ? 1 : 100;
    const exitCodeExpected = tested.exitCode === 0 || tested.exitCode === failureExitCode || selected === 'gdunit4' && tested.exitCode === 101;
    const reportStatus = report ? 'available' : 'missing';
    if (tested.engineError || !exitCodeExpected) {
      return result('error', 'test', tested, tested.engineError ?? `Godot test runner exited with code ${tested.exitCode}.`, reportStatus, report);
    }
    if (!report) {
      if (selected === 'gdunit4' && tested.exitCode === 0 && tested.gdunitNoTests) return result('no_tests', 'test', tested, null, 'missing');
      return result('missing_report', 'test', tested, 'The test runner did not produce a JUnit report.', 'missing');
    }
    if (report.counts.failed || report.counts.errors || report.failures.length || report.failuresTruncated) return result('failed', 'test', tested, null, 'available', report);
    if (tested.exitCode === failureExitCode) return result('error', 'test', tested, `Godot test runner exited with code ${tested.exitCode} without reporting a failed test.`, 'available', report);
    return result(report.counts.passed ? 'passed' : 'no_tests', 'test', tested, null, 'available', report);
  } finally {
    try {
      if (reportDirectory) await rm(reportDirectory, { recursive: true, force: true, maxRetries: 2 });
    } finally {
      activeRuns.delete(root);
    }
  }
}
