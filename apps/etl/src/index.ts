export { DeclarationCorpus } from './declaration-corpus';
import type { DeclarationEnv, DeclarationContainer } from './declarations';
export { DeclarationContainer } from './declarations';
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import { NonRetryableError } from 'cloudflare:workflows';
import {
  acquireRefreshLease,
  addDays,
  createTransientStaging,
  dropTransientStaging,
  EOP_ACTIVE_TENDER_STATUS_CODES,
  loadFxRates,
  authorityCategoriesAreCurrent,
  pendingTouchedRows,
  pendingWindows,
  recordPendingWindow,
  recordRefreshVerdict,
  refreshDerivedContractCount,
  refreshSliceStatementGroups,
  registryClient,
  registryDay,
  RegistryError,
  releaseRefreshLease,
  renewRefreshLease,
  runRefreshSliceStatementGroup,
  settlePendingWindows,
  type RefreshVerdictRecord,
} from '@sigma/ingest';
import refreshSliceSql from '../../../scripts/refresh-slice.sql';
import workStagingSchemaSql from '../../../scripts/work-staging-schema.sql';
import {
  computeWorkerCatchupPlan,
  ingestBucketDay,
  windowDays,
  type CatchupPlan,
  type DayIngestResult,
} from './eop';
import { finalizeActiveTendersSyncToD1, syncActiveTendersForStatusToD1 } from './eop-catalog';
import { incompleteCheck, runServedIntegrityGate } from './integrity';
import { readScheduledPause } from './pause';
import { DECLARATIONS_CRON, REGISTRY_START_DELAY_MS } from './schedule';
import {
  acquireRegistryLease,
  completeEntryBaseline,
  nextQueued,
  prepareEntryBaseline,
  queueNewWinners,
  searchRequestedNames,
  releaseRegistryLease,
  renewRegistryLease,
  seedEntryPasses,
  nextEntryPass,
  recordEntryPage,
  deferEntryPass,
  deferPortal,
  deferDeed,
  deferXml,
  storeDeed,
  derivePublicOwnership,
  entryFeedHealth,
} from './registry';

export interface Env extends DeclarationEnv {
  DECLARATIONS?: DurableObjectNamespace<DeclarationContainer>;
  DECLARATIONS_ENABLED?: string;
  /** How long the six-hourly writers stand aside for a live declarations run: committed in wrangler.toml,
   * 8 hours when absent or malformed; raised there for a cold run, which builds the corpus from an empty
   * bucket. (The older DECLARATIONS_STAND_ASIDE_HOURS was a hand-set secret, and is no longer read.) */
  DECLARATIONS_STAND_ASIDE_MAX_HOURS?: string;
  /** The operator's trigger for one declarations run; the weekly cron starts the same run. */
  DECLARATIONS_RUN?: Workflow;
  REBUILD_RUN?: Workflow;
  DB: D1Database;
  REFRESH: Workflow;
  EOP_OPEN_DATA_BASE_URL?: string;
  /** Official public ЦАИС ЕОП JSON API base URL for active tenders refresh. Unset → skipped. */
  EOP_SERVICE_BASE_URL?: string;
  /** The register layer (ADR-0041): its Workflow, and the API it reads. Unset → the layer does not run. */
  REGISTRY?: Workflow;
  REGISTRY_API_BASE_URL?: string;
  REGISTRY_PORTAL_URL?: string;
}

interface RefreshParams {
  /** Operator override for tests/manual runs. Normal cron uses UTC today. */
  today?: string;
  /** Small overlap to re-read already loaded bucket days; default is 3. */
  lookbackDays?: number;
  /** Safety cap for Worker steady-state runs; large gaps belong to the CLI catch-up. */
  maxWindowDays?: number;
}

interface RefreshResult {
  from: string;
  to: string;
  maxLoadedDate: string | null;
  gapDays: number;
  capped: boolean;
  days: number;
  staged: number;
  derived: number;
  /** Touched-set rows an earlier aborted run left behind, recomputed by this run (0 when none). */
  pendingTouched: number;
  /** The oldest unsettled promise this run tried to replay (folded into `from`), or null. */
  replayFrom: string | null;
  /**
   * Promises still outstanding after this run — what the cap kept out of reach (0 when none). Null
   * when the check after the write did not pass: nothing was settled, so every promise is still owed.
   */
  uncoveredWindows: number | null;
  /** The check after the write: `ok` settles the window, anything else leaves it for the next run. */
  integrity?: 'ok' | 'violation' | 'unverified';
  /** Whether the run's verdict (`integrity`, or `skipped` for an empty run) reached refresh_verdict. */
  verdictRecorded?: boolean;
  /** Set when the run did nothing because another live instance holds the refresh lease. */
  skipped?: 'lease-held';
  /** The instance that held the lease when this run stepped aside. */
  leaseHolder?: string;
  /** Non-blocking active-tenders catalog refresh summary (present when EOP_SERVICE_BASE_URL is set). */
  activeTenders?: { ok: boolean; written: number; sourceTotal: number };
}

function stagedRows(results: DayIngestResult[]): number {
  return results.reduce(
    (n, r) =>
      n +
      r.baseContracts +
      r.baseTenders +
      r.baseAmendments +
      r.ocdsContracts +
      r.ocdsAmendments +
      r.parties +
      r.lots,
    0,
  );
}

// Every step that WRITES runs behind the fence: renew the lease, and if it is no longer ours,
// stop before touching anything. Workflows resume a run from cached step results after retries
// that can outlast the TTL, so "acquired" at step one proves nothing at step twenty — the data
// path may belong to a newer instance by then. Losing the lease is final for this run.
function fence(step: WorkflowStep, lostLease: (name: string) => Promise<string | null>) {
  return <T extends Rpc.Serializable<T>>(name: string, fn: () => Promise<T>): Promise<T> =>
    step.do(name, async () => {
      const lost = await lostLease(name);
      if (lost !== null) throw new NonRetryableError(lost);
      return fn();
    });
}

