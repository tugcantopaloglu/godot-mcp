#!/usr/bin/env -S godot --headless --script
extends SceneTree
@warning_ignore_start("untyped_declaration", "inference_on_variant", "unsafe_property_access", "unsafe_method_access", "unsafe_cast", "unsafe_call_argument", "return_value_discarded", "narrowing_conversion", "int_as_enum_without_cast")

const SceneDependencies = preload("scene_dependencies.gd")

# Debug mode flag
var debug_mode = false
# Set by _fail(). A batch clears it before each operation to learn whether that operation failed.
var _failed := false

# The operations that a batch may run. read-only and project-wide operations stay single calls.
const BATCH_OPERATIONS := ["create_scene", "add_node", "load_sprite", "save_scene", "modify_node", "remove_node",
    "attach_script", "create_resource", "manage_resource", "manage_scene_signals", "manage_theme_resource",
    "manage_scene_structure"]

func _initialize():
    var args = OS.get_cmdline_args()
    debug_mode = "--debug-godot" in args
    var script_index = args.find("--script")
    if script_index < 0 or args.size() < script_index + 4:
        log_error("Usage: godot --headless --script godot_operations.gd <operation> <json_params>")
        _fail()
        return

    var operation = args[script_index + 2]
    var params_text: String = args[script_index + 3]
    # Parameters too long for a command line arrive as "@" followed by a JSON file path.
    if params_text.begins_with("@"):
        params_text = FileAccess.get_file_as_string(params_text.substr(1))
        if params_text.is_empty():
            log_error("Could not read operation parameters from " + args[script_index + 3].substr(1))
            _fail()
            return
    var json = JSON.new()
    if json.parse(params_text) != OK:
        log_error("Invalid JSON parameters at line %d: %s" % [json.get_error_line(), json.get_error_message()])
        _fail()
        return
    var params = json.data
    if not params is Dictionary:
        log_error("Operation parameters must be a JSON object")
        _fail()
        return

    log_info("Executing operation: " + operation)
    # quit() schedules the exit for the end of this frame. Operations can set
    # a nonzero exit code before control returns to the engine.
    quit()
    _run_operation(operation, params)


# Record a failed operation and set a nonzero exit code.
func _fail() -> void:
    _failed = true
    quit(1)


# Run several operations in this one process. Each prints BATCH_OPERATION_BEGIN and
# BATCH_OPERATION_END markers on both streams so the caller can attribute output.
func batch(params):
    var operations = params.get("operations")
    if not operations is Array or operations.is_empty():
        log_error("batch needs a non-empty operations array")
        _fail()
        return
    var stop_on_error: bool = params.get("stop_on_error", true)
    var any_failed := false
    for index in range(operations.size()):
        var entry = operations[index]
        var operation = entry.get("operation", "") if entry is Dictionary else ""
        var operation_params = entry.get("params", {}) if entry is Dictionary else null
        print("BATCH_OPERATION_BEGIN %d" % index)
        printerr("BATCH_OPERATION_BEGIN %d" % index)
        _failed = false
        if not operation in BATCH_OPERATIONS:
            log_error("Operation %s cannot run in a batch" % str(operation))
            _fail()
        elif not operation_params is Dictionary:
            log_error("Operation %d needs a params object" % index)
            _fail()
        else:
            _run_operation(operation, operation_params)
        var ok := not _failed
        print("BATCH_OPERATION_END " + JSON.stringify({"index": index, "operation": operation, "ok": ok}))
        printerr("BATCH_OPERATION_END %d" % index)
        if not ok:
            any_failed = true
            if stop_on_error:
                break
    _failed = any_failed
    quit(1 if any_failed else 0)


func _run_operation(operation: String, params: Dictionary) -> void:
    match operation:
        "batch":
            batch(params)
        "create_scene":
            create_scene(params)
        "add_node":
            add_node(params)
        "load_sprite":
            load_sprite(params)
        "export_mesh_library":
            export_mesh_library(params)
        "save_scene":
            save_scene(params)
        "get_uid":
            get_uid(params)
        "resave_resources":
            resave_resources(params)
        "read_scene":
            read_scene(params)
        "modify_node":
            modify_node(params)
        "remove_node":
            remove_node(params)
        "attach_script":
            attach_script(params)
        "create_resource":
            create_resource(params)
        "manage_resource":
            manage_resource(params)
        "manage_scene_signals":
            manage_scene_signals(params)
        "manage_theme_resource":
            manage_theme_resource(params)
        "manage_scene_structure":
            manage_scene_structure(params)
        _:
            log_error("Unknown operation: " + operation)
            _fail()

# Logging functions
func log_debug(message):
    if debug_mode:
        print("[DEBUG] " + message)

func log_info(message):
    print("[INFO] " + message)

func log_error(message):
    printerr("[ERROR] " + message)

# Get a script by name or path
func get_script_by_name(name_of_class):
    if debug_mode:
        print("Attempting to get script for class: " + name_of_class)
    
    # Try to load it directly if it's a resource path
    if ResourceLoader.exists(name_of_class, "Script"):
        if debug_mode:
            print("Resource exists, loading directly: " + name_of_class)
        var script = load(name_of_class) as Script
        if script:
            if debug_mode:
                print("Successfully loaded script from path")
            return script
        else:
            printerr("Failed to load script from path: " + name_of_class)
    elif debug_mode:
        print("Resource not found, checking global class registry")
    
    # Search for it in the global class registry if it's a class name
    var global_classes = ProjectSettings.get_global_class_list()
    if debug_mode:
        print("Searching through " + str(global_classes.size()) + " global classes")
    
    for global_class in global_classes:
        var found_name_of_class = global_class["class"]
        var found_path = global_class["path"]
        
        if found_name_of_class == name_of_class:
            if debug_mode:
                print("Found matching class in registry: " + found_name_of_class + " at path: " + found_path)
            var script = load(found_path) as Script
            if script:
                if debug_mode:
                    print("Successfully loaded script from registry")
                return script
            else:
                printerr("Failed to load script from registry path: " + found_path)
                break
    
    printerr("Could not find script for class: " + name_of_class)
    return null

func _instantiate_node(class_name_or_path: String) -> Node:
    if ClassDB.class_exists(class_name_or_path):
        if ClassDB.is_parent_class(class_name_or_path, "Node") and ClassDB.can_instantiate(class_name_or_path):
            return ClassDB.instantiate(class_name_or_path) as Node
    else:
        var script = get_script_by_name(class_name_or_path)
        if script is GDScript and script.can_instantiate() and ClassDB.is_parent_class(script.get_instance_base_type(), "Node"):
            return script.new() as Node
    printerr("Failed to instantiate node of type: " + class_name_or_path)
    return null


func _resource_path(path: String) -> String:
    return path if path.begins_with("res://") else "res://" + path


