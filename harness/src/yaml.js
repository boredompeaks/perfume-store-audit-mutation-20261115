/**
 * Tolerant, dependency-free YAML subset reader.
 *
 * The repository's matrix.yaml and dataset.yaml are human-authored documents:
 * they contain prose preambles and (for dataset.yaml) a Markdown table. A
 * strict YAML parser rejects them. This reader:
 *   - skips comments, headings, Markdown table rows and prose lines whose key
 *     is not a simple YAML key;
 *   - parses nested mappings, sequences, flow sequences/maps and scalars;
 *   - stops at the first structurally invalid line instead of throwing, so a
 *     document can carry prose after its machine-readable part.
 *
 * Supported: mappings, sequences, flow `[a, b]` / `{a: 1}`, quoted strings,
 * numbers, booleans, null. Not supported: anchors, aliases, tags, block
 * scalars, multi-document streams.
 */

function stripComment(line) {
  let quote = null;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quote) {
      if (char === quote && line[index - 1] !== '\\') quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === '#' && (index === 0 || /\s/.test(line[index - 1]))) return line.slice(0, index);
  }
  return line;
}

function splitTopLevel(text, separator = ',') {
  const parts = [];
  let depth = 0;
  let quote = null;
  let current = '';
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote) {
      current += char;
      if (char === quote && text[index - 1] !== '\\') quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      continue;
    }
    if (char === '[' || char === '{' || char === '(') depth += 1;
    if (char === ']' || char === '}' || char === ')') depth -= 1;
    if (char === separator && depth === 0) {
      parts.push(current.trim());
      current = '';
      continue;
    }
    current += char;
  }
  if (current.trim() !== '' || parts.length) parts.push(current.trim());
  return parts;
}

function splitKey(text) {
  let quote = null;
  let depth = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote) {
      if (char === quote && text[index - 1] !== '\\') quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === '[' || char === '{') depth += 1;
    if (char === ']' || char === '}') depth -= 1;
    if (char === ':' && depth === 0) {
      return [text.slice(0, index).trim(), text.slice(index + 1).trim()];
    }
  }
  return null;
}

export function parseScalar(raw) {
  const text = String(raw).trim();
  if (text === '') return null;
  if (text.startsWith('[') && text.endsWith(']')) {
    const inner = text.slice(1, -1).trim();
    return inner === '' ? [] : splitTopLevel(inner).map((part) => parseScalar(part));
  }
  if (text.startsWith('{') && text.endsWith('}')) {
    const inner = text.slice(1, -1).trim();
    const out = {};
    if (!inner) return out;
    for (const part of splitTopLevel(inner)) {
      const pair = splitKey(part);
      if (pair) out[unquote(pair[0])] = parseScalar(pair[1]);
    }
    return out;
  }
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    return unquote(text);
  }
  if (text === 'null' || text === '~') return null;
  if (text === 'true') return true;
  if (text === 'false') return false;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(text)) return Number(text);
  return text;
}

function unquote(text) {
  const value = String(text).trim();
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    try {
      return JSON.parse(value);
    } catch {
      return value.slice(1, -1);
    }
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  return value;
}

function isSimpleKey(key) {
  return /^[A-Za-z0-9_.\-/]+$/.test(key);
}

function tokenize(text) {
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
  const tokens = [];
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index];
    if (!raw.trim()) continue;
    if (/^\s*\|.*\|\s*$/.test(raw)) continue; // Markdown table row
    if (/^\s*#{1,6}\s/.test(raw)) continue; // Markdown heading
    if (/^\s*`{3}/.test(raw)) continue; // fenced code marker
    const line = stripComment(raw).replace(/\s+$/, '');
    if (!line.trim()) continue;
    const indent = line.match(/^ */)[0].length;
    const content = line.trim();
    const sequence = content === '-' || content.startsWith('- ');
    if (!sequence) {
      const pair = splitKey(content);
      if (!pair || !isSimpleKey(unquote(pair[0]))) continue; // prose preamble
    }
    tokens.push({ indent, content, sequence, line: index + 1 });
  }
  return tokens;
}

function parseMapping(tokens, start, indent) {
  const value = {};
  let index = start;
  while (index < tokens.length) {
    const token = tokens[index];
    if (token.indent !== indent || token.sequence) break;
    const pair = splitKey(token.content);
    if (!pair) break;
    const key = unquote(pair[0]);
    const rest = pair[1];
    index += 1;
    if (rest !== '') {
      value[key] = parseScalar(rest);
      continue;
    }
    const next = tokens[index];
    if (next && next.indent > indent) {
      const parsed = parseNode(tokens, index, next.indent);
      value[key] = parsed.value;
      index = parsed.index;
    } else if (next && next.indent === indent && next.sequence) {
      const parsed = parseSequence(tokens, index, indent);
      value[key] = parsed.value;
      index = parsed.index;
    } else {
      value[key] = null;
    }
  }
  return { value, index };
}

function parseSequence(tokens, start, indent) {
  const value = [];
  let index = start;
  while (index < tokens.length) {
    const token = tokens[index];
    if (token.indent !== indent || !token.sequence) break;
    const rest = token.content.replace(/^-\s?/, '');
    index += 1;
    if (rest === '') {
      const next = tokens[index];
      if (next && next.indent > indent) {
        const parsed = parseNode(tokens, index, next.indent);
        value.push(parsed.value);
        index = parsed.index;
      } else {
        value.push(null);
      }
      continue;
    }
    const pair = splitKey(rest);
    if (pair) {
      const item = {};
      const key = unquote(pair[0]);
      if (pair[1] !== '') item[key] = parseScalar(pair[1]);
      else {
        const next = tokens[index];
        if (next && next.indent > indent) {
          const parsed = parseNode(tokens, index, next.indent);
          item[key] = parsed.value;
          index = parsed.index;
        } else item[key] = null;
      }
      // Remaining mapping keys of this sequence item.
      const next = tokens[index];
      if (next && next.indent > indent && !next.sequence) {
        const parsed = parseMapping(tokens, index, next.indent);
        Object.assign(item, parsed.value);
        index = parsed.index;
      }
      value.push(item);
      continue;
    }
    value.push(parseScalar(rest));
  }
  return { value, index };
}

function parseNode(tokens, start, indent) {
  return tokens[start].sequence ? parseSequence(tokens, start, indent) : parseMapping(tokens, start, indent);
}

/** Parse a tolerant YAML subset. Returns a plain JS value. */
export function parseLooseYaml(text) {
  const tokens = tokenize(text);
  if (!tokens.length) return null;
  return parseNode(tokens, 0, tokens[0].indent).value;
}

/** Extract Markdown table rows as arrays of trimmed cell strings. */
export function parseMarkdownTables(text) {
  const rows = [];
  for (const line of String(text).split(/\r?\n/)) {
    if (!/^\s*\|.*\|\s*$/.test(line)) continue;
    const cells = line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim());
    if (cells.every((cell) => /^:?-{2,}:?$/.test(cell))) continue; // separator row
    rows.push(cells);
  }
  return rows;
}
