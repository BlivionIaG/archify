# Zig source analysis

Use `--language zig` for a Zig source tree. The adapter parses captured source
with the Zig compiler's own `std.zig.Ast`, so a Zig compiler must be installed.

## Prerequisites and command

```sh
node archify/bin/archify.mjs code-analysis check /path/to/project --language zig --out out/zig --json
```

The adapter writes the captured sources to a temporary snapshot directory and
compiles `extract/zig/extract.zig` with `zig run`. It never runs `zig build`, the
project's tests, generators or build scripts, and the analyzed checkout is not
opened by the helper.

- `zig` must be on `PATH`, or set `ARCHIFY_ZIG` to the compiler executable.
- The tested release is Zig 0.17.1. The helper needs a std library that ships
  `std.zig.Ast` and `std.process.Init`; older or newer releases may require a
  small helper update.

The first run compiles the helper into the Zig cache (a few seconds); later runs
reuse it.

## Facts and limits

Captured evidence:

- Every analyzed file with LOC and its role (test files such as `*_test.zig`
  are excluded by the default role policy).
- `@import("…")` specifiers with their source line. A specifier that names a
  captured file (`util.zig`, `../abi/x.zig`) resolves to that file. Package
  module names from `build.zig.zon` and the build graph (`std`, `builtin`,
  declared dependencies) stay unresolved because the adapter does not load the
  build graph; they are counted as external dependencies.
- Function declarations at the root and inside named container types, with
  line ranges, cyclomatic complexity and nesting.
- Module-scope `fn`/`const`/`var` declarations as symbols.
- Parser diagnostics; a file with parse errors keeps its file record and
  contributes no imports.

Measurements are source-level approximations:

- Complexity counts control-flow keywords (`if`, `while`, `for`, `catch`,
  `orelse`), boolean short-circuit operators (`and`, `or`) and every switch
  prong (`=>`), plus one for the function itself.
- Nesting is the deepest brace depth inside the function body; struct and array
  literal braces contribute, so it is not a semantic block tree.
- Function bodies are inventoried lexically. Calls, type information, concrete
  instantiations (comptime), generic dispatch and runtime reachability are not
  analyzed; `calls` stays empty and no call model is declared.
- `build.zig.zon` is captured as a package marker but not parsed; dependency
  versions and module-input declarations are not part of the facts.
- `--base`/`--head` change questions and duplicate detection do not support
  Zig yet.

These limits describe static source structure. They do not prove compilation,
runtime behavior or a functional defect.
