# Brain type surface (vendored, types only)

Byte-exact copies of `src/types.ts` and `src/ports.ts` from
[IntentionalitySoftware/chiselkit-brain](https://github.com/IntentionalitySoftware/chiselkit-brain) at
`baf87dc7f03f4ad0384c5f0c0fc371d75cf208ae` (MIT). They exist only so that CI can type-check the calendar
kit against Brain's structural `Kit` without cloning the private Brain repository. `src/` never imports them.

- `SHA256SUMS` pins both files. `npm test` checks the copies against it.
- `npm run brain:pin` diffs them against the local `file:` pin (`../.pins/chiselkit-brain-baf87dc`) and checks
  that pin's commit.

`brain.d.ts` is not a copy: it re-exports these two files and declares the two runtime values the binding
uses (`jsonBackend`, `canonical`). `tsconfig.json` maps `@chiselkit/brain` to it, so CI type-checks
`src/brain.ts` without Brain. `npm run brain:pin` checks both signatures against the pin, and
`npm run verify:brain` type-checks against the real package (`tsconfig.brain.json`).

`src/types.ts` and `src/ports.ts` are unchanged between cba904e, 34a48eb and baf87dc (same SHA-256s). The
34a48eb repin changed only `src/common.ts` (CHIS-170, URL/path content allowed in domain state); the baf87dc
repin changed only `src/cloudflare.ts` (`#private` storage and the tombstone-registry role gate).
