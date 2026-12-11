import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The engine tests start several headless editors in parallel. Where this Godot version has never run
// (always the case in CI), they race to create the editor settings and the editor doc cache, and one of
// them can crash. Starting the editor once beforehand creates those files before any test runs.
// That first start can itself crash on a cold profile (seen after switching between 4.7 and 4.8, which
// share the editor settings); the next start then succeeds, so the warm-up tries up to three times.
export default function setup(): void {
  const engine = process.env.GODOT_SMOKE_PATH;
  if (!engine) return;
  const project = mkdtempSync(join(tmpdir(), 'godot-mcp-warmup-'));
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    const failures: string[] = [];
    for (let attempt = 1; attempt <= 3; attempt++) {
      const result = spawnSync(engine, ['--headless', '--editor', '--quit', '--path', project], {
        encoding: 'utf8',
        timeout: 120000,
      });
      if (result.error) throw result.error;
      if (result.status === 0) return;
      failures.push(`attempt ${attempt} exited with code ${result.status}:\n${result.stderr}`);
    }
    throw new Error(`Godot editor warm-up failed:\n${failures.join('\n')}`);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}
