#!/usr/bin/env node
// Copies the package.json version into server.json.
// npm runs this from the "version" lifecycle script, after it bumps package.json
// and package-lock.json and before it creates the release commit and tag.
import { readFileSync, writeFileSync } from 'node:fs';

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const file = new URL('../server.json', import.meta.url);
const server = JSON.parse(readFileSync(file, 'utf8'));

server.version = version;
for (const entry of server.packages) entry.version = version;

writeFileSync(file, JSON.stringify(server, null, 2) + '\n');
console.log(`server.json set to ${version}`);
