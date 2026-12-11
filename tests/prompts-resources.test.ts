import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/client';
import { GodotServer } from '../src/index.js';
import { promptToolNames } from '../src/prompts.js';
import { serverInstructions } from '../src/server-instructions.js';
import type { ToolMode } from '../src/tool-catalog.js';

async function connect(toolMode: ToolMode) {
  const client = new Client({ name: 'prompts-test', version: '1.0.0' });
  const listeners = process.listeners('SIGINT');
  const server: any = new GodotServer({ toolMode, godotPath: process.env.GODOT_SMOKE_PATH });
  const added = process.listeners('SIGINT').filter(listener => !listeners.includes(listener));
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

describe('prompts and resources', () => {
  let full: Awaited<ReturnType<typeof connect>>;
  let compact: Awaited<ReturnType<typeof connect>>;

  beforeAll(async () => {
    full = await connect('full');
    compact = await connect('compact');
  });

  afterAll(async () => {
    await full.close();
    await compact.close();
  });

  it('declares resources, prompts and completions', () => {
    expect(full.client.getServerCapabilities()).toMatchObject({ tools: {}, resources: {}, prompts: {}, completions: {} });
  });

  it('lists the workflow prompts with their arguments', async () => {
    const { prompts } = await full.client.listPrompts();
    expect(prompts.map(prompt => prompt.name)).toEqual(['implement_feature', 'fix_errors', 'review_scene', 'rename_symbol', 'check_motion']);
    for (const prompt of prompts) {
      expect(prompt.description).toBeTruthy();
      expect(prompt.arguments?.find(arg => arg.name === 'projectPath')?.required).toBe(true);
    }
    expect(prompts.find(prompt => prompt.name === 'fix_errors')?.arguments?.find(arg => arg.name === 'details')?.required).toBeFalsy();
  });

  it('names only tools the server has', async () => {
    const { tools } = await full.client.listTools();
    const names = new Set(tools.map(tool => tool.name));
    const used = promptToolNames();
    expect(used.length).toBeGreaterThan(15);
    expect(used.filter(name => !names.has(name))).toEqual([]);
  });

  it('fills a prompt with its arguments, leaving optional ones out', async () => {
    const result = await full.client.getPrompt({ name: 'implement_feature', arguments: { projectPath: 'C:/games/demo', feature: 'a double jump' } });
    const [message] = result.messages;
    expect(message.role).toBe('user');
    const text = (message.content as { text: string }).text;
    expect(text).toContain('a double jump');
    expect(text).toContain('The project is at C:/games/demo.');
    expect(text).toContain('`validate_scripts`');

    const plain = await full.client.getPrompt({ name: 'fix_errors', arguments: { projectPath: '/p' } });
    expect((plain.messages[0].content as { text: string }).text).not.toContain('Start from this report');
    const detailed = await full.client.getPrompt({ name: 'fix_errors', arguments: { projectPath: '/p', details: 'Invalid call to move_and_slide' } });
    expect((detailed.messages[0].content as { text: string }).text).toContain('Start from this report: Invalid call to move_and_slide');
  });

  it('rejects a prompt without its required arguments, or an unknown prompt', async () => {
    await expect(full.client.getPrompt({ name: 'rename_symbol', arguments: { projectPath: '/p', scriptPath: 'a.gd', symbol: 'x' } }))
      .rejects.toThrow(/rename_symbol needs newName/);
    await expect(full.client.getPrompt({ name: 'make_game', arguments: {} })).rejects.toThrow(/Unknown prompt: make_game/);
  });

  it('points compact mode at godot_call', async () => {
    const result = await compact.client.getPrompt({ name: 'check_motion', arguments: { projectPath: '/p', expectation: 'the door slides open' } });
    const text = (result.messages[0].content as { text: string }).text;
    expect(text.startsWith('This server is in compact mode')).toBe(true);
    expect(text).toContain('Record it with capture_movie');
    expect([...text.matchAll(/`([a-z_]+)`/g)].map(match => match[1]).every(name => name.startsWith('godot_'))).toBe(true);
  });

  it('serves the workflow guide for each mode', async () => {
    const { resources } = await full.client.listResources();
    expect(resources).toEqual([expect.objectContaining({ uri: 'godot://guide/workflow', mimeType: 'text/markdown' })]);
    const guide = await full.client.readResource({ uri: 'godot://guide/workflow' });
    expect(guide.contents).toEqual([{ uri: 'godot://guide/workflow', mimeType: 'text/markdown', text: serverInstructions('full') }]);
    const compactGuide = await compact.client.readResource({ uri: 'godot://guide/workflow' });
    expect((compactGuide.contents[0] as { text: string }).text).toBe(serverInstructions('compact'));
  });

  it('offers the class reference template and rejects unknown resources', async () => {
    const { resourceTemplates } = await full.client.listResourceTemplates();
    expect(resourceTemplates).toEqual([expect.objectContaining({ uriTemplate: 'godot://api/{className}', mimeType: 'text/markdown' })]);
    // The 2026-07-28 spec answers a missing resource with Invalid Params (-32602), not -32002.
    await expect(full.client.readResource({ uri: 'godot://api/Node.add_child' })).rejects.toMatchObject({ code: -32602 });
    await expect(full.client.readResource({ uri: 'file:///etc/passwd' }))
      .rejects.toMatchObject({ code: -32602, message: expect.stringContaining('Unknown resource: file:///etc/passwd') });
  });

  it('completes nothing outside the class reference template', async () => {
    const result = await full.client.complete({ ref: { type: 'ref/prompt', name: 'fix_errors' }, argument: { name: 'projectPath', value: 'C:' } });
    expect(result.completion.values).toEqual([]);
  });

  describe.skipIf(!process.env.GODOT_SMOKE_PATH)('with the engine', () => {
    it('renders a class reference from the installed Godot', async () => {
      const result = await full.client.readResource({ uri: 'godot://api/characterbody2d' });
      const [content] = result.contents as { uri: string; text: string }[];
      expect(content.uri).toBe('godot://api/CharacterBody2D');
      expect(content.text).toMatch(/^# CharacterBody2D\n\nFrom Godot Engine v4\.\d+\S*\.\nInherits: /);
      expect(content.text).toContain('Inherits: PhysicsBody2D < CollisionObject2D < Node2D < CanvasItem < Node < Object.');
      expect(content.text).toContain('## Properties');
      expect(content.text).toMatch(/- `func move_and_slide\(\) -> bool` - /);
      expect(content.text).toContain('Inherited members: see godot://api/PhysicsBody2D.');

      const vector = await full.client.readResource({ uri: 'godot://api/Vector2' });
      expect((vector.contents[0] as { text: string }).text).toContain('A built-in Variant type.');
      await expect(full.client.readResource({ uri: 'godot://api/KinematicBody2D' })).rejects.toThrow(/has no class named KinematicBody2D/);
    }, 120_000);

    it('completes class names', async () => {
      const result = await full.client.complete({ ref: { type: 'ref/resource', uri: 'godot://api/{className}' }, argument: { name: 'className', value: 'CharacterB' } });
      expect(result.completion.values).toEqual(['CharacterBody2D', 'CharacterBody3D']);
      const many = await full.client.complete({ ref: { type: 'ref/resource', uri: 'godot://api/{className}' }, argument: { name: 'className', value: '' } });
      expect(many.completion.values).toHaveLength(100);
      expect(many.completion.hasMore).toBe(true);
    }, 120_000);
  });
});
