// Zig source analysis. The Zig parser ships with the Zig compiler, so this
// adapter snapshots the captured bytes and runs a helper compiled from
// ./extract.zig with `zig run`. The analyzed checkout is never opened by the
// helper and no project build script, test or generator runs.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describeRepository } from '../shared/git.mjs';
import { classifyRole, lineCount, listFiles, snapshotSources } from '../shared/files.mjs';
import { fail } from '../shared/diagnostics.mjs';

export const id = 'zig';
// `build.zig.zon` pins package identity and dependency names; it is captured
// as a package marker but is not itself analyzed as Zig source.
export const PACKAGE_MARKERS = ['build.zig.zon'];
export const REVISION = 1;
const DEFAULTS = JSON.parse(fs.readFileSync(new URL('../../config/defaults.json', import.meta.url), 'utf8'));
const ZIG_EXT = /\.zig$/;
const ZIG_INCLUDE = ['**/*.zig'];
const ZIG_TEST_ROLE = '**/*_test.zig';

// Zig keeps its own default include and test role so the shared defaults (and
// the configuration digest of every other language) stay unchanged, the same
// way the C/C++ adapter supplies its own include set.
export function zigConfig(config) {
  const untouched = (values, defaults) => Array.isArray(values) && Array.isArray(defaults)
    && values.length === defaults.length && defaults.every((glob, index) => glob === values[index]);
  const include = untouched(config.include, DEFAULTS.include) ? ZIG_INCLUDE : config.include;
  const roles = config.roles && untouched(config.roles.test, DEFAULTS.roles?.test)
    ? { ...config.roles, test: [...config.roles.test, ZIG_TEST_ROLE] }
    : config.roles;
  return { ...config, include, roles };
}
const helper = fileURLToPath(new URL('./extract.zig', import.meta.url));

// Implicit detection reads the tree only for a Zig project marker or when the
// configuration opts in with a .zig include pattern, so analyses of other
// languages keep a single source inventory walk.
const ZIG_MARKERS = ['build.zig', 'build.zig.zon'];
export const eligible = (root, config) => (config.include || []).some((glob) => ZIG_EXT.test(glob))
  || ZIG_MARKERS.some((name) => fs.existsSync(path.join(root, name)));
export const detect = (root, config) => eligible(root, config) && countSources(root, config) > 0;
// Whole-repository runs list every Zig tree, marker or not.
export const present = (root, config) => countSources(root, config) > 0;
export const countSources = (root, config, files = listFiles(root, zigConfig(config))) => files.filter((file) => ZIG_EXT.test(file)).length;

