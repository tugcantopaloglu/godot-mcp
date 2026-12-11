@tool
extends EditorPlugin

## Godot MCP editor bridge. Serves requests from the Godot MCP server on a loopback port: read
## the editor state, open, save and select, and edit the open scene through the editor's undo
## history, so each change can be undone with Ctrl+Z like a change made by hand.
##
## The port and a random token are written to res://.godot/mcp_editor_bridge.json, and every
## request must carry the token. Requests and responses are JSON, one per line.

const BRIDGE_FILE := "res://.godot/mcp_editor_bridge.json"
const PROTOCOL := 1
const MAX_REQUEST_BYTES := 4 * 1024 * 1024

var _server: TCPServer
var _clients: Array[Dictionary] = []
var _token := ""
## Nodes an apply request adds, with the parent each will join; they are not in the tree yet.
var _pending_parents := {}


func _enter_tree() -> void:
	_server = TCPServer.new()
	var error := _server.listen(0, "127.0.0.1")
	if error != OK:
		push_error("Godot MCP editor bridge: could not listen on a loopback port (error %d)." % error)
		_server = null
		return
	_token = Crypto.new().generate_random_bytes(16).hex_encode()
	var file := FileAccess.open(BRIDGE_FILE, FileAccess.WRITE)
	if file == null:
		push_error("Godot MCP editor bridge: could not write %s." % BRIDGE_FILE)
		_server.stop()
		_server = null
		return
	file.store_string(JSON.stringify({
		"protocol": PROTOCOL,
		"port": _server.get_local_port(),
		"token": _token,
		"pid": OS.get_process_id(),
		"version": Engine.get_version_info().string,
	}))
	file.close()
	print("Godot MCP editor bridge listening on 127.0.0.1:%d" % _server.get_local_port())


func _exit_tree() -> void:
	for client in _clients:
		(client.peer as StreamPeerTCP).disconnect_from_host()
	_clients.clear()
	if _server != null:
		_server.stop()
		_server = null
	# Remove the file only while it is ours; another editor may have replaced it.
	if FileAccess.file_exists(BRIDGE_FILE):
		var data = JSON.parse_string(FileAccess.get_file_as_string(BRIDGE_FILE))
		if data is Dictionary and data.get("token", "") == _token:
			DirAccess.remove_absolute(ProjectSettings.globalize_path(BRIDGE_FILE))


func _process(_delta: float) -> void:
	if _server == null:
		return
	while _server.is_connection_available():
		var peer := _server.take_connection()
		peer.set_no_delay(true)
		_clients.append({"peer": peer, "buffer": PackedByteArray()})
	for client in _clients.duplicate():
		var peer: StreamPeerTCP = client.peer
		peer.poll()
		var status := peer.get_status()
		if status == StreamPeerTCP.STATUS_CONNECTING:
			continue
		if status != StreamPeerTCP.STATUS_CONNECTED:
			_clients.erase(client)
			continue
		var buffer: PackedByteArray = client.buffer
		var available := peer.get_available_bytes()
		if available > 0:
			var chunk := peer.get_data(available)
			if chunk[0] == OK:
				buffer.append_array(chunk[1])
		while true:
			var newline := buffer.find(10)
			if newline < 0:
				break
			var line := buffer.slice(0, newline).get_string_from_utf8()
			buffer = buffer.slice(newline + 1)
			_respond(peer, line)
		if buffer.size() > MAX_REQUEST_BYTES:
			peer.disconnect_from_host()
			_clients.erase(client)
			continue
		client.buffer = buffer


func _respond(peer: StreamPeerTCP, line: String) -> void:
	var request = JSON.parse_string(line)
	var response := {}
	if not request is Dictionary:
		response = {"ok": false, "error": "A request must be a JSON object."}
	elif str(request.get("token", "")) != _token:
		response = {"id": request.get("id"), "ok": false, "error": "The token does not match this editor."}
	else:
		var params = request.get("params", {})
		var result = _handle(str(request.get("command", "")), params if params is Dictionary else {})
		if result is String:
			response = {"id": request.get("id"), "ok": false, "error": result}
		else:
			response = {"id": request.get("id"), "ok": true, "result": result}
	peer.put_data((JSON.stringify(response) + "\n").to_utf8_buffer())


