import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { COMPACT_TOOLS, TOOL_DOMAINS, ToolCatalog, parseToolMode, renderSignature, renderType } from '../src/tool-catalog.js';

type Result = { isError?: boolean; content: { type: string; text: string }[] };

describe('compact tool mode over MCP', () => {
  const workspace = mkdtempSync(join(tmpdir(), 'godot-mcp-compact-'));
  const allowed = join(workspace, 'allowed');
  const outside = join(workspace, 'outside');
  const project = join(allowed, 'project');
  const servers: any[] = [];
  const clients: Client[] = [];
  let addedListeners: NodeJS.SignalsListener[];
  let compact: Client;
  let full: Client;

  async function connect(server: any) {
    const client = new Client({ name: 'compact-mode-test', version: '1.0.0' });
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.server.connect(serverTransport), client.connect(clientTransport)]);
    servers.push(server);
    clients.push(client);
    return client;
  }

  const call = (client: Client, name: string, args: Record<string, unknown> = {}) =>
    client.callTool({ name, arguments: args }) as Promise<Result>;
  const text = (result: Result) => result.content.map(item => item.text).join('\n');

  beforeAll(async () => {
    for (const directory of [project, outside]) {
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, 'project.godot'), 'config_version=5\n');
      writeFileSync(join(directory, 'notes.txt'), 'first\nsecond\n');
    }
    vi.stubEnv('GODOT_MCP_ALLOWED_DIRS', allowed);
    const { GodotServer } = await import('../src/index.js');
    const listeners = process.listeners('SIGINT');
    compact = await connect(new GodotServer({ toolMode: 'compact' }));
    full = await connect(new GodotServer());
    vi.stubEnv('GODOT_MCP_TOOL_MODE', 'compact');
    const fromEnvironment = await connect(new GodotServer());
    expect((await fromEnvironment.listTools()).tools.map(tool => tool.name)).toEqual(['godot_catalog', 'godot_call']);
    addedListeners = process.listeners('SIGINT').filter(listener => !listeners.includes(listener));
  });

  afterAll(async () => {
    for (const client of clients) await client.close();
    for (const server of servers) await server.server.close();
    for (const listener of addedListeners || []) process.removeListener('SIGINT', listener);
    vi.unstubAllEnvs();
    rmSync(workspace, { recursive: true, force: true });
  });

  it('lists two tools that take a small fraction of the full list', async () => {
    const compactTools = (await compact.listTools()).tools;
    const fullTools = (await full.listTools()).tools;
    expect(compactTools.map(tool => tool.name)).toEqual(['godot_catalog', 'godot_call']);
    expect(fullTools).toHaveLength(165);
    const size = (tools: unknown) => JSON.stringify(tools).length;
    expect(size(compactTools)).toBeLessThan(700);
    expect(size(compactTools) / size(fullTools)).toBeLessThan(0.01);
  });

  it('assigns every operation to exactly one domain', async () => {
    const names = (await full.listTools()).tools.map(tool => tool.name);
    const assigned = Object.values(TOOL_DOMAINS).flat();
    expect([...assigned].sort()).toEqual([...names].sort());
    expect(new Set(assigned).size).toBe(assigned.length);
  });

  it('lists every operation name once when called without arguments', async () => {
    const listing = text(await call(compact, 'godot_catalog'));
    const names = (await full.listTools()).tools.map(tool => tool.name);
    const listed = listing.split('\n').slice(1).flatMap(line => line.slice(line.indexOf(':') + 1).trim().split(' '));
    expect([...listed].sort()).toEqual([...names].sort());
    expect(listing.split('\n').slice(1).map(line => line.split(':')[0])).toEqual(Object.keys(TOOL_DOMAINS));
    expect(listing).not.toContain('other:');
    expect(listing.length).toBeLessThan(3400);
  });

  it('searches names, descriptions and domains, preferring ops that match every word', async () => {
    const names = (result: Result) => text(result).split('\n').map(line => line.split(':')[0]);
    expect(names(await call(compact, 'godot_catalog', { query: 'validation' })).sort()).toEqual([...TOOL_DOMAINS.validation].sort());
    expect(names(await call(compact, 'godot_catalog', { query: 'export presets' }))).toEqual(['manage_export_presets']);
    const audio = names(await call(compact, 'godot_catalog', { query: 'Audio' }));
    expect(audio).toEqual(expect.arrayContaining([...TOOL_DOMAINS.audio]));
    expect(text(await call(compact, 'godot_catalog', { query: 'export zzzz' }))).toContain('export_project: ');
    expect(text(await call(compact, 'godot_catalog', { query: 'zzzz' }))).toContain('No ops match');
    expect((await call(compact, 'godot_catalog', { query: ' ' })).isError).toBe(true);
  });

  it('prints parameters for requested operations and flags unknown names', async () => {
    const signatures = text(await call(compact, 'godot_catalog', { ops: ['read_file', 'game_wait', 'read_fil'] }));
    expect(signatures).toContain('read_file: ');
    expect(signatures).toMatch(/^ projectPath\* string: /m);
    expect(signatures).toMatch(/^ startLine integer >=1: /m);
    expect(signatures).toMatch(/^ frameType "render"\|"physics": /m);
    expect(signatures).toContain('Unknown op "read_fil". Similar: read_file');
  });

  it('runs an operation through godot_call and through its own name', async () => {
    const routed = await call(compact, 'godot_call', { op: 'read_file', params: { projectPath: project, filePath: 'notes.txt', startLine: 2, lineCount: 1 } });
    expect(routed.isError).not.toBe(true);
    expect(text(routed)).toContain('second');
    expect(text(routed)).not.toContain('first');
    const direct = await call(compact, 'read_file', { projectPath: project, filePath: 'notes.txt' });
    expect(text(direct)).toContain('first');
    const fromFullMode = await call(full, 'godot_call', { op: 'read_file', params: { project_path: project, file_path: 'notes.txt' } });
    expect(text(fromFullMode)).toContain('first');
  });

  it('applies the path rules to operations run through godot_call', async () => {
    for (const params of [
      { projectPath: outside, filePath: 'notes.txt', content: 'changed' },
      { project_path: project, file_path: '../outside/notes.txt', content: 'changed' },
    ]) {
      for (const op of ['read_file', 'write_file']) {
        const result = await call(compact, 'godot_call', { op, params });
        expect(result.isError, op).toBe(true);
        expect(text(result)).toContain('outside');
      }
    }
    expect(readFileSync(join(outside, 'notes.txt'), 'utf8')).toBe('first\nsecond\n');
  });

  it('explains a bad call so it can be corrected without another catalog request', async () => {
    const unknownOp = await call(compact, 'godot_call', { op: 'game_screnshot' });
    expect(unknownOp.isError).toBe(true);
    expect(text(unknownOp)).toContain('Unknown op "game_screnshot". Similar: game_screenshot');

    const missingOp = await call(compact, 'godot_call', { params: {} });
    expect(missingOp.isError).toBe(true);
    expect(text(missingOp)).toContain('op is required');

    const badParams = await call(compact, 'godot_call', { op: 'read_file', params: 'notes.txt' });
    expect(badParams.isError).toBe(true);
    expect(text(badParams)).toContain('params must be an object');

    const missing = await call(compact, 'godot_call', { op: 'read_file', params: { projectPath: project } });
    expect(missing.isError).toBe(true);
    expect(text(missing)).toContain('Missing required params: filePath.');
    expect(text(missing)).toMatch(/^ filePath\* string/m);

    const misspelled = await call(compact, 'godot_call', { op: 'read_file', params: { projectPath: project, filePath: 'notes.txt', line_count: 1, lines: 1 } });
    expect(misspelled.isError).not.toBe(true);
    expect(text(misspelled)).toContain('Params not in the schema: lines.');
    expect(text(misspelled)).not.toContain('line_count,');
  });

  it('adds no hint to a well-formed call', async () => {
    const result = await call(compact, 'godot_call', { op: 'read_file', params: { projectPath: project, filePath: 'notes.txt' } });
    expect(result.content).toHaveLength(1);
    const failed = await call(compact, 'godot_call', { op: 'read_file', params: { projectPath: project, filePath: 'missing.txt' } });
    expect(failed.isError).toBe(true);
    expect(failed.content).toHaveLength(1);
  });

  it('returns JSON responses without indentation', async () => {
    const result = await call(compact, 'godot_call', { op: 'list_project_files', params: { projectPath: project } });
    expect(result.isError).not.toBe(true);
    const body = text(result);
    expect(JSON.parse(body).count).toBeGreaterThan(0);
    expect(body).not.toMatch(/\n| {2}"/);
  });
});