# A batch can change a scene or resource between operations, and saves go through a
# staging file, so the resource cache may hold an older copy. Always read from disk.
func _load_fresh(path: String, type_hint: String = "") -> Resource:
    return ResourceLoader.load(path, type_hint, ResourceLoader.CACHE_MODE_REPLACE_DEEP)


func _load_scene_root(path: String) -> Node:
    var scene = _load_fresh(path) as PackedScene
    if scene == null or not scene.can_instantiate():
        printerr("Failed to load scene: " + path)
        return null
    # Retain inherited and instanced scene state when this tree is repacked.
    var scene_root = scene.instantiate(PackedScene.GEN_EDIT_STATE_MAIN)
    if scene_root == null:
        printerr("Failed to instantiate scene: " + path)
    return scene_root


func _save_packed_scene(scene: PackedScene, path: String, verify: Callable) -> bool:
    var error = DirAccess.make_dir_recursive_absolute(ProjectSettings.globalize_path(path.get_base_dir()))
    if error == OK:
        error = _save_resource(scene, path, verify)
    if error != OK:
        printerr("Failed to save scene %s: %s" % [path, error_string(error)])
        return false
    return true


func _save_resource(resource: Resource, path: String, verify := Callable()) -> Error:
    var extension = path.get_extension().to_lower()
    var preserve_text_uid: bool = extension in ["tscn", "tres"]
    if not preserve_text_uid and not verify.is_valid():
        return ResourceSaver.save(resource, path)
    var uid: int = ResourceUID.INVALID_ID
    if preserve_text_uid:
        if FileAccess.file_exists(path):
            uid = _read_resource_uid(path)
        if uid == ResourceUID.INVALID_ID:
            uid = ResourceSaver.get_resource_id_for_path(path, true)
        if uid == ResourceUID.INVALID_ID:
            uid = ResourceUID.create_id()
    elif extension == "scn" and FileAccess.file_exists(path) and ResourceSaver.has_method("set_uid"):
        uid = _read_resource_uid(path)
    # Stage in the destination's directory so relative dependency paths stay valid.
    var staging = path.get_base_dir().path_join(".godot-mcp-%s.%s" % [ResourceUID.create_id(), extension])
    var error = ResourceSaver.save(resource, staging)
    if error == OK and uid != ResourceUID.INVALID_ID:
        if ResourceSaver.has_method("set_uid"):
            error = ResourceSaver.call("set_uid", staging, uid)
        else:
            error = _set_text_resource_uid(staging, uid)
    if error == OK and verify.is_valid() and not _verify_scene_write(staging, path, verify):
        error = ERR_INVALID_DATA
    if error == OK:
        error = DirAccess.rename_absolute(staging, path)
    if error == OK and uid != ResourceUID.INVALID_ID:
        # Saving registered the UID for the staging file. Point it at the final path so
        # later operations in the same process resolve the UID to a file that exists.
        if ResourceUID.has_id(uid):
            ResourceUID.set_id(uid, path)
        else:
            ResourceUID.add_id(uid, path)
    if error != OK and FileAccess.file_exists(staging):
        DirAccess.remove_absolute(staging)
    return error


func _set_text_resource_uid(path: String, uid: int) -> Error:
    # Godot 4.4 has no ResourceSaver.set_uid. Rewrite the generated header and
    # stream the rest unchanged, including embedded binary resource data.
    var input = FileAccess.open(path, FileAccess.READ)
    if input == null:
        return FileAccess.get_open_error()
    var header = input.get_line()
    if not header.ends_with("]"):
        return ERR_FILE_CORRUPT
    var uid_field = ' uid="%s"' % ResourceUID.id_to_text(uid)
    var uid_regex = RegEx.create_from_string(r'\suid="[^"]*"')
    header = uid_regex.sub(header, uid_field) if uid_regex.search(header) else header.left(-1) + uid_field + "]"
    var output_path = path + ".tmp"
    var output = FileAccess.open(output_path, FileAccess.WRITE)
    if output == null:
        return FileAccess.get_open_error()
    output.store_line(header)
    var remaining = input.get_length() - input.get_position()
    var error = output.get_error()
    while remaining > 0 and error == OK:
        var count = mini(remaining, 65536)
        var bytes = input.get_buffer(count)
        if bytes.size() != count:
            error = ERR_FILE_CANT_READ
            break
        output.store_buffer(bytes)
        error = output.get_error()
        remaining -= count
    output.flush()
    if error == OK:
        error = output.get_error()
    input.close()
    output.close()
    if error == OK:
        error = DirAccess.rename_absolute(output_path, path)
    if error != OK:
        DirAccess.remove_absolute(output_path)
    return error


func _save_scene_tree(scene_root: Node, path: String, verify: Callable) -> bool:
    var scene = PackedScene.new()
    var error = scene.pack(scene_root)
    if error != OK:
        printerr("Failed to pack scene %s: %s" % [path, error_string(error)])
        return false
    return _save_packed_scene(scene, path, verify)


func _verify_scene_write(saved_path: String, destination: String, verify: Callable) -> bool:
    var scene := ResourceLoader.load(saved_path, "PackedScene", ResourceLoader.CACHE_MODE_IGNORE) as PackedScene
    var scene_root: Node = scene.instantiate() if scene != null and scene.can_instantiate() else null
    var mismatch: String = "the saved scene could not be reopened and instantiated"
    if scene_root != null:
        mismatch = verify.call(scene, scene_root)
        scene_root.free()
    if not mismatch.is_empty():
        printerr("Scene write verification failed for %s: %s" % [destination, mismatch])
        return false
    return true


func _report_scene_write(path: String, evidence: Dictionary) -> void:
    evidence["scenePath"] = path
    print("SCENE_WRITE_VERIFIED " + JSON.stringify(evidence))


func _node_script_path(node: Node, scene_path: String) -> String:
    var script := node.get_script() as Script
    if script == null:
        return ""
    var script_path := script.resource_path
    return script_path.substr(scene_path.length()) if not scene_path.is_empty() and script_path.begins_with(scene_path + "::") else script_path


func _save_verified_node(scene_root: Node, node: Node, path: String, properties: Dictionary, instance_scene_path: String = "") -> bool:
    var node_path := scene_root.get_path_to(node)
    var node_class := node.get_class()
    var script_path := _node_script_path(node, scene_root.scene_file_path)
    var node_name := node.name
    return _save_scene_tree(scene_root, path, func(scene: PackedScene, restored_root: Node) -> String:
        var restored := restored_root.get_node_or_null(node_path)
        if restored == null or restored.name != node_name or restored.get_class() != node_class:
            return "expected node %s of type %s" % [node_path, node_class]
        if not instance_scene_path.is_empty() and not _has_scene_link(scene, node_path, instance_scene_path):
            return "expected node %s to remain linked to %s" % [node_path, instance_scene_path]
        if _node_script_path(restored, restored_root.scene_file_path) != script_path:
            return "script on node %s did not persist" % node_path
        for property in properties:
            if not property in restored or not _scene_values_match(properties[property], restored.get(property)):
                return "property '%s' on node %s did not persist with the requested value" % [property, node_path]
        return "")


