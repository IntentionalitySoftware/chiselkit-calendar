# Brain type surface (vendored, types only)

Byte-exact copies of `src/types.ts` and `src/ports.ts` from
[IntentionalitySoftware/chiselkit-brain](https://github.com/IntentionalitySoftware/chiselkit-brain) at
`cba904eebae2fdc41a5ef108d3f50fda5c106e6b` (MIT). They exist only so that CI can type-check the calendar
kit against Brain's structural `Kit` without cloning the private Brain repository. `src/` never imports them.

- `SHA256SUMS` pins both files. `npm test` checks the copies against it.
- `npm run brain:pin` diffs them against the local `file:` pin (`../.pins/chiselkit-brain-cba904e`) and checks
  that pin's commit.

Running Brain itself in CI arrives with the M4 binding.
