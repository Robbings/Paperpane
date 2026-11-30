import assert from 'node:assert/strict';
import test from 'node:test';
import { extractPaper } from '../src/translation/extract.ts';

const item = (str, x, y, width, size = 10) => ({
  str, width, height: size, transform: [size, 0, 0, size, x, y], fontName: 'body', dir: 'ltr',
});

async function sentences(items) {
  const paper = await extractPaper({
    numPages: 1,
    getPage: async () => ({
      view: [0, 0, 612, 792],
      getTextContent: async () => ({ items, styles: { body: { descent: -.2 } } }),
    }),
  }, { documentId: 'test', fileVersion: 'v1' });
  return paper.sentences;
}

test('inline math fragments do not create a second column or move a raised radical into the preceding line', async () => {
  const items = [];
  for (let i = 0; i < 8; i++) {
    items.push(item('A complete single-column sentence spans most of the width.', 108, 710 - i * 11, 396));
  }
  for (let i = 0; i < 6; i++) {
    const y = 610 - i * 11;
    items.push(
      item('The line begins with a math variable', 108, y, 224),
      item('d', 334, y, 5),
      item('k', 339, y - 1, 4, 7),
      item('. We compute each dot product', 346, y, 158),
    );
  }
  items.push(
    item('and divide by', 108, 544, 61),
    item('√', 171, 551, 8),
    item('d', 179, 544, 5),
    item('k', 184, 543, 4, 7),
    item(', then apply the softmax function.', 188, 544, 150),
    item('The next paragraph follows below the math.', 108, 522, 260),
  );
  const result = await sentences(items);
  const target = result.findIndex((s) => /divide by/.test(s.source));
  assert.match(result[target]?.source, /^We compute each dot product and divide by √dk, then apply/);
  assert.ok(target < result.findIndex((s) => s.source.startsWith('The next paragraph')));
  assert.equal(result[target].anchor.pages[0].rects[0].y, 553);
});

test('prose with dense subscripts and superscripts remains translatable', async () => {
  const items = [
    item('A normal paragraph before the projections explains the approach.', 108, 650, 380),
    item('The projections are parameter matrices', 108, 615, 174),
  ];
  for (let i = 0; i < 4; i++) {
    const x = 285 + i * 49;
    items.push(
      item('W', x, 615, 8),
      item('i', x + 7, 614.5, 3, 7),
      item('Q', x + 10, 616.5, 5, 7),
      item('∈', x + 17, 615, 7),
      item('R', x + 26, 615, 6),
      item('d', x + 32, 616, 3, 7),
      item('model', x + 35, 616, 12, 6),
    );
  }
  items.push(
    item('.', 481, 615, 2),
    item('The following paragraph uses the projections for attention.', 108, 585, 350),
  );
  const result = await sentences(items);
  assert.equal(result[1]?.kind, 'text');
  assert.match(result[1]?.source, /^The projections are parameter matrices.+∈.+\.$/);
  assert.match(result[2]?.source, /^The following paragraph/);
});

test('real two-column text is still read down the left column before the right', async () => {
  const items = [];
  for (let i = 0; i < 6; i++) {
    items.push(
      item(`Left column row ${i + 1} ends here.`, 55, 700 - i * 11, 195),
      item(`Right column row ${i + 1} ends here.`, 320, 700 - i * 11, 195),
    );
  }
  assert.deepEqual(
    (await sentences(items)).map((s) => s.source.split(' ')[0]),
    [...Array(6).fill('Left'), ...Array(6).fill('Right')],
  );
});
