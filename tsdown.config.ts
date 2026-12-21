import { defineConfig } from 'tsdown'

/**
 * One bundle. The package used to ship a second `./invariant` companion bundle, but
 * that companion existed only for `@deepseek-ai/dsh-invariants`, which the 0.3 line no
 * longer publishes (v1.8.6). Note the input is `lib/types/*.js` — the output of `tsc` —
 * so dropping the entry alone is not enough: a stale `lib/types/invariant.js` left over
 * from an earlier build will happily be re-bundled. That is exactly how v1.8.6 shipped a
 * resurrected `lib/invariant.js`; the file has to be deleted too.
 */
export default defineConfig([
  {
    entry: ['lib/types/index.js'],
    outDir: 'lib',
    format: ['esm'],
    platform: 'node',
    target: 'es2024',
    fixedExtension: false,
    dts: false,
    clean: false,
  },
])