## Returns a Dictionary result, or a String error.
func _handle(command: String, params: Dictionary):
	match command:
		"get_state":
			return _state(params)
		"open_scene":
			var path := str(params.get("scenePath", ""))
			if not path.begins_with("res://") or not ResourceLoader.exists(path, "PackedScene"):
				return "No scene at %s." % path
			EditorInterface.open_scene_from_path(path)
			var root := EditorInterface.get_edited_scene_root()
			if root == null or root.scene_file_path != path:
				return "The editor did not open %s." % path
			return _state({"includeTree": false})
		"save_scene":
			var root := EditorInterface.get_edited_scene_root()
			if root == null:
				return "No scene is open in the editor."
			var error := EditorInterface.save_scene()
			if error != OK:
				return "Saving %s failed (error %d)." % [root.scene_file_path, error]
			return {"saved": root.scene_file_path}
		"select":
			var root := EditorInterface.get_edited_scene_root()
			if root == null:
				return "No scene is open in the editor."
			var nodes: Array[Node] = []
			for path in params.get("nodePaths", []):
				var node := _resolve(root, str(path), {})
				if node == null:
					return "Node not found: %s" % path
				nodes.append(node)
			var selection := EditorInterface.get_selection()
			selection.clear()
			for node in nodes:
				selection.add_node(node)
			return {"selection": nodes.map(func(node): return _node_path(root, node))}
		"apply":
			return _apply(params)
		"undo", "redo":
			var root := EditorInterface.get_edited_scene_root()
			if root == null:
				return "No scene is open in the editor."
			var history := get_undo_redo().get_history_undo_redo(get_undo_redo().get_object_history_id(root))
			var action_name := history.get_current_action_name()
			var done := history.undo() if command == "undo" else history.redo()
			return {"done": done, "action": action_name if command == "undo" else history.get_current_action_name()}
	return "Unknown command: %s" % command


func _state(params: Dictionary) -> Dictionary:
	var root := EditorInterface.get_edited_scene_root()
	var state := {
		"version": Engine.get_version_info().string,
		"openScenes": Array(EditorInterface.get_open_scenes()),
		"editedScene": root.scene_file_path if root != null else "",
		"selection": [],
	}
	if root == null:
		return state
	for node in EditorInterface.get_selection().get_selected_nodes():
		state.selection.append(_node_path(root, node))
	if params.get("includeTree", true):
		var budget := {"left": int(params.get("maxNodes", 200)), "truncated": false}
		state["tree"] = _tree(root, root, budget)
		state["truncated"] = budget.truncated
	return state


func _tree(root: Node, node: Node, budget: Dictionary) -> Dictionary:
	budget.left -= 1
	var entry := {"name": str(node.name), "type": node.get_class(), "path": _node_path(root, node)}
	var script = node.get_script()
	if script != null and script.resource_path != "":
		entry["script"] = script.resource_path
	if node != root and node.scene_file_path != "":
		entry["instance"] = node.scene_file_path
	var children := []
	for child in node.get_children():
		# Nodes inside an instanced scene belong to that scene, as in the editor's tree.
		if child.owner != root:
			continue
		if budget.left <= 0:
			budget.truncated = true
			break
		children.append(_tree(root, child, budget))
	if not children.is_empty():
		entry["children"] = children
	return entry


func _node_path(root: Node, node: Node) -> String:
	return "." if node == root else str(root.get_path_to(node))


func _resolve(root: Node, path: String, created: Dictionary) -> Node:
	if path == "" or path == ".":
		return root
	if created.has(path):
		return created[path]
	return root.get_node_or_null(NodePath(path))


## Every operation is checked and prepared before anything changes, then recorded as one
## undo action. A failed check changes nothing.
func _apply(params: Dictionary):
	var root := EditorInterface.get_edited_scene_root()
	if root == null:
		return "No scene is open in the editor."
	var operations = params.get("operations", [])
	if not operations is Array or operations.is_empty():
		return "operations must be a non-empty array."
	var created := {}
	_pending_parents.clear()
	var steps := []
	for index in operations.size():
		var step = _prepare(root, operations[index], created) if operations[index] is Dictionary else "Each operation must be an object."
		if step == null:
			step = "The editor could not prepare this operation; see its Output panel."
		if step is String:
			for node in _pending_parents:
				node.free()
			_pending_parents.clear()
			return "operations[%d]: %s" % [index, step]
		steps.append(step)
	_pending_parents.clear()
	var undo_redo := get_undo_redo()
	var action := str(params.get("actionName", "MCP edit"))
	undo_redo.create_action(action, UndoRedo.MERGE_DISABLE, root)
	for step in steps:
		match step.op:
			"set_property":
				undo_redo.add_do_property(step.node, step.property, step.value)
			"add_node":
				undo_redo.add_do_method(self, "_add_node", step.parent, step.node, root)
				undo_redo.add_do_reference(step.node)
			"remove_node":
				undo_redo.add_do_method(step.parent, "remove_child", step.node)
				undo_redo.add_undo_reference(step.node)
			"rename_node":
				undo_redo.add_do_method(step.node, "set_name", step.name)
	# Undo runs the steps backwards, so a parent comes back before its children need it.
	for index in range(steps.size() - 1, -1, -1):
		var step = steps[index]
		match step.op:
			"set_property":
				undo_redo.add_undo_property(step.node, step.property, step.old)
			"add_node":
				undo_redo.add_undo_method(step.parent, "remove_child", step.node)
			"remove_node":
				undo_redo.add_undo_method(self, "_restore_node", step.parent, step.node, step.index, step.owned, root)
			"rename_node":
				undo_redo.add_undo_method(step.node, "set_name", step.old)
	undo_redo.commit_action()
	return {"applied": steps.size(), "action": action, "editedScene": root.scene_file_path}


