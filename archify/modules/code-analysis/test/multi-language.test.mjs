import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { runCheck } from '../bin/check.mjs';
import { detectAdapters } from '../extract/index.mjs';
import { loadConfig } from '../lib/analysis.mjs';

function fixture(t, extra = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archify multi analysis '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const files = {
    'web/app.ts': 'import { helper } from "./helper";\nexport const value = helper(1);\n',
    'web/helper.ts': 'export function helper(x: number) { return x + 1; }\n',
    'svc/main.py': 'def run(x):\n    if x:\n        return x\n    return 0\n',
    ...extra,
  };
  for (const [name, contents] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), contents);
  }
  return root;
}

test('detectAdapters reports every matching language for a mixed root', (t) => {
  // Zig is found by its own inventory even without build.zig and without the
  // Zig compiler: detection only counts captured sources.
  const root = fixture(t, { 'tool/main.zig': 'pub fn main() void {}\n' });
  const detected = detectAdapters(root, loadConfig(null));
  const ids = detected.map((entry) => entry.adapter).sort();
  assert.deepEqual(ids, ['py', 'ts', 'zig']);
  assert.ok(detected.every((entry) => entry.files > 0));
});

test('--language all analyzes each detected language into its own artifacts', async (t) => {
  const root = fixture(t);
  const out = path.join(root, 'analysis');
  const result = await runCheck([root, '--language', 'all', '--out', out, '--fail-on', 'never']);
  assert.equal(result.exitCode, 0);
  assert.equal(result.receipt.action, 'all');
  assert.deepEqual(result.receipt.languages.map((entry) => entry.language).sort(), ['py', 'ts']);
  assert.ok(result.receipt.languages.every((entry) => entry.status === 'ok' && entry.files > 0));
  for (const language of ['py', 'ts']) {
    const dir = path.join(out, language);
    for (const name of ['raw-facts.json', 'findings.json', 'overview.json']) {
      assert.ok(fs.existsSync(path.join(dir, name)), `${language}/${name} is missing`);
    }
  }
});

test('--language all rejects artifacts that belong to one language', async (t) => {
  const root = fixture(t);
  await assert.rejects(runCheck([root, '--language', 'all', '--baseline', path.join(root, 'baseline.json')]),
    (error) => error.diagnostics?.[0]?.code === 'cli/usage');
});
