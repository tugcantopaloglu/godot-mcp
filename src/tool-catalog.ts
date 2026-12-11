import { normalizeParameters } from './utils.js';

/**
 * Compact tool mode: the server advertises two tools instead of one per operation.
 * godot_catalog finds operations and prints their parameters, godot_call runs one.
 * Catalog output is plain text built to cost as few tokens as possible.
 */

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, any>;
  annotations?: object;
}

export type ToolMode = 'full' | 'compact';

export const CATALOG_TOOL = 'godot_catalog';
export const CALL_TOOL = 'godot_call';

// Every operation belongs to exactly one domain. tests/compact-mode.test.ts fails when one is missing.
export const TOOL_DOMAINS: Record<string, readonly string[]> = {
  core: ['launch_editor', 'run_project', 'get_debug_output', 'stop_project', 'capture_movie', 'get_godot_version', 'lookup_godot_api', 'list_projects', 'get_project_info'],
  project: ['create_project', 'create_csharp_script', 'import_project_assets', 'read_project_settings', 'modify_project_settings', 'list_project_files', 'manage_autoloads', 'manage_input_map', 'manage_export_presets', 'export_project', 'manage_layers', 'manage_plugins', 'set_main_scene', 'manage_ci_pipeline', 'manage_docker_export', 'editor_bridge'],
  scene: ['create_scene', 'add_node', 'load_sprite', 'export_mesh_library', 'save_scene', 'get_uid', 'update_project_uids', 'read_scene', 'modify_scene_node', 'remove_scene_node', 'attach_script', 'create_resource', 'manage_scene_signals', 'manage_scene_structure', 'batch_scene_operations', 'editor_get_state', 'editor_edit'],
  filesystem: ['read_file', 'write_file', 'delete_file', 'create_directory', 'rename_file', 'search_project_text', 'manage_resource', 'create_script', 'manage_shader', 'manage_theme_resource', 'manage_translations'],
  validation: ['validate_script', 'validate_scripts', 'gdscript_lsp', 'gdscript_rename', 'get_project_diagnostics', 'run_project_tests', 'dotnet_build'],
  runtime: ['game_screenshot', 'game_click', 'game_key_press', 'game_mouse_move', 'game_get_ui', 'game_get_scene_tree', 'game_eval', 'game_pause', 'game_performance', 'game_wait', 'game_get_errors', 'game_get_logs', 'game_serialize_state', 'game_resource'],
  node: ['game_get_property', 'game_set_property', 'game_call_method', 'game_get_node_info', 'game_instantiate_scene', 'game_remove_node', 'game_change_scene', 'game_reparent_node', 'game_get_nodes_in_group', 'game_find_nodes_by_class', 'game_spawn_node', 'game_manage_group', 'game_create_timer', 'game_script', 'game_process_mode'],
  input: ['game_key_hold', 'game_key_release', 'game_scroll', 'game_mouse_drag', 'game_gamepad', 'game_touch', 'game_input_state', 'game_input_action'],
  signal: ['game_connect_signal', 'game_disconnect_signal', 'game_emit_signal', 'game_list_signals', 'game_await_signal'],
  animation: ['game_play_animation', 'game_tween_property', 'game_create_animation', 'game_animation_tree', 'game_animation_control', 'game_skeleton_ik', 'game_bone_pose'],
  camera: ['game_get_camera', 'game_set_camera', 'game_camera_attributes', 'game_viewport'],
  physics: ['game_raycast', 'game_add_collision', 'game_physics_body', 'game_create_joint', 'game_physics_2d', 'game_physics_3d', 'game_navigation_3d', 'game_navigate_path'],
  render_2d: ['game_canvas', 'game_canvas_draw', 'game_light_2d', 'game_parallax', 'game_shape_2d', 'game_path_2d', 'game_tilemap', 'game_terrain'],
  render_3d: ['game_csg', 'game_multimesh', 'game_procedural_mesh', 'game_light_3d', 'game_mesh_instance', 'game_gridmap', 'game_3d_effects', 'game_gi', 'game_path_3d', 'game_sky', 'game_set_shader_param', 'game_set_particles', 'game_environment', 'game_visual_shader', 'game_render_settings', 'game_debug_draw'],
  audio: ['game_get_audio', 'game_audio_play', 'game_audio_bus', 'game_audio_effect', 'game_audio_bus_layout', 'game_audio_spatial'],
  ui: ['game_ui_theme', 'game_ui_control', 'game_ui_text', 'game_ui_popup', 'game_ui_tree', 'game_ui_item_list', 'game_ui_tabs', 'game_ui_menu', 'game_ui_range'],
  network: ['game_http_request', 'game_websocket', 'game_multiplayer', 'game_rpc'],
  system: ['game_window', 'game_os_info', 'game_time_scale', 'game_world_settings', 'game_locale', 'game_video'],
};

