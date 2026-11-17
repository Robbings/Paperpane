/**
 * Conservative inline formula, LaTeX, URL and DOI placeholder protection for LLM translation.
 * Uses strict math-atom grammar so English words (`for`, `any`, `with`, `Precision`) are NEVER swallowed into formulas.
 */

const MATH_FUNCS =
  '(?:arcsin|arccos|arctan|argmax|argmin|softmax|sinh|cosh|tanh|sin|cos|tan|cot|sec|csc|log|ln|exp|max|min|sup|inf|lim|arg|det|diag|rank|dim|ker|cov|var|mod|erf)';

const SUB_SUP = String.raw`(?:[_^](?:\{[^{}\n]{1,24}\}|[A-Za-zα-ωΑ-Ω\d+-]{1,8}))`;
const CALL_ARGS = String.raw`\([A-Za-zα-ωΑ-Ωϑϕϵℓℝℕℤℚℂ𝔼ℙ\d_,\s|+*/^=.-]{1,28}\)`;
const PREFIX_OP = String.raw`(?:[∑∏∫∮√±∓∇∂]${SUB_SUP}*[ \t]*)`;
const SYM_ATOM = String.raw`(?:(?:(?<![A-Za-z])${MATH_FUNCS}\b|(?<![A-Za-z])(?:[A-Za-zα-ωΑ-Ωϑϕϵℓℏℝℕℤℚℂ𝔼ℙ]|[\u{1D400}-\u{1D7FF}])(?![A-Za-z]))'*${SUB_SUP}*(?:${CALL_ARGS})?)`;
const NUM_ATOM = String.raw`(?:\d+(?:\.\d+)?(?:e[+-]?\d+)?%?)`;
const GROUP_ATOM = String.raw`(?:\([A-Za-zα-ωΑ-Ωϑϕϵℓℝℕℤℚℂ𝔼ℙ\d_,\s|+*/^=.-]{1,24}\)${SUB_SUP}*)`;
const MATH_TERM = String.raw`(?:${PREFIX_OP}*(?:${SYM_ATOM}|${NUM_ATOM}|${GROUP_ATOM})(?:(?:[ \t]*[+\-*/^⋅·×÷±∓∪∩][ \t]*|(?=${PREFIX_OP}|${GROUP_ATOM}))${PREFIX_OP}*(?:${SYM_ATOM}|${NUM_ATOM}|${GROUP_ATOM}))*)`;
const REL_OP = String.raw`[=≠≈≡≤≥≪≫∈∉⊂⊆⊃⊇∪∩∝→↦↔⇒⇔∼≃≅]`;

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
    String.raw`${MATH_TERM}(?:[ \t]*${REL_OP}[ \t]*${MATH_TERM})+`,
    String.raw`(?:[α-ωΑ-Ωϑϕϵℓℏℝℕℤℚℂ𝔼ℙ]|[\u{1D400}-\u{1D7FF}])(?:${SUB_SUP}+|${CALL_ARGS})`,
  ].join('|'),
  'gu',
);

function normalizeRestoredSpan(raw: string): { text: string; isMathDelimited: boolean } {
  if (raw.startsWith('\\(') && raw.endsWith('\\)')) {
    return { text: `$${raw.slice(2, -2).trim()}$`, isMathDelimited: true };
  }
  if (raw.startsWith('\\[') && raw.endsWith('\\]')) {
    return { text: `$$${raw.slice(2, -2).trim()}$$`, isMathDelimited: true };
  }
  if (
    (raw.startsWith('$$') && raw.endsWith('$$')) ||
    (raw.startsWith('$') && raw.endsWith('$')) ||
    raw.startsWith('\\begin{')
  ) {
    return { text: raw, isMathDelimited: true };
  }
  // Escape CommonMark emphasis/code/link metacharacters so literal formulas (`x_i`, `a*b`) and URLs (`a_b`) render verbatim.
  return {
    text: raw.replace(/([\\*_~\x60[\]])/g, '\\$1'),
    isMathDelimited: false,
  };
}

export interface ProtectedSentence {
  masked: string;
  hasPlaceholders: boolean;
  count: number;
  /** Best-effort replacement during live token streaming; leaves incomplete trailing tokens untouched. */
  restoreStreaming(partial: string): string;
  /** Strict replacement & integrity verification once a sentence finishes. */
  restoreComplete(translated: string): { ok: true; text: string } | { ok: false };
}