export function extract(root, config) {
  config = zigConfig(config);
  const absRoot = path.resolve(root);
  const { contents: snapshot, packageMarkers } = snapshotSources(
    absRoot, config, (file) => ZIG_EXT.test(file), PACKAGE_MARKERS,
  );
  if (!snapshot.size) fail('extract/zig-empty', 'No Zig source files were captured under the analyzed root.', {
    subject: { root: absRoot }, supportedFixes: ['point at a directory containing .zig files'],
  });

  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'archify-zig-'));
  try {
    const manifest = [];
    for (const [file, bytes] of snapshot) {
      const target = path.join(scratch, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, bytes);
      manifest.push(file);
    }
    fs.writeFileSync(path.join(scratch, '.archify-files.txt'), `${manifest.join('\n')}\n`);

    const command = process.env.ARCHIFY_ZIG || 'zig';
    const result = spawnSync(command, ['run', '-OReleaseFast', helper, '--', scratch], {
      encoding: 'utf8', timeout: 300000, maxBuffer: 256 * 1024 * 1024,
    });
    if (result.error || result.status !== 0) {
      fail(result.error?.code === 'ENOENT' ? 'extract/zig-unavailable' : 'extract/zig-failed',
        'The Zig parser helper could not run. A Zig compiler is required, and its std library must provide `std.zig.Ast`.', {
          subject: { command },
          evidence: { code: result.error?.code ?? null, exit: result.status, stderr: result.stderr?.trim().split('\n').slice(-8) ?? [] },
          supportedFixes: [
            'install a Zig release and put `zig` on PATH, or set ARCHIFY_ZIG to an installed Zig executable',
            'use a compiler whose std library ships std.zig.Ast (0.17.1 is the tested release)',
          ],
        });
    }
    let parsed;
    try { parsed = JSON.parse(result.stdout); } catch { fail('extract/zig-output-invalid', 'The Zig helper returned invalid JSON.', { supportedFixes: ['report this analyzer failure'] }); }
    if (!Array.isArray(parsed.files)) fail('extract/zig-output-invalid', 'The Zig helper returned no file facts.', { supportedFixes: ['report this analyzer failure'] });

    const fileSet = new Set(snapshot.keys());
    const files = [];
    const functions = [];
    const symbols = [];
    const imports = [];
    const parseErrors = [];
    const unresolved = { external: 0, outside: 0, unknown: 0, opaque: 0 };

    for (const record of parsed.files) {
      const captured = snapshot.get(record.path);
      if (!captured) continue;
      const sourceText = captured.toString('utf8');
      files.push({
        path: record.path,
        sourceText,
        loc: typeof record.loc === 'number' ? record.loc : lineCount(sourceText),
        role: classifyRole(record.path, config.roles),
      });
      for (const fn of record.functions ?? []) functions.push({ file: record.path, ...fn });
      for (const symbol of record.symbols ?? []) symbols.push({ file: record.path, ...symbol });
      for (const error of record.parse_errors ?? []) parseErrors.push({ path: record.path, message: String(error.message) });
      if ((record.parse_errors ?? []).length) continue;
      for (const edge of record.imports ?? []) {
        const specifier = String(edge.specifier);
        const resolution = resolveImport(specifier, record.path, fileSet);
        const out = { from: record.path, specifier, kind: 'static', line: Number(edge.line), resolved: false };
        if (resolution.to) { out.to = resolution.to; out.resolved = true; } else unresolved[resolution.reason] += 1;
        imports.push(out);
      }
    }

    imports.sort(compareImports);
    functions.sort(compareFunctions);
    symbols.sort(compareSymbols);
    const facts = {
      schema_version: 1,
      repository: {
        ...describeRepository(absRoot),
        language: id,
        adapter: `zig-parser@${parsed.version}`,
        adapterRevision: REVISION,
      },
      files,
      packageMarkers,
      imports,
      symbols,
      functions,
      calls: [],
      unresolved,
    };
    if (parseErrors.length) facts.parse_errors = parseErrors.sort((a, b) => compareText(a.path, b.path));
    return facts;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

// `@import("...")` resolves to a captured file only when the specifier is a
// relative path (or an in-tree root file). Package module names come from the
// build graph, which this adapter does not load, so they stay external unless
// a captured path of that name exists. No dependency is ever fetched.
function resolveImport(specifier, fromFile, fileSet) {
  // Zig resolves a specifier that names a file relative to the importing
  // file (`util.zig`, `../abi/x.zig`). Anything else is a package module name
  // from the build graph, which this adapter does not load.
  const looksLikePath = specifier.endsWith('.zig') || specifier.startsWith('.') || specifier.includes('/');
  if (looksLikePath) {
    const target = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), specifier));
    if (target.startsWith('../') || target === '..') return { reason: 'outside' };
    return fileSet.has(target) ? { to: target } : { reason: 'unknown' };
  }
  const candidates = [`${specifier}.zig`, `${specifier}/root.zig`, `${specifier}/main.zig`];
  for (const candidate of candidates) if (fileSet.has(candidate)) return { to: candidate };
  return { reason: 'external' };
}

const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const compareImports = (a, b) => compareText(a.from, b.from) || a.line - b.line || compareText(a.specifier, b.specifier);
const compareFunctions = (a, b) => compareText(a.file, b.file) || a.line - b.line || compareText(a.qualname, b.qualname);
const compareSymbols = (a, b) => compareText(a.file, b.file) || a.line - b.line || compareText(a.name, b.name);
