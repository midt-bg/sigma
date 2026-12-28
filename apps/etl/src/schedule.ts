// Apart from index.ts on purpose: workerd reads every named export of the entry module as a handler, and a
// string or a number there stops `wrangler dev` before the worker starts.

// A refresh takes 1–3 minutes on the same tick. Both writing at once is what overloads D1 (7429).
export const REGISTRY_START_DELAY_MS = 5 * 60_000;

/** The daily declarations tick. Sundays always run. Other days can make up a failed or stale run
 * or process a newly read requested deed. The non-production render can shift the minute
 * (SIGMA_ETL_CRON_MINUTE), so `scheduled` compares the rest of the expression. */
export const DECLARATIONS_CRON = '0 3 * * *';
