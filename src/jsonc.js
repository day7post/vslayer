// Zero-dependency single-pass JSONC parser (comments + trailing commas + exact line:col errors).

export class JsoncSyntaxError extends SyntaxError {
  constructor(message, line, column, offset) {
    super(`${message} (at line ${line}, col ${column})`);
    this.name = 'JsoncSyntaxError';
    this.line = line;
    this.column = column;
    this.offset = offset;
  }
}

export function stripJsonc(input) {
  if (typeof input !== 'string') throw new TypeError('stripJsonc expects a string');
  const len = input.length;
  let i = len > 0 && input.charCodeAt(0) === 0xfeff ? 1 : 0;

  const chunks = [];
  let chunkStart = i;
  let line = 1;
  let lineStart = 0;
  const fail = (msg, pos) => { throw new JsoncSyntaxError(msg, line, pos - lineStart + 1, pos); };

  while (i < len) {
    const ch = input.charCodeAt(i);

    if (ch === 34) { // '"'
      const strStart = i++;
      let closed = false;
      while (i < len) {
        const sc = input.charCodeAt(i);
        if (sc === 92) { i += 2; continue; } // '\\'
        if (sc === 34) { i++; closed = true; break; }
        if (sc === 10 || sc === 13) fail('Unterminated string literal', i);
        i++;
      }
      if (!closed) fail('Unterminated string literal', strStart);
      continue;
    }

    if (ch === 47 && i + 1 < len) { // '/'
      const next = input.charCodeAt(i + 1);
      if (next === 47) { // '//'
        if (i > chunkStart) chunks.push(input.slice(chunkStart, i));
        i += 2;
        while (i < len && input.charCodeAt(i) !== 10 && input.charCodeAt(i) !== 13) i++;
        chunkStart = i;
        continue;
      }
      if (next === 42) { // '/*'
        if (i > chunkStart) chunks.push(input.slice(chunkStart, i));
        const startPos = i;
        i += 2;
        let closed = false;
        let nlCount = 0;
        while (i < len) {
          const cc = input.charCodeAt(i);
          if (cc === 10) { nlCount++; line++; lineStart = i + 1; i++; continue; }
          if (cc === 42 && i + 1 < len && input.charCodeAt(i + 1) === 47) { i += 2; closed = true; break; }
          i++;
        }
        if (!closed) fail('Unterminated block comment', startPos);
        if (nlCount > 0) chunks.push('\n'.repeat(nlCount));
        chunkStart = i;
        continue;
      }
    }

    if (ch === 44) { // ',' trailing comma lookahead
      let j = i + 1;
      while (j < len) {
        const nc = input.charCodeAt(j);
        if (nc === 32 || nc === 9 || nc === 10 || nc === 13) { j++; continue; }
        if (nc === 47 && j + 1 < len) {
          const n2 = input.charCodeAt(j + 1);
          if (n2 === 47) {
            j += 2;
            while (j < len && input.charCodeAt(j) !== 10 && input.charCodeAt(j) !== 13) j++;
            continue;
          }
          if (n2 === 42) {
            j += 2;
            let closed = false;
            while (j < len) {
              if (input.charCodeAt(j) === 42 && j + 1 < len && input.charCodeAt(j + 1) === 47) { j += 2; closed = true; break; }
              j++;
            }
            if (!closed) fail('Unterminated block comment', j);
            continue;
          }
        }
        break;
      }
      if (j < len && (input.charCodeAt(j) === 125 || input.charCodeAt(j) === 93)) {
        if (i > chunkStart) chunks.push(input.slice(chunkStart, i));
        i++;
        chunkStart = i;
        continue;
      }
    }

    if (ch === 10) { line++; lineStart = i + 1; }
    i++;
  }

  if (chunks.length === 0) return chunkStart === 0 ? input : input.slice(chunkStart);
  if (len > chunkStart) chunks.push(input.slice(chunkStart, len));
  return chunks.join('');
}

export function parseJsonc(input, filename = '<input>') {
  const cleaned = stripJsonc(input);
  if (cleaned.trim() === '') return {};
  try {
    return JSON.parse(cleaned);
  } catch (err) {
    const m = /position\s+(\d+)/i.exec(err.message);
    if (m) {
      const offset = Number(m[1]);
      let line = 1, col = 1;
      for (let i = 0; i < offset && i < cleaned.length; i++) {
        if (cleaned.charCodeAt(i) === 10) { line++; col = 1; } else col++;
      }
      throw new JsoncSyntaxError(`${filename}: ${err.message}`, line, col, offset);
    }
    throw new JsoncSyntaxError(`${filename}: ${err.message}`, 1, 1, 0);
  }
}
