import { createServer, type Server, type Socket } from 'node:net';
import { afterEach, expect, it } from 'vitest';
import { GodotServer } from '../src/index.js';

// A stand-in for the game's interaction server, answering each request line with handler(request).
async function fakeGame(respond: (socket: Socket, requests: { command: string; id: number }[]) => void) {
  const tcp = createServer(socket => {
    let pending = '';
    socket.setEncoding('utf8');
    socket.on('data', (data: string) => {
      pending += data;
      const lines = pending.split('\n');
      pending = lines.pop()!;
      respond(socket, lines.filter(Boolean).map(line => JSON.parse(line)));
    });
  });
  await new Promise<void>(resolve => tcp.listen(0, '127.0.0.1', resolve));
  return tcp;
}

let tcp: Server | undefined;
let server: any;
afterEach(async () => {
  server?.disconnectFromGame();
  await new Promise(resolve => tcp ? tcp.close(resolve) : resolve(undefined));
  tcp = undefined;
});

// timeoutMs null: connect the way run_project does without waitForBridge.
async function connect(game: Server, timeoutMs: number | null = 5000) {
  const address = game.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  server = new GodotServer();
  const run = { port: address.port, connectionAbort: new AbortController() };
  server.activeProcess = run;
  expect(await server.connectToGame(run, timeoutMs ?? undefined)).toBe(true);
}

it('connects as soon as the game listens, without a fixed wait first', async () => {
  tcp = await fakeGame(() => {});
  const started = performance.now();
  await connect(tcp, null);
  expect(performance.now() - started).toBeLessThan(1000);
});

it('reassembles a large response that arrives in many chunks, including a split multi-byte character', async () => {
  const image = 'é😀'.repeat(200_000);
  tcp = await fakeGame((socket, requests) => {
    for (const { id } of requests) {
      const bytes = Buffer.from(JSON.stringify({ id, result: { image } }) + '\r\n');
      // 999-byte pieces split UTF-8 sequences and never line up with the JSON.
      for (let at = 0; at < bytes.length; at += 999) socket.write(bytes.subarray(at, at + 999));
    }
  });
  await connect(tcp);
  const response = await server.sendGameCommand('screenshot', {}, 20_000);
  expect(response.result.image).toBe(image);
});

it('matches several responses that arrive in one chunk, out of order, to their requests', async () => {
  const seen: { command: string; id: number }[] = [];
  tcp = await fakeGame((socket, requests) => {
    seen.push(...requests);
    if (seen.length < 3) return;
    socket.write(seen.reverse().map(({ command, id }) => JSON.stringify({ id, result: command })).join('\n') + '\n\n');
  });
  await connect(tcp);
  const answers = await Promise.all(['a', 'b', 'c'].map(command => server.sendGameCommand(command)));
  expect(answers.map((answer: { result: string }) => answer.result)).toEqual(['a', 'b', 'c']);
});