func _has_scene_link(scene: PackedScene, node_path: NodePath, source_path: String) -> bool:
    var state := scene.get_state()
    for index in range(state.get_node_count()):
        if String(state.get_node_path(index)).trim_prefix("./") == String(node_path):
            var instance := state.get_node_instance(index)
            return instance != null and instance.resource_path == source_path
    return false


func _scene_values_match(expected: Variant, actual: Variant) -> bool:
    if typeof(expected) != typeof(actual):
        return false
    if expected is Resource:
        return actual is Resource and expected.get_class() == actual.get_class() and expected.resource_path == actual.resource_path
    match typeof(expected):
        TYPE_FLOAT:
            return is_equal_approx(expected, actual)
        TYPE_VECTOR2, TYPE_VECTOR3, TYPE_COLOR, TYPE_QUATERNION, TYPE_RECT2, TYPE_AABB, TYPE_BASIS, TYPE_TRANSFORM3D, TYPE_TRANSFORM2D:
            return expected.is_equal_approx(actual)
    return expected == actual


func _scene_node_structure(node: Node, subtree_root: Node, scene_path: String, structure: Array) -> void:
    structure.append([subtree_root.get_path_to(node), node.name, node.get_class(), _node_script_path(node, scene_path)])
    for child in node.get_children():
        if child.owner != null:
            _scene_node_structure(child, subtree_root, scene_path, structure)


func create_scene(params):
    var path = _resource_path(params.scene_path)
    var scene_root = _instantiate_node(params.get("root_node_type", "Node2D"))
    if scene_root == null:
        _fail()
        return
    scene_root.name = "root"
    var node_class: String = scene_root.get_class()
    var saved = _save_verified_node(scene_root, scene_root, path, {})
    scene_root.free()
    if not saved:
        _fail()
        return
    print("Scene created successfully at: " + path)
    _report_scene_write(path, {"checks": ["node"], "nodePath": ".", "nodeType": node_class})


func add_node(params):
    var path = _resource_path(params.scene_path)
    var instance_path: String = params.get("instance_scene_path", "")
    if not instance_path.is_empty():
        instance_path = _resource_path(instance_path).simplify_path()
        if SceneDependencies.references(instance_path, path):
            printerr("Instancing %s in %s would create a scene dependency cycle" % [instance_path, path])
            _fail()
            return
    var scene_root = _load_scene_root(path)
    if scene_root == null:
        _fail()
        return
    var parent_path = params.get("parent_node_path", "root")
    var node_path_value := NodePath(parent_path)
    var parent = _resolve_scene_node(scene_root, parent_path) if not node_path_value.is_absolute() and node_path_value.get_subname_count() == 0 else null
    if parent == null or (parent != scene_root and not scene_root.is_ancestor_of(parent)):
        printerr("Parent node not found in the scene: " + parent_path)
        scene_root.free()
        _fail()
        return
    var node_name = params.node_name
    if node_name.is_empty() or node_name.validate_node_name() != node_name or parent.has_node(NodePath(node_name)):
        printerr("Invalid or duplicate child node name: " + node_name)
        scene_root.free()
        _fail()
        return
    var new_node: Node
    if instance_path.is_empty():
        new_node = _instantiate_node(params.node_type)
    else:
        var source_scene := _load_fresh(instance_path, "PackedScene") as PackedScene
        if source_scene != null and source_scene.can_instantiate():
            new_node = source_scene.instantiate(PackedScene.GEN_EDIT_STATE_INSTANCE)
        if new_node == null:
            printerr("Failed to instantiate scene: " + instance_path)
    if new_node == null:
        scene_root.free()
        _fail()
        return
    new_node.name = node_name
    parent.add_child(new_node)
    new_node.owner = scene_root
    var expected_properties: Dictionary = {}
    var saved := _set_properties(new_node, params.get("properties", {}), expected_properties)
    var node_path := str(scene_root.get_path_to(new_node))
    var node_class: String = new_node.get_class()
    saved = saved and _save_verified_node(scene_root, new_node, path, expected_properties, instance_path)
    scene_root.free()
    if not saved:
        _fail()
        return
    var evidence := {"checks": ["node", "properties"], "nodePath": node_path,
        "nodeType": node_class, "properties": expected_properties.keys()}
    if not instance_path.is_empty():
        evidence["checks"].append("instanceScene")
        evidence["instanceScenePath"] = instance_path
        print("Scene '%s' instanced as '%s'" % [instance_path, node_name])
    else:
        print("Node '%s' of type '%s' added successfully" % [node_name, params.node_type])
    _report_scene_write(path, evidence)


func load_sprite(params):
    var path = _resource_path(params.scene_path)
    var scene_root = _load_scene_root(path)
    if scene_root == null:
        _fail()
        return
    var sprite = _resolve_scene_node(scene_root, params.node_path)
    if not (sprite is Sprite2D or sprite is Sprite3D or sprite is TextureRect):
        printerr("Sprite node missing or incompatible: " + params.node_path)
        scene_root.free()
        _fail()
        return
    var texture_path = _resource_path(params.texture_path)
    var texture = load(texture_path) as Texture2D
    if texture == null:
        printerr("Failed to load texture: " + texture_path)
        scene_root.free()
        _fail()
        return
    sprite.texture = texture
    var node_path := str(scene_root.get_path_to(sprite))
    var saved := _save_verified_node(scene_root, sprite, path, {"texture": texture})
    scene_root.free()
    if not saved:
        _fail()
        return
    print("Sprite loaded successfully with texture: " + texture_path)
    _report_scene_write(path, {"checks": ["node", "texture"], "nodePath": node_path, "texturePath": texture_path})

