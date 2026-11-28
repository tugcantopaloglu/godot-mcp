import { randomUUID } from 'crypto';
import { existsSync, renameSync, statSync, unlinkSync, writeFileSync } from 'fs';

interface Setting {
  start: number;
  end: number;
  valueStart: number;
  value: string;
}

interface Section {
  name: string;
  start: number;
  end: number;
  settings: Map<string, Setting>;
}

// Godot Variant values can span lines and nest strings, arrays, dictionaries and Object(...).
function nextDelimiter(text: string, start: number, delimiters: string): number {
  let depth = 0;
  let quoted = false;
  for (let i = start; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === '\\') i++;
      else if (char === '"') quoted = false;
    } else if (depth === 0 && delimiters.includes(char)) {
      return i;
    } else if (char === '"') {
      quoted = true;
    } else if (char === ';') {
      const newline = text.indexOf('\n', i);
      i = newline < 0 ? text.length : newline - 1;
    } else if ('[({'.includes(char)) {
      depth++;
    } else if ('])}'.includes(char)) {
      if (--depth < 0) throw new Error('Unexpected closing delimiter in Godot configuration.');
    }
  }
  if (depth || quoted) throw new Error('Unterminated value in Godot configuration.');
  return text.length;
}

function configString(value: string): string {
  return value.startsWith('"') ? JSON.parse(value.replace(/\r?\n/g, '\\n')) : value;
}

export function configSections(text: string): Section[] {
  const sections: Section[] = [];
  let section: Section = { name: '', start: 0, end: text.length, settings: new Map() };
  sections.push(section);
  const entry = /^[ \t]*(?:\[([^\]\r\n]+)\][ \t]*(?:;[^\r\n]*)?\r?$|("(?:\\.|[^"\\])*"|[^;="\s][^=\r\n]*?)[ \t]*=[ \t]*)/gm;
  let match;
  while ((match = entry.exec(text))) {
    if (match[1] !== undefined) {
      section.end = match.index;
      section = { name: match[1], start: match.index, end: text.length, settings: new Map() };
      sections.push(section);
    } else {
      const valueStart = entry.lastIndex;
      const valueEnd = nextDelimiter(text, valueStart, '\r\n;');
      const newline = text.indexOf('\n', valueEnd);
      const end = newline < 0 ? text.length : newline + 1;
      section.settings.set(configString(match[2]), {
        start: match.index, end, valueStart, value: text.slice(valueStart, valueEnd).trimEnd(),
      });
      entry.lastIndex = end;
    }
  }
  return sections;
}

export function addInputEvent(dictionary: string, event: string, keycode: number): string {
  if (!dictionary.startsWith('{') || !dictionary.endsWith('}')) {
    throw new Error('Expected an input action dictionary.');
  }
  const fields = /\s*(?:&?"([^"]+)")\s*:\s*/y;
  let start = 1;
  while (dictionary.slice(start).trimStart()[0] !== '}') {
    fields.lastIndex = start;
    const field = fields.exec(dictionary);
    if (!field) throw new Error('Cannot read the fields of the input action.');
    const valueStart = fields.lastIndex;
    const valueEnd = nextDelimiter(dictionary, valueStart, ',}');
    if (field[1] === 'events') {
      const array = /^(?:Array\[InputEvent\]\(\s*)?\[/.exec(dictionary.slice(valueStart));
      if (!array) throw new Error('Expected an array of input events.');
      const first = valueStart + array[0].length;
      const last = nextDelimiter(dictionary, first, ']');
      const events = dictionary.slice(first, last).trim();
      if (!event || new RegExp(`"physical_keycode"\\s*:\\s*${keycode}\\b`).test(events)) return dictionary;
      const separator = events && !events.endsWith(',') ? ', ' : '';
      return dictionary.slice(0, last) + separator + event + dictionary.slice(last);
    }
    if (dictionary[valueEnd] === '}') break;
    start = valueEnd + 1;
  }
  const separator = dictionary.slice(1, -1).trim() ? ', ' : '';
  return '{"events": [' + event + ']' + separator + dictionary.slice(1);
}

export function exportPresets(sections: Section[]) {
  return sections.filter(section => /^preset\.\d+$/.test(section.name)).map(section => ({
    id: section.name.slice('preset.'.length),
    name: configString(section.settings.get('name')?.value ?? '""'),
    platform: configString(section.settings.get('platform')?.value ?? '"unknown"'),
  })).sort((a, b) => Number(a.id) - Number(b.id));
}

export function reindexPresets(text: string, sections: Section[], indices: Map<string, number | null>): string {
  return sections.map(section => {
    const block = text.slice(section.start, section.end);
    const preset = /^preset\.(\d+)(\.options)?$/.exec(section.name);
    if (!preset || !indices.has(preset[1])) return block;
    const index = indices.get(preset[1]);
    if (index === null) return '';
    return block.replace(/^(\s*\[preset\.)\d+/, (_, prefix) => prefix + index);
  }).join('');
}

export function writeConfigFile(path: string, text: string) {
  const temp = path + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temp, text, { flag: 'wx', mode: existsSync(path) ? statSync(path).mode : 0o600 });
    renameSync(temp, path);
  } finally {
    if (existsSync(temp)) unlinkSync(temp);
  }
}
