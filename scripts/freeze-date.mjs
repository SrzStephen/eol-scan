// Preloaded (node --import) by capture-golden.mjs so wall-clock reads see 2026-01-01T00:00:00Z.
// Keeps catalog age/staleness deterministic; an explicit `new Date(x)` is untouched.
const FIXED = Date.parse('2026-01-01T00:00:00.000Z');
const RealDate = Date;
class FrozenDate extends RealDate {
  constructor(...args) {
    if (args.length === 0) super(FIXED);
    else super(...args);
  }
  static now() { return FIXED; }
}
globalThis.Date = FrozenDate;