# Export a scene as a MeshLibrary resource
func export_mesh_library(params):
    var scene_path = params.scene_path
    if not scene_path.begins_with("res://"):
        scene_path = "res://" + scene_path
    var output_path = params.output_path
    if not output_path.begins_with("res://"):
        output_path = "res://" + output_path

    var scene = _load_fresh(scene_path) as PackedScene
    if scene == null:
        printerr("Failed to load scene: " + scene_path)
        _fail()
        return
    var scene_root = scene.instantiate()
    if scene_root == null:
        printerr("Failed to instantiate scene: " + scene_path)
        _fail()
        return

    # Items occupy individual GridMap cells. Ignore their layout in the source
    # scene, but retain mesh and collider offsets within each item.
    var transform_in_item = func(node: Node, item: Node) -> Transform3D:
        var result = Transform3D.IDENTITY
        while node != item:
            if node is Node3D:
                result = node.transform * result
            node = node.get_parent()
        return result

    var mesh_library = MeshLibrary.new()
    var item_names = params.get("mesh_item_names", [])
    var item_id = 0
    for item in scene_root.get_children():
        if not item_names.is_empty() and str(item.name) not in item_names:
            continue

        var mesh_instance = item as MeshInstance3D
        if mesh_instance == null:
            for candidate in item.find_children("*", "MeshInstance3D", true, false):
                if candidate.mesh != null:
                    mesh_instance = candidate
                    break
        if mesh_instance == null or mesh_instance.mesh == null:
            continue

        mesh_library.create_item(item_id)
        mesh_library.set_item_name(item_id, str(item.name))
        mesh_library.set_item_mesh(item_id, mesh_instance.mesh)
        mesh_library.set_item_mesh_transform(item_id, transform_in_item.call(mesh_instance, item))

        var shapes = []
        for collider in item.find_children("*", "CollisionShape3D", true, false):
            if collider.shape != null and not collider.disabled:
                shapes.append(collider.shape)
                shapes.append(transform_in_item.call(collider, item))
        mesh_library.set_item_shapes(item_id, shapes)
        item_id += 1

    scene_root.free()
    if item_id == 0:
        printerr("No valid meshes found in the scene for the requested items")
        _fail()
        return

    var dir_error = DirAccess.make_dir_recursive_absolute(ProjectSettings.globalize_path(output_path.get_base_dir()))
    if dir_error != OK:
        printerr("Failed to create MeshLibrary directory: " + error_string(dir_error))
        _fail()
        return

    var save_error = _save_resource(mesh_library, output_path)
    if save_error != OK:
        printerr("Failed to save MeshLibrary: " + error_string(save_error))
        _fail()
        return
    print("MeshLibrary exported successfully with " + str(item_id) + " items to: " + output_path)

func _read_resource_uid(path: String) -> int:
    # Runtime UID queries may consult an absent or stale editor cache. Read
    # the persisted ID first, including in a freshly checked out project.
    var extension = path.get_extension().to_lower()
    if extension in ["tscn", "tres"]:
        var file = FileAccess.open(path, FileAccess.READ)
        if file == null:
            return ResourceUID.INVALID_ID
        var header = ""
        while not file.eof_reached():
            var line = file.get_line().strip_edges()
            if line.is_empty() or line.begins_with(";"):
                continue
            if header.is_empty() and not (line.begins_with("[gd_scene") or line.begins_with("[gd_resource")):
                return ResourceUID.INVALID_ID
            header += " " + line
            if line.contains("]"):
                break
        file.close()
        var field = RegEx.create_from_string(r'\suid\s*=\s*"(uid://[a-z0-9]+)"').search(header)
        if field != null:
            return ResourceUID.text_to_id(field.get_string(1))
        return ResourceUID.INVALID_ID
    var dir = DirAccess.open(path.get_base_dir())
    if dir == null:
        return ResourceUID.INVALID_ID
    if FileAccess.file_exists(path + ".uid"):
        if dir.is_link(path.get_file() + ".uid"):
            return ResourceUID.INVALID_ID
        return ResourceUID.text_to_id(FileAccess.get_file_as_string(path + ".uid").strip_edges())
    if FileAccess.file_exists(path + ".import"):
        if dir.is_link(path.get_file() + ".import"):
            return ResourceUID.INVALID_ID
        var metadata = ConfigFile.new()
        if metadata.load(path + ".import") == OK:
            return ResourceUID.text_to_id(metadata.get_value("remap", "uid", ""))
        return ResourceUID.INVALID_ID
    return ResourceLoader.get_resource_uid(path)


func get_uid(params):
    var path = _resource_path(params.file_path)
    if not FileAccess.file_exists(path):
        printerr("File does not exist: " + path)
        _fail()
        return
    var uid = _read_resource_uid(path)
    var result = {"file": path, "absolutePath": ProjectSettings.globalize_path(path), "exists": uid != ResourceUID.INVALID_ID}
    if result.exists:
        result.uid = ResourceUID.id_to_text(uid)
    else:
        result.message = "No UID is registered for this file."
    print("UID_RESULT " + JSON.stringify(result))


func resave_resources(_params):
    var pending = ["res://"]
    var scenes = []
    var resources_without_uid = []
    var verified_sidecars = 0
    while not pending.is_empty():
        var folder = pending.pop_back()
        var dir = DirAccess.open(folder)
        if dir == null:
            printerr("Cannot scan resource directory: " + folder)
            _fail()
            return
        for child in dir.get_directories():
            var child_path = folder.path_join(child)
            if not child.begins_with(".") and not dir.is_link(child) and not FileAccess.file_exists(child_path.path_join(".gdignore")) and not FileAccess.file_exists(child_path.path_join("project.godot")):
                pending.append(child_path)
        for file in dir.get_files():
            if dir.is_link(file):
                continue
            var path = folder.path_join(file)
            match file.get_extension().to_lower():
                "tscn":
                    scenes.append(path)
                "tres":
                    if _read_resource_uid(path) == ResourceUID.INVALID_ID:
                        resources_without_uid.append(path)
                "gd", "gdshader", "gdshaderinc":
                    if not FileAccess.file_exists(path + ".uid") or _read_resource_uid(path) == ResourceUID.INVALID_ID:
                        printerr("Godot import did not generate a valid UID for: " + path)
                        _fail()
                        return
                    verified_sidecars += 1

    for path in resources_without_uid + scenes:
        var resource = ResourceLoader.load(path)
        if resource == null:
            printerr("Cannot load resource for UID update: " + path)
            _fail()
            return
        var error = ResourceSaver.save(resource, path)
        if error != OK or _read_resource_uid(path) == ResourceUID.INVALID_ID:
            printerr("Could not persist resource UID: " + path)
            _fail()
            return
    print("UID_RESULT " + JSON.stringify({"scenesResaved": scenes.size(), "resourcesAssigned": resources_without_uid.size(), "sidecarsVerified": verified_sidecars}))


func save_scene(params):
    var source_path = _resource_path(params.scene_path)
    var scene := _load_fresh(source_path) as PackedScene
    if scene == null or not scene.can_instantiate():
        printerr("Failed to load scene: " + source_path)
        _fail()
        return
    var original_state := scene.get_state()
    var path = _resource_path(params.get("new_path", source_path))
    if not _save_packed_scene(scene, path, func(restored_scene: PackedScene, _restored_root: Node) -> String:
        var restored_state := restored_scene.get_state()
        if not _stored_scene_structure_matches(original_state, restored_state):
            return "the node structure changed while saving"
        if _stored_connections(original_state) != _stored_connections(restored_state):
            return "the stored signal connections changed while saving"
        return ""):
        _fail()
        return
    print("Scene saved successfully to: " + path)
    _report_scene_write(path, {"checks": ["nodeStructure", "storedConnections"],
        "nodeCount": original_state.get_node_count(), "connectionCount": original_state.get_connection_count()})


func _stored_scene_structure_matches(expected: SceneState, actual: SceneState) -> bool:
    if expected.get_node_count() != actual.get_node_count():
        return false
    for index in expected.get_node_count():
        if expected.get_node_path(index) != actual.get_node_path(index) or expected.get_node_type(index) != actual.get_node_type(index):
            return false
        var expected_instance := expected.get_node_instance(index)
        var actual_instance := actual.get_node_instance(index)
        if expected_instance != actual_instance and not _scene_values_match(expected_instance, actual_instance):
            return false
    return true


