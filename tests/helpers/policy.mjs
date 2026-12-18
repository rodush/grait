export const createLoopHistoryEntry = (number, extra = {}) => ({
  fixAttempts: number,
  head: `head${number}`,
  patch: `patch${number}`,
  blockers: [`finding${number}`],
  verdict: "REQUEST_CHANGES",
  rethink: false,
  conflicts: false,
  ...extra,
});
