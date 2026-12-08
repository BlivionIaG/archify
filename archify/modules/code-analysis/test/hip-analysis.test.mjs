import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { extractFacts, loadConfig, mergeConfig } from '../lib/analysis.mjs';
import { selectAdapter } from '../extract/index.mjs';

const python = process.env.ARCHIFY_CPP_PYTHON || 'python3';

function available(t) {
  const probe = spawnSync(python, ['-c', 'import os; from clang import cindex; cindex.Config.set_library_file(os.environ["ARCHIFY_LIBCLANG"]) if os.environ.get("ARCHIFY_LIBCLANG") else None; cindex.Index.create()'], { encoding: 'utf8', timeout: 5000 });
  if (probe.status !== 0) {
    assert.notEqual(process.env.ARCHIFY_CPP_REQUIRED, '1', `Required C/C++ parser is unavailable: ${probe.error?.message || probe.stderr}`);
    t.skip('Python clang bindings and libclang are not installed for this platform lane');
    return false;
  }
  return true;
}

// The fixture declares HIP keywords locally so it parses with any libclang:
// a ROCm installation would supply them through the database's include flags.
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archify hip analysis '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'kernels'), { recursive: true });
  fs.writeFileSync(path.join(root, 'kernels/add.hip'), [
    '#define __global__',
    '#define __device__',
    'extern "C" __global__ void hix2_add(const float* a, const float* b, float* out) {',
    '    const int i = 3;',
    '    if (i < 64) { out[i] = a[i] + b[i]; }',
    '}',
    '__device__ inline float scale(float x) { return x * 2.0f; }',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'compile_commands.json'), JSON.stringify([{
    directory: root,
    file: 'kernels/add.hip',
    arguments: ['clang-must-not-run', '-x', 'hip', '-nogpuinc', '-nogpulib', '-std=c++17', '-I.', '-c', 'kernels/add.hip'],
  }]));
  return root;
}

test('HIP translation units are selected and parsed through the C/C++ adapter', (t) => {
  if (!available(t)) return;
  const root = fixture(t);
  const config = mergeConfig(loadConfig(), { cpp: { compileCommands: 'compile_commands.json' } });
  assert.equal(selectAdapter(root, config).id, 'cpp');

  const facts = extractFacts(root, { language: 'cpp', config }).facts;
  assert.equal(facts.repository.language, 'cpp');
  assert.deepEqual(facts.files.map((file) => file.path), ['kernels/add.hip']);
  assert.equal(facts.parse_errors, undefined, JSON.stringify(facts.parse_errors));
  const names = facts.functions.map((fn) => fn.name).sort();
  assert.deepEqual(names, ['hix2_add', 'scale']);
  assert.equal(facts.functions.find((fn) => fn.name === 'hix2_add').complexity, 2);
  assert.equal(facts.languageScope.build.units.length, 1);
  assert.equal(facts.languageScope.build.units[0].file, 'kernels/add.hip');
});
