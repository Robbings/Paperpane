import test from 'node:test';
import assert from 'node:assert/strict';
import { streamingMarkdown } from '../src/ai/streaming-markdown.ts';

test('a display equation stays out of the streaming layout until complete, including split delimiters', () => {
  const prefix = '已完成的段落。';
  const equation = '$$\\frac{\\sum_i x_i}{\\sqrt{n}} = 1$$';
  for (let i = 1; i < equation.length; i++) {
    assert.equal(streamingMarkdown(prefix + '\n\n' + equation.slice(0, i)), prefix);
  }
  const full = prefix + '\n\n' + equation;
  assert.equal(streamingMarkdown(full), full);
  assert.equal(streamingMarkdown(full + '\n\n$$x'), full);
  assert.equal(streamingMarkdown(full + '\n\n普通文字'), full + '\n\n普通文字');
});

test('legacy delimiters and inline commands do not leak unfinished TeX into the answer', () => {
  for (const [open, close] of [['\\[', '\\]'], ['\\(', '\\)'], ['$', '$']]) {
    const partial = '结果为 ' + open + '\\frac{1}{2}';
    assert.equal(streamingMarkdown(partial), '结果为');
    assert.equal(streamingMarkdown(partial + close), partial + close);
  }
});

test('code, currency and later paragraphs remain visible', () => {
  for (const text of [
    'price $5 to $10, or \\$4', 'use `$$` in Markdown', '```tex\n$$formula\n```',
    'unfinished $$x\n\nnew paragraph', '$$' + 'x'.repeat(2050), 'regular $x$ in text',
  ]) assert.equal(streamingMarkdown(text), text);
});
