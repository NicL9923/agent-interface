/**
 * Tool outputs can carry base64 images; bound one record so a runaway line cannot exhaust memory.
 */
export const DEFAULT_MAX_JSONL_RECORD_CHARS = 64 * 1024 * 1024;

/**
 * Splits JSONL records strictly on LF (stripping optional CR), never on U+2028/U+2029 which
 * are valid unescaped characters inside JSON strings and would be split by `node:readline`.
 */
export function createJsonlFramer(maxRecordChars = DEFAULT_MAX_JSONL_RECORD_CHARS) {
  let buffer = "";
  let dropping = false;
  return (chunk: string): string[] => {
    const lines: string[] = [];
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf("\n", start);
      const end = newline < 0 ? chunk.length : newline;
      if (!dropping) {
        if (buffer.length + end - start > maxRecordChars) {
          buffer = "";
          dropping = true;
        } else {
          buffer += chunk.slice(start, end);
        }
      }
      if (newline < 0) break;
      if (!dropping && buffer.length > 0) {
        lines.push(buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer);
      }
      buffer = "";
      dropping = false;
      start = newline + 1;
    }
    return lines;
  };
}
