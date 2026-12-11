extends RefCounted


static func resolve(reference: String, from: String) -> Dictionary:
    var uid := reference.get_slice("::", 0)
    var fallback := reference.get_slice("::", 2) if uid.begins_with("uid://") else uid
    if not fallback.is_empty() and not fallback.contains("://") and fallback.is_relative_path():
        fallback = from.get_base_dir().path_join(fallback).simplify_path()
    var detail := {"from": from, "path": fallback}
    var resolved := fallback
    var resolution := "path"
    if uid.begins_with("uid://"):
        detail["uid"] = uid
        var id := ResourceUID.text_to_id(uid)
        if id != ResourceUID.INVALID_ID and ResourceUID.has_id(id):
            resolved = ResourceUID.get_id_path(id)
            resolution = "uid"
        else:
            resolution = "fallback"
    detail["resolution"] = resolution
    detail["resolvedPath"] = resolved
    if resolved.is_empty() or not ResourceLoader.exists(resolved):
        detail["status"] = "unavailable" if FileAccess.file_exists(resolved) else "missing"
    else:
        detail["status"] = "resolved"
    return detail


static func references(source: String, target: String) -> bool:
    var pending: Array[String] = [source]
    var visited := {}
    var wanted := _path_key(target)
    while not pending.is_empty():
        var path: String = pending.pop_back()
        var key := _path_key(path)
        if key == wanted:
            return true
        if visited.has(key):
            continue
        visited[key] = true
        for reference in ResourceLoader.get_dependencies(path):
            var dependency := resolve(reference, path)
            if dependency["status"] == "resolved":
                pending.append(dependency["resolvedPath"])
    return false


static func _path_key(path: String) -> String:
    var normalized := path.simplify_path()
    return normalized.to_lower() if OS.has_feature("windows") else normalized
