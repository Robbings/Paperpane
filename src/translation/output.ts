export interface DecodedSentence {
  text: string;
  complete: boolean;
  inferredMath?: boolean;
}

/** Escape unescaped single backslashes inside JSON string literals when a model forgets to double-escape LaTeX. */
function repairJsonBackslashes(line: string): string {
  let out = '';
  let inString = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (!inString) {
      if (ch === '"') inString = true;
      out += ch;
      continue;
    }
    if (ch === '"') {
      inString = false;
      out += ch;
      continue;
    }
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const next = line[i + 1];
    if (next === undefined) {
      out += '\\\\';
      continue;
    }
    if (next === '"' || next === '\\' || next === '/') {
      out += '\\' + next;
      i++;
      continue;
    }
    if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(line.slice(i + 2, i + 6))) {
      out += line.slice(i, i + 6);
      i += 5;
      continue;
    }
    // Single-backslash LaTeX commands beginning with b/f/n/r/t (e.g. \frac, \beta, \theta, \rho, \nabla)
    // would otherwise be parsed as JSON control characters instead of LaTeX commands.
    if (
      (next === 'b' || next === 'f') &&
      /^[a-zA-Z]/.test(line[i + 2] ?? '')
    ) {
      out += '\\\\' + next;
      i++;
      continue;
    }
    if (
      next === 't' &&
      /^(?:heta|imes|au\b|ext\b|extbf|extit|extrm|extsf|exttt|o\b|ilde|op\b|riangle|anh\b|an\b|frac|binom)/.test(
        line.slice(i + 2),
      )
    ) {
      out += '\\\\t';
      i++;
      continue;
    }
    if (
      next === 'r' &&
      /^(?:ho\b|ight|ceil|floor|angle|Vert|vert|m\b|bf\b)/.test(line.slice(i + 2))
    ) {
      out += '\\\\r';
      i++;
      continue;
    }
    if (
      next === 'n' &&
      /^(?:abla|eq\b|equiv|u\b|otin|mid|parallel|sim|cong|approx|ewline|atural|eg\b|exists)/.test(
        line.slice(i + 2),
      )
    ) {
      out += '\\\\n';
      i++;
      continue;
    }
    if ('bfnrt'.includes(next)) {
      out += '\\' + next;
      i++;
      continue;
    }
    // Any other `\x` (such as `\alpha`, `\sum`, `\in`, `\_`, `\{`, `\$`) is invalid JSON unless escaped.
    out += '\\\\';
  }
  return out;
}

function cleanControlArtifacts(text: string): string {
  // Backspace (\x08) and form-feed (\x0c) never belong in prose translations and come from unescaped \b / \f.
  return text.replace(/\x08/g, '\\b').replace(/\x0c/g, '\\f');
}

function parseJsonValue(rawLine: string): unknown {
  const trimmed = rawLine.trim().replace(/,\s*$/, '');
  if (!trimmed || trimmed.startsWith('```')) return undefined;
  const repaired = repairJsonBackslashes(trimmed);
  try {
    return JSON.parse(repaired);
  } catch {
    try {
      return JSON.parse(trimmed);
    } catch {
      return undefined;
    }
  }
}

function recordCompleteItems(
  parsed: unknown,
  ids: Set<string>,
  target: Map<string, DecodedSentence>,
): boolean {
  if (!parsed || typeof parsed !== 'object') return false;
  if (Array.isArray(parsed)) {
    let any = false;
    for (const item of parsed) if (recordCompleteItems(item, ids, target)) any = true;
    return any;
  }
  const obj = parsed as Record<string, unknown>;
  if (Array.isArray(obj.sentences)) return recordCompleteItems(obj.sentences, ids, target);
  if (Array.isArray(obj.translations)) return recordCompleteItems(obj.translations, ids, target);
  if (
    typeof obj.id === 'string' &&
    ids.has(obj.id) &&
    typeof obj.text === 'string' &&
    obj.text.trim() &&
    !target.has(obj.id)
  ) {
    target.set(obj.id, {
      text: cleanControlArtifacts(obj.text),
      complete: true,
      inferredMath: obj.inferredMath === true,
    });
    return true;
  }
  return false;
}

