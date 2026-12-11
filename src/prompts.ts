import type { ToolMode } from './tool-catalog.js';

/**
 * MCP prompts: workflows a user starts by name, such as a slash command in the client. Each
 * returns one user message that tells the agent which tools to use in which order. Every name
 * in backticks must be a tool the server advertises in full mode (tests/prompts.test.ts).
 */

export interface PromptArgument {
  name: string;
  description: string;
  required?: boolean;
}

interface PromptDefinition {
  name: string;
  title: string;
  description: string;
  arguments: PromptArgument[];
  text(args: Record<string, string>): string;
}

const project = (args: Record<string, string>) => `The project is at ${args.projectPath}.`;

const PROMPTS: PromptDefinition[] = [
  {
    name: 'implement_feature',
    title: 'Implement a feature',
    description: 'Plan, build and verify a gameplay feature in a Godot project',
    arguments: [
      { name: 'projectPath', description: 'Folder that holds project.godot', required: true },
      { name: 'feature', description: 'What the feature should do', required: true },
    ],
    text: args => `Implement this feature in a Godot 4 project: ${args.feature}

${project(args)} Work in short steps and check each one:
1. Read the project with \`get_project_info\` and the scenes you will change with \`read_scene\`. Find the scripts involved with \`gdscript_lsp\` (action symbols, definition or references).
2. Check every engine class and method you are unsure of with \`lookup_godot_api\` before writing it.
3. Change scenes with the scene tools (\`create_scene\`, \`add_node\`, \`modify_scene_node\`, \`attach_script\`), or several at once with \`batch_scene_operations\`. Do not write .tscn text by hand.
4. After writing GDScript, run \`validate_scripts\` and fix every error before going on.
5. Run the game with \`run_project\` and check the feature with \`game_screenshot\`, \`game_get_scene_tree\` and the input tools. Read errors with \`get_debug_output\`, then \`stop_project\`.
6. Finish with \`get_project_diagnostics\`, and \`run_project_tests\` if the project has tests. Report what changed and how you verified it.`,
  },
  {
    name: 'fix_errors',
    title: 'Fix project errors',
    description: 'Find and fix script, scene and runtime errors in a Godot project',
    arguments: [
      { name: 'projectPath', description: 'Folder that holds project.godot', required: true },
      { name: 'details', description: 'An error message or symptom to start from' },
    ],
    text: args => `Find and fix the errors in a Godot 4 project.${args.details ? ` Start from this report: ${args.details}` : ''}

${project(args)}
1. Run \`get_project_diagnostics\` with scope all for import, script and runtime errors, and \`validate_scripts\` for GDScript errors with their lines. For C#, run \`dotnet_build\`.
2. For each error, open the code around it with \`read_file\` and use \`gdscript_lsp\` (definition, references) to see how the failing code is used before changing it.
3. Fix the cause, not the symptom, and keep each change small. Check engine APIs with \`lookup_godot_api\`.
4. Run \`validate_scripts\` again. If the error happened at runtime, reproduce it with \`run_project\` and \`get_debug_output\`, then \`stop_project\`.
5. Repeat until \`get_project_diagnostics\` is clean. Report each error, its cause and the fix.`,
  },
  {
    name: 'review_scene',
    title: 'Review a scene',
    description: 'Check a scene for structural, dependency and script problems',
    arguments: [
      { name: 'projectPath', description: 'Folder that holds project.godot', required: true },
      { name: 'scenePath', description: 'Scene to review, such as res://levels/level_1.tscn', required: true },
    ],
    text: args => `Review the Godot scene ${args.scenePath} and report its problems. Do not change files unless I ask.

${project(args)}
1. Read the node tree with \`read_scene\`.
2. Run \`get_project_diagnostics\` with scenePaths set to this scene, for load errors, broken dependencies and missing UIDs.
3. Validate the scripts attached to its nodes with \`validate_scripts\` (scriptPaths), and list each script's functions and signals with \`gdscript_lsp\` (action symbols).
4. Check signal connections with \`manage_scene_signals\` (action list): every target method should exist in the target node's script.
5. Report problems by severity, each with the node path and a suggested fix.`,
  },
  {
    name: 'rename_symbol',
    title: 'Rename a GDScript symbol',
    description: 'Rename a function, variable, signal or class everywhere it is used',
    arguments: [
      { name: 'projectPath', description: 'Folder that holds project.godot', required: true },
      { name: 'scriptPath', description: 'Script that declares or uses the symbol', required: true },
      { name: 'symbol', description: 'Current name', required: true },
      { name: 'newName', description: 'New name', required: true },
    ],
    text: args => `Rename ${args.symbol} to ${args.newName} in the Godot project, starting from ${args.scriptPath}.

${project(args)}
1. Preview with \`gdscript_rename\` (symbol ${args.symbol}, newName ${args.newName}) without apply. Show me the files and edits.
2. Go through unresolvedMentions: untyped calls, strings such as has_method("${args.symbol}") and scene signal connections are not renamed automatically. Decide for each whether it refers to this symbol.
3. Apply with \`gdscript_rename\` and apply true. Update the mentions that refer to the symbol: scripts with \`write_file\`, scene connections with \`manage_scene_signals\`.
4. Run \`validate_scripts\` and \`get_project_diagnostics\`, and report what changed.`,
  },
  {
    name: 'check_motion',
    title: 'Check motion frame by frame',
    description: 'Record frames of a scene and check its movement or animation',
    arguments: [
      { name: 'projectPath', description: 'Folder that holds project.godot', required: true },
      { name: 'expectation', description: 'What should move or animate, and how', required: true },
      { name: 'scenePath', description: 'Scene to record (default: the main scene)' },
    ],
    text: args => `Check this behavior in a Godot game frame by frame: ${args.expectation}

${project(args)}
1. Record it with \`capture_movie\`${args.scenePath ? ` (scenePath ${args.scenePath})` : ''}: pick frames and fps that cover the motion, and set returnFrames to see several frames.
2. Compare the returned frames against the expectation. Game time advances by a fixed step of 1/fps per frame once the first few frames settle, so positions and timings can be measured.
3. If something is wrong, find the responsible code with \`gdscript_lsp\` and \`read_scene\`, fix it, run \`validate_scripts\`, and record again.
4. Report what each frame shows and whether the behavior matches.`,
  },
];

