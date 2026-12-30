// How the assistant reads a limit from the environment. A damaged value gives undefined, which stops the
// route: a typo must not turn a limit into its default.

export const positiveInteger = (raw: string | undefined): number | undefined =>
  /^[1-9]\d{0,8}$/.test(raw ?? '') ? Number(raw) : undefined;

/** The limit, `absent` only when it is not set at all, or undefined when it is damaged. */
export const limitSetting = (raw: string | undefined, absent: number): number | undefined =>
  raw === undefined ? absent : positiveInteger(raw);

const DEFAULT_MAX_STEPS = 6;
// Hard ceiling on the tool-loop length regardless of env, bounding worst-case BgGPT calls per turn.
// `MAX_STEPS` is operator-supplied config — a huge value could otherwise uncap the loop. (review #80)
const MAX_STEPS_CAP = 20;

/**
 * Resolve the tool-loop step budget from the (untrusted) env string: the default when it is not set, at most
 * MAX_STEPS_CAP, and undefined when it is damaged — then no turn may start.
 */
export function resolveMaxSteps(raw: string | undefined): number | undefined {
  const steps = limitSetting(raw, DEFAULT_MAX_STEPS);
  return steps && Math.min(steps, MAX_STEPS_CAP);
}

// Per-turn D1 rows-read budget — Denial-of-Wallet guard (issue #122). D1 bills on rows READ, not
// returned, and `LIMIT` bounds only what is RETURNED — so a full scan of a large table costs the same
// at any LIMIT. The table allowlist already keeps the unindexed `raw_*` mirrors out of reach; this
// caps the cumulative scan cost of the allowlisted tables across a turn's `maxSteps` queries. Tunable
// via the `D1_ROWS_READ_BUDGET` var; the absolute ceiling guards against a mis-set (untrusted) config.
export const DEFAULT_ROWS_READ_BUDGET = 5_000_000;
const MAX_ROWS_READ_BUDGET = 50_000_000;

/**
 * Resolve the per-turn rows-read budget from the (untrusted) env string: the default when it is not set, at
 * most MAX_ROWS_READ_BUDGET, and undefined when it is damaged — then no turn may start.
 */
export function resolveRowsReadBudget(raw: string | undefined): number | undefined {
  const rows = limitSetting(raw, DEFAULT_ROWS_READ_BUDGET);
  return rows && Math.min(rows, MAX_ROWS_READ_BUDGET);
}