function decodePartialLine(
  line: string,
  ids: Set<string>,
  completed: ReadonlyMap<string, DecodedSentence>,
): [string, DecodedSentence] | undefined {
  const idMatch = /"id"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(line);
  if (!idMatch) return undefined;
  let id: string;
  try {
    id = JSON.parse(idMatch[1]!);
  } catch {
    return undefined;
  }
  if (!ids.has(id) || completed.has(id)) return undefined;
  const textMatch = /"text"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(line);
  if (!textMatch) return undefined;
  let encoded = repairJsonBackslashes('"' + textMatch[1]!).slice(1);
  let text = '';
  while (encoded) {
    try {
      text = JSON.parse('"' + encoded + '"');
      break;
    } catch {
      encoded = encoded.slice(0, -1);
    }
  }
  if (!text) return undefined;
  return [id, { text: cleanControlArtifacts(text), complete: false }];
}

/** Parse completed JSON lines and the current JSON string without losing a half sentence.
 * Every emitted ID is checked against this request; malformed/extra IDs never affect other text. */
export function decodeTranslations(
  raw: string,
  ids: Set<string>,
): Map<string, DecodedSentence> {
  const result = new Map<string, DecodedSentence>();
  const whole = raw.trim();
  if (whole.startsWith('[')) {
    const parsed = parseJsonValue(whole);
    if (recordCompleteItems(parsed, ids, result)) return result;
  }
  for (const line of raw.split('\n')) {
    const parsed = parseJsonValue(line);
    if (recordCompleteItems(parsed, ids, result)) continue;
    const partial = decodePartialLine(line, ids, result);
    if (partial && !result.has(partial[0])) result.set(partial[0], partial[1]);
  }
  return result;
}

/**
 * Linear-time incremental NDJSON decoder for streaming LLM responses.
 * Completed lines are parsed once; each `push` emits only sentences whose state or text changed.
 */
export function createIncrementalDecoder(ids: Set<string>) {
  let raw = '';
  let cursor = 0;
  const completed = new Map<string, DecodedSentence>();
  const emitted = new Map<string, DecodedSentence>();

  const collectChanges = (partial?: [string, DecodedSentence]) => {
    const changed: { id: string; text: string; complete: boolean; inferredMath?: boolean }[] = [];
    for (const [id, next] of completed) {
      const prev = emitted.get(id);
      if (
        !prev ||
        prev.text !== next.text ||
        prev.complete !== next.complete ||
        prev.inferredMath !== next.inferredMath
      ) {
        emitted.set(id, next);
        changed.push({ id, ...next });
      }
    }
    if (partial && !completed.has(partial[0])) {
      const [id, next] = partial;
      const prev = emitted.get(id);
      if (!prev || prev.text !== next.text || prev.complete !== next.complete) {
        emitted.set(id, next);
        changed.push({ id, ...next });
      }
    }
    return changed;
  };

  return {
    push(delta: string) {
      raw += delta;
      let nl: number;
      while ((nl = raw.indexOf('\n', cursor)) >= 0) {
        const line = raw.slice(cursor, nl);
        cursor = nl + 1;
        const parsed = parseJsonValue(line);
        recordCompleteItems(parsed, ids, completed);
      }
      const trailing = raw.slice(cursor);
      const parsedTrailing = parseJsonValue(trailing);
      if (recordCompleteItems(parsedTrailing, ids, completed)) {
        cursor = raw.length;
        return collectChanges();
      }
      const partial = decodePartialLine(trailing, ids, completed);
      return collectChanges(partial);
    },
    finish() {
      if (cursor < raw.length) {
        const parsed = parseJsonValue(raw.slice(cursor));
        recordCompleteItems(parsed, ids, completed);
        cursor = raw.length;
      }
      if (completed.size < ids.size && raw.trim().startsWith('[')) {
        recordCompleteItems(parseJsonValue(raw), ids, completed);
      }
      return {
        changed: collectChanges(),
        completed,
      };
    },
    get raw() {
      return raw;
    },
    get completed() {
      return completed;
    },
  };
}
