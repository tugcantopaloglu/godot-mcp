import { createReadStream } from 'fs';
import { readFile } from 'fs/promises';

export async function readFileText(path: string, startLine?: number, lineCount?: number): Promise<string> {
  if (startLine === undefined && lineCount === undefined) return readFile(path, 'utf8');

  const firstLine = startLine ?? 1;
  const lastLine = lineCount === undefined ? Infinity : firstLine - 1 + lineCount;
  const parts: string[] = [];
  let line = 1;
  let pendingCR = '';
  for await (const chunk of createReadStream(path, { encoding: 'utf8' })) {
    const text = pendingCR + chunk;
    // A CR at the chunk boundary may be the first half of a CRLF.
    pendingCR = text.endsWith('\r') ? '\r' : '';
    const body = pendingCR ? text.slice(0, -1) : text;
    let start = line >= firstLine ? 0 : -1;
    for (const newline of body.matchAll(/\r\n|[\r\n]/g)) {
      const next = newline.index + newline[0].length;
      if (line === lastLine) {
        parts.push(body.slice(start, next));
        return parts.join('');
      }
      line++;
      if (line === firstLine) start = next;
    }
    if (start >= 0) parts.push(body.slice(start));
  }
  if (line >= firstLine && pendingCR) parts.push(pendingCR);
  return parts.join('');
}
