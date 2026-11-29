#!/usr/bin/env node
// A full Trade Register import into a local SQLite file, through the daily ETL's own queue, reader and
// writer (ADR-0041), ending with the accepted baseline the daily passes continue from (ADR-0048).
//
//   node --import ./scripts/cacbg/register-ts.mjs scripts/tr/rebuild-registry.mjs --db <file>
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { setTimeout as pause } from 'node:timers/promises';
import { registryClient, registryDay } from '../../packages/ingest/src/registry.ts';
import {
  completeEntryBaseline,
  nextQueued,
  prepareEntryBaseline,
  queueNewWinners,
  searchRequestedNames,
  storeDeed,
} from '../../apps/etl/src/registry.ts';
import { d1FromSqlite } from '../../packages/test-support/src/d1-sqlite.ts';
import { progress } from '../cacbg/progress.mjs';

const ATTEMPTS = 5;

/** Read every winner never read, one partida at a time; a partida that keeps failing stops the import.
 *
 * `complete: false` leaves the baseline open. A full rebuild needs that: the winners are known from the
 * contracts, but the companies the DECLARATIONS name are not — those appear only after the declarations
 * have been read, so a second call reads them and accepts the baseline for both sets at once.
 * `extendBaseline` reopens the local baseline if the declaration load adds requests after that pass. */
export async function importRegistry(
  d1,
  client,
  {
    runId,
    now = () => new Date(),
    wait = pause,
    onBatch,
    onSearchBatch,
    searchPaceMs,
    complete = true,
    extendBaseline = false,
  } = {},
) {
  const startedAt = now().toISOString();
  const baseline = await prepareEntryBaseline(d1, registryDay(now()), runId, startedAt);
  if (baseline === 'ready' && extendBaseline) {
    await d1
      .prepare("UPDATE registry_entry_state SET baseline_status = 'building' WHERE id = 1")
      .run();
  } else if (baseline !== 'building') {
    throw new Error(`The registry is not empty (${baseline})`);
  }
  let searched = 0;
  let pending = 0;
  const heartbeat = setInterval(() => progress('registry', searched, pending), 5000);
  try {
    await searchRequestedNames(d1, client, {
      now: startedAt,
      maxSearches: Number.MAX_SAFE_INTEGER,
      paceMs: searchPaceMs,
      onBatch: onSearchBatch,
      onProgress: (done, total) => {
        searched = done;
        pending = total;
        progress('registry', done, total);
      },
    });
  } finally {
    clearInterval(heartbeat);
  }
  await queueNewWinners(d1, startedAt, Number.MAX_SAFE_INTEGER);
  let read = 0;
  for (;;) {
    const eiks = await nextQueued(d1, 50, now().toISOString());
    if (!eiks.length) break;
    for (const eik of eiks) {
      for (let attempt = 1; ; attempt++) {
        try {
          await storeDeed(d1, eik, await client.deed(eik), now().toISOString());
          break;
        } catch (error) {
          if (attempt >= ATTEMPTS) throw new Error(`Partida ${eik}: ${error}`);
          await wait(1000 * 2 ** attempt);
        }
      }
      progress('registry', searched + ++read);
    }
    // The batch is durable before the next one starts: its rows and the queue that names what is left
    // go into the slot, so a stopped container resumes here and not at the first partida (ADR-0049).
    await onBatch?.(eiks, read);
  }
  if (complete && !(await completeEntryBaseline(d1, runId, now().toISOString())))
    throw new Error('The registry import did not reach an accepted baseline');
  return read;
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      db: { type: 'string' },
      slot: { type: 'string' },
      'search-checkpoint-slot': { type: 'string' },
      // Leave the baseline open for the catch-up pass that reads what the declarations named.
      'defer-baseline': { type: 'boolean' },
      'extend-baseline': { type: 'boolean' },
    },
  });
  if (!values.db) throw new Error('--db required');
  if (values['extend-baseline'] && (values.slot || values['defer-baseline']))
    throw new Error('--extend-baseline requires a local catch-up with baseline completion');
  const db = new DatabaseSync(values.db);
  const slot = values.slot ?? values['search-checkpoint-slot'];
  const flush = slot ? (await import('../rebuild-slot.mjs')).slotFlusher(slot, db) : undefined;
  const client = registryClient({
    baseUrl: process.env.REGISTRY_API_BASE_URL ?? 'https://api-sigma-cr.registryagency.bg',
    portalUrl: process.env.REGISTRY_PORTAL_URL,
  });
  const read = await importRegistry(d1FromSqlite(db), client, {
    runId: process.env.SIGMA_RUN_ID ?? `rebuild-${Date.now()}`,
    onBatch: values.slot ? flush : undefined,
    onSearchBatch: flush?.searches,
    complete: !values['defer-baseline'],
    extendBaseline: values['extend-baseline'],
  });
  db.close();
  console.log(JSON.stringify({ event: 'rebuild_registry_complete', read }));
}
