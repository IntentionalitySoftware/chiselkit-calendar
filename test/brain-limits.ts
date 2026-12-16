// Brain LIMITS at cba904e (src/common.ts), restated for CI, which cannot read the private Brain repo.
// npm run brain:pin checks these values against the local pin.
export const LIMITS = {
  maxRequestBytes: 1_048_576,
  maxDeltaBytes: 4_194_304,
  maxResultBytes: 10_485_760,
} as const;
