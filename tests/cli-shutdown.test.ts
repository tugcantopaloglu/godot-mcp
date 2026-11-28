import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

const execute = promisify(execFile);
const entry = new URL('../build/index.js', import.meta.url).href;

it.each(['EOF', 'SIGINT', 'SIGTERM'])('cleans up a stdio session once on %s', async event => {
  const script = `
    import { GodotServer } from ${JSON.stringify(entry)};
    const counts = () => ['SIGINT', 'SIGTERM'].map(signal => process.listenerCount(signal));
    const baseline = counts();
    const instance = new GodotServer({ godotPath: process.execPath });
    const constructed = counts();
    const cleanup = instance.cleanup.bind(instance);
    const resource = setInterval(() => {}, 1000);
    let cleanups = 0;
    instance.cleanup = async () => {
      cleanups++;
      await cleanup();
      clearInterval(resource);
    };
    await instance.run();
    process.once('beforeExit', () => {
      console.log(JSON.stringify({ baseline, constructed, closed: counts(), cleanups }));
    });
    const event = process.argv[1];
    if (event !== 'EOF') {
      process.emit(event);
      process.emit(event);
    }
  `;
  const result = execute(process.execPath, ['--input-type=module', '-e', script, event], {
    timeout: 10000, killSignal: 'SIGKILL',
  });
  if (event === 'EOF') result.child.stdin!.end();
  const { stdout } = await result;
  const { baseline, constructed, closed, cleanups } = JSON.parse(stdout);
  expect(constructed).toEqual(baseline);
  expect(closed).toEqual(baseline);
  expect(cleanups).toBe(1);
}, 15000);