export const COMPACT_TOOLS: ToolDefinition[] = [
  {
    name: CATALOG_TOOL,
    description: 'List Godot operations. No arguments: every op name by domain. Pass ops to get their parameters.',
    inputSchema: {
      type: 'object',
      properties: {
        ops: { type: 'array', items: { type: 'string' }, description: 'Op names to show parameters for' },
        query: { type: 'string', description: 'Words to find in op names, descriptions and domains' },
      },
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: CALL_TOOL,
    description: 'Run one Godot operation. Names and parameters come from godot_catalog.',
    inputSchema: {
      type: 'object',
      properties: {
        op: { type: 'string' },
        params: { type: 'object' },
      },
      required: ['op'],
    },
    // godot_call can run any operation, so it keeps the spec defaults, which are the most cautious hints.
  },
];

export function parseToolMode(value: string | undefined): ToolMode {
  const mode = (value ?? '').trim().toLowerCase();
  if (mode === 'compact') return 'compact';
  if (mode && mode !== 'full') console.error(`[SERVER] Unknown GODOT_MCP_TOOL_MODE "${value}", using "full". Valid values: full, compact.`);
  return 'full';
}

/** Render a JSON schema as a short TypeScript-like type, for example `{x:number,y:number}[]`. */
export function renderType(schema: any): string {
  if (!schema || typeof schema !== 'object') return 'any';
  if (Array.isArray(schema.enum)) return schema.enum.map((value: unknown) => JSON.stringify(value)).join('|');
  if (schema.type === 'array') {
    const item = renderType(schema.items);
    const size = schema.minItems !== undefined && schema.minItems === schema.maxItems ? String(schema.minItems) : '';
    return (item.includes('|') ? `(${item})` : item) + `[${size}]`;
  }
  if (schema.type === 'object') {
    const properties = Object.entries(schema.properties ?? {});
    if (properties.length === 0) return 'object';
    const required: string[] = schema.required ?? [];
    return '{' + properties.map(([key, value]) => key + (required.includes(key) ? '' : '?') + ':' + renderType(value)).join(',') + '}';
  }
  return typeof schema.type === 'string' ? schema.type : 'any';
}

function renderConstraints(schema: any): string {
  const parts: string[] = [];
  if (schema.default !== undefined) parts.push('=' + (typeof schema.default === 'string' ? schema.default : JSON.stringify(schema.default)));
  const bounds = (unit: string, min: unknown, max: unknown) => {
    if (min !== undefined && max !== undefined) parts.push(`${unit}${min}..${max}`);
    else if (min !== undefined) parts.push(`${unit}>=${min}`);
    else if (max !== undefined) parts.push(`${unit}<=${max}`);
  };
  bounds('', schema.minimum, schema.maximum);
  bounds('length', schema.minLength, schema.maxLength);
  if (schema.type === 'array' && schema.minItems !== schema.maxItems) bounds('items', schema.minItems, schema.maxItems);
  return parts.length ? ' ' + parts.join(' ') : '';
}

/**
 * One operation as text: a title line, then one line per parameter.
 * A trailing `*` on the parameter name marks it as required.
 */
export function renderSignature(tool: ToolDefinition): string {
  const required: string[] = tool.inputSchema.required ?? [];
  const lines = [`${tool.name}: ${tool.description}`];
  for (const [key, schema] of Object.entries<any>(tool.inputSchema.properties ?? {})) {
    const description = schema?.description ? ': ' + schema.description : '';
    lines.push(` ${key}${required.includes(key) ? '*' : ''} ${renderType(schema)}${renderConstraints(schema ?? {})}${description}`);
  }
  return lines.join('\n');
}

function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    previous = current;
  }
  return previous[b.length];
}

const camelCase = (key: string) => key.replace(/_([a-z0-9])/g, (_, letter: string) => letter.toUpperCase());

export class ToolCatalog {
  private readonly tools = new Map<string, ToolDefinition>();
  private readonly domainOf = new Map<string, string>();