func _set_properties(target: Object, properties, expected_properties: Variant = null) -> bool:
    if not properties is Dictionary:
        printerr("Properties must be a JSON object")
        return false
    for key in properties:
        var property: String = key
        if not property.contains("/") and not property in target and property.to_snake_case() in target:
            property = property.to_snake_case()
        var raw_value = properties[key]
        var definition = {}
        for entry in target.get_property_list():
            if entry.name == property:
                definition = entry
                break
        if definition.is_empty():
            # Metadata and other dynamic properties can be created on assignment.
            target.set(property, raw_value)
            if not property in target:
                printerr("Unknown property '%s' on %s" % [property, target.get_class()])
                return false
            if expected_properties != null:
                expected_properties[property] = raw_value
            continue
        var expected = definition.type
        var value = _convert_property_value(expected, raw_value)
        var valid = expected == TYPE_NIL or typeof(value) == expected
        if expected == TYPE_OBJECT:
            valid = value == null and raw_value == null
            if value is Object:
                var object_class: String = definition.class_name
                valid = object_class.is_empty() or not ClassDB.class_exists(object_class) or value.is_class(object_class)
        elif expected == TYPE_STRING_NAME:
            valid = value is String or value is StringName
        elif expected >= TYPE_PACKED_BYTE_ARRAY:
            valid = value is Array or typeof(value) == expected
        if not valid or definition.usage & PROPERTY_USAGE_READ_ONLY:
            printerr("Invalid value for property '%s' on %s (expected %s)" % [property, target.get_class(), type_string(expected)])
            return false
        target.set(property, value)
        if expected_properties != null:
            if expected == TYPE_STRING_NAME or expected >= TYPE_PACKED_BYTE_ARRAY:
                value = type_convert(value, expected)
            expected_properties[property] = value
    return true


func _convert_property_value(type_id, value):
    match type_id:
        TYPE_VECTOR2:
            if value is Dictionary and value.has("x") and value.has("y"):
                return Vector2(float(value.get("x", 0)), float(value.get("y", 0)))
        TYPE_VECTOR2I:
            if value is Dictionary and value.has("x") and value.has("y"):
                return Vector2i(int(value.get("x", 0)), int(value.get("y", 0)))
        TYPE_VECTOR3:
            if value is Dictionary and value.has("x") and value.has("y"):
                return Vector3(float(value.get("x", 0)), float(value.get("y", 0)), float(value.get("z", 0)))
        TYPE_VECTOR3I:
            if value is Dictionary and value.has("x") and value.has("y"):
                return Vector3i(int(value.get("x", 0)), int(value.get("y", 0)), int(value.get("z", 0)))
        TYPE_COLOR:
            if value is Dictionary and value.has("r") and value.has("g") and value.has("b"):
                return Color(float(value.get("r", 0)), float(value.get("g", 0)), float(value.get("b", 0)), float(value.get("a", 1.0)))
            if value is String and value.begins_with("#"):
                return Color.html(value)
        TYPE_QUATERNION:
            if value is Dictionary:
                return Quaternion(float(value.get("x", 0)), float(value.get("y", 0)), float(value.get("z", 0)), float(value.get("w", 1)))
        TYPE_RECT2:
            if value is Dictionary and value.has("position") and value.has("size"):
                var pos = value["position"]
                var sz = value["size"]
                return Rect2(float(pos.get("x", 0)), float(pos.get("y", 0)), float(sz.get("x", 0)), float(sz.get("y", 0)))
        TYPE_AABB:
            if value is Dictionary and value.has("position") and value.has("size"):
                var pos = value["position"]
                var sz = value["size"]
                return AABB(
                    Vector3(float(pos.get("x", 0)), float(pos.get("y", 0)), float(pos.get("z", 0))),
                    Vector3(float(sz.get("x", 0)), float(sz.get("y", 0)), float(sz.get("z", 0)))
                )
        TYPE_BASIS:
            if value is Dictionary and value.has("x") and value.has("y") and value.has("z"):
                var bx = value["x"]
                var by = value["y"]
                var bz = value["z"]
                return Basis(
                    Vector3(float(bx.get("x", 0)), float(bx.get("y", 0)), float(bx.get("z", 0))),
                    Vector3(float(by.get("x", 0)), float(by.get("y", 0)), float(by.get("z", 0))),
                    Vector3(float(bz.get("x", 0)), float(bz.get("y", 0)), float(bz.get("z", 0)))
                )
        TYPE_TRANSFORM3D:
            if value is Dictionary and value.has("basis") and value.has("origin"):
                var basis_d = value["basis"]
                var origin_d = value["origin"]
                var basis = Basis.IDENTITY
                if basis_d is Dictionary and basis_d.has("x"):
                    var bx = basis_d["x"]
                    var by = basis_d["y"]
                    var bz = basis_d["z"]
                    basis = Basis(
                        Vector3(float(bx.get("x", 0)), float(bx.get("y", 0)), float(bx.get("z", 0))),
                        Vector3(float(by.get("x", 0)), float(by.get("y", 0)), float(by.get("z", 0))),
                        Vector3(float(bz.get("x", 0)), float(bz.get("y", 0)), float(bz.get("z", 0)))
                    )
                var origin = Vector3(float(origin_d.get("x", 0)), float(origin_d.get("y", 0)), float(origin_d.get("z", 0)))
                return Transform3D(basis, origin)
        TYPE_TRANSFORM2D:
            if value is Dictionary and value.has("x") and value.has("y") and value.has("origin"):
                var tx = value["x"]
                var ty = value["y"]
                var t_origin = value["origin"]
                return Transform2D(
                    Vector2(float(tx.get("x", 0)), float(tx.get("y", 0))),
                    Vector2(float(ty.get("x", 0)), float(ty.get("y", 0))),
                    Vector2(float(t_origin.get("x", 0)), float(t_origin.get("y", 0)))
                )
        TYPE_BOOL:
            if value is String:
                return value.to_lower() == "true"
            return bool(value)
        TYPE_INT:
            return int(value)
        TYPE_FLOAT:
            return float(value)
        TYPE_STRING:
            return str(value)
        TYPE_NODE_PATH:
            return NodePath(str(value))
        TYPE_OBJECT:
            if value is String and value.begins_with("res://"):
                if ResourceLoader.exists(value):
                    var res = load(value)
                    if res != null:
                        return res
                printerr("Failed to load resource from path: " + value)
            return value
    return value

# Helper: Safe variant-to-string for scene reading
func _variant_to_string(value) -> String:
    if value == null:
        return "null"
    if value is String:
        return value
    if value is bool:
        return "true" if value else "false"
    if value is NodePath:
        return str(value)
    return str(value)

