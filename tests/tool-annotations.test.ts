import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { GodotServer } from '../src/index.js';
import { ADDITIVE, DESTRUCTIVE, READ_ONLY, SPEC_DEFAULTS, effectiveAnnotations } from '../src/tool-annotations.js';

async function connect(toolMode: 'full' | 'compact' = 'full') {
  const listeners = process.listeners('SIGINT');
  const server: any = new GodotServer({ toolMode });
  const added = process.listeners('SIGINT').filter(listener => !listeners.includes(listener));
  const client = new Client({ name: 'annotation-test', version: '1.0.0' });
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    async close() {
      await client.close();
      await server.server.close();
      for (const listener of added) process.removeListener('SIGINT', listener);
    },
  };
}

describe('tool annotations', () => {
  let session: Awaited<ReturnType<typeof connect>>;
  let tools: any[];
  const byName = (name: string) => effectiveAnnotations(tools.find(tool => tool.name === name)?.annotations);

  beforeAll(async () => {
    session = await connect();
    tools = (await session.client.listTools()).tools;
  });
  afterAll(async () => session.close());

  it('sends only the hints that differ from the spec defaults', () => {
    for (const tool of tools) {
      for (const [key, value] of Object.entries(tool.annotations ?? {})) {
        expect(Object.keys(SPEC_DEFAULTS), tool.name).toContain(key);
        expect(value, `${tool.name}.${key} repeats the spec default`).not.toBe(SPEC_DEFAULTS[key as keyof typeof SPEC_DEFAULTS]);
      }
      // destructiveHint is meaningless for a read-only tool, so it is left out.
      if (tool.annotations?.readOnlyHint) expect(tool.annotations, tool.name).not.toHaveProperty('destructiveHint');
    }
    expect(tools.filter(tool => tool.annotations).length).toBeGreaterThan(150);
  });

  // About 10 KB on an 83 KB list, mostly openWorldHint: false. Clients that load every definition pay this per request.
  it('keeps the annotations under 12% of the tool list size', () => {
    const size = (value: unknown) => JSON.stringify(value).length;
    const hints = tools.reduce((total, tool) => total + (tool.annotations ? size(tool.annotations) + 16 : 0), 0);
    expect(hints / size(tools)).toBeLessThan(0.12);
  });

  it('classifies every non-runtime tool exactly once and lists no unknown tools', () => {
    const names = new Set(tools.map(tool => tool.name));
    for (const name of names) {
      if (name.startsWith('game_')) continue;
      const sets = [READ_ONLY, ADDITIVE, DESTRUCTIVE].filter(set => set.has(name));
      expect(sets.length, `${name} must be in exactly one of READ_ONLY, ADDITIVE, DESTRUCTIVE`).toBe(1);
    }
    for (const set of [READ_ONLY, ADDITIVE, DESTRUCTIVE]) {
      for (const name of set) expect(names.has(name), `${name} is classified but not advertised`).toBe(true);
    }
    expect([...READ_ONLY].filter(name => DESTRUCTIVE.has(name) || ADDITIVE.has(name))).toEqual([]);
  });

  it('marks representative tools correctly', () => {
    expect(byName('read_file')).toMatchObject({ readOnlyHint: true, idempotentHint: true, destructiveHint: false });
    expect(byName('get_debug_output')).toMatchObject({ readOnlyHint: true, idempotentHint: false });
    expect(byName('delete_file')).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true });
    expect(byName('add_node')).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
    expect(byName('game_set_property')).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true });
    expect(byName('game_http_request')).toMatchObject({ destructiveHint: true, openWorldHint: true });
    expect(byName('write_file')).toMatchObject({ openWorldHint: false });
  });

  it('sends server instructions that only name real tools', () => {
    const instructions = session.client.getInstructions();
    expect(instructions).toBeTruthy();
    expect(instructions!.length).toBeLessThan(4000);
    const named = [...instructions!.matchAll(/`([a-z][a-z0-9_]+)`/g)].map(match => match[1]);
    expect(named.length).toBeGreaterThan(5);
    const names = new Set(tools.map(tool => tool.name));
    for (const name of named) expect(names.has(name), `instructions mention unknown tool ${name}`).toBe(true);
  });
});

describe('compact mode annotations', () => {
  it('annotates the two routing tools and tells the agent to start from the catalog', async () => {
    const session = await connect('compact');
    try {
      const { tools } = await session.client.listTools();
      const catalog = tools.find(tool => tool.name === 'godot_catalog');
      const call = tools.find(tool => tool.name === 'godot_call');
      expect(effectiveAnnotations(catalog?.annotations)).toMatchObject({ readOnlyHint: true, idempotentHint: true, openWorldHint: false });
      // godot_call can run any operation, so it keeps the cautious spec defaults.
      expect(call).not.toHaveProperty('annotations');
      expect(session.client.getInstructions()).toContain('godot_catalog');
    } finally {
      await session.close();
    }
  });
});