func _add_node(parent: Node, node: Node, root: Node) -> void:
	parent.add_child(node, true)
	node.owner = root


func _restore_node(parent: Node, node: Node, index: int, owned: Array, root: Node) -> void:
	parent.add_child(node, true)
	parent.move_child(node, index)
	for child in owned:
		child.owner = root


func _prepare(root: Node, op: Dictionary, created: Dictionary):
	match str(op.get("op", "")):
		"set_property":
			var node := _resolve(root, str(op.get("nodePath", ".")), created)
			if node == null:
				return "Node not found: %s" % op.get("nodePath")
			var property := str(op.get("property", ""))
			var value = _value_for(node, property, op.get("value"))
			if value is String and value.begins_with("ERROR:"):
				return value.substr(6)
			return {"op": "set_property", "node": node, "property": property, "value": value[0], "old": node.get(property)}
		"add_node":
			var parent_path := str(op.get("parentPath", "."))
			var parent := _resolve(root, parent_path, created)
			if parent == null:
				return "Parent not found: %s" % parent_path
			var node_name := str(op.get("name", ""))
			if node_name == "" or node_name.validate_node_name() != node_name:
				return "name must be a valid node name."
			if parent.has_node(NodePath(node_name)):
				return "%s already has a child named %s." % [_node_path(root, parent), node_name]
			var key := node_name if parent_path in ["", "."] else parent_path + "/" + node_name
			if created.has(key):
				return "This action already adds %s." % key
			var node: Node
			var type := str(op.get("type", ""))
			var instance := str(op.get("instanceScenePath", ""))
			if (type == "") == (instance == ""):
				return "Pass either type or instanceScenePath."
			if type != "":
				if not ClassDB.class_exists(type) or not ClassDB.is_parent_class(type, "Node") or not ClassDB.can_instantiate(type):
					return "%s is not a node type that can be created." % type
				node = ClassDB.instantiate(type)
			else:
				if instance == root.scene_file_path:
					return "A scene cannot instance itself."
				if not instance.begins_with("res://") or not ResourceLoader.exists(instance, "PackedScene"):
					return "No scene at %s." % instance
				var packed := load(instance) as PackedScene
				node = packed.instantiate(PackedScene.GEN_EDIT_STATE_INSTANCE) if packed != null else null
				if node == null:
					return "%s could not be instanced." % instance
			node.name = node_name
			var properties = op.get("properties", {})
			if not properties is Dictionary:
				node.free()
				return "properties must be an object."
			for property in properties:
				var value = _value_for(node, str(property), properties[property])
				if value is String and value.begins_with("ERROR:"):
					node.free()
					return value.substr(6)
				node.set(str(property), value[0])
			created[key] = node
			_pending_parents[node] = parent
			return {"op": "add_node", "parent": parent, "node": node}
		"remove_node":
			var node := _resolve(root, str(op.get("nodePath", "")), created)
			if node == null:
				return "Node not found: %s" % op.get("nodePath")
			if node == root:
				return "The scene root cannot be removed."
			if _pending_parents.has(node):
				return "A node added by this action cannot be removed by it."
			var owned := []
			_collect_owned(node, root, owned)
			return {"op": "remove_node", "parent": node.get_parent(), "node": node, "index": node.get_index(), "owned": owned}
		"rename_node":
			var node := _resolve(root, str(op.get("nodePath", "")), created)
			if node == null:
				return "Node not found: %s" % op.get("nodePath")
			var new_name := str(op.get("newName", ""))
			if new_name == "" or new_name.validate_node_name() != new_name:
				return "newName must be a valid node name."
			if node != root:
				# A node added by this action is not in the tree yet; its parent is pending.
				var parent: Node = _pending_parents.get(node, node.get_parent())
				var parent_path := _node_path(root, parent) if parent.is_inside_tree() else _key_of(created, parent)
				var new_path := new_name if parent_path == "." else parent_path + "/" + new_name
				if parent.has_node(NodePath(new_name)) or created.has(new_path):
					return "%s already has a child named %s." % [parent_path, new_name]
				# Later operations in this action can use the new name.
				created[new_path] = node
			return {"op": "rename_node", "node": node, "name": new_name, "old": str(node.name)}
	return "op must be set_property, add_node, remove_node or rename_node."