export function protectLlmSentence(source: string): ProtectedSentence {
  const spans: { text: string; isMathDelimited: boolean }[] = [];
  const tag = source.includes('{v') ? 'p' + Math.random().toString(36).slice(2, 6) : 'v';

  const masked = source.replace(CANDIDATE_SPAN, (match, ...rest) => {
    // In JS replace callback, the last two arguments before optional groups are (offset, fullString).
    const fullStr = typeof rest.at(-1) === 'string' ? (rest.at(-1) as string) : source;
    const offset = typeof rest.at(-2) === 'number' ? (rest.at(-2) as number) : 0;
    let value = match;
    let suffix = '';
    const isExplicitLatex =
      value.startsWith('$') || value.startsWith('\\(') || value.startsWith('\\[') || value.startsWith('\\begin{');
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
    } else if (!isExplicitLatex) {
      // Do not split the tail letter off an immediately preceding ASCII word (e.g. `Precision = ...`).
      if (offset > 0 && /[A-Za-z]/.test(fullStr[offset - 1]!) && /^[A-Za-z]/.test(value)) {
        return match;
      }
      const afterIdx = offset + value.length;
      if (afterIdx < fullStr.length && /[A-Za-z]/.test(fullStr[afterIdx]!) && /[A-Za-z]$/.test(value)) {
        return match;
      }
      const trimmed = value.replace(/[.,;:!?]+$/, '').trim();
      if (!trimmed || trimmed.length < 2) return match;
      const leadLen = match.indexOf(trimmed);
      const lead = match.slice(0, leadLen);
      suffix = match.slice(leadLen + trimmed.length);
      const idx = spans.push(normalizeRestoredSpan(trimmed)) - 1;
      return `${lead}{${tag}${idx}}${suffix}`;
    }

    const idx = spans.push(normalizeRestoredSpan(value)) - 1;
    return `{${tag}${idx}}${suffix}`;
  });

  if (!spans.length) {
    return {
      masked: source,
      hasPlaceholders: false,
      count: 0,
      restoreStreaming: (s) => s,
      restoreComplete: (s) => ({ ok: true, text: s }),
    };
  }

  // Matches `{v0}`, `${v0}$` (when model wraps placeholder in math), `{ v0 }`, `[v0]`, `⟦v0⟧`, `｛v0｝`.
  const tokenPattern = new RegExp(
    String.raw`(\$)?[\\]?[\{｛⟦\[]\s*` + tag + String.raw`(\d+)\s*[\\]?[\}｝⟧\]](\$)?`,
    'g',
  );
  const strayPattern = new RegExp(String.raw`[\{｛⟦\[]\s*` + tag + String.raw`\d+\s*[\}｝⟧\]]`);

  const replaceTokens = (input: string) => {
    const counts = new Map<number, number>();
    let unknownIndex = false;
    const text = input.replace(
      tokenPattern,
      (full, leadDollar: string | undefined, numStr: string, trailDollar: string | undefined) => {
        const index = Number(numStr);
        const entry = spans[index];
        if (!entry) {
          unknownIndex = true;
          return full;
        }
        counts.set(index, (counts.get(index) ?? 0) + 1);
        // Avoid `$$...$$` display promotion if the model wrapped an already-delimited `$...$` placeholder in `$...$`.
        if (leadDollar && trailDollar) {
          if (entry.isMathDelimited) return entry.text;
          return leadDollar + entry.text + trailDollar;
        }
        return (leadDollar ?? '') + entry.text + (trailDollar ?? '');
      },
    );
    return { text, counts, unknownIndex };
  };

  return {
    masked,
    hasPlaceholders: true,
    count: spans.length,
    restoreStreaming(partial: string) {
      return replaceTokens(partial).text;
    },
    restoreComplete(translated: string) {
      const { text, counts, unknownIndex } = replaceTokens(translated);
      if (unknownIndex || strayPattern.test(text)) return { ok: false };
      for (let i = 0; i < spans.length; i++) {
        const seen = counts.get(i) ?? 0;
        if (seen < 1 || seen > 2) return { ok: false };
      }
      return { ok: true, text };
    },
  };
}
