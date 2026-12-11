extends MainLoop

const SceneDependencies = preload("scene_dependencies.gd")
const MAX_DEPENDENCIES := 256
const MAX_NODES := 10000
const MAX_INSTANCE_DEPTH := 64


func _initialize() -> void:
    var args := OS.get_cmdline_user_args()
    var params: Variant = JSON.parse_string(args[0]) if args.size() == 1 else null
    if not params is Dictionary or not params.get("scenePaths") is Array:
        printerr("Expected scenePaths and limit in one JSON argument after --")
        return
    var checked := {}
    var limit := clampi(int(params.get("limit", 10)), 1, 50)
    ResourceLoader.set_abort_on_missing_resources(true)
    for index: int in params.scenePaths.size():
        var path: String = params.scenePaths[index]
        printerr("MCP_SCENE_BEGIN ", index)
        var result: Dictionary
        if checked.has(path):
            result = {"scenePath": path, "status": "skipped", "loaded": false, "reason": "Duplicate scene path."}
        else:
            checked[path] = true
            result = _diagnose(path, limit)
        printerr("MCP_SCENE_END ", index)
        print("MCP_SCENE_DIAGNOSTICS ", JSON.stringify(result))


func _process(_delta: float) -> bool:
    return true


func _diagnose(path: String, limit: int) -> Dictionary:
    var check := {"scenePath": path, "status": "ok", "loaded": false, "diagnosticCount": 0,
        "diagnostics": [], "dependencyCount": 0, "dependencies": [], "truncated": false}
    if not FileAccess.file_exists(path):
        _issue(check, limit, "scene_missing", "Scene file does not exist.", path)
        return check

    var dependencies := _check_dependencies(path, check, limit)
    var scene := ResourceLoader.load(path, "PackedScene", ResourceLoader.CACHE_MODE_IGNORE_DEEP) as PackedScene
    if scene == null or not scene.can_instantiate():
        _issue(check, limit, "scene_load_failed", "Godot could not load a nonempty PackedScene.", path)
    else:
        check["loaded"] = true
        var state := scene.get_state()
        check["nodeCount"] = state.get_node_count()
        check["connectionCount"] = state.get_connection_count()
        _validate_nodes(scene, ".", {}, {}, check, limit)
    check["dependencyCount"] = dependencies.size()
    for dependency: Dictionary in dependencies:
        if dependency["status"] != "resolved" or dependency["resolution"] != "path":
            check.dependencies.append(dependency)
    for dependency: Dictionary in dependencies:
        if dependency["status"] == "resolved" and dependency["resolution"] == "path":
            check.dependencies.append(dependency)
    if check.dependencies.size() > limit:
        check.dependencies.resize(limit)
        check["truncated"] = true
    return check


func _check_dependencies(path: String, check: Dictionary, limit: int) -> Array[Dictionary]:
    var dependencies: Array[Dictionary] = []
    var pending: Array[String] = [path]
    var visited := {path: true}
    var cursor := 0
    while cursor < pending.size():
        var resource := pending[cursor]
        cursor += 1
        for reference: String in ResourceLoader.get_dependencies(resource):
            if dependencies.size() >= MAX_DEPENDENCIES:
                _incomplete(check, "Dependency inspection reached its 256-reference limit.")
                return dependencies
            var dependency := SceneDependencies.resolve(reference, resource)
            dependencies.append(dependency)
            var resolved: String = dependency["resolvedPath"]
            if dependency["status"] != "resolved":
                var target := resolved if not resolved.is_empty() else String(dependency.get("uid", reference))
                _issue(check, limit, "dependency_" + dependency["status"], "Dependency could not be resolved: " + target, resource)
            elif not visited.has(resolved):
                visited[resolved] = true
                pending.append(resolved)
    return dependencies


func _validate_nodes(scene: PackedScene, prefix: String, nodes: Dictionary, active: Dictionary, check: Dictionary, limit: int) -> void:
    var state := scene.get_state()
    var origin := scene.resource_path
    var id := scene.get_instance_id()
    if active.has(id):
        _issue(check, limit, "instance_cycle", "Scene instancing contains a cycle.", origin)
        return
    if active.size() >= MAX_INSTANCE_DEPTH or nodes.size() + state.get_node_count() > MAX_NODES:
        _incomplete(check, "Scene structure reached its node or instance depth limit.")
        return
    active[id] = true
    var owned := {}
    for index: int in state.get_node_count():
        var path := _node_key(prefix, state.get_node_path(index))
        if owned.has(path):
            _issue(check, limit, "duplicate_node", "Scene defines the same node path twice: " + path, origin)
        owned[path] = true
        if index > 0:
            var parent := _node_key(prefix, state.get_node_path(index, true))
            if not nodes.has(parent) and not check.has("reason"):
                _issue(check, limit, "missing_parent", "Missing parent for %s: %s" % [path, parent], origin)
        var type := state.get_node_type(index)
        var instance := state.get_node_instance(index)
        if state.is_node_instance_placeholder(index):
            var placeholder := SceneDependencies.resolve(state.get_node_instance_placeholder(index), origin)
            if placeholder["status"] != "resolved":
                _issue(check, limit, "missing_instance_placeholder", "Instance placeholder for %s could not resolve %s." % [path, placeholder["path"]], origin)
        elif instance != null:
            _validate_nodes(instance, path, nodes, active, check, limit)
        elif type.is_empty():
            if not nodes.has(path) and not check.has("reason"):
                _issue(check, limit, "missing_overridden_node", "Override targets a missing node: " + path, origin)
        elif not ClassDB.is_parent_class(type, "Node") or not ClassDB.can_instantiate(type):
            _issue(check, limit, "invalid_node_type", "Node %s has an unavailable type: %s" % [path, type], origin)
        nodes[path] = true
    if not check.has("reason"):
        for index: int in state.get_connection_count():
            var source := _node_key(prefix, state.get_connection_source(index))
            var target := _node_key(prefix, state.get_connection_target(index))
            if not nodes.has(source) or not nodes.has(target):
                _issue(check, limit, "missing_connection_endpoint", "Signal connection references a missing node: %s → %s" % [source, target], origin)
    active.erase(id)


func _node_key(prefix: String, path: NodePath) -> String:
    var local := String(path).trim_prefix("./")
    if local.is_empty() or local == ".":
        return prefix
    return local if prefix == "." else prefix.path_join(local)


func _issue(check: Dictionary, limit: int, code: String, message: String, file: String) -> void:
    check["status"] = "errors"
    check["diagnosticCount"] += 1
    if check.diagnostics.size() < limit:
        check.diagnostics.append({"code": code, "message": message.left(800), "file": file.left(1024)})
    if check["diagnosticCount"] > limit or message.length() > 800 or file.length() > 1024:
        check["truncated"] = true


func _incomplete(check: Dictionary, reason: String) -> void:
    if check["status"] != "errors":
        check["status"] = "skipped"
    check["reason"] = reason
    check["truncated"] = true