describe('tool catalog rendering', () => {
  it('renders schemas as short types', () => {
    expect(renderType({ type: 'string' })).toBe('string');
    expect(renderType({ type: 'string', enum: ['a', 'b'] })).toBe('"a"|"b"');
    expect(renderType({ type: 'array', items: { type: 'string', enum: ['a', 'b'] } })).toBe('("a"|"b")[]');
    expect(renderType({ type: 'array', items: {} })).toBe('any[]');
    expect(renderType({ type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 })).toBe('number[3]');
    expect(renderType({ type: 'array', items: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 } })).toBe('number[2][]');
    expect(renderType({ type: 'object' })).toBe('object');
    expect(renderType({ type: 'object', properties: { x: { type: 'number' }, label: { type: 'string' } }, required: ['x'] })).toBe('{x:number,label?:string}');
    expect(renderType({})).toBe('any');
    expect(renderType(undefined)).toBe('any');
  });

  it('renders a signature with required markers, defaults and bounds', () => {
    expect(renderSignature({
      name: 'sample',
      description: 'Sample operation',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Where' },
          limit: { type: 'integer', minimum: 1, maximum: 200, default: 50, description: 'How many' },
          tags: { type: 'array', items: { type: 'string' }, minItems: 1 },
          strict: { type: 'boolean', default: true },
        },
        required: ['path'],
      },
    })).toBe([
      'sample: Sample operation',
      ' path* string: Where',
      ' limit integer =50 1..200: How many',
      ' tags string[] items>=1',
      ' strict boolean =true',
    ].join('\n'));
  });

  it('groups an operation without a domain under other', () => {
    const catalog = new ToolCatalog([
      { name: 'read_file', description: 'Read', inputSchema: { type: 'object', properties: {} } },
      { name: 'brand_new', description: 'New', inputSchema: { type: 'object', properties: {} } },
    ]);
    expect(catalog.domains()).toEqual([['filesystem', ['read_file']], ['other', ['brand_new']]]);
    expect(catalog.describe({ query: 'other' }).text).toBe('brand_new: New');
    expect(catalog.describe({}).text).toContain('filesystem: read_file\nother: brand_new');
  });

  it('keeps the compact tool schemas valid for strict clients', () => {
    function visit(schema: any) {
      if (!schema || typeof schema !== 'object') return;
      if (schema.type === 'array') expect(schema.items).toBeDefined();
      for (const value of Object.values(schema)) visit(value);
    }
    for (const tool of COMPACT_TOOLS) {
      expect(tool.inputSchema.type).toBe('object');
      visit(tool.inputSchema);
    }
  });

  it('reads the tool mode from text and falls back to full', () => {
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(parseToolMode(undefined)).toBe('full');
    expect(parseToolMode('')).toBe('full');
    expect(parseToolMode(' Compact ')).toBe('compact');
    expect(parseToolMode('full')).toBe('full');
    expect(warn).not.toHaveBeenCalled();
    expect(parseToolMode('tiny')).toBe('full');
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });
});