# Read a scene file and return its full node tree as JSON
func read_scene(params):
    if not params.has("scene_path"):
        printerr("scene_path is required")
        _fail()
        return

    var full_scene_path = params.scene_path
    if not full_scene_path.begins_with("res://"):
        full_scene_path = "res://" + full_scene_path

    log_info("Reading scene: " + full_scene_path)

    if not FileAccess.file_exists(full_scene_path):
        printerr("Scene file does not exist at: " + full_scene_path)
        _fail()
        return

    var scene = _load_fresh(full_scene_path) as PackedScene
    if not scene:
        printerr("Failed to load scene: " + full_scene_path)
        printerr("The scene may reference missing external resources.")
        # Try to read the .tscn file as text and return raw structure
        var f = FileAccess.open(full_scene_path, FileAccess.READ)
        if f:
            var raw_content = f.get_as_text()
            f.close()
            print("SCENE_JSON_START")
            print(JSON.stringify({"error": "Failed to instantiate scene, returning raw text", "raw": raw_content.substr(0, 4096)}))
            print("SCENE_JSON_END")
            return
        _fail()
        return

    var scene_root = scene.instantiate()
    if scene_root == null:
        printerr("Failed to instantiate scene: " + full_scene_path)
        _fail()
        return

    var tree_data = _walk_scene_tree(scene_root)

    # Output as JSON for the TypeScript side to parse
    print("SCENE_JSON_START")
    print(JSON.stringify(tree_data))
    print("SCENE_JSON_END")

    # Clean up
    scene_root.free()

func _walk_scene_tree(node) -> Dictionary:
    var info = {
        "name": node.name,
        "type": node.get_class(),
    }

    # Include script path if attached
    var node_script = node.get_script()
    if node_script != null and node_script is Script:
        info["script"] = node_script.resource_path

    # Collect non-default properties
    var props = {}
    for prop in node.get_property_list():
        var prop_name = prop["name"]
        var usage = prop.get("usage", 0)
        # Only include editor-visible, storage properties
        if usage & PROPERTY_USAGE_EDITOR and usage & PROPERTY_USAGE_STORAGE:
            var value = node.get(prop_name)
            if value != null:
                props[prop_name] = _variant_to_string(value)

    if props.size() > 0:
        info["properties"] = props

    # Include groups
    var groups = node.get_groups()
    if groups.size() > 0:
        var group_names = []
        for g in groups:
            group_names.append(str(g))
        info["groups"] = group_names

    # Recurse into children
    var children_arr = []
    for child in node.get_children():
        children_arr.append(_walk_scene_tree(child))

    if children_arr.size() > 0:
        info["children"] = children_arr

    return info

func modify_node(params):
    var path = _resource_path(params.scene_path)
    var scene_root = _load_scene_root(path)
    if scene_root == null:
        _fail()
        return
    var target = _resolve_scene_node(scene_root, params.node_path)
    if target == null:
        printerr("Node not found: " + params.node_path)
        scene_root.free()
        _fail()
        return
    var expected_properties: Dictionary = {}
    var saved := _set_properties(target, params.properties, expected_properties)
    var node_path := str(scene_root.get_path_to(target))
    saved = saved and _save_verified_node(scene_root, target, path, expected_properties)
    scene_root.free()
    if not saved:
        _fail()
        return
    print("Node modified successfully in: " + path)
    _report_scene_write(path, {"checks": ["node", "properties"], "nodePath": node_path,
        "properties": expected_properties.keys()})


func remove_node(params):
    var path = _resource_path(params.scene_path)
    var scene_root = _load_scene_root(path)
    if scene_root == null:
        _fail()
        return
    var target = _resolve_scene_node(scene_root, params.node_path)
    if target == null or target == scene_root:
        printerr("Cannot remove root or missing node: " + params.node_path)
        scene_root.free()
        _fail()
        return
    var removed_name = target.name
    var removed_path: NodePath = scene_root.get_path_to(target)
    target.free()
    var saved := _save_scene_tree(scene_root, path, func(_scene: PackedScene, restored: Node) -> String:
        return "removed node %s is still present" % removed_path if restored.has_node(removed_path) else "")
    scene_root.free()
    if not saved:
        _fail()
        return
    print("Node '%s' removed successfully from: %s" % [removed_name, path])
    _report_scene_write(path, {"checks": ["nodeAbsent"], "nodePath": str(removed_path)})


func attach_script(params):
    var path = _resource_path(params.scene_path)
    var scene_root = _load_scene_root(path)
    if scene_root == null:
        _fail()
        return
    var target = _resolve_scene_node(scene_root, params.node_path)
    if target == null:
        printerr("Node not found: " + params.node_path)
        scene_root.free()
        _fail()
        return
    var script_path = _resource_path(params.script_path)
    var script = load(script_path) as Script
    if script == null or not script.can_instantiate() or not target.is_class(script.get_instance_base_type()):
        printerr("Invalid or incompatible script: " + script_path)
        scene_root.free()
        _fail()
        return
    target.set_script(script)
    var node_path := str(scene_root.get_path_to(target))
    if target.get_script() != script:
        printerr("Failed to attach script: " + script_path)
        scene_root.free()
        _fail()
        return
    var saved := _save_verified_node(scene_root, target, path, {})
    scene_root.free()
    if not saved:
        _fail()
        return
    print("Script '%s' attached successfully to node in: %s" % [script_path, path])
    _report_scene_write(path, {"checks": ["node", "script"], "nodePath": node_path, "scriptPath": script_path})

# Create a resource file (.tres)
func create_resource(params):
    if not params.has("resource_type") or not params.has("resource_path"):
        printerr("resource_type and resource_path are required")
        _fail()
        return

    var resource_type = params.resource_type
    if not ClassDB.class_exists(resource_type):
        printerr("Unknown resource type: " + resource_type)
        _fail()
        return
    if not ClassDB.is_parent_class(resource_type, "Resource"):
        printerr("Type " + resource_type + " is not a Resource subclass")
        _fail()
        return
    if not ClassDB.can_instantiate(resource_type):
        printerr("Cannot instantiate resource type: " + resource_type)
        _fail()
        return

    var resource = ClassDB.instantiate(resource_type) as Resource
    var full_path = _resource_path(params.resource_path)
    if not _write_resource(resource, full_path, params.get("properties", {})):
        _fail()
        return
    print("Resource created successfully at: " + full_path)


func _write_resource(resource: Resource, path: String, properties) -> bool:
    if resource == null:
        printerr("Failed to initialize resource: " + path)
        return false
    if resource is Theme and properties is Dictionary:
        # New theme items only appear in the property list after their first assignment.
        var defaults = {"colors": Color(), "constants": 0, "font_sizes": 0, "fonts": null, "icons": null, "styles": null}
        for key in properties:
            var parts = key.split("/")
            if parts.size() == 3 and defaults.has(parts[1]):
                resource.set(key, defaults[parts[1]])
            elif parts.size() == 2 and parts[1] == "base_type" and properties[key] is String:
                resource.set(key, properties[key])
    if not _set_properties(resource, properties):
        return false
    var directory_error = DirAccess.make_dir_recursive_absolute(ProjectSettings.globalize_path(path.get_base_dir()))
    if directory_error != OK:
        printerr("Failed to create resource directory: " + path.get_base_dir() + " (" + error_string(directory_error) + ")")
        return false
    var save_error = _save_resource(resource, path)
    if save_error != OK:
        printerr("Failed to save resource: " + path + " (" + error_string(save_error) + ")")
        return false
    return true


