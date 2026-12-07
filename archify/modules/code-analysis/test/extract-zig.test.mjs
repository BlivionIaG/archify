import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { extractFacts, loadConfig, mergeConfig } from '../lib/analysis.mjs';
import { schemaErrors } from '../extract/shared/schema.mjs';
import { selectAdapter } from '../extract/index.mjs';

const ZIG = process.env.ARCHIFY_ZIG || 'zig';
const zigAvailable = spawnSync(ZIG, ['version'], { encoding: 'utf8' }).status === 0;

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archify-zig-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'build.zig.zon'), '.{ .name = .app, .version = "0.1.0" }\n');
  fs.writeFileSync(path.join(root, 'src/main.zig'), [
    'const std = @import("std");',
    'const lib = @import("lib.zig");',
    'const missing = @import("missing.zig");',
    'pub fn main() void {',
    '    if (true) { lib.run(); }',
    '}',
    'const Holder = struct {',
    '    fn inner(a: u32) u32 { return if (a > 0) a else 0; }',
    '};',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'src/lib.zig'), 'pub fn run() void {}\n');
  fs.writeFileSync(path.join(root, 'src/main_test.zig'), 'test "main" {}\n');
  fs.writeFileSync(path.join(root, 'src/broken.zig'), 'pub fn oops( {\n');
  return root;
}

test('Zig adapter records imports, container functions and parser diagnostics from captured source', (t) => {
  if (!zigAvailable) return t.skip('Zig compiler is not installed; set ARCHIFY_ZIG to enable this test');
  const root = fixture(t);
  const config = mergeConfig(loadConfig(), {});
  assert.equal(selectAdapter(root, config).id, 'zig');

  const facts = extractFacts(root, { language: 'zig', config }).facts;
  assert.deepEqual(schemaErrors('raw-facts', facts), []);
  assert.equal(facts.repository.language, 'zig');
  assert.match(facts.repository.adapter, /^zig-parser@0\.\d+/);
  assert.deepEqual(facts.packageMarkers, ['build.zig.zon']);

  const roles = Object.fromEntries(facts.files.map((file) => [file.path, file.role]));
  assert.equal(roles['src/main.zig'], 'source');
  assert.equal(roles['src/main_test.zig'], 'test');
  assert.equal(roles['src/broken.zig'], 'source');

  const edges = facts.imports.filter((edge) => edge.from === 'src/main.zig');
  const libEdge = edges.find((edge) => edge.specifier === 'lib.zig');
  assert.equal(libEdge?.resolved, true);
  assert.equal(libEdge?.to, 'src/lib.zig');
  assert.equal(libEdge?.line, 2);
  assert.equal(edges.find((edge) => edge.specifier === 'std')?.resolved, false);
  assert.equal(edges.find((edge) => edge.specifier === 'missing.zig')?.resolved, false);
  assert.ok(facts.unresolved.external >= 1);
  assert.ok(facts.unresolved.unknown >= 1);

  const main = facts.functions.find((fn) => fn.file === 'src/main.zig' && fn.qualname === 'main');
  assert.equal(main?.complexity, 2);
  assert.equal(main?.nesting, 1);
  const inner = facts.functions.find((fn) => fn.qualname === 'Holder.inner');
  assert.equal(inner?.complexity, 2);
  assert.equal(inner?.nesting, 0);
  assert.ok(facts.symbols.some((symbol) => symbol.file === 'src/main.zig' && symbol.name === 'Holder' && symbol.kind === 'variable'));

  assert.equal(facts.parse_errors?.length, 1);
  assert.equal(facts.parse_errors[0].path, 'src/broken.zig');
  assert.equal(facts.imports.filter((edge) => edge.from === 'src/broken.zig').length, 0);
  assert.equal(facts.calls.length, 0);
  assert.equal(facts.callModel, undefined);
});
