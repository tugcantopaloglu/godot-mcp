import { McpError } from '@modelcontextprotocol/sdk/types.js';
import { godotClassNames, godotClassReference } from './godot-api.js';
import { serverInstructions } from './server-instructions.js';
import type { ToolMode } from './tool-catalog.js';

/**
 * MCP resources: context a user attaches by name, such as an @-mention in the client.
 * godot://guide/workflow is the server's workflow guide, for clients that do not show the
 * initialize instructions. godot://api/{className} is the reference for one engine class,
 * read from the installed Godot, with class names offered as completions.
 */

export const GUIDE_URI = 'godot://guide/workflow';
export const API_TEMPLATE = 'godot://api/{className}';
const API_URI = /^godot:\/\/api\/([A-Za-z_][A-Za-z0-9_]{0,127})$/;
const RESOURCE_NOT_FOUND = -32002;

export function listResources() {
  return [{
    uri: GUIDE_URI,
    name: 'workflow',
    title: 'Godot MCP workflow',
    description: 'How to use this server: which tools to use for scenes, scripts, checks and the running game',
    mimeType: 'text/markdown',
  }];
}

export function listResourceTemplates() {
  return [{
    uriTemplate: API_TEMPLATE,
    name: 'class_reference',
    title: 'Godot class reference',
    description: 'Properties, methods and signals of an engine class, from the installed Godot',
    mimeType: 'text/markdown',
  }];
}

export async function readResource(uri: string, mode: ToolMode, executable: () => Promise<string>) {
  if (uri === GUIDE_URI) {
    return { contents: [{ uri, mimeType: 'text/markdown', text: serverInstructions(mode) }] };
  }
  const api = API_URI.exec(uri);
  if (api) {
    let reference;
    try {
      reference = await godotClassReference(await executable(), api[1]);
    } catch (error: unknown) {
      throw new McpError(RESOURCE_NOT_FOUND, error instanceof Error ? error.message : String(error), { uri });
    }
    return { contents: [{ uri: `godot://api/${reference.name}`, mimeType: 'text/markdown', text: reference.markdown }] };
  }
  throw new McpError(RESOURCE_NOT_FOUND, `Unknown resource: ${uri}. Read ${GUIDE_URI} or godot://api/<ClassName>.`, { uri });
}

/** Completions for the className in godot://api/{className}. */
export async function completeResourceArgument(uri: string, argument: string, value: string, executable: () => Promise<string>) {
  if (uri !== API_TEMPLATE || argument !== 'className' || !/^[A-Za-z0-9_]{0,128}$/.test(value)) {
    return { completion: { values: [] as string[], hasMore: false } };
  }
  const names = await godotClassNames(await executable(), value, 101);
  return { completion: { values: names.slice(0, 100), hasMore: names.length > 100 } };
}