func _stored_resource_properties(resource: Resource) -> Dictionary:
    var properties = {}
    for prop in resource.get_property_list():
        if prop["usage"] & PROPERTY_USAGE_STORAGE:
            properties[prop["name"]] = str(resource.get(prop["name"]))
    return properties


func manage_resource(params):
    var full_path = _resource_path(params.get("resource_path", ""))
    var action = params.get("action", "read")
    if action not in ["read", "modify"]:
        printerr("Unknown manage_resource action: " + action)
        _fail()
        return
    if not ResourceLoader.exists(full_path):
        printerr("Resource not found: " + full_path)
        _fail()
        return
    var resource = _load_fresh(full_path)
    if resource == null:
        printerr("Failed to load resource: " + full_path)
        _fail()
        return

    if action == "read":
        print("RESOURCE_JSON_START")
        print(JSON.stringify({"type": resource.get_class(), "path": full_path, "properties": _stored_resource_properties(resource)}))
        print("RESOURCE_JSON_END")
        return
    if not _write_resource(resource, full_path, params.get("properties", {})):
        _fail()
        return
    print("Resource modified: " + full_path)


func manage_scene_signals(params):
    var action = params.get("action", "list")
    var full_path = _resource_path(params.get("scene_path", ""))
    if full_path.get_extension().to_lower() != "tscn":
        printerr("Signal editing requires a .tscn scene")
        _fail()
        return
    var file = FileAccess.open(full_path, FileAccess.READ)
    if file == null:
        printerr("Cannot open scene: " + full_path)
        _fail()
        return
    var content = file.get_as_text()
    file.close()
    if action == "list":
        var connections = []
        for tag in _connection_tags(content):
            connections.append(tag.text)
        print("SIGNALS_JSON_START")
        print(JSON.stringify({"connections": connections}))
        print("SIGNALS_JSON_END")
        return
    if action != "add" and action != "remove":
        printerr("Unknown manage_scene_signals action: " + action)
        _fail()
        return
    var signal_name = params.get("signal_name", "")
    if signal_name.is_empty():
        printerr("signal_name is required to " + action + " a connection")
        _fail()
        return

    var evidence: Dictionary = {"signalName": signal_name, "changed": true}
    var verify: Callable
    if action == "add":
        var scene = _load_fresh(full_path) as PackedScene
        var scene_root = scene.instantiate() if scene != null else null
        if scene_root == null:
            printerr("Failed to instantiate scene: " + full_path)
            _fail()
            return
        var source_path = params.get("source_path", ".")
        var target_path = params.get("target_path", ".")
        var source = scene_root.get_node_or_null(source_path)
        var target = scene_root.get_node_or_null(target_path)
        var method = params.get("method", "")
        if source == null or not source.has_signal(signal_name):
            printerr("Source node or signal does not exist: " + signal_name)
            scene_root.free()
            _fail()
            return
        if target == null or method.is_empty() or not target.has_method(method):
            printerr("Target node or method does not exist: " + method)
            scene_root.free()
            _fail()
            return
        verify = func(_scene: PackedScene, restored: Node) -> String:
            var restored_source := restored.get_node_or_null(source_path)
            var restored_target := restored.get_node_or_null(target_path)
            if restored_source != null and restored_target != null and _has_persisted_connection(restored_source, signal_name, restored_target, method):
                return ""
            return "signal '%s' from %s to %s.%s was not persisted" % [signal_name, source_path, target_path, method]
        evidence["checks"] = ["connectionPresent"]
        evidence["sourcePath"] = source_path
        evidence["targetPath"] = target_path
        evidence["method"] = method
        if source.is_connected(signal_name, Callable(target, method)):
            var mismatch: String = verify.call(scene, scene_root)
            scene_root.free()
            if not mismatch.is_empty():
                printerr("Scene write verification failed for %s: %s" % [full_path, mismatch])
                _fail()
                return
            evidence["changed"] = false
            print("Signal connection already exists")
            _report_scene_write(full_path, evidence)
            return
        scene_root.free()
        var newline = "\r\n" if content.contains("\r\n") else "\n"
        var header = "[connection signal=%s from=%s to=%s method=%s]" % [
            var_to_str(signal_name), var_to_str(source_path), var_to_str(target_path), var_to_str(method)]
        content += newline + header + newline
    else:
        var filters = {"signal": signal_name}
        for pair in [["source_path", "from"], ["target_path", "to"], ["method", "method"]]:
            if params.has(pair[0]):
                filters[pair[1]] = params[pair[0]]
        var fragments = PackedStringArray()
        var offset = 0
        var removed_count := 0
        for tag in _connection_tags(content):
            if not filters.keys().all(func(key): return tag.fields.get(key) == filters[key]):
                continue
            fragments.append(content.substr(offset, tag.start - offset))
            offset = tag.end
            removed_count += 1
        verify = func(scene: PackedScene, _restored: Node) -> String:
            if _stored_connection_count(scene.get_state(), filters) > 0:
                return "matching stored signal connections are still present"
            return ""
        evidence["checks"] = ["connectionsAbsent"]
        evidence["removedCount"] = removed_count
        if offset == 0:
            if not _verify_scene_write(full_path, full_path, verify):
                _fail()
                return
            evidence["changed"] = false
            print("No matching signal connections")
            _report_scene_write(full_path, evidence)
            return
        fragments.append(content.substr(offset))
        content = "".join(fragments)

    # Replace the original only after the entire updated scene is on disk.
    var temp_path: String = full_path.get_base_dir().path_join(".godot-mcp-%s.tscn" % ResourceUID.create_id())
    file = FileAccess.open(temp_path, FileAccess.WRITE)
    if file == null:
        printerr("Cannot write scene in: " + full_path.get_base_dir())
        _fail()
        return
    var written = file.store_string(content)
    file.close()
    if written and not _verify_scene_write(temp_path, full_path, verify):
        DirAccess.remove_absolute(temp_path)
        _fail()
        return
    if not written or DirAccess.rename_absolute(temp_path, full_path) != OK:
        DirAccess.remove_absolute(temp_path)
        printerr("Failed to save signal connections: " + full_path)
        _fail()
        return
    print("Signal connections saved: " + full_path)
    _report_scene_write(full_path, evidence)