  constructor(definitions: ToolDefinition[]) {
    for (const tool of definitions) this.tools.set(tool.name, tool);
    for (const [domain, names] of Object.entries(TOOL_DOMAINS)) {
      for (const name of names) if (this.tools.has(name)) this.domainOf.set(name, domain);
    }
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  /** Domains with the operations that exist, plus an `other` group for any operation without a domain. */
  domains(): [string, string[]][] {
    const groups = new Map<string, string[]>(Object.keys(TOOL_DOMAINS).map(domain => [domain, []]));
    for (const name of this.tools.keys()) {
      const domain = this.domainOf.get(name) ?? 'other';
      groups.set(domain, [...(groups.get(domain) ?? []), name]);
    }
    for (const [domain, names] of groups) {
      const order = TOOL_DOMAINS[domain] ?? [];
      names.sort((a, b) => order.indexOf(a) - order.indexOf(b));
    }
    return [...groups].filter(([, names]) => names.length > 0);
  }

  signature(name: string): string {
    return renderSignature(this.tools.get(name)!);
  }

  /** Operation names close to an unknown one: typos first, then names that share a word. */
  suggest(name: string, limit = 5): string[] {
    const wanted = name.toLowerCase();
    const words = wanted.split(/[^a-z0-9]+/).filter(word => word.length > 2 && word !== 'game' && word !== 'manage');
    return [...this.tools.keys()]
      .map(candidate => {
        const distance = editDistance(wanted, candidate);
        const shared = words.filter(word => candidate.includes(word)).length;
        const close = distance <= Math.max(2, Math.floor(wanted.length / 4));
        return { candidate, distance, shared, close };
      })
      .filter(entry => entry.close || entry.shared > 0)
      .sort((a, b) => Number(b.close) - Number(a.close) || b.shared - a.shared || a.distance - b.distance)
      .slice(0, limit)
      .map(entry => entry.candidate);
  }

  private unknownOp(name: string): string {
    const similar = this.suggest(name);
    return `Unknown op "${name}".` + (similar.length ? ` Similar: ${similar.join(', ')}.` : ` Call ${CATALOG_TOOL} to list ops.`);
  }

  /** The godot_catalog tool. */
  describe(args: any): { text: string; isError?: boolean } {
    const { ops, query } = args ?? {};
    if (ops !== undefined) {
      const names: unknown[] = Array.isArray(ops) ? ops : [ops];
      if (names.length === 0 || names.some(name => typeof name !== 'string')) return { text: 'ops must be a list of op names.', isError: true };
      const blocks = (names as string[]).map(name => this.tools.has(name) ? this.signature(name) : this.unknownOp(name));
      return { text: `* = required. Run with ${CALL_TOOL} {op, params}.\n` + blocks.join('\n') };
    }
    if (query !== undefined) {
      if (typeof query !== 'string' || !query.trim()) return { text: 'query must be a non-empty string.', isError: true };
      // A query word matches an op by name, description or domain, so a domain name lists that domain.
      const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
      const scored = [...this.tools.values()].map(tool => {
        const name = tool.name.toLowerCase();
        const domain = this.domainOf.get(tool.name) ?? 'other';
        const text = `${name} ${tool.description.toLowerCase()} ${domain}`;
        return {
          tool,
          hits: terms.filter(term => text.includes(term)).length,
          named: terms.filter(term => name.includes(term) || domain === term).length,
        };
      });
      // Ops that match every word win; partial matches are only shown when nothing matches them all.
      const most = Math.max(...scored.map(match => match.hits));
      if (most === 0) return { text: `No ops match "${query}". Call ${CATALOG_TOOL} without arguments to list all ops.` };
      const matches = scored.filter(match => match.hits === most).sort((a, b) => b.named - a.named).slice(0, 30);
      return { text: matches.map(({ tool }) => `${tool.name}: ${tool.description}`).join('\n') };
    }
    const lines = this.domains().map(([name, names]) => `${name}: ${names.join(' ')}`);
    return { text: `${this.tools.size} ops by domain. ${CATALOG_TOOL} {ops:[...]} shows parameters, ${CALL_TOOL} {op, params} runs one.\n` + lines.join('\n') };
  }

  /** Resolve a godot_call request to an operation and its parameters, or explain what is wrong with it. */
  resolveCall(args: any): { op: string; params: Record<string, unknown> } | { error: string } {
    const { op, params } = args ?? {};
    if (typeof op !== 'string' || !op) return { error: `op is required. Call ${CATALOG_TOOL} to list ops.` };
    if (!this.tools.has(op)) return { error: this.unknownOp(op) };
    if (params !== undefined && params !== null && (typeof params !== 'object' || Array.isArray(params))) {
      return { error: `params must be an object.\n${this.signature(op)}` };
    }
    return { op, params: params ?? {} };
  }

  /**
   * A hint to attach to a godot_call result when the parameters do not fit the schema,
   * so the caller can correct them without another catalog request.
   */
  parameterHint(op: string, params: Record<string, unknown>, failed: boolean): string | null {
    const schema = this.tools.get(op)!.inputSchema;
    const known = Object.keys(schema.properties ?? {});
    const given = Object.keys(normalizeParameters(params));
    const supplied = new Set(given.flatMap(key => [key, camelCase(key)]));
    const missing = failed ? (schema.required ?? []).filter((key: string) => !supplied.has(key)) : [];
    const unknown = given.filter(key => !known.includes(key) && !known.includes(camelCase(key)));
    if (missing.length === 0 && unknown.length === 0) return null;
    const notes = [
      missing.length ? `Missing required params: ${missing.join(', ')}.` : '',
      unknown.length ? `Params not in the schema: ${unknown.join(', ')}.` : '',
    ].filter(Boolean);
    return `${notes.join(' ')}\n${this.signature(op)}`;
  }
}