export function listPrompts(): { name: string; title: string; description: string; arguments: PromptArgument[] }[] {
  return PROMPTS.map(({ name, title, description, arguments: args }) => ({ name, title, description, arguments: args }));
}

/** Backticked tool names in every prompt, for tests. */
export function promptToolNames(): string[] {
  const sample = (prompt: PromptDefinition) => Object.fromEntries(prompt.arguments.map(arg => [arg.name, arg.name]));
  return [...new Set(PROMPTS.flatMap(prompt => [...prompt.text(sample(prompt)).matchAll(/`([a-z][a-z0-9_]+)`/g)].map(match => match[1])))];
}

const COMPACT = 'This server is in compact mode: run each operation named below with `godot_call` (op plus params), and look up its parameters with `godot_catalog`.';

export function getPrompt(name: string, args: Record<string, unknown> | undefined, mode: ToolMode) {
  const prompt = PROMPTS.find(entry => entry.name === name);
  if (!prompt) throw new Error(`Unknown prompt: ${name}. Prompts: ${PROMPTS.map(entry => entry.name).join(', ')}.`);
  const values: Record<string, string> = {};
  for (const argument of prompt.arguments) {
    const value = args?.[argument.name];
    if (value !== undefined && typeof value !== 'string') throw new Error(`${argument.name} must be a string.`);
    if (argument.required && !value?.trim()) throw new Error(`${name} needs ${argument.name}.`);
    if (value?.trim()) values[argument.name] = value.trim();
  }
  const text = prompt.text(values);
  return {
    description: prompt.description,
    messages: [{
      role: 'user' as const,
      content: { type: 'text' as const, text: mode === 'compact' ? `${COMPACT}\n\n${text.replace(/`(?!godot_)([a-z][a-z0-9_]+)`/g, '$1')}` : text },
    }],
  };
}
