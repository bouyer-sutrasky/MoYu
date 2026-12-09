import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..', '..', '..');
const webSourceRoot = join(repoRoot, 'apps', 'web', 'src');
const themeSourceRoot = join(repoRoot, 'packages', 'theme', 'src');

function cssFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? cssFiles(path) : entry.name.endsWith('.css') ? [path] : [];
  });
}

const sourceFiles = cssFiles(webSourceRoot);
const themeFiles = cssFiles(themeSourceRoot);
const definitions = new Set();
for (const file of [...themeFiles, ...sourceFiles]) {
  for (const match of readFileSync(file, 'utf8').matchAll(/(--dsw-[\w-]+)\s*:/g)) {
    definitions.add(match[1]);
  }
}

const references = new Map();
for (const file of sourceFiles) {
  const source = readFileSync(file, 'utf8');
  for (const match of source.matchAll(/var\((--dsw-[\w-]+)/g)) {
    const token = match[1];
    if (!references.has(token)) references.set(token, new Set());
    references.get(token).add(relative(repoRoot, file));
  }
}

// A broken token reference silently falls back to a fixed light colour, which
// makes a panel or control ignore the selected light/dark theme. Keep the
// design-token contract checked instead of relying on visual inspection.
test('every design-system token used by the web app is defined by the theme', () => {
  assert.ok(definitions.size > 50, 'theme token definitions were not discovered');
  const unresolved = [...references]
    .filter(([token]) => !definitions.has(token))
    .map(([token, files]) => `${token} (${[...files].join(', ')})`)
    .sort();

  assert.deepEqual(unresolved, []);
});
