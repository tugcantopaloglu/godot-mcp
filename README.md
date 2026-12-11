
<img width="2752" height="1536" alt="godot_mcp_header" src="https://github.com/user-attachments/assets/ed7ac605-8fb5-4a5f-adf8-4b6912cbc18c" />

# Godot MCP - Full Control

[![](https://badge.mcpx.dev?type=server 'MCP Server')](https://modelcontextprotocol.io/introduction)
[![Made with Godot](https://img.shields.io/badge/Made%20with-Godot-478CBF?style=flat&logo=godot%20engine&logoColor=white)](https://godotengine.org)
[![](https://img.shields.io/badge/TypeScript-3178C6?style=flat&logo=typescript&logoColor=white 'TypeScript')](https://www.typescriptlang.org/)
[![](https://img.shields.io/badge/License-MIT-red.svg 'MIT License')](https://opensource.org/licenses/MIT)

A comprehensive [Model Context Protocol](https://modelcontextprotocol.io/introduction) (MCP) server that gives AI assistants **full control** over the Godot game engine. **170 tools** spanning networking, 3D/2D rendering, UI controls, audio effects, animation trees, file I/O, runtime code execution, property inspection, scene manipulation, signal management, physics, project creation, and more.

## Acknowledgments

This project is built upon and extends [godot-mcp](https://github.com/Coding-Solo/godot-mcp) by [Solomon Elias (Coding-Solo)](https://github.com/Coding-Solo). The original project provided the foundational architecture including the TypeScript MCP server, headless GDScript operations system, and TCP-based runtime interaction server. Thank you for making this possible with your excellent open-source work!

## What's New (Improvements Over Original)

The original godot-mcp provided 20 tools for basic project management and scene creation. This fork extends it to **170 tools** with the following major additions:

### New in 3.5

- `add_node` can place a linked scene instance with per-instance property overrides. `rename_file` can preview a move, carry its UID and update static references.
- `get_project_diagnostics` accepts targeted scene paths. Script validation processes large projects in batches. Runtime signal waits return their arguments, and UI inspection respects parent visibility.
- Every tool carries MCP annotations: whether it is read-only, can overwrite or delete work, is safe to repeat, or reaches other machines. Clients use them to run read-only calls in parallel and to decide what needs confirmation. Only hints that differ from the spec defaults are sent, which adds about 10 KB to the full tool list.
- `dotnet_build` builds a C# project with the .NET SDK and returns compiler errors and warnings with file, line, column and code. It names a missing SDK before running MSBuild.
- `batch_scene_operations` runs up to 50 scene and resource edits in one Godot launch instead of one launch each. Each edit sees the files written by the ones before it, so a batch can create a scene and then instance it elsewhere. All entries are checked before Godot starts, and the result reports each edit as `ok`, `failed` or `not_run`.
- `capture_movie` records a run with Godot's Movie Maker at a fixed frame rate, so game time follows the frame count instead of the machine's speed. It writes a PNG per frame (plus a WAV of the audio) or an MJPEG `.avi`, and returns a few frames as images. See [Recording frames](#recording-frames).
- `gdscript_lsp` asks Godot's GDScript language server for a symbol's definition, references or hover documentation, or a script's outline. `gdscript_rename` renames a symbol in every script that uses it, previewing the edits until `apply` is true and listing mentions the language server could not resolve. See [GDScript code intelligence](#gdscript-code-intelligence).
- `editor_bridge`, `editor_get_state` and `editor_edit` edit the scene open in the Godot editor through an optional editor plugin. Each call is one undo step, so the editor never holds a stale copy and Ctrl+Z undoes the change. See [Editing in the open editor](#editing-in-the-open-editor).
- MCP prompts for common workflows (`implement_feature`, `fix_errors`, `review_scene`, `rename_symbol`, `check_motion`) and resources for the workflow guide and engine class references (`godot://api/{className}`, with class name completion). See [Prompts and Resources](#prompts-and-resources).
- `manage_ci_pipeline` downloads the official Godot build and export templates, checked against the release's SHA-512 sums, instead of the `barichello/godot-ci` image, so a new Godot release works the day it ships. It exports each preset with the file name its platform needs, and Android presets now export: the workflow installs JDK 17 and the Android SDK packages their Godot release requires, then signs with a keystore from repository secrets or a throwaway debug key. C# projects use the .NET build and SDK. See [Exporting in GitHub Actions](#exporting-in-github-actions).
- The server sends instructions with the initialize result: check APIs with `lookup_godot_api`, edit scenes with the scene tools, validate after writing scripts, and run the game before using `game_*` tools. Clients that defer tool definitions show these before any schema.
- `manage_plugins` now enables and disables plugins. It wrote `<name>/enabled=true` lines, which Godot 4 ignores; it now edits the `[editor_plugins] enabled` list that Godot reads, removes lines an older version wrote, and `list` reports the enabled plugins and the addons that have a `plugin.cfg`.
- Faster responses. `search_project_text` reads several files at once and skips files without a match, about 3 times faster on a 200-file project. The Godot version is read once per executable instead of starting Godot for every `get_godot_version`, `get_project_info`, UID or C# call (about 40 ms each). `run_project` connects to the game as soon as it listens instead of waiting 2 seconds first. Large answers from the running game, the editor bridge and the language server are read in linear time: a 16 MB editor answer took over half a second to receive and now takes a few milliseconds.
- Closing the GDScript language server waits for its headless editor to exit, so the project folder can be moved or deleted straight after, and a restart for a new `class_name` never runs two editors on one project.
- `lookup_godot_api` builds its API reference with Godot's settings and cache folders in a temporary directory. Building it rewrites the editor's documentation cache, so a Godot editor or headless run reading that file at the same moment could fail to start.
- Built on the MCP TypeScript SDK v2, which needs Node.js 20 or later. A missing resource now answers with error code -32602, as the current MCP spec requires, instead of -32002.

### New in 3.4

- `run_project_tests` runs an installed GUT or gdUnit4 suite headlessly and reports test counts, failed assertions, and bounded logs.
- `lookup_godot_api` looks up classes, methods, properties, and signals from the installed engine's API data offline.
- `get_project_diagnostics` reports headless import errors, GDScript diagnostics, and retained runtime errors for the requested project.
- `run_project` accepts `waitForBridge` to confirm the game can answer bridge requests. Headless scene writes check the saved scene before reporting success.

### New in 3.3
- **Compact tool mode** - Set `GODOT_MCP_TOOL_MODE=compact` to advertise two tools instead of the full list. The full list puts about 80 KB of tool definitions (roughly 20,000 tokens) into a client's context before any work starts, and some clients refuse lists that long. Compact mode takes about 600 characters (roughly 150 tokens), and every operation stays available. It is opt-in: the default tool list is unchanged. See [Reducing Context Use](#reducing-context-use).
- **Minified JSON responses** - Responses are no longer indented in either mode, since indentation only costs the client context.

### New in 3.2.2
- **Paged `get_debug_output`** - Each call returns only the output and error lines it has not returned before, one bounded page per stream, instead of resending everything captured since the game started. `stop_project` returns its final output the same way. See [Running and diagnosing a game](#running-and-diagnosing-a-game).
- **Warning-free runtime bridge** - `mcp_interaction_server.gd` no longer raises GDScript shadowing or integer-as-enum warnings in the projects it is injected into.

### Godot 4.8

Generated export workflows and Dockerfiles target Godot 4.8 stable by default.
Pass `godotVersion` to either generator to build with a different engine version.
C# projects created with Godot 4.8 target .NET 10 (`net10.0`), which Godot 4.8 requires;
projects created with Godot 4.4 to 4.7 keep .NET 8.
For local exports, install the export templates matching your engine in Godot's
**Editor > Manage Export Templates**.

### New in 3.1
- **`validate_script` autoload resolution** - Script validation now compiles the target through a `SceneTree` at `_initialize()` (after project autoloads are registered) instead of `--check-only` at `_init()`. References to autoload singletons no longer produce false `Identifier not found` errors, while real syntax/type errors are still caught. Verified building a full game whose scripts reference several autoloads.
- **`manage_input_map` event merging** - Adding a second key to an existing input action now merges it into that action's `events` array (with `physical_keycode` de-duplication) instead of writing a duplicate `actionname=` line, which previously left `project.godot` malformed and silently dropped earlier bindings.

### New in 3.0
- **.NET / C# support** - Scaffold C# projects and generate C# scripts (`create_project` with `dotnet: true`, `create_csharp_script`); the `.csproj` SDK version is matched to your installed Godot.
- **GDScript diagnostics** - Validate scripts for syntax and type errors without running the game (`validate_script`, and `validate_scripts` for all git-changed or project-wide files).
- **Correctness and robustness fixes** across the headless scene operations and the runtime interaction server (resource-typed properties now persist, reparenting works, runtime commands are correlated by request id, and the tools survive projects with warnings-as-errors). Requires Godot 4.4 or later; tested and working with the latest Godot **4.7**.

### Runtime Code Execution
- **`game_eval`** - Execute arbitrary GDScript code in the running game with return values
- Full `await` support for async GDScript code
- Works even when the game is paused (`PROCESS_MODE_ALWAYS`)

### Runtime Node Inspection & Manipulation
- **`game_get_property`** / **`game_set_property`** - Read/write any property on any node by path
- **`game_call_method`** - Call any method on any node with arguments
- **`game_get_node_info`** - Full node introspection: properties, signals, methods, children
- **`game_instantiate_scene`** - Dynamically add scenes to the running game
- **`game_remove_node`** - Remove nodes at runtime
- **`game_change_scene`** - Switch scenes at runtime
- **`game_reparent_node`** - Move nodes between parents

### Signal System
- **`game_connect_signal`** - Wire up signal connections at runtime
- **`game_disconnect_signal`** - Remove signal connections
- **`game_emit_signal`** - Emit signals with arguments

### Animation & Tweening
- **`game_play_animation`** - Control AnimationPlayer (play, stop, pause, list)
- **`game_tween_property`** - Smooth property animation with configurable easing

### Game Control & Debugging
- **`game_pause`** - Pause/unpause the game
- **`game_performance`** - FPS, frame time, memory, object counts, draw calls
- **`game_wait`** - Wait N frames (timing-sensitive operations)
- **`game_get_nodes_in_group`** - Query nodes by group
- **`game_find_nodes_by_class`** - Find all nodes of a specific class

### Headless Scene Operations (No Running Game Needed)
- **`read_scene`** - Parse any .tscn file and get full node tree with properties as JSON
- **`modify_scene_node`** - Change node properties in scene files
- **`remove_scene_node`** - Remove nodes from scene files
- **`attach_script`** - Attach GDScript files to nodes in scenes
- **`create_resource`** - Create .tres resource files (materials, themes, etc.)
- **`batch_scene_operations`** - Run several edits in one Godot launch. Each entry is `{ tool, args }`, where `tool` is one of `create_scene`, `add_node`, `load_sprite`, `save_scene`, `modify_scene_node`, `remove_scene_node`, `attach_script`, `create_resource`, `manage_resource`, `manage_scene_signals`, `manage_theme_resource` or `manage_scene_structure`, and `args` are that tool's arguments without `projectPath`. By default the batch stops at the first failed edit; pass `stopOnError: false` to run the rest anyway. Edits already written stay written.

### Project Management
- **`read_project_settings`** - Parse project.godot as structured JSON
- **`modify_project_settings`** - Change project settings programmatically
- **`list_project_files`** - List and filter project files by extension

### File I/O
- **`read_file`** / **`write_file`** / **`delete_file`** - Full file system access within Godot projects
- **`create_directory`** - Create directory structures for scripts, scenes, assets

### Error & Log Capture
- **`game_get_errors`** - Get new push_error/push_warning messages since last call
- **`game_get_logs`** - Get new print output from the running game since last call

### Enhanced Input
- **`game_key_hold`** / **`game_key_release`** - Hold keys down for movement testing (WASD etc.)
- **`game_scroll`** - Mouse scroll wheel events
- **`game_mouse_drag`** - Drag between two points over multiple frames
- **`game_gamepad`** - Gamepad button and axis input events

### Project Creation & Configuration
- **`create_project`** - Create a new Godot project from scratch (pass `dotnet: true` to scaffold a .NET/C# project)
- **`create_csharp_script`** - Create a C# script in a Godot .NET project
- **`manage_autoloads`** - Add, remove, or list autoloads
- **`manage_input_map`** - Add, remove, or list input actions and key bindings
- **`manage_export_presets`** - Create or modify export preset configuration

### .NET / C# Support
- **`create_project`** with `dotnet: true` - Scaffold a Godot .NET project (`.csproj` with the `Godot.NET.Sdk` version and .NET target framework matched to your Godot version, plus the `"C#"` feature flag)
- **`create_csharp_script`** - Generate an idiomatic C# script (partial class, correct `_Ready`/`_Process` override signatures); the class name is kept in sync with the file name so Godot can attach it
- **`dotnet_build`** - Build the project's solution or `.csproj` with the .NET SDK, without starting Godot, and return `{ success, errorCount, warningCount, diagnostics: [{ file, line, column, severity, code, message }] }` with errors first. It checks first that the installed SDK can build the project's target framework (.NET 10 for Godot 4.8)
- **`get_project_info`** reports an `isDotnet` field

### GDScript Diagnostics
- **`validate_script`** - Check a single GDScript file for syntax and type errors headlessly, returning `{ valid, errors: [{ message, file, line }] }`
- **`validate_scripts`** - Batch-validate all git-changed `.gd` files (or the whole project), so an agent can verify its edits before running the game
- **`gdscript_lsp`** - Find where a symbol is defined or used, read its documentation, or list a script's functions, signals and variables, from Godot's own language server
- **`gdscript_rename`** - Rename a function, variable, signal or class across the project, with a preview first

### Camera, Physics & Audio
- **`game_get_camera`** / **`game_set_camera`** - Query and control 2D/3D cameras
- **`game_raycast`** - Cast physics rays (auto-detects 2D vs 3D)
- **`game_get_audio`** - Get audio bus layout and playing streams
- **`game_spawn_node`** - Create any node type at runtime with properties
- **`game_set_shader_param`** - Set shader parameters on materials
- **`game_audio_play`** / **`game_audio_bus`** - Full audio playback and bus control
- **`game_navigate_path`** - Query navigation paths (2D/3D)
- **`game_tilemap`** - Get/set TileMapLayer cells
- **`game_add_collision`** - Add collision shapes to physics bodies
- **`game_environment`** - Configure post-processing (fog, glow, SSAO, tonemap, etc.)
- **`game_manage_group`** - Add/remove nodes from groups
- **`game_create_timer`** - Create timer nodes programmatically
- **`game_set_particles`** - Configure GPUParticles2D/3D properties and process materials
- **`game_create_animation`** - Create animations with value/method/bezier/audio tracks and keyframes
- **`export_project`** - Trigger headless project export builds (CI/CD ready)
- **`game_serialize_state`** - Save/load entire node tree state as JSON
- **`game_physics_body`** - Configure mass, velocity, damping, friction, bounce
- **`game_create_joint`** - Create physics joints (pin, spring, hinge, cone, slider)
- **`game_bone_pose`** - Get/set skeleton bone poses for character animation
- **`game_ui_theme`** - Apply color, constant, and font size theme overrides
- **`game_viewport`** - Create/configure SubViewport nodes
- **`game_debug_draw`** - Draw debug geometry (lines, spheres, boxes)

### Networking
- **`game_http_request`** - HTTP GET/POST/PUT/DELETE with headers and body
- **`game_websocket`** - WebSocket client connect/disconnect/send messages
- **`game_multiplayer`** - ENet multiplayer create server/client/disconnect
- **`game_rpc`** - Call or configure RPC methods on nodes

### System & Window Control
- **`game_script`** - Attach, detach, or get source of node scripts at runtime
- **`game_window`** - Get/set window size, fullscreen, title, position
- **`game_os_info`** - Get platform, locale, screen, adapter, memory info
- **`game_time_scale`** - Get/set Engine.time_scale and timing info
- **`game_process_mode`** - Set node process mode (pausable/always/disabled)
- **`game_world_settings`** - Get/set gravity, physics FPS, and world settings

### Advanced Signals & Input
- **`game_list_signals`** - List all signals on a node with connections
- **`game_await_signal`** - Await a signal with timeout and return args
- **`game_touch`** - Simulate touch press/release/drag and gestures
- **`game_input_state`** - Query pressed keys, mouse position, connected pads
- **`game_input_action`** - Manage runtime InputMap actions and strength

### 3D Rendering & Geometry
- **`game_csg`** - Create/configure CSG nodes with boolean operations
- **`game_multimesh`** - Create/configure MultiMeshInstance3D for instancing
- **`game_procedural_mesh`** - Generate meshes via ArrayMesh from vertex data
- **`game_light_3d`** - Create/configure 3D lights (directional/omni/spot)
- **`game_mesh_instance`** - Create MeshInstance3D with primitive meshes
- **`game_gridmap`** - GridMap set/get/clear cells and query used cells
- **`game_3d_effects`** - Create ReflectionProbe, Decal, or FogVolume
- **`game_gi`** - Create/configure VoxelGI or LightmapGI
- **`game_path_3d`** - Create Path3D/Curve3D and manage curve points
- **`game_sky`** - Create/configure Sky with procedural/physical sky
- **`game_camera_attributes`** - Configure DOF, exposure, auto-exposure on camera
- **`game_navigation_3d`** - Create/configure NavigationRegion3D and bake
- **`game_physics_3d`** - Area3D queries and point/shape intersection tests

### 2D Systems
- **`game_canvas`** - Create/configure CanvasLayer and CanvasModulate
- **`game_canvas_draw`** - 2D drawing: line/rect/circle/polygon/text/clear
- **`game_light_2d`** - Create/configure 2D lights and light occluders
- **`game_parallax`** - Create/configure ParallaxBackground and layers
- **`game_shape_2d`** - Line2D/Polygon2D point manipulation
- **`game_path_2d`** - Path2D/Curve2D management and AnimatedSprite2D
- **`game_physics_2d`** - Area2D queries and 2D point/shape intersections

### Advanced Animation
- **`game_animation_tree`** - AnimationTree state machine travel and params
- **`game_animation_control`** - AnimationPlayer seek/queue/speed/info control
- **`game_skeleton_ik`** - SkeletonIK3D start/stop/set target position

### Advanced Audio
- **`game_audio_effect`** - Add/remove/configure audio bus effects
- **`game_audio_bus_layout`** - Create/remove/reorder audio buses and routing
- **`game_audio_spatial`** - Configure AudioStreamPlayer3D spatial properties

### Editor & Project Tools
- **`rename_file`** - Rename or move a file within the project
- **`manage_resource`** - Read or modify .tres/.res resource files
- **`create_script`** - Create a GDScript file from a template
- **`validate_script`** - Check a GDScript file for syntax/type errors headlessly (no run needed)
- **`validate_scripts`** - Batch-check GDScript files: git-changed ones by default, or all
- **`manage_scene_signals`** - List/add/remove signal connections in .tscn files
- **`manage_layers`** - List/set named layer definitions in project
- **`manage_plugins`** - List/enable/disable editor plugins
- **`manage_shader`** - Create or read .gdshader files
- **`manage_theme_resource`** - Create/read/modify Theme .tres resources
- **`set_main_scene`** - Set the main scene in project.godot
- **`manage_scene_structure`** - Rename/duplicate/move nodes within .tscn scenes
- **`manage_translations`** - List/add/remove translation files in project
- **`game_locale`** - Set/get locale and translate strings at runtime

### UI Controls
- **`game_ui_control`** - Set focus, anchors, tooltip, mouse filter on Control
- **`game_ui_text`** - LineEdit/TextEdit/RichTextLabel text operations
- **`game_ui_popup`** - Show/hide/popup for Popup/Dialog/Window nodes
- **`game_ui_tree`** - Tree control: get/select/collapse/add/remove items
- **`game_ui_item_list`** - ItemList/OptionButton: get/select/add/remove items
- **`game_ui_tabs`** - TabContainer/TabBar: get/set current tab
- **`game_ui_menu`** - PopupMenu/MenuBar: add/remove/get menu items
- **`game_ui_range`** - ProgressBar/Slider/SpinBox/ColorPicker get/set

### Rendering & Resources
- **`game_render_settings`** - Get/set MSAA, FXAA, TAA, scaling mode/scale
- **`game_resource`** - Runtime resource load, save, or preload

### Robustness Improvements
- **Reentrancy guard** - Prevents concurrent command processing during async operations
- **Full type conversion** - Supports Vector2/3, Color, Quaternion, Basis, Transform2D/3D, AABB, Rect2, and all packed array types
- **Smart property type detection** - Uses node's `get_property_list()` for automatic type conversion
- **PackedArray serialization** - Proper JSON arrays instead of string fallback
- **Graceful error handling** - Scene read fallback to raw .tscn text on missing dependencies

## All 170 Tools

### Project Management (13 tools)
| Tool | Description |
|------|-------------|
| `launch_editor` | Launch Godot editor for a project |
| `editor_bridge` | Install, remove or check the editor plugin that makes live, undoable edits |
| `editor_get_state` | Read the open editor: open scenes, the edited scene's node tree and the selection |
| `editor_edit` | Edit the scene open in the editor as one undo step, or undo, redo, open, save and select |
| `run_project` | Run a Godot project, capture output, and optionally wait for the bridge |
| `stop_project` | Stop the running project |
| `capture_movie` | Record frames of a run at a fixed frame rate as PNGs or `.avi` |
| `get_debug_output` | Get new console output and errors since the last call |
| `get_godot_version` | Get installed Godot version |
| `import_project_assets` | Run a headless Godot editor import and refresh the project cache |
| `lookup_godot_api` | Search version-matched engine API signatures and documentation offline |
| `list_projects` | Find Godot projects in a directory |
| `get_project_info` | Get project metadata |

### Scene Management (7 tools)
| Tool | Description |
|------|-------------|
| `create_scene` | Create a new scene with a root node type |
| `add_node` | Add a node or a linked PackedScene instance to a saved scene |
| `load_sprite` | Load a texture into a Sprite2D node |
| `export_mesh_library` | Export a scene as MeshLibrary |
| `save_scene` | Save a scene (with optional variant path) |
| `get_uid` | Read a resource's UID from its scene or resource header, script sidecar, or import metadata. Returns `exists: false` for files without a UID. |
| `update_project_uids` | Import the project, verify script and shader UID sidecars, resave scenes, and assign UIDs to text resources that lack them. Returns counts for each operation. |

### Headless Scene Operations (6 tools)
| Tool | Description |
|------|-------------|
| `read_scene` | Read full scene tree as JSON |
| `modify_scene_node` | Modify node properties in a scene file |
| `remove_scene_node` | Remove a node from a scene file |
| `attach_script` | Attach a GDScript to a scene node |
| `create_resource` | Create a .tres resource file |
| `batch_scene_operations` | Run up to 50 scene and resource edits in one Godot launch, with a status for each |

### Project Settings and Search (4 tools)
| Tool | Description |
|------|-------------|
| `read_project_settings` | Parse project.godot as JSON |
| `modify_project_settings` | Change a project setting |
| `list_project_files` | List/filter project files |
| `search_project_text` | Find literal text in project source files and return matching lines |

### Runtime Input (4 tools)
| Tool | Description |
|------|-------------|
| `game_screenshot` | Capture a screenshot (base64 PNG) |
| `game_click` | Click at a position |
| `game_key_press` | Send key press or input action |
| `game_mouse_move` | Move the mouse |

### Runtime Inspection (3 tools)
| Tool | Description |
|------|-------------|
| `game_get_ui` | Get all visible UI elements |
| `game_get_scene_tree` | Get full scene tree structure |
| `game_get_node_info` | Detailed node introspection |

### Runtime Code Execution (1 tool)
| Tool | Description |
|------|-------------|
| `game_eval` | Execute arbitrary GDScript with return values |

### Runtime Node Manipulation (7 tools)
| Tool | Description |
|------|-------------|
| `game_get_property` | Get any node property |
| `game_set_property` | Set any node property (auto type conversion) |
| `game_call_method` | Call any method on a node |
| `game_instantiate_scene` | Add a PackedScene to the running tree |
| `game_remove_node` | Remove a node from the tree |
| `game_change_scene` | Switch to a different scene |
| `game_reparent_node` | Move a node to a new parent |

### Runtime Signals (5 tools)
| Tool | Description |
|------|-------------|
| `game_connect_signal` | Connect a signal to a method |
| `game_disconnect_signal` | Disconnect a signal |
| `game_emit_signal` | Emit a signal with arguments |
| `game_list_signals` | List all signals on a node with connections |
| `game_await_signal` | Await a signal with timeout and return args |

### Runtime Animation (2 tools)
| Tool | Description |
|------|-------------|
| `game_play_animation` | Control AnimationPlayer |
| `game_tween_property` | Tween a property with easing |

### Runtime Utilities (5 tools)
| Tool | Description |
|------|-------------|
| `game_pause` | Pause/unpause the game |
| `game_performance` | Get FPS, memory, draw calls |
| `game_wait` | Wait N frames |
| `game_get_nodes_in_group` | Query nodes by group |
| `game_find_nodes_by_class` | Find nodes by class type |

### File I/O (4 tools)
| Tool | Description |
|------|-------------|
| `read_file` | Read a text file or a range of lines from a Godot project |
| `write_file` | Create or overwrite a text file |
| `delete_file` | Delete a file from a project |
| `create_directory` | Create a directory inside a project |

### Error & Log Capture (2 tools)
| Tool | Description |
|------|-------------|
| `game_get_errors` | Get new errors/warnings since last call |
| `game_get_logs` | Get new print output since last call |

### Enhanced Input (8 tools)
| Tool | Description |
|------|-------------|
| `game_key_hold` | Hold a key down (no auto-release) |
| `game_key_release` | Release a held key |
| `game_scroll` | Mouse scroll wheel event |
| `game_mouse_drag` | Drag between two points over N frames |
| `game_gamepad` | Gamepad button or axis input |
| `game_touch` | Simulate touch press/release/drag and gestures |
| `game_input_state` | Query pressed keys, mouse position, connected pads |
| `game_input_action` | Manage runtime InputMap actions and strength |

### Project Creation (6 tools)
| Tool | Description |
|------|-------------|
| `create_project` | Create a new Godot project (supports `dotnet: true` for C#) |
| `create_csharp_script` | Create a C# script in a Godot .NET project |
| `dotnet_build` | Build a C# project and return compiler errors and warnings as data |
| `manage_autoloads` | Add, remove, or list autoloads |
| `manage_input_map` | Add, remove, or list input actions |
| `manage_export_presets` | Create or modify export presets |

### Advanced Runtime (24 tools)
| Tool | Description |
|------|-------------|
| `game_get_camera` | Get active camera position/rotation/zoom |
| `game_set_camera` | Move or rotate the active camera |
| `game_raycast` | Cast a ray and return collision results |
| `game_get_audio` | Get audio bus layout and playing streams |
| `game_spawn_node` | Create a new node of any type at runtime |
| `game_set_shader_param` | Set a shader parameter on a node's material |
| `game_audio_play` | Play, stop, or pause an AudioStreamPlayer node |
| `game_audio_bus` | Set volume, mute, or solo on an audio bus |
| `game_navigate_path` | Query a navigation path between two points |
| `game_tilemap` | Get or set cells in a TileMapLayer node |
| `game_add_collision` | Add a collision shape to a physics body node |
| `game_environment` | Get or set environment and post-processing settings |
| `game_manage_group` | Add or remove a node from a group, or list groups |
| `game_create_timer` | Create a Timer node with configuration |
| `game_set_particles` | Configure GPUParticles2D/3D node properties |
| `game_create_animation` | Create an animation with tracks and keyframes |
| `game_serialize_state` | Save or load node tree state as JSON |
| `game_physics_body` | Configure physics body properties (mass, velocity) |
| `game_create_joint` | Create a physics joint between two bodies |
| `game_bone_pose` | Get or set bone poses on a Skeleton3D node |
| `game_ui_theme` | Apply theme overrides to a Control node |
| `game_viewport` | Create or configure a SubViewport node |
| `game_debug_draw` | Draw debug lines, spheres, or boxes in 3D |

### Build & Export (1 tool)
| Tool | Description |
|------|-------------|
| `export_project` | Export a Godot project using a preset |

### Networking (4 tools)
| Tool | Description |
|------|-------------|
| `game_http_request` | HTTP GET/POST/PUT/DELETE with headers and body |
| `game_websocket` | WebSocket client connect/disconnect/send messages |
| `game_multiplayer` | ENet multiplayer create server/client/disconnect |
| `game_rpc` | Call or configure RPC methods on nodes |

### System & Window (6 tools)
| Tool | Description |
|------|-------------|
| `game_script` | Attach, detach, or get source of node scripts |
| `game_window` | Get/set window size, fullscreen, title, position |
| `game_os_info` | Get platform, locale, screen, adapter, memory info |
| `game_time_scale` | Get/set Engine.time_scale and timing info |
| `game_process_mode` | Set node process mode (pausable/always/disabled) |
| `game_world_settings` | Get/set gravity, physics FPS, and world settings |

### 3D Rendering & Geometry (13 tools)
| Tool | Description |
|------|-------------|
| `game_csg` | Create/configure CSG nodes with boolean operations |
| `game_multimesh` | Create/configure MultiMeshInstance3D for instancing |
| `game_procedural_mesh` | Generate meshes via ArrayMesh from vertex data |
| `game_light_3d` | Create/configure 3D lights (directional/omni/spot) |
| `game_mesh_instance` | Create MeshInstance3D with primitive meshes |
| `game_gridmap` | GridMap set/get/clear cells and query used cells |
| `game_3d_effects` | Create ReflectionProbe, Decal, or FogVolume |
| `game_gi` | Create/configure VoxelGI or LightmapGI |
| `game_path_3d` | Create Path3D/Curve3D and manage curve points |
| `game_sky` | Create/configure Sky with procedural/physical sky |
| `game_camera_attributes` | Configure DOF, exposure, auto-exposure on camera |
| `game_navigation_3d` | Create/configure NavigationRegion3D and bake |
| `game_physics_3d` | Area3D queries and point/shape intersection tests |

### 2D Systems (7 tools)
| Tool | Description |
|------|-------------|
| `game_canvas` | Create/configure CanvasLayer and CanvasModulate |
| `game_canvas_draw` | 2D drawing: line/rect/circle/polygon/text/clear |
| `game_light_2d` | Create/configure 2D lights and light occluders |
| `game_parallax` | Create/configure ParallaxBackground and layers |
| `game_shape_2d` | Line2D/Polygon2D point manipulation |
| `game_path_2d` | Path2D/Curve2D management and AnimatedSprite2D |
| `game_physics_2d` | Area2D queries and 2D point/shape intersections |

### Advanced Animation (3 tools)
| Tool | Description |
|------|-------------|
| `game_animation_tree` | AnimationTree state machine travel and params |
| `game_animation_control` | AnimationPlayer seek/queue/speed/info control |
| `game_skeleton_ik` | SkeletonIK3D start/stop/set target position |

### Advanced Audio (3 tools)
| Tool | Description |
|------|-------------|
| `game_audio_effect` | Add/remove/configure audio bus effects |
| `game_audio_bus_layout` | Create/remove/reorder audio buses and routing |
| `game_audio_spatial` | Configure AudioStreamPlayer3D spatial properties |

### Editor & Project Tools (18 tools)
| Tool | Description |
|------|-------------|
| `rename_file` | Preview or apply a resource move with its metadata and supported references |
| `manage_resource` | Read or modify .tres/.res resource files |
| `create_script` | Create a GDScript file from a template |
| `validate_script` | Check a GDScript file for syntax/type errors (headless) |
| `validate_scripts` | Batch-check GDScript files (git-changed by default, or all) |
| `gdscript_lsp` | Definitions, references, hover docs and script outlines from the GDScript language server |
| `gdscript_rename` | Rename a GDScript symbol across the project, previewing until `apply` is true |
| `get_project_diagnostics` | Collect import, GDScript, targeted scene and retained runtime diagnostics |
| `run_project_tests` | Run a headless GUT or gdUnit4 suite and report results |
| `manage_scene_signals` | List/add/remove signal connections in .tscn files |
| `manage_layers` | List/set named layer definitions in project |
| `manage_plugins` | List/enable/disable editor plugins |
| `manage_shader` | Create or read .gdshader files |
| `manage_theme_resource` | Create/read/modify Theme .tres resources |
| `set_main_scene` | Set the main scene in project.godot |
| `manage_scene_structure` | Rename/duplicate/move nodes within .tscn scenes |
| `manage_translations` | List/add/remove translation files in project |
| `game_locale` | Set/get locale and translate strings at runtime |

### UI Controls (8 tools)
| Tool | Description |
|------|-------------|
| `game_ui_control` | Set focus, anchors, tooltip, mouse filter on Control |
| `game_ui_text` | LineEdit/TextEdit/RichTextLabel text operations |
| `game_ui_popup` | Show/hide/popup for Popup/Dialog/Window nodes |
| `game_ui_tree` | Tree control: get/select/collapse/add/remove items |
| `game_ui_item_list` | ItemList/OptionButton: get/select/add/remove items |
| `game_ui_tabs` | TabContainer/TabBar: get/set current tab |
| `game_ui_menu` | PopupMenu/MenuBar: add/remove/get menu items |
| `game_ui_range` | ProgressBar/Slider/SpinBox/ColorPicker get/set |

### Rendering & Resources (2 tools)
| Tool | Description |
|------|-------------|
| `game_render_settings` | Get/set MSAA, FXAA, TAA, scaling mode/scale |
| `game_resource` | Runtime resource load, save, or preload |

## Requirements

- [Godot Engine](https://godotengine.org/download) 4.4 or later. The current integration target is Godot 4.8 stable.
- (Optional) [.NET SDK](https://dotnet.microsoft.com/download) 10.0+ for Godot 4.8 (8.0+ for Godot 4.4 to 4.7) and the Godot .NET (C#) build, only if you use `create_project`'s `dotnet: true` flag, `create_csharp_script` or `dotnet_build`
- [Node.js](https://nodejs.org/) >= 20.0.0
- An AI assistant that supports MCP (Claude Code, Cline, Cursor, etc.)

## Installation

### From npm

Install the [Godot MCP npm package](https://www.npmjs.com/package/@tugcantopaloglu/godot-mcp) globally.

```sh
npm install -g @tugcantopaloglu/godot-mcp
```

Set your MCP client's command to `godot-mcp` with an empty `args` array, and make
sure the npm global bin directory is on the client's `PATH`. To install a specific
release, use `npm install -g @tugcantopaloglu/godot-mcp@3.5.0`.

The [configuration examples](#configuration) use `npx` to fetch and run the npm
package when the client starts. You can use them directly without a global install.

### From source

```bash
git clone https://github.com/tugcantopaloglu/godot-mcp.git
cd godot-mcp
npm install
npm run build
```

For a source build, set the MCP command to `node` and pass the absolute path to
the repository's `build/index.js` as the only argument.

## Configuration

Set `GODOT_PATH` in the `env` object if the server cannot find your Godot executable.
If your client cannot start `npx` on Windows, use `cmd.exe` as the command with
`["/d", "/c", "npx", "--yes", "@tugcantopaloglu/godot-mcp@latest"]` as the arguments.
Replace `@latest` with a version such as `@3.5.0` to pin an `npx` configuration.

### Claude Code

Add to your Claude Code MCP settings:

```json
{
  "mcpServers": {
    "godot": {
      "command": "npx",
      "args": ["--yes", "@tugcantopaloglu/godot-mcp@latest"],
      "env": {
        "GODOT_PATH": "/path/to/godot"
      }
    }
  }
}
```

### Cline (VS Code)

Add to your Cline MCP settings (`cline_mcp_settings.json`):

```json
{
  "mcpServers": {
    "godot": {
      "command": "npx",
      "args": ["--yes", "@tugcantopaloglu/godot-mcp@latest"],
      "disabled": false
    }
  }
}
```

### Cursor

Create `.cursor/mcp.json` in your project:

```json
{
  "mcpServers": {
    "godot": {
      "command": "npx",
      "args": ["--yes", "@tugcantopaloglu/godot-mcp@latest"]
    }
  }
}
```

## Reducing Context Use

By default the server lists every operation as its own tool. That is the most direct
setup, but the definitions alone take about 100 KB (roughly 25,000 tokens) of a client's
context, and some clients refuse tool lists that long.

### Compact tool mode

Set `GODOT_MCP_TOOL_MODE` to `compact` to list two tools instead:

| Tool | Purpose |
|------|---------|
| `godot_catalog` | Find operations. Without arguments it lists every operation name by domain. `ops` prints the parameters of the named operations. `query` searches names, descriptions and domains. |
| `godot_call` | Run one operation, for example `{ "op": "create_scene", "params": { ... } }`. |

```json
{
  "mcpServers": {
    "godot": {
      "command": "npx",
      "args": ["--yes", "@tugcantopaloglu/godot-mcp@latest"],
      "env": {
        "GODOT_MCP_TOOL_MODE": "compact"
      }
    }
  }
}
```

The two definitions take about 700 characters (roughly 170 tokens), under 1% of the
full list. The model pays for detail only when it asks for it. Listing all operation
names costs about 700 tokens, and parameters are printed as short signatures instead
of JSON Schema:

```text
create_scene: Create a new Godot scene file
 projectPath* string: Godot project path
 scenePath* string: Path where the scene file will be saved (relative to project)
 rootNodeType string: Type of the root node (e.g., Node2D, Node3D)
```

A `*` marks a required parameter. Operation names, parameters, results and path
restrictions are the same in both modes. To keep round trips low:

- When a `godot_call` fails with a required parameter missing, or passes a parameter
  the operation does not declare, the result includes the operation's signature, so
  the model can correct the call without another catalog request.
- An unknown operation name returns the closest matching names.

`godot_catalog` and `godot_call` also answer in full mode, and the operation names
also answer in compact mode, so a prompt written for one mode keeps working in the other.

### Smaller responses

These apply in both modes:

- JSON responses are minified.
- `get_debug_output`, `game_get_logs` and `game_get_errors` return only unread lines,
  in bounded pages. See [Running and diagnosing a game](#running-and-diagnosing-a-game).
- `read_file` accepts `startLine` and `lineCount`, and `search_project_text` returns
  matching lines only, so a model does not need to read whole files.

## Prompts and Resources

The server also offers MCP prompts and resources, which clients show as commands and
attachments (in Claude Code, prompts are slash commands such as
`/mcp__godot__fix_errors` and resources are `@` mentions).

| Prompt | Arguments | What it does |
|--------|-----------|--------------|
| `implement_feature` | `projectPath`, `feature` | Reads the project, checks APIs, edits scenes and scripts, validates, then runs the game to verify |
| `fix_errors` | `projectPath`, `details` (optional) | Collects diagnostics, traces each error with `gdscript_lsp`, fixes it and checks again |
| `review_scene` | `projectPath`, `scenePath` | Reports structural, dependency, script and signal problems in one scene without changing it |
| `rename_symbol` | `projectPath`, `scriptPath`, `symbol`, `newName` | Previews a `gdscript_rename`, reviews the mentions it cannot resolve, applies and validates |
| `check_motion` | `projectPath`, `expectation`, `scenePath` (optional) | Records frames with `capture_movie` and checks movement or animation against the expectation |

| Resource | Content |
|----------|---------|
| `godot://guide/workflow` | The workflow guide the server sends as its instructions, for clients that do not show them |
| `godot://api/{className}` | The installed engine's reference for one class: inheritance, description, properties, methods and signals. Clients can complete class names. |

In compact mode, prompts name operations for `godot_call` instead of tools.

## Runtime Tools Setup

`run_project` installs the runtime bridge temporarily, so a new project can use the `game_*` tools immediately after the bridge connects. To keep the bridge in the project permanently, register it in Godot:

1. Copy `build/scripts/mcp_interaction_server.gd` to your project's scripts folder
2. In Godot: **Project > Project Settings > Autoload**
3. Add the script with the name `McpInteractionServer`

When registered manually, the bridge accepts JSON commands over TCP on `127.0.0.1:9090`.

## Environment Variables

| Variable | Description |
|----------|-------------|
| `GODOT_PATH` | Path to the Godot executable (overrides auto-detection) |
| `DEBUG` | Set to `"true"` for detailed server-side logging |
| `GODOT_MCP_TOOL_MODE` | Optional. `full` (default) lists every operation as its own tool. `compact` lists two tools, `godot_catalog` and `godot_call`, to save context. See [Reducing Context Use](#reducing-context-use). |
| `GODOT_MCP_ALLOWED_DIRS` | Optional. Restrict all project tools, project discovery and export destinations to these roots. Use `;` or `,` on Windows, and `:` or `,` on other systems. Existing symbolic links are resolved before checking access. When unset, any project root is allowed. |

File and scene paths must stay within their project directory, including paths
under symbolic links. These checks cover MCP tool arguments. Runtime evaluation
and generated scripts run with the Godot process account's permissions, so use a
separate account or container when executing untrusted code.

### Preparing a fresh checkout

Call `import_project_assets` with the project directory before validating scripts
that rely on global `class_name` declarations or loading assets that need import.
It runs Godot's headless editor import and waits for it to finish. Script validation
suppresses autoload startup callbacks. Godot can still execute static initializers
during compilation.

### Find and read project code

Call `search_project_text` with a `projectPath` and a literal `query`. Each match
includes its project-relative path and 1-based line and column. Use `subdirectory`
and `extensions` to narrow the search, or `caseSensitive: false` to ignore case.
The default result limit is 50. Set `maxResults` up to 200 and check `truncated`
before treating the response as exhaustive.

The search skips hidden and generated folders, symlinks, binary content and files
larger than 2 MiB. The response reports how many oversized files it encountered.
For example, search for `health_changed` with `extensions: [".gd"]`. To inspect a
match at line 43, call `read_file` with the returned path, `startLine: 40` and
`lineCount: 8`. Omitting both line arguments returns the whole file. File tools
accept project-relative paths and Godot paths such as `res://scripts/player.gd`.

### Placing a reusable scene and moving a resource

To place an enemy in a level, call `add_node` with arguments like these.

```json
{
  "projectPath": "/projects/game",
  "scenePath": "res://levels/Level.tscn",
  "parentNodePath": "Enemies",
  "nodeName": "Guard",
  "instanceScenePath": "res://enemies/Enemy.tscn",
  "properties": { "position": { "x": 160, "y": 80 } }
}
```

The parent must already exist. Omit `parentNodePath` to place the instance under the scene root.
Repeat the call with a different name and position to place another enemy. Each instance
keeps its link to `Enemy.tscn`. For a native or scripted node, supply `nodeType` in place of `instanceScenePath`.

To move a script, call `rename_file` with `projectPath`, `filePath`, `newPath` and
`preview: true`. The preview lists affected resources, reference edits and metadata files.
Omit `preview` or set it to `false` to apply the move. The tool preserves existing UIDs and
checks affected text scenes in a staged copy before updating the project. Review paths built
dynamically at runtime and files listed in `unscannedResources` separately.

### Running and diagnosing a game

Use `run_project` with `headless: true` to run a game without a window.
The temporary interaction bridge uses a per-run loopback port, so different
projects can run under separate MCP servers on the same machine. Projects
with a manually registered bridge use port 9090. On stop or exit the server
cleans up the autoload it installed and preserves pre-existing project files.

`game_get_logs` and `game_get_errors` accept optional `cursor` and `limit`
arguments. The default page size is 200 lines, with a maximum of 500. Responses
include `nextCursor`, `hasMore` and `dropped`. Pass `nextCursor` back to continue
from the same position. Calls without a cursor continue from the previous call.
Each stream retains the newest 2,000 lines, with at most 4,096 characters per line.
If a cursor predates retained output, `dropped` is true. A page also ends once it
holds 32,000 characters, so a burst of output never arrives as one oversized response.

`get_debug_output` returns only the output and error lines it has not returned
before, one page per stream, and keeps its own read position apart from
`game_get_logs` and `game_get_errors`. The response includes `outputCursor`,
`errorCursor`, `hasMore` and `dropped`. Call it again while `hasMore` is true, or
pass `outputCursor: 0` or `errorCursor: 0` to reread the retained lines. `limit`
sets the page size per stream. `stop_project` returns the unread lines the same way.

Pass `waitForBridge: true` to `run_project` to wait until the game bridge answers
a request. The default deadline is 10 seconds. Set `bridgeTimeoutMs` to an integer
from 1,000 to 30,000 to override it. If readiness times out while Godot is still
running, the response reports the timeout and the game remains available to inspect
or stop. With the default launch behavior, poll `get_debug_output` until
`interactionConnected` is true before sending game commands. If the game exits,
`running` becomes false and `exitCode` and `signal` record how it stopped.
Logs remain available until the next run.

`game_await_signal` returns the emitted values in order in `args`. For example,
`scored.emit(7)` returns `received: true` and `args: [7]`. The timeout uses real
seconds even when the game is paused or slowed. `game_get_ui` lists controls
visible through their parent hierarchy with positive width and height.

Use `get_project_diagnostics` with `projectPath` to run an import, check changed
GDScript files in a Git checkout, and read retained errors from the latest run of
that project. Outside Git it checks all scripts by default. Pass `scriptPaths` for
specific files, `scope: "all"` for a project-wide check, or
`importProject: false` to use the existing import cache. Each source reports its
status and up to `limit` diagnostic entries, with a default of 10. The call uses
its own view of the runtime logs and leaves the regular log cursors available.

`validate_scripts` and the `scripts` section of diagnostics report `checkedCount`,
`filesWithErrors` and `uncheckedCount`. A project-wide check processes all selected
scripts in bounded engine batches.

Pass `scenePaths: ["res://levels/Level.tscn", "res://enemies/Enemy.tscn"]` to add
a `scenes` section. It accepts up to 12 project-relative `.tscn` or `.scn` paths.
Each result reports whether Godot loaded the scene, problems in its saved structure
and how dependencies resolved by path, UID or fallback path. Use `failedCount`,
`skippedCount` and each result's `truncated` flag to interpret coverage. The scene
check reads packed scenes without starting gameplay. Godot can execute script
static initializers while loading resources.

### Editing in the open editor

The headless scene tools write `.tscn` files on disk. When the same scene is open in
the Godot editor, the editor keeps its own copy, does not show the change, and can
write over it on the next save. The editor bridge avoids this: it is a small editor
plugin that applies edits inside the running editor, through its undo history.

1. `editor_bridge` with `action: "install"` copies the plugin to
   `res://addons/godot_mcp_editor/` and enables it in `project.godot`. An editor that
   is already open loads it after Project > Reload Current Project.
2. While the editor runs, the plugin listens on a loopback port. It writes the port and
   a random token to `.godot/mcp_editor_bridge.json`, and answers only requests that
   carry the token. `editor_bridge` with `action: "status"` reports whether it is running.
3. `editor_get_state` returns the open scenes, the edited scene, its node tree (nodes
   inside instanced scenes are left out, as in the Scene dock) and the selection.
4. `editor_edit` with `action: "apply"` runs `operations` on the edited scene, or on
   `scenePath` after opening it, as one undo step named by `actionName`:
   - `add_node` with `name`, `parentPath` (default the root), and `type` or `instanceScenePath`, plus optional `properties`
   - `set_property` with `nodePath`, `property` and `value`
   - `rename_node` with `nodePath` and `newName`
   - `remove_node` with `nodePath`

   Node paths are relative to the scene root, and later operations can use nodes that
   earlier ones added or renamed. Every operation is checked before anything changes,
   so a failed check leaves the scene as it was. Values follow the headless tools:
   `{ "x": 1, "y": 2 }` for vectors, `"#ff0000"` for colors, `res://` paths for
   resources, or Godot syntax such as `"Vector2(1, 2)"`. Other actions are `undo`,
   `redo`, `open_scene`, `save_scene` and `select` (with `nodePaths`). Edits stay
   unsaved until `save_scene` or a save in the editor, as with edits made by hand.

`editor_bridge` with `action: "uninstall"` disables the plugin and removes its files.

### Recording frames

`capture_movie` runs the main scene, or `scenePath`, with Godot's Movie Maker for
`frames` frames (default 60, at most 3,600) at `fps` frames per second of game time
(default 60). Each frame advances game time by a fixed step, however long it takes
to render, so a capture of the same scene comes out the same on a fast or slow
machine. Godot may adjust the first few steps slightly while its timer settles.

By default the frames go to a new temporary folder as `frame00000000.png`,
`frame00000001.png` and so on, with the audio in `frame.wav`. Pass `outputPath`
ending in `.png` to choose the folder and file prefix, or in `.avi` for one MJPEG
video. A relative path is inside the project. A capture never writes over an
earlier one. A folder it creates inside the project gets a `.gdignore` file so the
editor does not import the frames. The result reports `framesWritten`, `firstFrame`,
`lastFrame`, `audioPath` and the frame size, and `returnFrames` (default 3, at most
8) PNG frames come back as images, spread from the first frame to the last.

Frames have the project's window size, set by `display/window/size/viewport_width`
and `viewport_height` or the window size override settings. Movie Maker needs a
GPU renderer: Godot 4.8 crashes on the first frame under `--headless`, so the game
runs in a window, which starts hidden on Windows. On Linux without a display the
tool refuses to start; run the MCP server under `xvfb-run` there. The capture
runs apart from `run_project` and does not open the interaction bridge.

### GDScript code intelligence

`gdscript_lsp` and `gdscript_rename` start a headless Godot editor with its GDScript
language server for the project and keep it open for later calls. Godot parses every
script at startup, so answers cover files that were never opened. Before each call the
server resends the scripts that changed on disk. A new, renamed or deleted
`class_name` starts a fresh editor, because a headless editor reads global class
names only at startup. An editor closes after five idle minutes, and at most two
stay open.

Name the place to ask about with `symbol`, optionally with `line`, or with `line`
and `column`. Lines and columns start at 1, and columns count characters, with a
tab as one. A `symbol` without `line` resolves to its declaration in the script, or
else its first use outside comments. `gdscript_lsp` takes an `action`:

- `definition` returns where the symbol is declared, as `res://` file, line, column and the line's text.
- `references` returns every use the analyzer can resolve, including the declaration.
- `hover` returns the signature and documentation as Markdown.
- `symbols` returns the script's outline: functions, signals, variables, constants, enums and inner classes with their lines.

`gdscript_rename` returns the edits per file as before and after lines without
writing anything. Pass `apply: true` to write them. Before writing, it checks that
every edit replaces exactly the old name and that no file changed since the language
server read it. If either check fails, nothing is written. The language server only
renames uses it can resolve statically. `unresolvedMentions` lists every other place
the old name appears in scripts, scenes, resources and `project.godot`, such as
untyped calls, `has_method("name")` strings and scene signal connections, for review
by hand.

### Exporting in GitHub Actions

`manage_ci_pipeline` with `action: "create"` writes `.github/workflows/godot-export.yml`.
The workflow downloads the official Godot build and export templates for `godotVersion`
(default 4.8) from `godotengine/godot-builds`, checks them against the release's
`SHA512-SUMS.txt`, and caches them between runs. It imports the project, then exports
each preset in `platforms`, or every preset in `export_presets.cfg` if you leave it out,
to `build/<preset>/` and uploads one artifact per preset. Commit `export_presets.cfg`;
the workflow has nothing to export without it. iOS and visionOS presets are skipped,
because they need macOS with Xcode.

Android presets get JDK 17 and the SDK packages that their Godot release requires
(API 36 and build-tools 36.1.0 for Godot 4.7 and later). A runner without an Android
SDK downloads Google's command-line tools and checks the archive's SHA-1. For signed
release builds, add three repository secrets:

| Secret | Value |
|--------|-------|
| `ANDROID_KEYSTORE_BASE64` | The release keystore, base64-encoded (`base64 -w0 release.keystore`) |
| `ANDROID_KEYSTORE_ALIAS` | The key alias |
| `ANDROID_KEYSTORE_PASSWORD` | The keystore password |

Without them, for example on pull requests from forks, Android presets export debug
builds signed with a throwaway key, and the run shows a warning. Presets with
`gradle_build/use_gradle_build` install the Android build template unless
`android/build` is committed; Godot before 4.3 cannot do that from the command line.
C# projects use the .NET build of Godot and install the .NET SDK their `.csproj`
targets.

### Testing and API lookup

Install GUT or gdUnit4 in the Godot project, then call `run_project_tests` with
`projectPath`. Pass `framework: "gut"` or `framework: "gdunit4"` if both are
installed. `testPaths` narrows the run to project-relative files or directories.
The default timeout covers both import and testing and can be set with `timeoutMs`.
Read `status`, the test counts, and failure details to determine the outcome.

Call `lookup_godot_api` with a `query` such as `Node.add_child` or `Vector2`.
Use `className` for a type-specific search that includes inherited members,
or `kind` to filter classes, methods, properties, or signals. The response
identifies the engine version used for the lookup.

### Contributor validation

Development and CI require Node.js 22.12 or later. The server runtime requirement
remains the version specified in `package.json`.

```bash
npm ci
npm test
npm audit --audit-level=moderate
```

CI runs on Node.js 22 and 24 on Linux, and on Node.js 24 on Windows. The Linux Node.js 22 job runs the integration tests against Godot 4.8.
`npm test` builds the server first so executable-entry tests use current code.
Tests include real MCP requests over the SDK's in-memory transport, filesystem
boundary checks, symbolic link escapes, project scaffolding, schema validation
and cursor pagination. Set `GODOT_SMOKE_PATH` to the full path of a Godot 4.4+
executable to enable the live integration tests. They create temporary projects,
edit scenes and resources, and run a headless game through the stdio server.
The `capture_movie` integration tests also need a display, so they are skipped
on Linux when neither `DISPLAY` nor `WAYLAND_DISPLAY` is set.

## Architecture

The server uses two communication channels:

1. **Headless CLI** - For operations that don't need a running game (scene reading, modification, resource creation). Runs Godot with `--headless --script godot_operations.gd <operation> <json_params>`.

2. **TCP Socket** - The `mcp_interaction_server.gd` autoload receives runtime commands from the TypeScript MCP server over a loopback connection.

### Source layout

| Path | Description |
|------|-------------|
| `src/index.ts` | MCP server, tool definitions, and all handlers |
| `src/tool-catalog.ts` | Compact tool mode: operation domains, catalog text and `godot_call` argument checks |
| `src/utils.ts` | Pure utility functions (parameter mapping, validation, error helpers) |
| `src/scripts/godot_operations.gd` | Headless GDScript operations runner |
| `src/scripts/mcp_interaction_server.gd` | TCP interaction server autoload |
| `tests/` | Vitest test suite |

## Testing

The project uses [Vitest](https://vitest.dev/). The suites in `tests/` cover:

| Files | What they cover |
|-------|-----------------|
| `utils`, `dotnet`, `project-config`, `project-search`, `file-io` | Parameter mapping, path validation, .NET scaffolding, `project.godot` and export preset parsing, text search, line-range file reads |
| `tool-definitions`, `handlers`, `release-metadata` | Every tool is defined, routed and described; argument transforms; version and tool-count consistency across `package.json`, `package-lock.json`, `server.json` and this README |
| `security`, `project-lifecycle`, `interaction-autoload`, `compact-mode` | Real MCP requests over the SDK's in-memory transport: filesystem boundaries, symbolic link escapes, process lifecycle, paged debug output, bridge install and cleanup, compact tool mode |
| `cli-entry`, `cli-shutdown` | The built executable starts through its aliases and shuts down cleanly |
| `validate-script`, `import-assets`, `uid-engine`, `engine-smoke`, `runtime-smoke` | GDScript diagnostics, asset import, UIDs, scene editing and a headless game against a real engine (the engine cases need `GODOT_SMOKE_PATH`) |

Release versions come from `package.json`. Run `npm version <patch|minor|major>` to
bump it: the `version` script copies the new number into `server.json` before npm
creates the release commit and tag.

```bash
npm test          # run once
npm run test:watch  # watch mode
```

## Example Prompts

```text
"Run my Godot project and check for errors"

"Eval this in my running game: return get_tree().current_scene.name"

"Get the player's position in the running game"

"Set the player's health to 100"

"Read the test_level.tscn scene and show me the node tree"

"Change the player's speed property in the player.tscn scene file"

"List all .gd files in my project"

"Connect the enemy's 'died' signal to the game manager's 'on_enemy_died' method"

"Tween the camera's position to (0, 10, -5) over 2 seconds with ease-out"

"Get performance metrics - what's my FPS and draw call count?"

"Pause the game and take a screenshot"

"Find all CharacterBody3D nodes in the scene"

"Create a new Godot project called 'MyGame' and write a player script"

"Create a new C# (.NET) Godot project and add a CharacterBody2D script"

"Validate player.gd for errors"

"Check all my changed GDScript files for syntax errors before I run the game"

"Hold down the W key for 2 seconds to test walking"

"Cast a ray from the player downward to check for ground"

"Get the camera position and move it to look at the player"

"Show me the latest error messages from the running game"
```

## License

This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details.

## Credits

- **Original project**: [godot-mcp](https://github.com/Coding-Solo/godot-mcp) by [Solomon Elias (Coding-Solo)](https://github.com/Coding-Solo) - provided the foundational MCP server architecture, headless operations system, and TCP interaction framework
- **Extended by**: [Tugcan Topaloglu](https://github.com/tugcantopaloglu) - extended to 162 tools covering networking, 3D/2D rendering, UI controls, audio effects, animation trees, file I/O, runtime code execution, node manipulation, signals, project creation, camera control, physics, and comprehensive type conversion
