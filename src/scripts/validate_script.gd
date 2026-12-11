#!/usr/bin/env -S godot --headless --script
extends SceneTree

var _autoload_settings: Dictionary = {}
var _placeholder := GDScript.new()


func _init() -> void:
	# Godot registers autoload identifiers between _init and _initialize.
	# Give it inert instances during that phase so game startup callbacks stay idle.
	_placeholder.source_code = "extends Node\n"
	if _placeholder.reload() != OK:
		return
	var stub_path := "res://.godot/mcp_validator_%s.gd" % get_instance_id()
	_placeholder.take_over_path(stub_path)
	for property: Dictionary in ProjectSettings.get_property_list():
		var key := String(property["name"])
		if key.begins_with("autoload/"):
			var setting := str(ProjectSettings.get_setting(key))
			_autoload_settings[key] = setting
			ProjectSettings.set_setting(key, "*" + stub_path if setting.begins_with("*") else stub_path)


func _initialize() -> void:
	# The analyzer uses the original paths to resolve singleton member types.
	for key: String in _autoload_settings:
		ProjectSettings.set_setting(key, _autoload_settings[key])
	var args := OS.get_cmdline_user_args()
	if args.size() < 2:
		printerr("Expected a report identifier and GDScript resource paths after --")
		quit(1)
		return

	for index in range(1, args.size()):
		var marker := "%s %d" % [args[0], index - 1]
		printerr(marker, " BEGIN")
		var script := ResourceLoader.load(args[index], "GDScript", ResourceLoader.CACHE_MODE_IGNORE_DEEP) as GDScript
		if script == null:
			printerr(marker, " END unloaded")
			break
		elif script.can_instantiate() or _is_compiled_abstract(script):
			printerr(marker, " END valid")
		else:
			printerr(marker, " END invalid")
			break
	quit()


# Godot 4.8 reports abstract scripts as not instantiable even when they compile.
# is_abstract() stays false for a script that failed to compile, and it does not exist before 4.5.
func _is_compiled_abstract(script: GDScript) -> bool:
	return script.has_method("is_abstract") and bool(script.call("is_abstract"))
