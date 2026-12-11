/**
 * MCP tool annotations. Clients read these hints to decide which calls may run in parallel,
 * which may be retried, and which need confirmation. The hints are conservative: a tool that
 * can overwrite or delete project files in any of its actions is marked destructive.
 *
 * Every tool that is not a runtime `game_*` tool must appear in exactly one of READ_ONLY,
 * ADDITIVE or DESTRUCTIVE. tests/tool-annotations.test.ts fails when one is missing.
 */

/** Hint values as the client sees them; fields left out of the wire format take the spec defaults. */
export interface ToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

/** The MCP spec defaults, which are the most cautious values. Fields equal to these are not sent. */
export const SPEC_DEFAULTS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

/** Tools that change nothing: no project files, no game state. */
export const READ_ONLY: ReadonlySet<string> = new Set([
  'get_debug_output', 'get_godot_version', 'lookup_godot_api', 'list_projects', 'get_project_info', 'get_uid',
  'read_scene', 'read_project_settings', 'search_project_text', 'list_project_files', 'read_file',
  'validate_script', 'validate_scripts', 'gdscript_lsp', 'editor_get_state',
  'game_screenshot', 'game_get_ui', 'game_get_scene_tree', 'game_get_property', 'game_get_node_info',
  'game_performance', 'game_wait', 'game_get_nodes_in_group', 'game_find_nodes_by_class', 'game_get_errors',
  'game_get_logs', 'game_get_camera', 'game_raycast', 'game_get_audio', 'game_navigate_path', 'game_input_state',
  'game_list_signals', 'game_await_signal', 'game_os_info',
]);

/** Tools that create things or start processes but never overwrite or delete existing work. */
export const ADDITIVE: ReadonlySet<string> = new Set([
  'launch_editor', 'run_project', 'stop_project', 'capture_movie', 'import_project_assets', 'run_project_tests',
  'get_project_diagnostics', 'create_project', 'create_directory', 'add_node', 'dotnet_build',
]);

/** Tools that can overwrite or delete project files, or reach outside the project. */
export const DESTRUCTIVE: ReadonlySet<string> = new Set([
  'create_scene', 'load_sprite', 'export_mesh_library', 'save_scene', 'update_project_uids', 'modify_scene_node',
  'remove_scene_node', 'modify_project_settings', 'attach_script', 'create_resource', 'write_file', 'delete_file',
  'create_csharp_script', 'manage_autoloads', 'manage_input_map', 'manage_export_presets', 'export_project',
  'rename_file', 'manage_resource', 'create_script', 'manage_scene_signals', 'manage_layers', 'manage_plugins',
  'manage_shader', 'manage_theme_resource', 'set_main_scene', 'manage_scene_structure', 'manage_translations',
  'manage_ci_pipeline', 'manage_docker_export', 'batch_scene_operations', 'gdscript_rename', 'editor_bridge', 'editor_edit',
  // Runtime tools that can write files, run arbitrary code or send requests to other machines.
  'game_eval', 'game_resource', 'game_serialize_state', 'game_script', 'game_remove_node', 'game_http_request',
  'game_websocket', 'game_multiplayer', 'game_rpc',
]);

/** Reads that advance a cursor or wait, so a repeated call returns something different. */
const NON_IDEMPOTENT_READS: ReadonlySet<string> = new Set([
  'get_debug_output', 'game_get_errors', 'game_get_logs', 'game_wait', 'game_await_signal', 'game_screenshot',
  'game_performance',
]);

/** Writes that leave the same result when repeated with the same arguments. */
const IDEMPOTENT_WRITES: ReadonlySet<string> = new Set([
  'stop_project', 'import_project_assets', 'get_project_diagnostics', 'create_directory', 'modify_scene_node',
  'modify_project_settings', 'write_file', 'delete_file', 'set_main_scene', 'update_project_uids',
  'game_set_property', 'game_pause', 'game_time_scale', 'game_window', 'game_process_mode', 'game_world_settings',
  'game_render_settings', 'dotnet_build',
]);

/** Tools that can talk to machines other than this one. */
const OPEN_WORLD: ReadonlySet<string> = new Set([
  'game_eval', 'game_http_request', 'game_websocket', 'game_multiplayer', 'game_rpc',
  // Restores NuGet packages.
  'dotnet_build',
]);

export function isClassified(name: string): boolean {
  return READ_ONLY.has(name) || ADDITIVE.has(name) || DESTRUCTIVE.has(name) || name.startsWith('game_');
}

export function toolAnnotations(name: string): ToolAnnotations {
  const readOnly = READ_ONLY.has(name);
  // An unclassified tool is treated as destructive until it is classified.
  const destructive = DESTRUCTIVE.has(name) || !isClassified(name);
  return {
    readOnlyHint: readOnly,
    destructiveHint: !readOnly && destructive,
    idempotentHint: readOnly ? !NON_IDEMPOTENT_READS.has(name) : IDEMPOTENT_WRITES.has(name),
    openWorldHint: OPEN_WORLD.has(name),
  };
}

/**
 * The hints that differ from the spec defaults. Every tool definition is sent with every
 * tools/list response, so default values are left out to keep the list small.
 */
export function wireAnnotations(hints: ToolAnnotations): Partial<ToolAnnotations> {
  return Object.fromEntries(
    (Object.keys(SPEC_DEFAULTS) as (keyof ToolAnnotations)[])
      .filter(key => hints[key] !== SPEC_DEFAULTS[key] && !(key === 'destructiveHint' && hints.readOnlyHint))
      .map(key => [key, hints[key]]),
  );
}

/** Fill in the spec defaults for fields a tool definition leaves out. */
export function effectiveAnnotations(annotations: Partial<ToolAnnotations> | undefined): ToolAnnotations {
  const hints = { ...SPEC_DEFAULTS, ...annotations };
  // The spec applies destructiveHint only when readOnlyHint is false.
  return hints.readOnlyHint ? { ...hints, destructiveHint: false } : hints;
}

export function annotateTools<T extends { name: string }>(tools: T[]): (T & { annotations?: Partial<ToolAnnotations> })[] {
  return tools.map(tool => {
    const annotations = wireAnnotations(toolAnnotations(tool.name));
    return Object.keys(annotations).length ? { ...tool, annotations } : tool;
  });
}
