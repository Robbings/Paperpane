// Only mask notation with explicit boundaries. PDF extraction can separate math atoms
// with spaces, and masking an unmarked prefix can split a single equation.
const CANDIDATE_SPAN = new RegExp(
  [
    String.raw`\\begin\{([a-zA-Z*]+)\}[\s\S]+?\\end\{\1\}`,
    String.raw`\$\$[\s\S]+?\$\$`,
    String.raw`(?<!\\)\$(?!\$)(?:\\.|[^\\$\n])+?(?<!\\)\$(?!\$)`,
    String.raw`\\\[[\s\S]+?\\\]`,
    String.raw`\\\([^\n]+?\\\)`,
    String.raw`https?:\/\/[^\s<>)\]\u3000，。；！？]+`,
    String.raw`\b10\.\d{4,9}\/[-._;()/:\w]+`,
    String.raw`[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}`,
  ].join('|'),
  'gu',
);

function normalizeRestoredSpan(raw: string): string {
  if (raw.startsWith('\\(') && raw.endsWith('\\)')) return `$${raw.slice(2, -2).trim()}$`;
  if (raw.startsWith('\\[') && raw.endsWith('\\]')) return `$$${raw.slice(2, -2).trim()}$$`;
  if (raw.startsWith('$') || raw.startsWith('\\begin{')) return raw;
  // Keep literal URL and DOI punctuation from being interpreted as Markdown.
  return raw.replace(/([\\*_~\x60[\]])/g, '\\$1');
}

export interface ProtectedSentence {
  masked: string;
  hasPlaceholders: boolean;
  count: number;
  restorePreview(translated: string, invalid?: boolean): string;
  /** Strict replacement & integrity verification once a sentence finishes. */
  restoreComplete(translated: string): { ok: true; text: string } | { ok: false };
}

const reviewLabel = '〔公式或链接待核对〕';

export function protectLlmSentence(source: string): ProtectedSentence {
  const spans: string[] = [];
  const tag = source.includes('{v') ? 'p' + Math.random().toString(36).slice(2, 6) : 'v';

  const masked = source.replace(CANDIDATE_SPAN, (match) => {
    let value = match;
    let suffix = '';
    const isUrlOrDoiOrEmail = /^https?:\/\/|^10\.\d{4,9}\/|^[\w.+-]+@/.test(value);

    if (isUrlOrDoiOrEmail) {
      let trimmed = value;
      while (trimmed.length > 1) {
        if (/[.,;:!?]$/.test(trimmed)) {
          trimmed = trimmed.slice(0, -1);
          continue;
        }
        if (
          trimmed.endsWith(')') &&
          (trimmed.match(/\(/g)?.length ?? 0) < (trimmed.match(/\)/g)?.length ?? 0)
        ) {
          trimmed = trimmed.slice(0, -1);
          continue;
        }
        break;
      }
      suffix = value.slice(trimmed.length);
      value = trimmed;
    }

    const idx = spans.push(normalizeRestoredSpan(value)) - 1;
    return `{${tag}${idx}}${suffix}`;
  });

  if (!spans.length) {
    return {
      masked: source,
      hasPlaceholders: false,
      count: 0,
      restorePreview: (s) => s,
      restoreComplete: (s) => ({ ok: true, text: s }),
    };
  }

  // Matches `{v0}`, `${v0}$` (when model wraps placeholder in math), `{ v0 }`, `[v0]`, `⟦v0⟧`, `｛v0｝`.
  const tokenPattern = new RegExp(
    String.raw`(\$)?[\\]?[\{｛⟦\[]\s*` + tag + String.raw`(\d+)\s*[\\]?[\}｝⟧\]](\$)?`,
    'g',
  );
  const strayPattern = new RegExp(String.raw`[\{｛⟦\[]\s*` + tag + String.raw`\d+\s*[\}｝⟧\]]`);
  const trailingToken = new RegExp(String.raw`\$?[\\]?[\{｛⟦\[]\s*` + tag + String.raw`\d*\s*$`);

  const replaceTokens = (input: string, preview = false) => {
    const counts = new Map<number, number>();
    let unknownIndex = false;
    const text = input.replace(
      tokenPattern,
      (full, leadDollar: string | undefined, numStr: string, trailDollar: string | undefined) => {
        const index = Number(numStr);
        const entry = spans[index];
        if (!entry) {
          unknownIndex = true;
          return preview ? reviewLabel : full;
        }
        const seen = (counts.get(index) ?? 0) + 1;
        counts.set(index, seen);
        if (preview && seen > 1) return '';
        // The restored formula already has its own delimiters; links never need math delimiters.
        if (leadDollar && trailDollar) return entry;
        return (leadDollar ?? '') + entry + (trailDollar ?? '');
      },
    );
    return { text, counts, unknownIndex };
  };

  return {
    masked,
    hasPlaceholders: true,
    count: spans.length,
    restorePreview(translated: string, invalid = false) {
      const { text } = replaceTokens(translated.replace(trailingToken, ''), true);
      const preview = text.trim();
      if (!preview.replaceAll(reviewLabel, '').trim()) return '';
      return invalid && !preview.includes(reviewLabel) ? `${preview} ${reviewLabel}` : preview;
    },
    restoreComplete(translated: string) {
      const { text, counts, unknownIndex } = replaceTokens(translated);
      if (unknownIndex || strayPattern.test(text) || trailingToken.test(translated)) return { ok: false };
      for (let i = 0; i < spans.length; i++) {
        if (counts.get(i) !== 1) return { ok: false };
      }
      return { ok: true, text };
    },
  };
}
