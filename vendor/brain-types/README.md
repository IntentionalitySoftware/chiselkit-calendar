# Brain type surface (vendored, types only)

Byte-exact copies of `src/types.ts` and `src/ports.ts` from
[IntentionalitySoftware/chiselkit-brain](https://github.com/IntentionalitySoftware/chiselkit-brain) at
`34a48eb6b90f213652fee09a2d1a156a5964a22b` (MIT). They exist only so that CI can type-check the calendar
kit against Brain's structural `Kit` without cloning the private Brain repository. `src/` never imports them.

- `SHA256SUMS` pins both files. `npm test` checks the copies against it.
- `npm run brain:pin` diffs them against the local `file:` pin (`../.pins/chiselkit-brain-34a48eb`) and checks
  that pin's commit.

`brain.d.ts` is not a copy: it re-exports these two files and declares the two runtime values the binding
uses (`jsonBackend`, `canonical`). `tsconfig.json` maps `@chiselkit/brain` to it, so CI type-checks
`src/brain.ts` without Brain. `npm run brain:pin` checks both signatures against the pin, and
`npm run verify:brain` type-checks against the real package (`tsconfig.brain.json`).

`src/types.ts` and `src/ports.ts` are unchanged between cba904e and 34a48eb (same SHA-256s); the repin
changed only `src/common.ts` (CHIS-170, URL/path content allowed in domain state).
