/**
 * Don't lay out partial TeX as wrapped prose that collapses to a single
 * equation when the closing delimiter arrives. Only the live preview uses
 * this prefix. The service keeps every token, including malformed formulas.
 */
export function streamingMarkdown(text: string): string {
  // Skip code spans, fenced code and escaped delimiters.
  const tokens = /`{3}[\s\S]*?(?:`{3}|$)|`[^`\n]*`|\\\\|\\[$()[\]]|\$\$?/g;
  let pending: { start: number; close: string } | undefined;
  for (const { 0: token, index } of text.matchAll(tokens)) {
    if (pending) {
      if (token === pending.close) pending = undefined;
      continue;
    }
    if (token === '\\[' || token === '\\(') {
      pending = { start: index, close: token === '\\[' ? '\\]' : '\\)' };
    } else if (token === '$$' || (token === '$' && text[index + 1] === '\\')) {
      // Only defer inline TeX commands. Single dollars can also denote prices.
      pending = { start: index, close: token };
    } else if (token === '$' && index === text.length - 1 && (index === 0 || /\s/.test(text[index - 1]!))) {
      // The first half of a display delimiter may arrive on its own.
      return text.slice(0, index).trimEnd();
    }
  }
  if (!pending) return text;
  // A malformed opener should not swallow later prose indefinitely.
  const tail = text.slice(pending.start);
  if (tail.length > 2048 || /\n\s*\n/.test(tail) || (pending.close === '$' && tail.includes('\n'))) return text;
  return text.slice(0, pending.start).trimEnd();
}
