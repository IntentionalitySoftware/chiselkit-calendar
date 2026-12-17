// Brain LIMITS at the pin (src/common.ts), restated in contract/source.ts for CI, which cannot read the
// private Brain repo. npm run brain:pin checks every value against the local pin.
export { BRAIN_LIMITS as LIMITS } from "../contract/source.ts";
