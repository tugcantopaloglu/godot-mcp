import fs from 'fs-extra';
import path from 'path';
import { fileURLToPath } from 'url';

// Get the directory name
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Make the build/index.js file executable
fs.chmodSync(path.join(__dirname, '..', 'build', 'index.js'), '755');

// Copy the scripts directory to the build directory
try {
  // Ensure the build/scripts directory exists
  fs.ensureDirSync(path.join(__dirname, '..', 'build', 'scripts'));
  
  // Copy the godot_operations.gd file
  fs.copyFileSync(
    path.join(__dirname, '..', 'src', 'scripts', 'godot_operations.gd'),
    path.join(__dirname, '..', 'build', 'scripts', 'godot_operations.gd')
  );
  
  // Copy the mcp_interaction_server.gd file
  fs.copyFileSync(
    path.join(__dirname, '..', 'src', 'scripts', 'mcp_interaction_server.gd'),
    path.join(__dirname, '..', 'build', 'scripts', 'mcp_interaction_server.gd')
  );

  // Copy the validate_script.gd file
  fs.copyFileSync(
    path.join(__dirname, '..', 'src', 'scripts', 'validate_script.gd'),
    path.join(__dirname, '..', 'build', 'scripts', 'validate_script.gd')
  );

  for (const script of ['diagnose_scenes.gd', 'scene_dependencies.gd']) {
    fs.copyFileSync(
      path.join(__dirname, '..', 'src', 'scripts', script),
      path.join(__dirname, '..', 'build', 'scripts', script),
    );
  }

  // The editor bridge addon that editor_bridge installs into projects.
  fs.copySync(
    path.join(__dirname, '..', 'src', 'scripts', 'editor_plugin'),
    path.join(__dirname, '..', 'build', 'scripts', 'editor_plugin'),
  );

  console.log('Successfully copied scripts to build/scripts');
} catch (error) {
  console.error('Error copying scripts:', error);
  process.exit(1);
}

console.log('Build scripts completed successfully!');