func _key_of(created: Dictionary, node: Node) -> String:
	for key in created:
		if created[key] == node:
			return key
	return "."


func _collect_owned(node: Node, root: Node, owned: Array) -> void:
	if node.owner == root:
		owned.append(node)
	for child in node.get_children():
		_collect_owned(child, root, owned)


## Returns [value] when the JSON value fits the property, or "ERROR:<reason>".
func _value_for(target: Object, property: String, raw):
	var definition := {}
	for entry in target.get_property_list():
		if entry.name == property:
			definition = entry
			break
	if definition.is_empty():
		return "ERROR:Unknown property '%s' on %s." % [property, target.get_class()]
	if definition.usage & PROPERTY_USAGE_READ_ONLY:
		return "ERROR:Property '%s' is read-only." % property
	var expected: int = definition.type
	var value = _convert(expected, raw)
	var valid := expected == TYPE_NIL or typeof(value) == expected
	if expected == TYPE_OBJECT:
		valid = value == null and raw == null
		if value is Object:
			var object_class: String = definition.class_name
			valid = object_class.is_empty() or not ClassDB.class_exists(object_class) or value.is_class(object_class)
	elif expected == TYPE_STRING_NAME:
		valid = value is String or value is StringName
	elif expected >= TYPE_PACKED_BYTE_ARRAY:
		valid = value is Array or typeof(value) == expected
		if valid:
			value = type_convert(value, expected)
	if not valid:
		return "ERROR:Invalid value for '%s' on %s (expected %s)." % [property, target.get_class(), type_string(expected)]
	return [value]


func _convert(type_id: int, value):
	match type_id:
		TYPE_VECTOR2:
			if value is Dictionary:
				return Vector2(_number(value, "x"), _number(value, "y"))
		TYPE_VECTOR2I:
			if value is Dictionary:
				return Vector2i(int(_number(value, "x")), int(_number(value, "y")))
		TYPE_VECTOR3:
			if value is Dictionary:
				return Vector3(_number(value, "x"), _number(value, "y"), _number(value, "z"))
		TYPE_VECTOR3I:
			if value is Dictionary:
				return Vector3i(int(_number(value, "x")), int(_number(value, "y")), int(_number(value, "z")))
		TYPE_COLOR:
			if value is Dictionary:
				return Color(_number(value, "r"), _number(value, "g"), _number(value, "b"), _number(value, "a", 1.0))
			if value is String and (value.begins_with("#") or Color.html_is_valid(value)):
				return Color.html(value)
		TYPE_RECT2:
			if value is Dictionary and value.get("position") is Dictionary and value.get("size") is Dictionary:
				return Rect2(_number(value.position, "x"), _number(value.position, "y"), _number(value.size, "x"), _number(value.size, "y"))
		TYPE_BOOL:
			if value is bool:
				return value
			if value is String and value.to_lower() in ["true", "false"]:
				return value.to_lower() == "true"
		TYPE_INT:
			if value is float or value is int:
				return int(value)
		TYPE_FLOAT:
			if value is float or value is int:
				return float(value)
		TYPE_STRING:
			if value is String:
				return value
		TYPE_NODE_PATH:
			if value is String:
				return NodePath(value)
		TYPE_OBJECT:
			if value is String and value.begins_with("res://") and ResourceLoader.exists(value):
				return load(value)
	# Godot literal syntax, such as "Vector2(1, 2)", for any other type.
	if value is String and type_id != TYPE_STRING and type_id != TYPE_STRING_NAME:
		var parsed = str_to_var(value)
		if typeof(parsed) == type_id:
			return parsed
	return value


func _number(source: Dictionary, key: String, fallback := 0.0) -> float:
	return float(source.get(key, fallback))
