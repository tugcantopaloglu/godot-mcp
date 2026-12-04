export function appendBoundedLines(buffer: string[], lines: string[], capacity = 2000): number {
  const dropped = Math.max(0, buffer.length + lines.length - capacity);
  const incoming = lines.slice(-capacity).map(line => line.slice(0, 4096));
  const retained = Math.max(0, capacity - incoming.length);
  if (buffer.length > retained) buffer.splice(0, buffer.length - retained);
  buffer.push(...incoming);
  return dropped;
}

// A page ends at `limit` lines or once it holds `maxChars` characters, whichever comes first,
// so one burst of output cannot produce a response that stalls the client.
export function readLogPage(buffer: string[], offset: number, cursor: number, limit = 200, maxChars = 32_000) {
  if (!Number.isSafeInteger(cursor) || cursor < 0) throw new Error('cursor must be a nonnegative safe integer.');
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new Error('limit must be an integer from 1 to 500.');
  const start = Math.min(buffer.length, Math.max(0, cursor - offset));
  let end = start;
  for (let chars = 0; end < buffer.length && end - start < limit; end++) {
    chars += buffer[end].length;
    if (chars > maxChars && end > start) break;
  }
  return { lines: buffer.slice(start, end), nextCursor: offset + end, dropped: cursor < offset, hasMore: end < buffer.length };
}