// The derive batches that come straight after a heavy one. D1 allows only so much work inside any ten
// seconds (scripts/integrity-checks.mjs), and from `flow-pairs` on the batches read the whole corpus one
// after another (the search indexes, the cube, the cohort window sort): back to back, the next batch
// lands in a window its predecessor has already spent, D1 refuses it as overloaded, and the step waits
// out its 10-second retry backoff — while the site's own reads are refused alongside it. A pause of half
// the window before each of them means that any ten seconds hold at most five of batch work, as long as
// a batch runs under five seconds (these take a few each); seven pauses add 35 s to a run, about what
// the retries they replace cost. It is a Workflow sleep, outside the batch's step: it costs no CPU, the
// instance hibernates through it, and a retry of the batch is not paced twice (its own backoff already
// drains the window). `globals` follows the light contract search index and goes unpaced. Worker only:
// the CLI (`import.mjs --derive=slice`) starts a wrangler process per batch, whose start-up and file
// import already put seconds between batches, and is an operator's catch-up.
const PACE_MS = 5_000;
const PACED_BATCHES = new Set([
  'flow-pairs',
  'entity-search-index',
  'official-search-index',
  'contract-search-index',
  'contract-rollup',
  'cohort-stats',
  'cleanup',
]);

// The verdict is stored so it can be read from outside the Workflow log (refresh_verdict), but storing
// it is not the run's work: a write that fails through the step's retries is logged at error level —
// loud, where an alert sees it — and the run goes on as it would have. Not fenced: the row describes
// this run alone, and a lease lost meanwhile is the next writing step's to report.
async function storeVerdict(
  step: WorkflowStep,
  write: (decidedAt: string) => Promise<void>,
  verdict: RefreshVerdictRecord['verdict'],
): Promise<boolean> {
  try {
    await step.do('record-verdict', async () => write(new Date().toISOString()));
    return true;
  } catch (err) {
    console.error(
      JSON.stringify({
        level: 'error',
        event: 'etl_refresh_verdict_unrecorded',
        verdict,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    return false;
  }
}

async function syncActiveTendersStep(
  step: WorkflowStep,
  db: D1Database,
  baseUrl: string | undefined,
  syncedAt: string,
): Promise<{ ok: boolean; written: number; sourceTotal: number } | undefined> {
  if (!baseUrl) return undefined;
  let written = 0;
  let sourceTotal = 0;
  try {
    for (const status of EOP_ACTIVE_TENDER_STATUS_CODES) {
      const res = await step.do(`sync-active-tenders:status:${status}`, () =>
        syncActiveTendersForStatusToD1(db, status, { baseUrl, syncedAt }),
      );
      written += res.written;
      sourceTotal += res.sourceTotal;
    }
    await step.do('sync-active-tenders:finalize', () =>
      finalizeActiveTendersSyncToD1(db, { syncedAt, sourceTotal }),
    );
    return { ok: true, written, sourceTotal };
  } catch (err) {
    console.warn(
      JSON.stringify({
        level: 'warn',
        event: 'etl_active_tenders_sync_failed',
        baseUrl,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    return { ok: false, written, sourceTotal };
  }
}

// The on-platform daily refresh reads storage.eop.bg buckets directly. It is intentionally a small
// steady-state job: if D1 is many days behind, the Workflow caps to a recent window and logs a
// warning; the large first-run/backfill catch-up is the CLI's job to avoid D1/CPU/subrequest limits.
// The shared base and OCDS mappers keep the Worker refresh aligned with the CLI path.
export class RefreshWorkflow extends WorkflowEntrypoint<Env, RefreshParams> {
  override async run(
    event: WorkflowEvent<RefreshParams>,
    step: WorkflowStep,
  ): Promise<RefreshResult> {
    const params = event.payload ?? {};
    const fetchedAt = new Date().toISOString();
    // Which run a stored verdict belongs to, without its instance id: the instance's own creation time,
    // which — unlike `fetchedAt` — stays the same when the runtime replays run() from cached steps.
    const runStartedAt = new Date(event.timestamp ?? fetchedAt).toISOString();

    // One writer at a time on the served D1. Every scratch table below is shared, and since the
    // touched sets outlive a run, an overlapping run's cleanup could drop the ids this run just
    // recorded. A held lease is a benign skip (the cron will come back), logged loudly; it expires so
    // a hung instance cannot fence the cron out, and it is released in the finally below.
    const leaseHolder = event.instanceId;
    // The commit the run started on is cached with the lease. A deploy between two steps may resume the run
    // on the new Worker, which would derive the rest of the window by other rules: the fence below stops the
    // run before its next write instead, and the window it recorded is replayed by the next run on one code.
    const lease = await step.do('acquire-refresh-lease', async () => ({
      ...(await acquireRefreshLease(this.env.DB, leaseHolder, new Date(fetchedAt))),
      code: this.env.SIGMA_SOURCE_COMMIT ?? '',
    }));
    if (!lease.acquired) {
      console.warn(
        JSON.stringify({
          level: 'warn',
          event: 'etl_refresh_lease_held',
          fetchedAt,
          holder: lease.holder,
          expiresAt: lease.expiresAt,
        }),
      );
      const today = params.today ?? fetchedAt.slice(0, 10);
      return {
        from: today,
        to: today,
        maxLoadedDate: null,
        gapDays: 0,
        capped: false,
        days: 0,
        staged: 0,
        derived: 0,
        pendingTouched: 0,
        replayFrom: null,

        uncoveredWindows: 0,
        skipped: 'lease-held',
        leaseHolder: lease.holder ?? undefined,
      };
    }
    const fenced = fence(step, async (name) => {
      const code = this.env.SIGMA_SOURCE_COMMIT ?? '';
      if (code !== lease.code)
        return `refresh code changed before ${name}: ${JSON.stringify(lease.code)} → ${JSON.stringify(code)}`;
      const held = await renewRefreshLease(this.env.DB, leaseHolder, new Date());
      return held.acquired
        ? null
        : `refresh lease lost before ${name}: now held by ${held.holder ?? 'nobody'}`;
    });
    const results: DayIngestResult[] = [];
    let staged = 0;
    let derived = 0;
    // The runtime logs an error ("...your Worker's code had hung...") on every *successful* instance
    // of this Workflow, at the instant run() returns - measured across runs of 5 and 30 steps, see
    // docs/etl.md. "No errors in the dashboard" is therefore not a health signal here, so a refresh
    // that actually finished has to say so itself. Logged from the finally, after the staging drop,
    // so it only ever claims success for a run that survived its own cleanup.
    let outcome: RefreshResult | null = null;
    // The run's own failure, kept so a failure inside `finally` cannot mask it: JavaScript lets a
    // throwing finally REPLACE the original error, and the run's error (a lost lease, a failed write)
    // must never be hidden behind a staging-drop hiccup. The gate's verdict is logged before that.
    let failed = false;
    // The FIRST failure inside finally, boxed rather than a null sentinel: a thrown `null` or
    // `undefined` is still a failure. Later cleanup failures are logged, never allowed to REPLACE
    // the run's error (or an earlier cleanup's).
    let cleanupFailure = null as { error: unknown } | null;
    const swallow = async (event: string, fn: () => Promise<unknown>): Promise<void> => {
      try {
        await fn();
      } catch (err) {
        console.error(
          JSON.stringify({
            level: 'error',
            event,
            error: err instanceof Error ? err.message : String(err),
            afterFailure: failed || cleanupFailure !== null,
          }),
        );
        cleanupFailure ??= { error: err };
      }
    };

    try {
      await fenced('drop-stale-transient-staging', async () => dropTransientStaging(this.env.DB));

      // Every window an earlier run started and never settled is replayed: the plan loads the hull
      // of those promises and its own window (before the cap), so every group re-derives them from
      // one consistent staging of the raw rows — the touched sets recover the rollups of an aborted
      // run, but only a replay makes its half-applied window consistent again (pendingWindows).
      const unsettled = await step.do('pending-window', async () => pendingWindows(this.env.DB));
      const plan = await step.do('plan-catchup', async () =>
        computeWorkerCatchupPlan(this.env.DB, {
          today: params.today,
          lookbackDays: params.lookbackDays,
          maxWindowDays: params.maxWindowDays,
          replay: unsettled.map((w) => ({ from: w.from, to: w.to })),
        }),
      );
      if (unsettled.length > 0) {
        console.warn(
          JSON.stringify({
            level: 'warn',
            event: 'etl_refresh_replay_window',
            unsettled,
            from: plan.from,
            to: plan.to,
            capped: plan.capped,
          }),
        );
      }
      // Recorded BEFORE anything is staged: the EXACT coverage this run applies (the capped range,
      // never the hull it was planned from), settled only after the served gate passed. Earlier
      // promises are left as they are — they shrink only by verified coverage, never by a merge.
      await fenced('record-window', async () =>
        recordPendingWindow(this.env.DB, leaseHolder, plan.from, plan.to, new Date()),
      );

      if ((plan as CatchupPlan).capped) {
        console.warn(
          JSON.stringify({
            level: 'warn',
            event: 'etl_window_capped',
            maxLoadedDate: plan.maxLoadedDate,
            originalFrom: plan.originalFrom,
            originalGapDays: plan.originalGapDays,
            from: plan.from,
            to: plan.to,
            gapDays: plan.gapDays,
          }),
        );
      }

      await fenced('create-transient-staging', async () =>
        createTransientStaging(this.env.DB, workStagingSchemaSql),
      );

      const [registers, resolution, ...groups] = refreshSliceStatementGroups(refreshSliceSql);
      if (registers?.name !== 'authority-registers' || resolution?.name !== 'resolve-annexes') {
        throw new Error(
          'refresh must check the registers, then resolve annexes, before loading FX',
        );
      }
      const runGroup = async (group: (typeof groups)[number]) => {
        if (PACED_BATCHES.has(group.name)) await step.sleep(`pace:${group.name}`, PACE_MS);
        await fenced(`derive-slice:${group.name}`, async () => {
          const startedAt = Date.now();
          await runRefreshSliceStatementGroup(this.env.DB, group);
          console.log(
            JSON.stringify({
              level: 'info',
              event: 'etl_derive_slice_batch',
              batch: group.name,
              statements: group.statements.length,
              elapsedMs: Date.now() - startedAt,
            }),
          );
        });
      };
      // Before anything else, an empty window included: with registers other than the ones this code expects
      // (ADR-0053) the run writes nothing served and settles no window. The categories below come from the copy
      // this batch makes, so a load that runs beside this one cannot stop it half-way or change what it writes.
      await runGroup(registers);

      // One step per bucket day, oldest first: a failure late in the window repeats that day, not
      // the window. Each day replaces only its own staged sources. The days share nothing but
      // `fetchedAt`, which lands only in the transient staging rows and in no served one, so a day
      // staged after the runtime restarted run() (with a newer `fetchedAt`) derives the same rows.
      for (const day of windowDays(plan)) {
        results.push(
          await fenced(`ingest-storage-eop-bucket:${day}`, async () =>
            ingestBucketDay(this.env.DB, day, {
              baseUrl: this.env.EOP_OPEN_DATA_BASE_URL,
              fetchedAt,
            }),
          ),
        );
      }
      staged = stagedRows(results);

      // Work an earlier run left behind: the touched sets survive an abort (refresh-slice.sql keeps
      // them until its `cleanup` batch, after the rollups), so a run that died between `contracts`
      // and the rollups has left ids whose rollups are still stale. An empty window used to
      // short-circuit right here and leave them stale until some later window happened to touch
      // the same entities; now an empty window only skips the derive when there is nothing pending.
      const pending = await step.do('pending-touched', async () => pendingTouchedRows(this.env.DB));
      // The short-circuit is for a run that has nothing to do AND owes nothing: a promise left by
      // an earlier run is never certified by "nothing staged today" — that run's work may be
      // half-applied or never verified (its derive can finish and its gate still fail), so the
      // derive and the gate run over whatever this window holds, and only they may clear the record.
      // Nor when the categories came from other registers: then the derive runs once and renews them. The
      // question checks the registers again, right before the run would finish without using them.
      if (
        staged === 0 &&
        pending.total === 0 &&
        unsettled.length === 0 &&
        (await step.do('authority-registers-recheck', async () =>
          authorityCategoriesAreCurrent(this.env.DB),
        ))
      ) {
        console.warn(JSON.stringify({ level: 'warn', event: 'etl_zero_ingest', fetchedAt, plan }));
        // Nothing staged, nothing pending, nothing inherited: this run's own window held no data,
        // and its own promise is settled by its own (empty) coverage.
        await fenced('settle-windows-empty', async () =>
          settlePendingWindows(this.env.DB, { from: plan.from, to: plan.to }, new Date()),
        );
        // Recorded as what it is — nothing to verify — so it can never stand in for a verdict.
        const verdictRecorded = await storeVerdict(
          step,
          (decidedAt) =>
            recordRefreshVerdict(this.env.DB, {
              runStartedAt,
              windowFrom: plan.from,
              windowTo: plan.to,
              verdict: 'skipped',
              checks: [],
              decidedAt,
            }),
          'skipped',
        );
        const activeTenders = await syncActiveTendersStep(
          step,
          this.env.DB,
          this.env.EOP_SERVICE_BASE_URL,
          fetchedAt,
        );
        outcome = {
          ...plan,
          days: results.length,
          staged: 0,
          derived: 0,
          pendingTouched: 0,
          uncoveredWindows: 0,
          verdictRecorded,
          ...(activeTenders ? { activeTenders } : {}),
        };
        return outcome;
      }
      if (staged === 0) {
        console.warn(
          JSON.stringify({
            level: 'warn',
            event: 'etl_zero_ingest_pending_touched',
            fetchedAt,
            plan,
            pending,
          }),
        );
      }

      await runGroup(resolution);

      // Query the resolved keys and affected history before moving the data generation or
      // writing served rows. A transient FX failure leaves the current slice intact.
      await fenced('load-fx', async () => {
        const fx = await loadFxRates(this.env.DB, { fetchedAt });
        console.log(
          JSON.stringify({
            level: 'info',
            event: 'etl_fx_load',
            inserted: fx.inserted,
            fetched: fx.fetched,
            skipped: fx.skipped,
          }),
        );
        if (fx.warnings.length > 0 || fx.uncovered.length > 0) {
          console.warn(
            JSON.stringify({
              level: 'warn',
              event: 'etl_fx_uncovered',
              uncovered: fx.uncovered,
              warnings: fx.warnings,
            }),
          );
        }
        return { inserted: fx.inserted, uncovered: fx.uncovered.length };
      });

      for (const group of groups) await runGroup(group);
      derived = await fenced('derive-slice:count', async () =>
        refreshDerivedContractCount(this.env.DB),
      );

      // Reconciliation gate (#97) on the served D1 the refresh just wrote — the CLI paths gate every
      // derive, but this steady-state path did not. POST-COMMIT alarm: the slice is already applied
      // and served, so nothing here can un-serve it and the run goes on either way. A violation is
      // logged at error level; a D1 that stays overloaded through the step's retries leaves the
      // numbers unverified. Either way the window stays recorded, so the next run replays it and
      // checks again. A lost lease or changed code is not a D1 hiccup: it ends the run as at every
      // other step.
      let integrity: NonNullable<RefreshResult['integrity']> = 'unverified';
      // Check names only: the ones that broke, or the one that could not complete.
      let checks: string[] = [];
      try {
        const gate = await fenced('integrity-gate', () =>
          runServedIntegrityGate(this.env.DB, {
            info: (e) => console.log(JSON.stringify({ level: 'info', ...e })),
            warn: (e) => console.warn(JSON.stringify({ level: 'warn', ...e })),
            error: (e) => console.error(JSON.stringify({ level: 'error', ...e })),
          }),
        );
        integrity = gate.ok ? 'ok' : 'violation';
        checks = gate.violations;
      } catch (err) {
        if (
          /(lease lost|code changed) before /.test(String(err instanceof Error ? err.message : err))
        )
          throw err;
        const check = incompleteCheck(err);
        checks = check ? [check] : [];
        console.error(
          JSON.stringify({
            level: 'error',
            event: 'etl_integrity_unverified',
            check,
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      }
      const verdictRecorded = await storeVerdict(
        step,
        (decidedAt) =>
          recordRefreshVerdict(this.env.DB, {
            runStartedAt,
            windowFrom: plan.from,
            windowTo: plan.to,
            verdict: integrity,
            checks,
            decidedAt,
          }),
        integrity,
      );

      // The verified coverage is subtracted from every promise: fulfilled ones go, straddling ones
      // shrink to what is still outstanding, out-of-reach ones stay — and are named, run after run,
      // until an operator covers them (docs/etl.md, „needs-catchup").
      // An EARLIER run's promise is settled only by a run that actually saw a bucket in its window:
      // storage.eop.bg answers 403/404 for a day with no bucket (a missing day is 403 AccessDenied,
      // verified), so "nothing staged" cannot tell a quiet window from a source that answered
      // nothing at all — and only the latter must keep the promise. A run that found at least one
      // bucket has proven the source answers; its absent days are genuinely empty. This run's own
      // promise is its own window and settles regardless (an empty own window is simply done).
      const sawData = results.some((r) => r.found);
      const heldBack = sawData ? [] : unsettled;
      if (heldBack.length > 0) {
        console.warn(
          JSON.stringify({
            level: 'warn',
            event: 'etl_refresh_replay_unverified',
            unsettled: heldBack,
            reason:
              'no bucket found in this window — the source answered nothing, so earlier promises stay',
          }),
        );
      }
      const windows =
        integrity === 'ok'
          ? await fenced('settle-windows', async () =>
              settlePendingWindows(
                this.env.DB,
                { from: plan.from, to: plan.to },
                new Date(),
                sawData ? () => true : (w) => w.holder === leaseHolder,
              ),
            )
          : { remaining: [] };
      if (windows.remaining.length > 0) {
        console.warn(
          JSON.stringify({
            level: 'warn',
            event: 'etl_refresh_window_uncovered',
            uncovered: windows.remaining,
            covered: { from: plan.from, to: plan.to },
          }),
        );
      }
      const activeTenders = await syncActiveTendersStep(
        step,
        this.env.DB,
        this.env.EOP_SERVICE_BASE_URL,
        fetchedAt,
      );
      outcome = {
        ...plan,
        days: results.length,
        staged,
        derived,
        pendingTouched: pending.total,
        uncoveredWindows: integrity === 'ok' ? windows.remaining.length : null,
        integrity,
        verdictRecorded,
        ...(activeTenders ? { activeTenders } : {}),
      };
      return outcome;
    } catch (err) {
      failed = true;
      throw err;
    } finally {
      // The staging tables are ours to drop only while the lease is ours: if a newer instance took
      // it over, they are ITS tables now. A lost lease here is logged, not thrown — the run has
      // already failed or finished, and the release below must still happen.
      await swallow('etl_refresh_staging_drop_failed', () =>
        step.do('drop-transient-staging', async () => {
          const held = await renewRefreshLease(this.env.DB, leaseHolder, new Date());
          if (!held.acquired) {
            console.warn(
              JSON.stringify({
                level: 'warn',
                event: 'etl_refresh_staging_left_to_new_holder',
                holder: held.holder,
              }),
            );
            return;
          }
          await dropTransientStaging(this.env.DB);
        }),
      );
      // The lease is released whatever happened above: the TTL bounds a lease that could not be
      // released.
      await swallow('etl_refresh_lease_release_failed', () =>
        step.do('release-refresh-lease', async () => releaseRefreshLease(this.env.DB, leaseHolder)),
      );
      // The run's own error (already propagating) always wins; on an otherwise successful run the
      // FIRST failure inside finally is the run's result.
      if (!failed && cleanupFailure) throw cleanupFailure.error;
      if (outcome) {
        console.log(JSON.stringify({ level: 'info', event: 'etl_refresh_complete', ...outcome }));
      }
    }
  }
}

interface RegistryParams {
  /** Operator override for tests/manual runs. Normal cron uses UTC today. */
  today?: string;
  /** Partidas read per run; the default fills a winners' scope of ~13k in under two days. */
  maxDeeds?: number;
  /** Declaration names to search before queueing deeds. */
  maxSearches?: number;
  maxPages?: number;
  portalPaceMs?: number;
  /** Pause between two reads, under the API's per-client limit; 0 in tests. */
  paceMs?: number;
  /** Wait before starting. The cron sets it, so the register does not write during the refresh. */
  startDelayMs?: number;
}

interface RegistryResult {
  skipped?: 'not-configured' | 'lease-held';
  changeDays: number;
  changed: number;
  queuedNew: number;
  /** Partidas actually read. A batch can end early on a rate limit, so this is NOT the number tried. */
  read: number;
  /** Partidas taken off the queue — what the budget and the drained-queue test are counted in. */
  attempted: number;
  absent: number;
  roles: number;
  publicOwned?: number;
  /** Set when the portal feed has stopped moving (see `registry_feed_stale`). */
  feedStale?: boolean;
}

// Partidas per step: small, so a retried step re-reads little (storing is idempotent, the queue is the cursor).
const REGISTRY_BATCH = 25;
// Four runs a day at this bound fill the winners' scope in about two days, then only follow the changes.
const REGISTRY_MAX_DEEDS = 2_500;
const REGISTRY_NAME_BATCH = 10;
const REGISTRY_MAX_SEARCHES = 100;
// A bounded amount of persistent portal pagination per run; unfinished passes resume next time.
const REGISTRY_MAX_PAGES = 600;
// The published XML API has no configured quota; actual Retry-After responses still apply.
const REGISTRY_PACE_MS = 0;
// The portal feed is stuck when passes are due and none has completed for two days — a weekend, in which
// the four daily runs had every chance — and a day is abandoned once it stays open three weeks, a week past
// its second, fourteen-day pass.
const REGISTRY_FEED_STUCK_MS = 48 * 3600000;
const REGISTRY_FEED_ABANDONED_DAYS = 21;

/** A refusal about the one day asked for — an answer that cannot be read, or the portal saying it has no
 *  list for that day — and not about the service: those carry no HTTP status and are not a failed request. */
function dayOnlyRefusal(error: unknown): boolean {
  return (
    error instanceof RegistryError &&
    error.status === undefined &&
    !error.message.startsWith('registry request failed')
  );
}

// Published XML partidas and portal entry-day passes have their own lease beside procurement.
// Pending entry signals survive until confirmed by exact timestamps in the XML history.
export class RegistryWorkflow extends WorkflowEntrypoint<Env, RegistryParams> {
  override async run(
    event: WorkflowEvent<RegistryParams>,
    step: WorkflowStep,
  ): Promise<RegistryResult> {
    const result: RegistryResult = {
      changeDays: 0,
      changed: 0,
      queuedNew: 0,
      read: 0,
      attempted: 0,
      absent: 0,
      roles: 0,
    };
    const baseUrl = this.env.REGISTRY_API_BASE_URL;
    if (!baseUrl) {
      console.warn(JSON.stringify({ level: 'warn', event: 'registry_not_configured' }));
      return { ...result, skipped: 'not-configured' };
    }
    const params = event.payload ?? {};
    const holder = event.instanceId;
    if (params.startDelayMs) await step.sleep('start-delay', params.startDelayMs);
    const startedAt = new Date().toISOString();
    const acquired = await step.do('acquire-registry-lease', async () =>
      acquireRegistryLease(this.env.DB, holder, new Date(startedAt)),
    );
    if (!acquired) {
      console.warn(JSON.stringify({ level: 'warn', event: 'registry_lease_held', startedAt }));
      return { ...result, skipped: 'lease-held' };
    }
    // Renewed before every step that writes; losing it is final, as in the refresh.
    const fenced = fence(step, async (name) =>
      (await renewRegistryLease(this.env.DB, holder)) ? null : `registry lease lost before ${name}`,
    );
    const client = registryClient({ baseUrl, portalUrl: this.env.REGISTRY_PORTAL_URL });
    const pace = params.paceMs ?? REGISTRY_PACE_MS;
    const maxDeeds = params.maxDeeds ?? REGISTRY_MAX_DEEDS;
    try {
      const today = params.today ?? registryDay(new Date(startedAt));
      const baseline = await fenced('prepare-entry-baseline', () =>
        prepareEntryBaseline(this.env.DB, today, holder, startedAt),
      );
      if (baseline === 'missing-marker')
        throw new NonRetryableError(
          'registry data exists without a verified full-import marker; rebuild or restore its receipt',
        );
      if (baseline === 'ready')
        await fenced('seed-entry-passes', () => seedEntryPasses(this.env.DB, today, startedAt));
      for (
        let page = 0;
        baseline === 'ready' && page < (params.maxPages ?? REGISTRY_MAX_PAGES);
        page++
      ) {
        const pass = await step.do(`entry-pass:${page}`, () =>
          nextEntryPass(this.env.DB, today, new Date().toISOString()),
        );
        if (!pass) break;
        // The service refused — its Retry-After, a 5xx, the network: every pass waits for it.
        const deferPass = async (name: string, retryMs: number, error: string | null) => {
          await fenced(name, () =>
            deferPortal(this.env.DB, new Date(Date.now() + retryMs).toISOString()),
          );
          console.warn(
            JSON.stringify({
              event: 'registry_portal_deferred',
              day: pass.day,
              page: pass.next_page,
              error,
            }),
          );
        };
        // The answer for this one day cannot be used: that day waits until tomorrow and the run goes on
        // with the next one. Deferring the whole portal for it put the same day first again six hours
        // later — one Sunday held every later day back for ten days (20.09.2026).
        const deferDay = async (name: string, error: string) => {
          await fenced(name, () => deferEntryPass(this.env.DB, pass, addDays(today, 1)));
          console.warn(
            JSON.stringify({
              event: 'registry_pass_deferred',
              day: pass.day,
              delay: pass.delay,
              page: pass.next_page,
              error,
            }),
          );
        };
        try {
          if (page > 0 && (params.portalPaceMs ?? 30_000) > 0)
            await step.sleep(`portal-pace:${page}`, params.portalPaceMs ?? 30_000);
          // Catch inside the durable step: Workflow retries must not bypass Retry-After,
          // and custom Error properties do not survive durable serialization.
          const read = await step.do(`portal-read:${page}`, async () => {
            try {
              return {
                response: await client.changes(pass.day, pass.next_page),
                error: null,
                retryMs: 0,
                dayOnly: false,
              };
            } catch (error) {
              return {
                response: null,
                error: String(error),
                retryMs:
                  error instanceof RegistryError ? (error.retryMs ?? 6 * 3600000) : 6 * 3600000,
                dayOnly: dayOnlyRefusal(error),
              };
            }
          });
          if (!read.response) {
            if (read.dayOnly) {
              await deferDay(`portal-day-defer:${page}`, String(read.error));
              continue;
            }
            await deferPass(`portal-retry-after:${page}`, read.retryMs, read.error);
            break;
          }
          const response = read.response;
          let recorded: number;
          try {
            recorded = await fenced(`portal-save:${page}`, () =>
              recordEntryPage(this.env.DB, pass, response, new Date().toISOString()),
            );
          } catch (error) {
            if (error instanceof NonRetryableError) throw error;
            // The day's own pass refuses the page: served twice, or short of the first page's count.
            await deferDay(`portal-day-defer:${page}`, String(error));
            continue;
          }
          result.changed += recorded;
          if (!response.hasMore) result.changeDays++;
        } catch (error) {
          // What is left to land here is the run's own D1 work failing; give the portal six hours.
          if (error instanceof NonRetryableError) throw error;
          await deferPass(`portal-defer:${page}`, 6 * 3600000, String(error));
          break;
        }
      }
      // A feed that stops moving says so at error level, where an alert can see it: the run itself still
      // completes, and a quiet „Completed" every six hours is what hid ten stuck days.
      if (baseline === 'ready') {
        const health = await step.do('entry-feed-health', () =>
          entryFeedHealth(this.env.DB, today),
        );
        const lastProgress =
          health.lastProgressAt === null ? Number.NaN : Date.parse(health.lastProgressAt);
        const stuck = health.due > 0 && !(Date.now() - lastProgress < REGISTRY_FEED_STUCK_MS);
        const abandoned =
          health.oldestOpenDay !== null &&
          health.oldestOpenDay < addDays(today, -REGISTRY_FEED_ABANDONED_DAYS);
        if (stuck || abandoned) {
          result.feedStale = true;
          console.error(
            JSON.stringify({
              level: 'error',
              event: 'registry_feed_stale',
              stuck,
              abandoned,
              ...health,
            }),
          );
        }
      }
      const maxSearches = params.maxSearches ?? REGISTRY_MAX_SEARCHES;
      let afterName: string | undefined;
      for (let searched = 0; searched < maxSearches;) {
        const limit = Math.min(REGISTRY_NAME_BATCH, maxSearches - searched);
        const batch = await fenced(`company-name-search:${searched}`, () =>
          searchRequestedNames(this.env.DB, client, {
            now: startedAt,
            maxSearches: limit,
            afterName,
            beforeStore: async () => {
              if (!(await renewRegistryLease(this.env.DB, holder)))
                throw new NonRetryableError('registry lease lost after company name search');
            },
          }),
        );
        if (batch.attempted < limit || batch.lastName === null) break;
        searched += batch.attempted;
        afterName = batch.lastName;
      }
      result.queuedNew = await fenced('queue-new-winners', async () =>
        queueNewWinners(this.env.DB, new Date().toISOString(), maxDeeds),
      );
      for (let b = 0; result.attempted < maxDeeds; b++) {
        const batch = await fenced(`deeds:${b}`, async () => {
          const eiks = await nextQueued(
            this.env.DB,
            Math.min(REGISTRY_BATCH, maxDeeds - result.attempted),
          );
          let absent = 0;
          let roles = 0;
          let read = 0;
          for (const [i, eik] of eiks.entries()) {
            if (i > 0 && pace > 0) await new Promise((r) => setTimeout(r, pace));
            try {
              const lookup = await client.deed(eik);
              if (!(await renewRegistryLease(this.env.DB, holder)))
                throw new NonRetryableError('registry lease lost after XML read');
              if (lookup.status === 'absent') absent++;
              roles += (await storeDeed(this.env.DB, eik, lookup, new Date().toISOString())).roles;
              read++;
            } catch (error) {
              if (error instanceof NonRetryableError) throw error;
              if (!(await renewRegistryLease(this.env.DB, holder)))
                throw new NonRetryableError('registry lease lost after failed read');
              const wait =
                error instanceof RegistryError
                  ? Math.max(error.retryMs ?? 0, 6 * 3600000)
                  : 6 * 3600000;
              await deferDeed(this.env.DB, eik, new Date(Date.now() + wait).toISOString());
              if (
                error instanceof RegistryError &&
                (error.status === 429 || error.status === 503)
              ) {
                await deferXml(
                  this.env.DB,
                  new Date(Date.now() + (error.retryMs ?? 180_000)).toISOString(),
                );
                break;
              }
              console.warn(
                JSON.stringify({ event: 'registry_deed_deferred', eik, error: String(error) }),
              );
            }
          }
          // A rate limit breaks out of the loop above with partidas still unread: counting the whole
          // batch as read overstated the run in the logs, which is what the operator reads to decide
          // whether a pass covered the register.
          return { read, attempted: eiks.length, absent, roles };
        });
        result.read += batch.read;
        result.attempted += batch.attempted;
        result.absent += batch.absent;
        result.roles += batch.roles;
        if (batch.attempted < REGISTRY_BATCH) break;
      }
      result.publicOwned = await fenced('derive-public-ownership', () =>
        derivePublicOwnership(this.env.DB),
      );
      if (baseline === 'building') {
        const complete = await fenced('complete-entry-baseline', () =>
          completeEntryBaseline(this.env.DB, holder, new Date().toISOString()),
        );
        console.log(
          JSON.stringify({
            level: 'info',
            event: complete ? 'registry_baseline_complete' : 'registry_baseline_building',
            runId: holder,
          }),
        );
      }
      console.log(JSON.stringify({ level: 'info', event: 'registry_refresh_complete', ...result }));
      return result;
    } finally {
      await step.do('release-registry-lease', async () =>
        releaseRegistryLease(this.env.DB, holder),
      );
    }
  }
}

const DECLARATIONS_MAX_AGE_MS = 7 * 24 * 3_600_000;
export function declarationsDue(
  last: { state: string; startedAt: number; finishedAt?: string } | undefined | 'unknown',
  now: Date,
): boolean {
  if (now.getUTCDay() === 0) return true;
  // Without the last run's state only the weekly run starts: a make-up needs to know there is one to make up.
  if (last === 'unknown') return false;
  if (!last) return true;
  return last.state === 'failed' || now.getTime() - last.startedAt > DECLARATIONS_MAX_AGE_MS;
}

async function hasNewRequestedDeeds(db: D1Database, finishedAt: string): Promise<boolean> {
  try {
    const result = await db
      .prepare(
        `SELECT EXISTS (
          SELECT 1 FROM registry_deeds d
          WHERE d.fetched_at > ?1 AND (
            EXISTS (SELECT 1 FROM registry_requested_companies rc WHERE rc.eik = d.eik)
            OR EXISTS (
              SELECT 1 FROM registry_company_hits h
              JOIN registry_requested_names rn ON rn.name_key = h.name_key
              WHERE h.eik = d.eik
            )
          )
        ) AS due`,
      )
      .bind(finishedAt)
      .first<{ due: number }>();
    return result?.due === 1;
  } catch (error) {
    // Older databases can still use the weekly and make-up schedule before the migrations land.
    if (/no such table:/.test(String(error))) return false;
    throw error;
  }
}

/** How long an operator-started run may be waited on before the workflow gives up with its OWN error.
 * A Workflow instance is capped at 1,024 steps on the free plan, and each poll costs two (a sleep and a
 * status read); an unbounded loop therefore ends in an opaque platform failure after about forty hours
 * instead of a sentence naming what happened. The container has its own stall and failure limits — this
 * is the outer bound, not the primary one. */
const MAX_POLLS = { declarations: 288, rebuild: 288 } as const; // 24 h at 5 min, 48 h at 10 min

/** An operator-started declarations run that waits for the container's outcome, so `wrangler workflows
 * trigger` reports the real result instead of a fire-and-forget. The cron starts the same run. */
export class DeclarationsWorkflow extends WorkflowEntrypoint<Env> {
  override async run(event: WorkflowEvent<unknown>, step: WorkflowStep) {
    const declarations = this.env.DECLARATIONS;
    if (!declarations) throw new NonRetryableError('The declarations container is not bound');
    const start = await step.do('start-declarations', async () => {
      const { runId, state } = await declarations
        .getByName('declarations')
        .startRun(event.instanceId);
      return { runId, state };
    });
    for (let poll = 0; poll < MAX_POLLS.declarations; poll++) {
      await step.sleep(`wait-${poll}`, '5 minutes');
      const run = await step.do(`status-${poll}`, async () => {
        const current = await declarations.getByName('declarations').getRun();
        return current
          ? {
              runId: current.runId,
              state: current.state,
              audit: current.audit ?? false,
              published: current.published ?? false,
              reason: current.reason ?? null,
              startedAt: current.startedAt ?? null,
              finishedAt: current.finishedAt ?? null,
              attempt: current.attempt,
              stage: current.stage,
              completed: current.completed,
              lastProgressAt: current.lastProgressAt,
              retryAt: current.retryAt ?? null,
            }
          : null;
      });
      if (!run || run.runId !== start.runId) throw new NonRetryableError('Declaration run changed');
      if (run.state === 'complete') return run;
      if (run.state !== 'running')
        throw new NonRetryableError(`Declaration run ${run.state}: ${run.reason ?? ''}`);
    }
    throw new NonRetryableError(
      `Declaration run still running after ${MAX_POLLS.declarations * 5} minutes; stop it or raise the bound`,
    );
  }
}

/** An operator-started rebuild of the idle blue/green slot (ADR-0048): the payload names the idle slot, and
 *  the container refuses the live one. The flip stays a redeploy. `verify: true` builds nothing and only
 *  verifies what an earlier rebuild shipped into the slot — after a verification D1 would not let finish. */
type RebuildPayload = {
  targetName?: string;
  targetId?: string;
  resume?: boolean;
  verify?: boolean;
};
const REBUILD_PAYLOAD_KEYS: readonly string[] = ['targetName', 'targetId', 'resume', 'verify'];
export class RebuildWorkflow extends WorkflowEntrypoint<Env, RebuildPayload> {
  override async run(event: WorkflowEvent<RebuildPayload>, step: WorkflowStep) {
    const containers = this.env.DECLARATIONS;
    if (!containers) throw new NonRetryableError('The declarations container is not bound');
    const payload = event.payload ?? {};
    const { targetName, targetId, resume, verify } = payload;
    if (!targetName || !targetId)
      throw new NonRetryableError('Name the idle slot: { "targetName": …, "targetId": … }');
    // A flag the run does not understand must not be read as „no flag": without `verify` or `resume` the
    // run empties the slot and builds it for hours — the opposite of what was asked.
    const unknown = Object.keys(payload).filter((key) => !REBUILD_PAYLOAD_KEYS.includes(key));
    if (unknown.length)
      throw new NonRetryableError(
        `Unknown rebuild input: ${unknown.join(', ')} (known: ${REBUILD_PAYLOAD_KEYS.join(', ')})`,
      );
    for (const [key, value] of [
      ['resume', resume],
      ['verify', verify],
    ] as const)
      if (value !== undefined && typeof value !== 'boolean')
        throw new NonRetryableError(`"${key}" must be true or false, not ${JSON.stringify(value)}`);
    const start = await step.do('start-rebuild', async () => {
      const { runId, state } = await containers.getByName('rebuild').startRun(event.instanceId, {
        name: targetName,
        id: targetId,
        ...(resume === true ? { resume: true } : {}),
        ...(verify === true ? { verify: true } : {}),
      });
      return { runId, state };
    });
    for (let poll = 0; poll < MAX_POLLS.rebuild; poll++) {
      await step.sleep(`wait-${poll}`, '10 minutes');
      const run = await step.do(`status-${poll}`, async () => {
        const current = await containers.getByName('rebuild').getRun();
        return current
          ? {
              runId: current.runId,
              state: current.state,
              reason: current.reason ?? null,
              stage: current.stage,
              completed: current.completed,
              attempt: current.attempt,
            }
          : null;
      });
      if (!run || run.runId !== start.runId) throw new NonRetryableError('Rebuild run changed');
      if (run.state === 'complete') return run;
      if (run.state !== 'running')
        throw new NonRetryableError(`Rebuild ${run.state}: ${run.reason ?? ''}`);
    }
    throw new NonRetryableError(
      `Rebuild still running after ${MAX_POLLS.rebuild * 10} minutes; stop it or raise the bound`,
    );
  }
}

export default {
  // Cron entrypoint: kick one durable refresh run, and the register layer beside it where it is configured.
  // No public route or HTTP trigger is configured.
  async scheduled(controller, env): Promise<void> {
    // The daily 03:00 tick owns the declarations; every other tick refreshes procurement and the register.
    const daily = controller?.cron?.replace(/^\S+/, '') === DECLARATIONS_CRON.replace(/^\S+/, '');
    const jobs: [string, () => Promise<unknown>][] = [];
    // A declarations run takes a fresh snapshot on every container attempt, and its resumed work is
    // only valid against the registry it started with. So the six-hourly writers stand aside while it
    // runs. The refresh carries its own catch-up window, so a skipped tick is made up by the next one;
    // the age bound keeps a wedged run from freezing procurement for good.
    // Asking is best-effort: a Durable Object that refuses to answer (an RPC error, a migration that
    // has not landed) must not take procurement down with it. An unknown answer means „no run", which
    // is the same state this handler was in before the declarations existed.
    let live: Awaited<ReturnType<DeclarationContainer['getRun']>>;
    let stateKnown = true;
    try {
      live = env.DECLARATIONS
        ? await env.DECLARATIONS.getByName('declarations').getRun()
        : undefined;
    } catch (error) {
      stateKnown = false;
      console.log(
        JSON.stringify({
          event: 'etl_scheduled',
          declarations_state_unavailable: String(error).slice(0, 200),
        }),
      );
    }
    // The bound is on the run's AGE, not on its health: a wedged run must not freeze procurement for
    // good. A first, cold run builds the whole corpus from an empty bucket and takes far longer than a
    // weekly one on a warm bucket, so the bound is a setting in wrangler.toml — raised for that run, and
    // only for it.
    const standAsideHours = Number(env.DECLARATIONS_STAND_ASIDE_MAX_HOURS ?? '8');
    const declarationsRunning =
      live?.state === 'running' &&
      Date.now() - live.startedAt <
        (Number.isFinite(standAsideHours) ? standAsideHours : 8) * 3_600_000;
    if (!daily && declarationsRunning) {
      console.log(
        JSON.stringify({ event: 'etl_scheduled', skipped: 'declarations_running', job: 'refresh' }),
      );
    } else if (!daily) {
      jobs.push(['refresh', () => env.REFRESH.create()]);
      if (env.REGISTRY && env.REGISTRY_API_BASE_URL)
        jobs.push([
          'registry',
          () => env.REGISTRY!.create({ params: { startDelayMs: REGISTRY_START_DELAY_MS } }),
        ]);
    } else if (env.DECLARATIONS_ENABLED === 'true' && env.DECLARATIONS) {
      const now = new Date(controller?.scheduledTime ?? Date.now());
      if (
        declarationsDue(stateKnown ? live : 'unknown', now) ||
        (live?.state === 'complete' &&
          live.finishedAt &&
          (await hasNewRequestedDeeds(env.DB, live.finishedAt)))
      )
        jobs.push(['declarations', () => env.DECLARATIONS!.getByName('declarations').startRun()]);
    }
    // The operator's hold (scripts/scheduled-pause.mjs) is asked only when there is something to hold, and
    // before anything starts. It has an expiry, so a forgotten hold ends by itself.
    if (jobs.length) {
      const { pause, problem } = await readScheduledPause(env.DECLARATIONS_CORPUS, new Date());
      if (problem)
        console.error(
          JSON.stringify({ level: 'error', event: 'etl_scheduled_pause_ignored', problem }),
        );
      if (pause) {
        console.warn(
          JSON.stringify({
            level: 'warn',
            event: 'etl_scheduled',
            skipped: 'paused',
            jobs: jobs.map(([job]) => job),
            ...pause,
          }),
        );
        return;
      }
    }
    const results = await Promise.allSettled(
      jobs.map(async ([job, start]) => {
        const result = await start();
        console.log(JSON.stringify({ event: 'etl_scheduled', job, result }));
      }),
    );
    const failures = results.flatMap((r, i) =>
      r.status === 'rejected' ? [new Error(`${jobs[i]![0]}: ${String(r.reason)}`)] : [],
    );
    if (failures.length) throw new AggregateError(failures, 'ETL scheduled starts failed');
  },
} satisfies ExportedHandler<Env>;
