import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { CLOCK_SKEW_MS, refreshFreshness } from './refresh-freshness.mjs';

const NOW = Date.parse('2026-01-10T12:00:00.000Z');
const HOUR = 3_600_000;
const ago = (hours) => new Date(NOW - hours * HOUR).toISOString();
// The shape apps/web/workers/health.ts answers with, reduced to what a refresh that stopped running leaves:
// everything still says `ok`.
const report = (verifiedAt) => ({
  status: 'ok',
  db: 'ok',
  runs: { refresh: { unsettledWindows: 0, verdict: 'ok', verdictAt: verifiedAt, verifiedAt } },
});
const judge = (value, maxAgeHours = 10) => refreshFreshness(value, { now: NOW, maxAgeHours });

test('a run verified within the limit is on time, the limit itself included', () => {
  assert.deepEqual(judge(report(ago(4))), { state: 'on-time', ageHours: 4 });
  assert.equal(judge(report(ago(10))).state, 'on-time');
});

test('a schedule that stopped firing is late although the report still says ok', () => {
  assert.deepEqual(judge(report(ago(30))), { state: 'late', ageHours: 30 });
  assert.equal(judge(report(new Date(NOW - 10 * HOUR - 1).toISOString())).state, 'late');
});

test('a slot no run has verified yet is missing, not on time', () => {
  assert.deepEqual(judge(report(null)), { state: 'missing', ageHours: null });
});

test('a time that cannot be read is unreadable, never on time', () => {
  for (const value of [
    '',
    'yesterday',
    '2026-01-10',
    '2026-01-10 11:00:00',
    '2026-99-10T11:00:00Z',
    5,
  ])
    assert.equal(judge(report(value)).state, 'unreadable', JSON.stringify(value));
});

test('a day that is not in the calendar is unreadable, not the day it rolls over to', () => {
  // Date.parse reads both as 1 March 10:00, two hours before this clock.
  const now = Date.parse('2026-03-01T12:00:00.000Z');
  for (const value of ['2026-02-29T10:00:00.000Z', '2026-02-29T10:00:00Z'])
    assert.deepEqual(
      refreshFreshness(report(value), { now, maxAgeHours: 10 }),
      { state: 'unreadable', ageHours: null },
      value,
    );
  const leap = { now: Date.parse('2028-02-29T12:00:00.000Z'), maxAgeHours: 10 };
  assert.equal(refreshFreshness(report('2028-02-29T10:00:00.000Z'), leap).state, 'on-time');
});

test('a time ahead of the clock is accepted only within the skew', () => {
  const ahead = (ms) => judge(report(new Date(NOW + ms).toISOString()));
  assert.deepEqual(ahead(CLOCK_SKEW_MS), { state: 'on-time', ageHours: 0 });
  assert.equal(ahead(CLOCK_SKEW_MS + 1).state, 'unreadable');
});

test('a report that did not read the database is unknown, not missing', () => {
  assert.equal(judge({ ...report(null), status: 'degraded', db: 'overloaded' }).state, 'unknown');
  for (const other of [null, {}, { status: 'ok' }, { status: 'ok', runs: { refresh: {} } }])
    assert.equal(judge(other).state, 'unknown', JSON.stringify(other));
});

test('the limit is required: there is no default to pass by accident', () => {
  for (const limit of [undefined, Number.NaN, 0, -1])
    assert.throws(
      () => refreshFreshness(report(ago(1)), { now: NOW, maxAgeHours: limit }),
      /maxAgeHours/,
    );
});

test('the command reads the report from stdin and tells the outcomes apart by exit code', () => {
  const run = (input, args = ['--max-age-hours', '10']) =>
    spawnSync(process.execPath, [resolve(import.meta.dirname, 'refresh-freshness.mjs'), ...args], {
      input,
      encoding: 'utf8',
    });
  const at = (hours) => JSON.stringify(report(new Date(Date.now() - hours * HOUR).toISOString()));
  assert.equal(run(at(1)).status, 0);
  const late = run(at(30));
  assert.equal(late.status, 1);
  assert.match(late.stdout, /late — last verified .* 30\.0 h ago, limit 10 h/);
  assert.equal(run(JSON.stringify(report(null))).status, 1);
  assert.equal(run('<html>not a report</html>').status, 2);
  assert.equal(run(at(1), []).status, 2);
});