func _has_persisted_connection(source: Node, signal_name: String, target: Node, method: String) -> bool:
    var expected := Callable(target, method)
    for connection in source.get_signal_connection_list(signal_name):
        if connection["flags"] & CONNECT_PERSIST and connection["callable"] == expected:
            return true
    return false


func _stored_connections(state: SceneState) -> Array[Dictionary]:
    var connections: Array[Dictionary] = []
    for index in state.get_connection_count():
        connections.append({"signal": str(state.get_connection_signal(index)),
            "from": str(state.get_connection_source(index)), "to": str(state.get_connection_target(index)),
            "method": str(state.get_connection_method(index))})
    return connections


func _stored_connection_count(state: SceneState, filters: Dictionary) -> int:
    var count := 0
    for connection in _stored_connections(state):
        if filters.keys().all(func(key): return connection.get(key) == filters[key]):
            count += 1
    return count


func _connection_tags(content: String) -> Array:
    # Skip quoted values and comments; connection binds can contain nested arrays.
    var quoted = r'"(?:[^"\\]++|\\.)*+"'
    var tokens = RegEx.create_from_string("(?s)" + quoted + r'|;[^\n]*|\[\s*connection(?=\s)|\[|\]')
    var fields = RegEx.create_from_string("(?s)" + quoted + r'|;[^\n]*|\b(signal|from|to|method)\s*=\s*(' + quoted + ")")
    var tags = []
    var depth = 0
    var start = -1
    for token in tokens.search_all(content):
        var value = token.get_string()
        if value.begins_with("["):
            if depth == 0 and value != "[":
                start = token.get_start()
            depth += 1
        elif value == "]":
            depth -= 1
            if depth == 0 and start >= 0:
                var end = token.get_end()
                var header = content.substr(start, end - start)
                var attributes = {}
                for field in fields.search_all(header):
                    if field.get_start(1) >= 0:
                        attributes[field.get_string(1)] = str_to_var(field.get_string(2))
                tags.append({"text": header, "fields": attributes, "start": start, "end": end})
                start = -1
    return tags


func manage_theme_resource(params):
    var full_path = _resource_path(params.get("resource_path", ""))
    var action = params.get("action", "read")
    var theme: Theme
    if action == "create":
        theme = Theme.new()
    elif action in ["read", "modify"]:
        if not ResourceLoader.exists(full_path):
            printerr("Theme not found: " + full_path)
            _fail()
            return
        theme = _load_fresh(full_path) as Theme
        if theme == null:
            printerr("Failed to load Theme resource: " + full_path)
            _fail()
            return
    else:
        printerr("Unknown manage_theme_resource action: " + action)
        _fail()
        return

    if action == "read":
        print("THEME_JSON_START")
        print(JSON.stringify({"type": theme.get_class(), "path": full_path, "properties": _stored_resource_properties(theme)}))
        print("THEME_JSON_END")
        return
    if not _write_resource(theme, full_path, params.get("properties", {})):
        _fail()
        return
    print(("Theme created at: " if action == "create" else "Theme modified: ") + full_path)


func manage_scene_structure(params):
    var path = _resource_path(params.scene_path)
    var scene_root = _load_scene_root(path)
    if scene_root == null:
        _fail()
        return
    var original_node := _resolve_scene_node(scene_root, params.get("node_path", ""))
    var previous_path: NodePath = scene_root.get_path_to(original_node) if original_node != null else NodePath()
    var edited := _edit_scene_structure(scene_root, original_node, params)
    if edited == null:
        scene_root.free()
        _fail()
        return
    var node_path: NodePath = scene_root.get_path_to(edited)
    var action: String = params.get("action", "rename")
    var expected_structure: Array = []
    _scene_node_structure(edited, edited, scene_root.scene_file_path, expected_structure)
    var saved := _save_scene_tree(scene_root, path, func(_scene: PackedScene, restored: Node) -> String:
        var restored_node := restored.get_node_or_null(node_path)
        if restored_node == null:
            return "expected node %s after %s" % [node_path, action]
        var restored_structure: Array = []
        _scene_node_structure(restored_node, restored_node, restored.scene_file_path, restored_structure)
        if expected_structure != restored_structure:
            return "the subtree at %s changed while saving" % node_path
        if previous_path != node_path and restored.has_node(previous_path) != (action == "duplicate"):
            return "the original node location %s has an unexpected state after %s" % [previous_path, action]
        return "")
    scene_root.free()
    if not saved:
        _fail()
        return
    print("Scene structure saved: " + path)
    _report_scene_write(path, {"checks": ["nodeStructure", "previousNodePath"], "action": action,
        "nodePath": str(node_path), "previousNodePath": str(previous_path), "nodeCount": expected_structure.size()})


func _edit_scene_structure(scene_root: Node, target: Node, params) -> Node:
    var node_path = params.get("node_path", "")
    if target == null:
        printerr("Node not found: " + node_path)
        return null
    var action = params.get("action", "rename")
    match action:
        "rename":
            var new_name = params.get("new_name", "")
            if new_name.is_empty() or new_name != new_name.validate_node_name():
                printerr("Invalid node name: " + new_name)
                return null
            var parent = target.get_parent()
            if parent != null and new_name != target.name and parent.has_node(NodePath(new_name)):
                printerr("A sibling already has the name: " + new_name)
                return null
            target.name = new_name
            print("Node renamed to '%s'" % target.name)
        "duplicate":
            if target == scene_root:
                printerr("Cannot duplicate the root node")
                return null
            var dup = target.duplicate()
            if dup == null:
                printerr("Failed to duplicate node: " + node_path)
                return null
            target.get_parent().add_child(dup, true)
            _set_owner_recursive(dup, scene_root)
            print("Node duplicated: %s (as '%s')" % [node_path, dup.name])
            return dup
        "move":
            var parent_path = params.get("new_parent_path", "")
            var new_parent = _resolve_scene_node(scene_root, parent_path)
            if parent_path.is_empty() or new_parent == null:
                printerr("New parent not found: " + parent_path)
                return null
            if target == scene_root or new_parent == target or target.is_ancestor_of(new_parent):
                printerr("Cannot move the root or move a node into its own subtree")
                return null
            if new_parent != target.get_parent():
                var previous_owner = target.owner
                target.owner = null
                target.reparent(new_parent, false)
                target.owner = previous_owner if previous_owner != null and previous_owner.is_ancestor_of(target) else scene_root
            print("Node moved: %s -> parent %s (as '%s')" % [node_path, parent_path, target.name])
        _:
            printerr("Unknown manage_scene_structure action: " + action)
            return null
    return target


func _resolve_scene_node(scene_root: Node, tool_path: String) -> Node:
    if tool_path == "" or tool_path == "root" or tool_path == ".":
        return scene_root
    var p = tool_path
    if p.begins_with("root/"):
        p = p.substr(5)
    return scene_root.get_node_or_null(p)


func _set_owner_recursive(node, owner_root):
    node.owner = owner_root
    if node.scene_file_path != "":
        return
    for c in node.get_children():
        _set_owner_recursive(c, owner_root)
