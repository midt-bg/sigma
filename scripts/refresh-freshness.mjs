#!/usr/bin/env node
// Has the procurement refresh gone quiet? Reads a saved or piped `/health` report and compares the time of the
// last verified run with the clock (docs/runbooks/data-corruption.md, „Закъсняло обновяване“).
//
//   curl -fsS <site-url>/health | node scripts/refresh-freshness.mjs --max-age-hours <n>
//
// `/health` stays `status: ok` with the old `verdict: ok` when the schedule never fires: only `verifiedAt` grows
// old, and nothing compares it with the clock. This does, and nothing else: no network, no notification, no
// write. The limit has no default, because how late is too late is the owner's decision, not the code's.
//
// Exit 0 on time, 1 late or missing, 2 a report that cannot be judged (or a wrong call).

import { readFileSync } from 'node:fs';
import { isMain } from './check-docs.mjs';

const HOUR_MS = 3_600_000;
/** Clocks differ a little. A time further ahead than this is not a fresh run but a wrong value. */
export const CLOCK_SKEW_MS = 5 * 60_000;
/** What `verifiedAt` is written as (`toISOString`): anything looser would let Date.parse guess a time zone. */
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

/** The time in ms, or NaN. Date.parse rolls a day that does not exist (29 February 2026) into the next month,
 *  so the parsed time has to spell the same date and time back. */
function parseUtc(value) {
  const at = typeof value === 'string' && ISO_UTC.test(value) ? Date.parse(value) : Number.NaN;
  if (Number.isNaN(at)) return Number.NaN;
  return new Date(at).toISOString().slice(0, 19) === value.slice(0, 19) ? at : Number.NaN;
}

/**
 * Judges `runs.refresh.verifiedAt` of a `/health` report at `now` (ms).
 *
 * - `on-time`: the last verified run is at most `maxAgeHours` old
 * - `late`: it is older
 * - `missing`: no run has been verified on this slot (a rebuilt slot, until its first refresh)
 * - `unreadable`: the value is there but is not a time, or is in the future
 * - `unknown`: the report does not say, because its database did not answer or it is not a `/health` report
 */
export function refreshFreshness(report, { now, maxAgeHours }) {
  if (!Number.isFinite(maxAgeHours) || maxAgeHours <= 0)
    throw new Error(`maxAgeHours must be a positive number, got ${maxAgeHours}`);
  const refresh = report?.runs?.refresh;
  // A degraded report carries null for everything it could not read: that is not a run that never happened.
  if (report?.status !== 'ok' || refresh?.verifiedAt === undefined)
    return { state: 'unknown', ageHours: null };
  const { verifiedAt } = refresh;
  if (verifiedAt === null) return { state: 'missing', ageHours: null };
  const at = parseUtc(verifiedAt);
  if (Number.isNaN(at) || at - now > CLOCK_SKEW_MS) return { state: 'unreadable', ageHours: null };
  const age = Math.max(0, now - at);
  return { state: age > maxAgeHours * HOUR_MS ? 'late' : 'on-time', ageHours: age / HOUR_MS };
}

const EXIT = { 'on-time': 0, late: 1, missing: 1, unreadable: 2, unknown: 2 };

function main() {
  const [flag, hours, ...rest] = process.argv.slice(2);
  let report;
  let result;
  try {
    if (flag !== '--max-age-hours' || rest.length)
      throw new Error('usage: refresh-freshness.mjs --max-age-hours <n> < health.json');
    report = JSON.parse(readFileSync(0, 'utf8'));
    result = refreshFreshness(report, { now: Date.now(), maxAgeHours: Number(hours) });
  } catch (error) {
    console.error(`refresh-freshness: ${error.message}`);
    process.exitCode = 2;
    return;
  }
  const age = result.ageHours === null ? '' : `, ${result.ageHours.toFixed(1)} h ago`;
  console.log(
    `refresh-freshness: ${result.state} — last verified ${report?.runs?.refresh?.verifiedAt ?? 'unknown'}${age}, limit ${hours} h`,
  );
  process.exitCode = EXIT[result.state];
}

if (isMain(import.meta.url, process.argv[1])) main();
