import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { resolveProjectFile } from './security.js';
import { parseGodotScriptDiagnostics, type ScriptDiagnostic } from './utils.js';

const execute = promisify(execFile);

export interface ProjectScriptCheck {
  scriptPath: string;
  checked: boolean;
  valid?: boolean;
  errorCount?: number;
  errors?: ScriptDiagnostic[];
  error?: string;
  hint?: string;
}

async function checkBatch(executable: string, validator: string, project: string, resources: string[], diagnosticLimit?: number) {
  const marker = 'MCP_VALIDATE_' + randomUUID();
  const reports: Omit<ProjectScriptCheck, 'scriptPath'>[] = [];
  let stderr: string;
  let incomplete = 'Godot did not complete the script check';
  try {
    ({ stderr } = await execute(executable, ['--headless', '--path', project, '--script', validator, '--', marker, ...resources],
      { timeout: 30000, maxBuffer: 16 * 1024 * 1024, windowsHide: true }));
  } catch (error) {
    const failure = error as Error & { stderr?: string; signal?: string; killed?: boolean; code?: string };
    stderr = failure.stderr ?? '';
    incomplete = failure.killed || failure.signal || failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
      ? 'Godot timed out or produced too much output'
      : (stderr.trim() || failure.message).split(/\r?\n/).slice(-6).join(' ').slice(-1500);
  }
  const pattern = new RegExp('^' + marker + ' (\\d+) BEGIN\\r?\\n([\\s\\S]*?)^' + marker + ' \\1 END (valid|invalid|unloaded)\\r?$', 'gm');
  for (const match of stderr.matchAll(pattern)) {
    const index = reports.length;
    if (Number(match[1]) !== index) break;
    const compilerOutput = match[2].replace(/^SCRIPT ERROR:(?!\s*(?:Parse|Compile) Error:).*$/gm, '');
    const errors = parseGodotScriptDiagnostics(compilerOutput);
    if (errors.length === 0 && match[3] === 'unloaded') {
      reports.push({ checked: false, error: 'Godot could not load ' + resources[index] });
      return reports;
    }
    if (errors.length === 0 && match[3] === 'invalid') {
      errors.push({ file: resources[index], message: 'Godot rejected the script without a diagnostic.' });
    }
    const unresolved = errors.some(({ message }) => /Identifier .+ not declared|Could not find (?:type|base class)/i.test(message));
    const hint = unresolved && !existsSync(join(project, '.godot', 'global_script_class_cache.cfg'))
      ? 'If the missing name is a project class_name, run import_project_assets to build the Godot class cache, then validate again.'
      : undefined;
    reports.push({ checked: true, valid: !errors.length, errorCount: errors.length, errors: errors.slice(0, diagnosticLimit), hint });
    if (errors.length) return reports;
  }
  while (reports.length < resources.length) reports.push({ checked: false, error: incomplete });
  return reports;
}

export async function checkGdScripts(executable: string, validator: string, project: string, paths: string[], diagnosticLimit?: number) {
  const checks: ProjectScriptCheck[] = [];
  const resources = paths.map(path => 'res://' + relative(project, resolveProjectFile(project, path)).split(sep).join('/'));
  for (let start = 0; start < resources.length;) {
    let end = start + 1;
    let characters = resources[start].length + 3;
    while (end < resources.length && end - start < 32 && characters + resources[end].length < 16000) {
      characters += resources[end].length + 3;
      end++;
    }
    const batch = await checkBatch(executable, validator, project, resources.slice(start, end), diagnosticLimit);
    checks.push(...batch.map((report, index) => ({ scriptPath: paths[start + index], ...report })));
    start += batch.length;
  }
  return checks;
}
