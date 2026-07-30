// Per-season use limits, keyed by the chip name string the FPL API itself
// uses in entry/{id}/history/'s chips[].name — the same field sync reads,
// so manually-recorded chips (POST /chip) and synced chips share one limit
// check, and summarize.ts can compute "chips remaining" from the same table.
export const CHIP_LIMITS: Record<string, number> = {
  wildcard: 2,
  freehit: 1,
  bboost: 1,
  "3xc": 1,
};
