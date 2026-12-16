import { readFileSync, writeFileSync } from 'node:fs';

const readme = readFileSync('README.md', 'utf8');
const begin = '<!-- contributors:start -->';
const end = '<!-- contributors:end -->';
const before = readme.split(begin);
const after = readme.split(end);
if (before.length !== 2 || after.length !== 2 || !before[1].includes(end)) {
  throw new Error('Expected exactly one contributor block in README.md');
}

const contributors = new Map();
for (const { type, login, id } of JSON.parse(readFileSync(0, 'utf8')).flat()) {
  if (type !== 'User') continue;
  if (!Number.isSafeInteger(id) || id < 1 || typeof login !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(login)) {
    throw new Error('Invalid GitHub contributor');
  }
  contributors.set(id, login);
}
if (!contributors.size) throw new Error('Empty contributor list');

// An incomplete API response must not erase existing credits. Account IDs survive renames.
const previous = before[1].split(end)[0];
for (const [, id] of previous.matchAll(/avatars\.githubusercontent\.com\/u\/(\d+)/g)) {
  if (!contributors.has(Number(id))) throw new Error('Missing contributor ID ' + id);
}

const people = [...contributors].sort((a, b) => a[1].localeCompare(b[1], 'en'));
const lines = ['<table>'];
for (let i = 0; i < people.length; i += 5) {
  lines.push('  <tr>');
  for (const [id, login] of people.slice(i, i + 5)) {
    const avatar = `<img src="https://avatars.githubusercontent.com/u/${id}?s=128" width="64" height="64" alt="" />`;
    lines.push(`    <td align="center" width="120"><a href="https://github.com/${login}">${avatar}<br />${login}</a></td>`);
  }
  lines.push('  </tr>');
}
lines.push('</table>');
const updated = before[0] + [begin, ...lines, end].join('\n') + after[1];
if (updated !== readme) writeFileSync('README.md', updated);
