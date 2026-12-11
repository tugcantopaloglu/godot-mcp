import type { ToolMode } from './tool-catalog.js';

/**
 * Sent to the client in the initialize result. Clients that defer tool definitions show this
 * text before any schema, so it carries the workflow rules an agent needs first.
 * Every name in backticks must be a tool the mode advertises (tests/tool-annotations.test.ts).
 */
const WORKFLOW = `Godot MCP drives Godot 4 projects. Tools take projectPath, the folder that holds project.godot; file paths are relative to it or start with res://.

Work in short, verified steps:
- Before using an engine class or method you are unsure of, check the installed engine with \`lookup_godot_api\`. Write Godot 4 APIs, not Godot 3 names (CharacterBody2D, not KinematicBody2D).
- Edit scenes with the scene tools (\`create_scene\`, \`add_node\`, \`modify_scene_node\`) rather than writing .tscn text by hand; they keep resource IDs and UIDs valid. For several edits, \`batch_scene_operations\` runs them in one Godot launch. When the scene is open in the user's Godot editor, edit it with \`editor_edit\` instead (set up once with \`editor_bridge\`), so the editor's copy stays current and Ctrl+Z undoes the change.
- After writing GDScript, run \`validate_scripts\`; after changing C#, run \`dotnet_build\` for compiler errors. Run \`get_project_diagnostics\` for a project-wide check and \`run_project_tests\` when the project has tests.
- To find where GDScript code is defined or used, ask \`gdscript_lsp\` instead of searching text. Rename with \`gdscript_rename\`, which previews until apply is true.
- To see the game, start it with \`run_project\`, then use the game_* tools (\`game_screenshot\`, \`game_click\`, \`game_get_scene_tree\`); they need that running game. Read output with \`get_debug_output\` and stop with \`stop_project\`. To check motion or animation frame by frame, \`capture_movie\` records frames at a fixed frame rate.`;

const COMPACT = `This server is in compact mode: call \`godot_catalog\` to list operations or show their parameters, then run one with \`godot_call\` (op plus params). Every operation named below is an op for \`godot_call\`.`;

export function serverInstructions(mode: ToolMode): string {
  return mode === 'compact' ? `${COMPACT}\n\n${WORKFLOW.replace(/`(?!godot_)([a-z][a-z0-9_]+)`/g, '$1')}` : WORKFLOW;
}
