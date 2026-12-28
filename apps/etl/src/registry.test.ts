// The registry layer's D1 side against a real SQLite built from the production migrations: who gets queued,
// in what order, what one partida's facts become, and a lease that one run at a time can hold.
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import type { RegistryDeed } from '@sigma/ingest';
import { d1FromSqlite } from '@sigma/test-support';
import {
  acquireRegistryLease,
  completeEntryBaseline,
  nextQueued,
  pendingRequestedNames,
  queueNewWinners,
  prepareEntryBaseline,
  releaseRegistryLease,
  renewRegistryLease,
  searchRequestedNames,
  storeCompanySearch,
  storeDeed,
  seedEntryPasses,
  nextEntryPass,
  recordEntryPage,
  deferDeed,
  deferPortal,
  deferEntryPass,
  entryFeedHealth,
  deferXml,
  derivePublicOwnership,
} from './registry';
import { PUBLIC_OWNERSHIP_OWNERS_SQL, PUBLIC_OWNER_UNSETTLED_SQL } from './public-ownership';

describe('declaration name requests', () => {
  const now = '2026-11-30T00:00:00.000Z';

  it('selects distinct requested names in order, rechecking incomplete and expired empty results', async () => {
    const { db, sqlite } = served();
    sqlite.exec(`
      INSERT INTO registry_requested_names VALUES
        ('ТЕСТ 1','decl:fixture:1','ТЕСТ 1'), ('ТЕСТ 1','decl:fixture:2','ТЕСТ 1'),
        ('ТЕСТ 2','decl:fixture:1','ТЕСТ 2'), ('ТЕСТ 3','decl:fixture:1','ТЕСТ 3'),
        ('ТЕСТ 4','decl:fixture:1','ТЕСТ 4'), ('ТЕСТ 5','decl:fixture:1','ТЕСТ 5');
      INSERT INTO registry_company_searches VALUES
        ('ТЕСТ 2','2026-10-31T00:00:00.001Z',0,1,'empty'),
        ('ТЕСТ 3','2026-10-31T00:00:00.000Z',0,1,'empty'),
        ('ТЕСТ 4','2026-11-29T00:00:00.000Z',1000,1,'incomplete'),
        ('ТЕСТ 5','2026-01-01T00:00:00.000Z',1,1,'found'),
        ('ТЕСТ 6','2026-01-01T00:00:00.000Z',0,1,'empty');
    `);
    expect(await pendingRequestedNames(db, { now, limit: 2 })).toEqual(['ТЕСТ 1', 'ТЕСТ 3']);
    expect(await pendingRequestedNames(db, { now, limit: 10, afterName: 'ТЕСТ 3' })).toEqual([
      'ТЕСТ 4',
    ]);
    expect(await pendingRequestedNames(db, { now, limit: 10, emptyRetryDays: 29 })).toEqual([
      'ТЕСТ 1',
      'ТЕСТ 2',
      'ТЕСТ 3',
      'ТЕСТ 4',
    ]);
  });

  it('preserves previous hits on incomplete retries and replaces them on a complete search', async () => {
    const { db, sqlite } = served();
    const result = { searchedAt: now, total: 250, pagesRead: 2, outcome: 'incomplete' } as const;
    await storeCompanySearch(db, 'ТЕСТОВА ФИРМА', { ...result, eiks: ['000000401'] });
    await storeCompanySearch(db, 'ТЕСТОВА ФИРМА', {
      ...result,
      pagesRead: 1,
      eiks: ['000000402'],
    });
    const hits = () =>
      sqlite
        .prepare('SELECT eik FROM registry_company_hits ORDER BY eik')
        .all()
        .map((r) => r.eik);
    expect(hits()).toEqual(['000000401', '000000402']);
    await storeCompanySearch(db, 'ТЕСТОВА ФИРМА', {
      ...result,
      outcome: 'found',
      pagesRead: 3,
      eiks: ['000000402', '000000402'],
    });
    expect(hits()).toEqual(['000000402']);
    expect(
      sqlite.prepare('SELECT outcome, pages_read FROM registry_company_searches').get(),
    ).toEqual({ outcome: 'found', pages_read: 3 });
  });

  it('continues after a first-page failure, flushes stored outcomes and queues only current requests', async () => {
    const { db, sqlite } = served();
    sqlite.exec(`
      INSERT INTO registry_requested_names VALUES
        ('ТЕСТ 1','decl:fixture','ТЕСТ 1'), ('ТЕСТ 2','decl:fixture','ТЕСТ 2'),
        ('ТЕСТ 3','decl:fixture','ТЕСТ 3');
      INSERT INTO registry_company_hits VALUES ('ОТТЕГЛЕН ТЕСТ', '000000499');
    `);
    const client = {
      searchCompanyName: vi
        .fn()
        .mockRejectedValueOnce(new Error('timeout'))
        .mockResolvedValueOnce({
          total: 200,
          pagesRead: 1,
          outcome: 'incomplete',
          eiks: ['000000401'],
        }),
    };
    const onBatch = vi.fn(async () => {});
    const onProgress = vi.fn();
    expect(
      await searchRequestedNames(db, client, {
        now,
        maxSearches: 2,
        paceMs: 0,
        onBatch,
        onProgress,
      }),
    ).toEqual({ attempted: 2, lastName: 'ТЕСТ 2' });
    expect(client.searchCompanyName.mock.calls).toEqual([
      ['ТЕСТ 1', 0],
      ['ТЕСТ 2', 0],
    ]);
    expect(onBatch).toHaveBeenCalledExactlyOnceWith(['ТЕСТ 2']);
    expect(onProgress.mock.calls).toEqual([
      [1, 2],
      [2, 2],
    ]);
    expect(sqlite.prepare('SELECT name_key, outcome FROM registry_company_searches').all()).toEqual(
      [{ name_key: 'ТЕСТ 2', outcome: 'incomplete' }],
    );
    await queueNewWinners(db, now, 10);
    expect(
      sqlite.prepare("SELECT eik FROM registry_queue WHERE eik LIKE '0000004%'").all(),
    ).toEqual([{ eik: '000000401' }]);
  });

  it('paces each lookup and flushes a full batch and the remainder after storing their results', async () => {
    const { db, sqlite } = served();
    const names = Array.from({ length: 26 }, (_, i) => `ТЕСТОВА ФИРМА ${i + 10}`);
    const request = sqlite.prepare('INSERT INTO registry_requested_names VALUES (?, ?, ?)');
    for (const name of [...names].reverse()) request.run(name, 'decl:fixture', name);
    const client = {
      searchCompanyName: vi
        .fn()
        .mockResolvedValue({ total: 0, pagesRead: 1, outcome: 'empty', eiks: [] }),
    };
    const onBatch = vi.fn(async (keys: string[]) => {
      const stored = sqlite.prepare(
        'SELECT outcome FROM registry_company_searches WHERE name_key = ?',
      );
      expect(keys.map((key) => stored.get(key)?.outcome)).toEqual(keys.map(() => 'empty'));
    });
    const onProgress = vi.fn();
    vi.useFakeTimers();
    try {
      const read = searchRequestedNames(db, client, { now, maxSearches: 30, onBatch, onProgress });
      await vi.advanceTimersByTimeAsync(199);
      expect(client.searchCompanyName).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(client.searchCompanyName).toHaveBeenCalledExactlyOnceWith(names[0], 200);
      await vi.runAllTimersAsync();
      expect(await read).toEqual({ attempted: 26, lastName: names.at(-1) });
      expect(client.searchCompanyName.mock.calls).toEqual(names.map((name) => [name, 200]));
      expect(onBatch.mock.calls).toEqual([[names.slice(0, 25)], [names.slice(25)]]);
      expect(onProgress).toHaveBeenLastCalledWith(26, 26);
      expect(onBatch.mock.invocationCallOrder[0]).toBeLessThan(
        client.searchCompanyName.mock.invocationCallOrder[25]!,
      );
    } finally {
      vi.useRealTimers();
      sqlite.close();
    }
  });

  it('stores results without rebuild callbacks and returns no cursor once nothing is due', async () => {
    const { db, sqlite } = served();
    try {
      const key = 'ТЕСТОВО ИМЕ';
      sqlite
        .prepare('INSERT INTO registry_requested_names VALUES (?, ?, ?)')
        .run(key, 'decl:fixture', key);
      const client = {
        searchCompanyName: vi
          .fn()
          .mockResolvedValue({ total: 0, pagesRead: 1, outcome: 'empty', eiks: [] }),
      };
      const options = { now, maxSearches: 1, paceMs: 0 };

      expect(await searchRequestedNames(db, client, options)).toEqual({
        attempted: 1,
        lastName: key,
      });
      expect(await searchRequestedNames(db, client, options)).toEqual({
        attempted: 0,
        lastName: null,
      });
      expect(client.searchCompanyName).toHaveBeenCalledExactlyOnceWith(key, 0);
      expect(sqlite.prepare('SELECT outcome FROM registry_company_searches').get()).toEqual({
        outcome: 'empty',
      });
    } finally {
      sqlite.close();
    }
  });
});

const migrations = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../packages/db/migrations',
);

function served() {
  const sqlite = new DatabaseSync(':memory:');
  for (const f of readdirSync(migrations).sort())
    if (f.endsWith('.sql')) sqlite.exec(readFileSync(resolve(migrations, f), 'utf8'));
  sqlite.exec(`
    INSERT INTO authorities (id, name) VALUES ('a:1', 'ОБЩИНА ТЕСТ');
    INSERT INTO tenders (id, source_id, title, authority_id, procedure_type) VALUES ('t:1', 'u1', 'Т', 'a:1', 'открита процедура');
    INSERT INTO bidders (id, name, bulstat, eik_normalized, eik_valid, kind) VALUES
      ('eik:111111111', 'ПЕЧЕЛИВШ ЕООД', '111111111', '111111111', 1, 'company'),
      ('eik:222222222', 'ВТОРИ ЕООД', '222222222', '222222222', 1, 'company'),
      ('eik:333333333', 'БЕЗ ДОГОВОР ЕООД', '333333333', '333333333', 1, 'company'),
      ('eik:1111111110001', 'КЛОН', '1111111110001', '1111111110001', 1, 'company'),
      ('eik:444444444', 'НЕВАЛИДЕН', '444444444', '444444444', 0, 'company');
    INSERT INTO contracts (id, tender_id, bidder_id, amount, currency, signed_at, contract_number, amount_eur) VALUES
      ('c:1', 't:1', 'eik:111111111', 1, 'EUR', '2024-01-01', 'Д1', 1),
      ('c:2', 't:1', 'eik:222222222', 1, 'EUR', '2024-01-01', 'Д2', 1),
      ('c:3', 't:1', 'eik:1111111110001', 1, 'EUR', '2024-01-01', 'Д3', 1),
      ('c:4', 't:1', 'eik:444444444', 1, 'EUR', '2024-01-01', 'Д4', 1);
  `);
  return { sqlite, db: d1FromSqlite(sqlite) };
}

const partida = (
  uic: string,
  fields: RegistryDeed['deed']['subDeeds'][number]['fields'],
): RegistryDeed => {
  const body = {
    uic,
    name: 'ПЕЧЕЛИВШ ЕООД',
    status: 'N',
    guid: 'g',
    legalForm: 'EOOD',
    subDeeds: [{ subUic: '0014', subUicType: 'MainCircumstances', status: 'A', fields }],
  };
  return { deed: body, deedActualState: body };
};
// The register identifies a person by a 64-character hash.
const H1 = '1'.repeat(64);
const H2 = '2'.repeat(64);
// One entry of the managers field, listing them in full.
const managers = (...people: [indent: string, name: string][]) => ({
  fieldIdent: '00070',
  element: 'Managers',
  operation: 'Add',
  entryNumber: '20200101100000',
  actionDate: '2020-01-01T10:00:00',
  entryDate: '2020-01-01T10:00:00',
  value: {
    Manager: people.map(([indent, name], i) => ({
      RecordID: String(i + 1),
      Person: { Indent: indent, IndentType: 'EGN', Name: name },
    })),
  },
});

describe('the registry lease', () => {
  it('lets one run hold it, hands it over once it expires, and releases only its own', async () => {
    const { db } = served();
    const t0 = new Date('2026-09-10T00:00:00Z');
    expect(await acquireRegistryLease(db, 'a', t0)).toBe(true);
    expect(await acquireRegistryLease(db, 'b', t0)).toBe(false);
    expect(await acquireRegistryLease(db, 'a', t0)).toBe(true); // re-acquiring your own is a no-op
    const later = new Date(t0.getTime() + 31 * 60 * 1000);
    expect(await acquireRegistryLease(db, 'b', later)).toBe(true);
    expect(await renewRegistryLease(db, 'a', later)).toBe(false);
    await releaseRegistryLease(db, 'a'); // not a's to release
    expect(await acquireRegistryLease(db, 'a', later)).toBe(false);
    await releaseRegistryLease(db, 'b');
    expect(await acquireRegistryLease(db, 'a', later)).toBe(true);
  });
});

describe('the queue', () => {
  it('queues the winners never read — a partida ЕИК, valid, with a contract — once each, up to the limit', async () => {
    const { db } = served();
    expect(await queueNewWinners(db, '2026-09-10T00:00:00Z', 1)).toBe(1);
    expect(await queueNewWinners(db, '2026-09-10T00:00:01Z', 10)).toBe(1);
    expect(await queueNewWinners(db, '2026-09-10T00:00:02Z', 10)).toBe(0);
    expect((await nextQueued(db, 10)).sort()).toEqual(['111111111', '222222222']);
  });

  it('reads changed partidas before new ones', async () => {
    const { db, sqlite } = served();
    await queueNewWinners(db, '2026-09-10T00:00:00Z', 10);
    await storeDeed(db, '222222222', { status: 'absent' }, '2026-09-10T00:00:00Z');
    sqlite
      .prepare("INSERT INTO registry_queue VALUES('222222222','changed','2026-09-10T01:00:00Z')")
      .run();
    expect(await nextQueued(db, 10)).toEqual(['222222222', '111111111']);
  });
});

describe('storeDeed', () => {
  it('keeps the settlement of the seat and the date of the ownership record — never the street', async () => {
    const { db, sqlite } = served();
    const entry = (fieldIdent: string, element: string, on: string, value: unknown) => ({
      fieldIdent,
      element,
      operation: 'Add',
      entryNumber: `${on.replaceAll('-', '')}100000`,
      actionDate: `${on}T10:00:00`,
      entryDate: `${on}T10:00:00`,
      value,
    });
    await storeDeed(
      db,
      '111111111',
      {
        status: 'ok',
        deed: partida('111111111', [
          entry('00050', 'Seat', '2021-02-19', {
            RecordID: '1',
            Address: { Settlement: 'гр. София', Street: 'бул. Цар Освободител', StreetNumber: '6' },
          }),
          entry('00230', 'SoleCapitalOwner', '2015-01-01', {
            RecordID: '2',
            Subject: { Indent: H1, IndentType: 'EGN', Name: 'ИМЕ' },
          }),
        ]),
      },
      '2026-09-10T00:00:00Z',
    );
    expect(
      sqlite
        .prepare('SELECT seat_settlement, seat_entry_on, owners_entry_on FROM registry_deeds')
        .get(),
    ).toEqual({
      seat_settlement: 'гр. София',
      seat_entry_on: '2021-02-19',
      owners_entry_on: '2015-01-01',
    });
    expect(JSON.stringify(sqlite.prepare('SELECT * FROM registry_deeds').all())).not.toContain(
      'Цар',
    );
  });

  it('writes the partida, its roles and the persons they name, and takes it off the queue', async () => {
    const { db, sqlite } = served();
    await queueNewWinners(db, '2026-09-10T00:00:00Z', 10);
    const r = await storeDeed(
      db,
      '111111111',
      {
        status: 'ok',
        deed: partida('111111111', [managers([H1, 'ИМЕ ЕДНО'], [H2, 'ИМЕ ДВЕ'])]),
      },
      '2026-09-10T02:00:00Z',
    );
    expect(r).toEqual({ roles: 2, persons: 2 });
    expect(sqlite.prepare('SELECT outcome, name FROM registry_deeds').all()).toEqual([
      { outcome: 'ok', name: 'ПЕЧЕЛИВШ ЕООД' },
    ]);
    expect(
      sqlite.prepare('SELECT subject_id, role FROM registry_roles ORDER BY subject_id').all(),
    ).toEqual([
      { subject_id: H1, role: 'manager' },
      { subject_id: H2, role: 'manager' },
    ]);
    expect(await nextQueued(db, 10)).toEqual(['222222222']);
  });

  it('replaces a partida’s facts with what the register says now, and preserves accepted facts on a later 404', async () => {
    const { db, sqlite } = served();
    await storeDeed(
      db,
      '111111111',
      {
        status: 'ok',
        deed: partida('111111111', [managers([H1, 'ИМЕ'], [H2, 'ДРУГ'])]),
      },
      '2026-09-10T00:00:00Z',
    );
    await storeDeed(
      db,
      '111111111',
      { status: 'ok', deed: partida('111111111', [managers([H2, 'ДРУГ'])]) },
      '2026-09-10T01:00:00Z',
    );
    expect(sqlite.prepare('SELECT subject_id FROM registry_roles').all()).toEqual([
      { subject_id: H2 },
    ]);
    await storeDeed(db, '111111111', { status: 'absent' }, '2026-09-10T02:00:00Z');
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM registry_roles').get()).toEqual({ n: 1 });
    expect(sqlite.prepare('SELECT outcome FROM registry_deeds').get()).toEqual({
      outcome: 'ok',
    });
  });
});

describe('entry passes and pending signals', () => {
  it('builds a baseline only for an empty registry and accepts it after the full scope is loaded', async () => {
    const { db, sqlite } = served();
    expect(await prepareEntryBaseline(db, '2026-09-13', 'run-1', '2026-09-13T00:00:00Z')).toBe(
      'building',
    );
    expect(await completeEntryBaseline(db, 'run-1', '2026-09-13T01:00:00Z')).toBe(false);
    await storeDeed(db, '111111111', { status: 'absent' }, '2026-09-13T01:01:00Z');
    await storeDeed(db, '222222222', { status: 'absent' }, '2026-09-13T01:02:00Z');
    expect(await completeEntryBaseline(db, 'run-2', '2026-09-13T01:03:00Z')).toBe(true);
    expect(
      sqlite
        .prepare(
          'SELECT baseline_status,baseline_through,baseline_generation,baseline_run_id FROM registry_entry_state',
        )
        .get(),
    ).toEqual({
      baseline_status: 'ready',
      baseline_through: '2026-09-12',
      baseline_generation: 'run-1',
      baseline_run_id: 'run-2',
    });
  });

  it('refuses to guess a baseline for existing registry data', async () => {
    const { db } = served();
    await storeDeed(db, '111111111', { status: 'absent' }, '2026-09-12');
    expect(await prepareEntryBaseline(db, '2026-09-13', 'run-1', '2026-09-13T00:00:00Z')).toBe(
      'missing-marker',
    );
  });

  it('seeds D+1 and D+14, fills primary gaps oldest-first, and resumes a started pass', async () => {
    const { db, sqlite } = served();
    sqlite
      .prepare(
        `INSERT INTO registry_entry_state
         (id,seeded_through,baseline_status,baseline_through,baseline_run_id,baseline_completed_at)
         VALUES(1,'2026-09-11','ready','2026-09-11','full-1','2026-09-12T23:59:00Z')`,
      )
      .run();
    await seedEntryPasses(db, '2026-09-16', '2026-09-16T00:00:00Z');
    expect(
      sqlite
        .prepare("SELECT delay FROM registry_entry_passes WHERE day='2026-09-12' ORDER BY delay")
        .all()
        .map((r) => r.delay),
    ).toEqual([1, 14]);
    expect((await nextEntryPass(db, '2026-10-01', '2026-10-01T00:00:00Z'))?.day).toBe('2026-09-12');
    const pass = (await nextEntryPass(db, '2026-09-16', '2026-09-16T00:00:00Z'))!;
    expect(pass.day).toBe('2026-09-12');
    await recordEntryPage(
      db,
      pass,
      {
        items: [{ uic: '111111111', entryDate: pass.day + 'T10:00:00', companyName: 'A' }],
        hasMore: true,
        total: 26,
      },
      '2026-09-16T00:00:00Z',
    );
    expect((await nextEntryPass(db, '2026-09-16', '2026-09-16T00:00:00Z'))?.next_page).toBe(2);
  });
  it('does not clear a pending event on HTTP 200, a later unrelated entry, or D+33; confirms exact history', async () => {
    const { db, sqlite } = served();
    await storeDeed(
      db,
      '111111111',
      { status: 'ok', deed: partida('111111111', [managers([H1, 'A'])]) },
      '2026-09-01T00:00:00Z',
    );
    sqlite.exec(
      "INSERT INTO registry_entry_signals VALUES('111111111','2026-09-02T10:00:00','2026-09-03',NULL); INSERT INTO registry_queue VALUES('111111111','changed','2026-09-03')",
    );
    const later = {
      ...managers([H2, 'B']),
      entryDate: '2026-09-04T10:00:00',
      entryNumber: 'later',
    };
    await storeDeed(
      db,
      '111111111',
      { status: 'ok', deed: partida('111111111', [later]) },
      '2026-11-01T00:00:00Z',
    );
    expect(sqlite.prepare('SELECT subject_id FROM registry_roles').get()?.subject_id).toBe(H1);
    expect(
      sqlite.prepare('SELECT confirmed_at FROM registry_entry_signals').get()?.confirmed_at,
    ).toBeNull();
    expect(await nextQueued(db, 10, '2026-11-01T00:00:00Z')).toEqual([]);
    await storeDeed(
      db,
      '111111111',
      {
        status: 'ok',
        deed: partida('111111111', [{ ...later, entryDate: '2026-09-02T10:00:00' }]),
      },
      '2026-11-02T00:00:00Z',
    );
    expect(
      sqlite.prepare('SELECT confirmed_at FROM registry_entry_signals').get()?.confirmed_at,
    ).toBe('2026-11-02T00:00:00Z');
    expect(sqlite.prepare('SELECT count(*) n FROM registry_queue').get()?.n).toBe(0);
  });
});

it('queued winners do not starve new winners; XML Retry-After pauses all reads', async () => {
  const { db, sqlite } = served();
  sqlite
    .prepare(
      `INSERT INTO registry_entry_state
       (id,seeded_through,baseline_status,baseline_through) VALUES(1,'2026-09-12','ready','2026-09-12')`,
    )
    .run();
  expect(await queueNewWinners(db, '2026-09-13T00:00:00Z', 1)).toBe(1);
  expect(await queueNewWinners(db, '2026-09-13T00:00:00Z', 1)).toBe(1);
  await deferXml(db, '2026-09-13T00:10:00Z');
  expect(await nextQueued(db, 10, '2026-09-13T00:09:59Z')).toEqual([]);
  expect(await nextQueued(db, 10, '2026-09-13T00:10:00Z')).toHaveLength(2);
});

// A partida read before the name history was, and no longer requested, is read again for its history: without
// it a declaration naming the company by a former name reads as one that does not name it.
it('queues a partida already read whose name history is missing, wherever it came from', async () => {
  const { db, sqlite } = served();
  sqlite.exec(`INSERT INTO registry_deeds (eik,name,legal_form,outcome,fetched_at)
    VALUES ('777777777','НЕПОИСКАНО ТЕСТ','OOD','ok','2026-09-14T00:00:00Z')`);
  await queueNewWinners(db, '2026-09-20T00:00:00Z', 10);
  expect(sqlite.prepare("SELECT reason FROM registry_queue WHERE eik='777777777'").get()).toEqual({
    reason: 'new',
  });
});

it('queues declared companies without contracts and stores per-entry identity evidence atomically', async () => {
  const { db, sqlite } = served();
  sqlite.exec(
    "INSERT INTO registry_requested_companies VALUES('555555555','doc','ДЕКЛАРИРАНО ООД')",
  );
  await queueNewWinners(db, '2026-09-01', 10);
  expect(sqlite.prepare("SELECT eik FROM registry_queue WHERE eik='555555555'").get()).toBeTruthy();
  const old = managers([H1, 'ИВАНА ПЕТРОВА ПЪРВА']);
  const next = {
    ...managers([H1, 'ИВАНА ПЕТРОВА ВТОРА']),
    entryNumber: '20210101100000',
    entryDate: '2021-01-01T10:00:00',
  };
  await storeDeed(
    db,
    '555555555',
    { status: 'ok', deed: partida('555555555', [old, next]) },
    '2026-09-01',
  );
  expect(
    sqlite.prepare('SELECT name FROM registry_identity_observations ORDER BY entry_on').all(),
  ).toEqual([{ name: 'ИВАНА ПЕТРОВА ПЪРВА' }, { name: 'ИВАНА ПЕТРОВА ВТОРА' }]);
  expect(sqlite.prepare('SELECT COUNT(*) n FROM registry_roles').get()).toEqual({ n: 1 });
  await storeDeed(
    db,
    '555555555',
    { status: 'ok', deed: partida('555555555', [next]) },
    '2026-09-02',
  );
  expect(sqlite.prepare('SELECT COUNT(*) n FROM registry_identity_observations').get()).toEqual({
    n: 1,
  });
});

it('backfills and replaces company name history in the same transaction as registry facts', async () => {
  const { db, sqlite } = served();
  const eik = '111111111',
    at = '2026-09-14T00:00:00Z';
  await storeDeed(db, eik, { status: 'ok', deed: partida(eik, []) }, at);
  expect(
    sqlite.prepare('SELECT names_json FROM registry_company_history WHERE eik=?').get(eik)
      ?.names_json,
  ).toBe('[]');
  expect(await queueNewWinners(db, at, 10)).toBe(1);
  sqlite.prepare('DELETE FROM registry_company_history WHERE eik=?').run(eik);
  expect(await queueNewWinners(db, at, 10)).toBe(1);
  expect(sqlite.prepare('SELECT eik FROM registry_queue WHERE eik=?').get(eik)).toBeTruthy();
  const fields = [
    { ...managers(), fieldIdent: '00020', element: 'Company', value: { $text: 'ИСТОРИЧЕСКО ИМЕ' } },
    {
      ...managers(),
      fieldIdent: '00030',
      element: 'LegalForm',
      value: { Text: 'Дружество с ограничена отговорност' },
    },
  ];
  await storeDeed(db, eik, { status: 'ok', deed: partida(eik, fields) }, at);
  const h = sqlite.prepare('SELECT * FROM registry_company_history WHERE eik=?').get(eik)!;
  expect(JSON.parse(h.names_json as string)[0]).toMatchObject({
    name: 'ИСТОРИЧЕСКО ИМЕ',
    legalForm: 'ООД',
    nameEntry: '20200101100000',
  });
  expect(h.source_hash).toBe(
    sqlite.prepare('SELECT source_hash FROM registry_identity_snapshots WHERE eik=?').get(eik)
      ?.source_hash,
  );
  expect(sqlite.prepare('SELECT eik FROM registry_queue WHERE eik=?').get(eik)).toBeUndefined();
  sqlite.prepare('UPDATE registry_company_history SET source_hash=? WHERE eik=?').run('old', eik);
  expect(await queueNewWinners(db, at, 10)).toBe(1);
  expect(sqlite.prepare('SELECT eik FROM registry_queue WHERE eik=?').get(eik)).toBeTruthy();
  await storeDeed(db, eik, { status: 'ok', deed: partida(eik, []) }, at);
  expect(
    sqlite.prepare('SELECT names_json FROM registry_company_history WHERE eik=?').get(eik)
      ?.names_json,
  ).toBe('[]');
  sqlite.close();
});

describe('lease, baseline and portal pass edges', () => {
  const NOW = '2026-09-13T00:00:00Z';
  // A registry whose accepted import ends on 11 September: one closed day, 12 September, to scan.
  async function onePass() {
    const s = served();
    s.sqlite.exec(
      `INSERT INTO registry_entry_state (id,seeded_through,baseline_status,baseline_through)
       VALUES(1,'2026-09-11','ready','2026-09-11')`,
    );
    await seedEntryPasses(s.db, '2026-09-13', NOW);
    const pass = async () => (await nextEntryPass(s.db, '2026-09-13', NOW))!;
    const row = () =>
      s.sqlite
        .prepare(
          `SELECT next_page, first_count, rows_seen, last_page_key, completed_at
           FROM registry_entry_passes WHERE day='2026-09-12' AND delay=1`,
        )
        .get();
    return { ...s, pass, row };
  }
  const change = (uic: string) => ({ uic, entryDate: '2026-09-12T10:00:00', companyName: 'A' });

  it('never renews a lease nobody took or its holder released', async () => {
    const { db } = served();
    expect(await renewRegistryLease(db, 'a')).toBe(false);
    expect(await acquireRegistryLease(db, 'a')).toBe(true);
    await releaseRegistryLease(db, 'a');
    expect(await renewRegistryLease(db, 'a')).toBe(false);
    expect(await acquireRegistryLease(db, 'b')).toBe(true);
  });

  it('continues a building baseline over its own rows and reports an accepted one as ready', async () => {
    const { db, sqlite } = served();
    expect(await prepareEntryBaseline(db, '2026-09-13', 'run-1', NOW)).toBe('building');
    await storeDeed(db, '111111111', { status: 'absent' }, NOW);
    // The rows this import already wrote are not "existing data without a marker".
    expect(await prepareEntryBaseline(db, '2026-09-14', 'run-2', NOW)).toBe('building');
    await storeDeed(db, '222222222', { status: 'absent' }, NOW);
    expect(await completeEntryBaseline(db, 'run-2', NOW)).toBe(true);
    expect(await prepareEntryBaseline(db, '2026-09-15', 'run-3', NOW)).toBe('ready');
    expect(
      sqlite
        .prepare('SELECT baseline_through, baseline_generation FROM registry_entry_state')
        .get(),
    ).toEqual({ baseline_through: '2026-09-12', baseline_generation: 'run-1' });
  });

  it('seeds no pass before the full import is accepted', async () => {
    const { db, sqlite } = served();
    await expect(seedEntryPasses(db, '2026-09-13', NOW)).rejects.toThrow(
      'full-import marker is missing',
    );
    await prepareEntryBaseline(db, '2026-09-13', 'run-1', NOW);
    await expect(seedEntryPasses(db, '2026-09-14', NOW)).rejects.toThrow(
      'full-import marker is missing',
    );
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM registry_entry_passes').get()).toEqual({
      n: 0,
    });
  });

  it('completes a pass on its last page against the count its first page announced', async () => {
    const p = await onePass();
    const page1 = { items: [change('111111111')], hasMore: true, total: 2 };
    await recordEntryPage(p.db, await p.pass(), page1, NOW);
    // A later page's own total does not move the target the first page set.
    const page2 = { items: [change('222222222')], hasMore: false, total: 5 };
    await recordEntryPage(p.db, await p.pass(), page2, '2026-09-13T00:05:00Z');
    expect(p.row()).toMatchObject({
      next_page: 3,
      first_count: 2,
      rows_seen: 2,
      completed_at: '2026-09-13T00:05:00Z',
    });
    expect(await nextEntryPass(p.db, '2026-09-13', NOW)).toBeNull();
    expect(p.sqlite.prepare('SELECT eik, reason FROM registry_queue ORDER BY eik').all()).toEqual([
      { eik: '111111111', reason: 'changed' },
      { eik: '222222222', reason: 'changed' },
    ]);
  });

  it('restarts a pass whose last page ends short of the first page’s count', async () => {
    const p = await onePass();
    const page1 = { items: [change('111111111')], hasMore: true, total: 3 };
    await recordEntryPage(p.db, await p.pass(), page1, NOW);
    const short = { items: [change('222222222')], hasMore: false, total: null };
    await expect(recordEntryPage(p.db, await p.pass(), short, NOW)).rejects.toThrow('restart pass');
    expect(p.row()).toEqual({
      next_page: 1,
      first_count: null,
      rows_seen: 0,
      last_page_key: null,
      completed_at: null,
    });
    // Nothing of the short page is recorded.
    expect(p.sqlite.prepare('SELECT eik FROM registry_entry_signals').all()).toEqual([
      { eik: '111111111' },
    ]);
  });

  it('refuses a page the portal serves twice and keeps the pass where it was', async () => {
    const p = await onePass();
    const page = { items: [change('111111111')], hasMore: true, total: 2 };
    await recordEntryPage(p.db, await p.pass(), page, NOW);
    await expect(recordEntryPage(p.db, await p.pass(), page, NOW)).rejects.toThrow(
      'repeated a page',
    );
    expect(p.row()).toMatchObject({ next_page: 2, rows_seen: 1, completed_at: null });
  });

  it('closes a day without entries on its first, empty page', async () => {
    const p = await onePass();
    await recordEntryPage(p.db, await p.pass(), { items: [], hasMore: false, total: 0 }, NOW);
    expect(p.row()).toMatchObject({
      next_page: 2,
      first_count: 0,
      rows_seen: 0,
      completed_at: NOW,
    });
    expect(await nextEntryPass(p.db, '2026-09-13', NOW)).toBeNull();
  });

  it('lets a deferred day wait while the next goes on, and keeps its place within the day', async () => {
    const s = served();
    s.sqlite.exec(
      `INSERT INTO registry_entry_state (id,seeded_through,baseline_status,baseline_through)
       VALUES(1,'2026-09-10','ready','2026-09-10')`,
    );
    await seedEntryPasses(s.db, '2026-09-13', NOW);
    const first = (await nextEntryPass(s.db, '2026-09-13', NOW))!;
    expect(first.day).toBe('2026-09-11');
    await recordEntryPage(
      s.db,
      first,
      { items: [change('111111111')], hasMore: true, total: 30 },
      NOW,
    );
    const started = (await nextEntryPass(s.db, '2026-09-13', NOW))!;
    await deferEntryPass(s.db, started, '2026-09-14');
    expect((await nextEntryPass(s.db, '2026-09-13', NOW))?.day).toBe('2026-09-12');
    // Back the next day, on the page it had reached.
    expect(await nextEntryPass(s.db, '2026-09-14', '2026-09-14T00:00:00Z')).toMatchObject({
      day: '2026-09-11',
      next_page: 2,
      rows_seen: 1,
      first_count: 30,
    });
  });

  it('reports how far the feed is behind and when it last moved', async () => {
    const p = await onePass();
    expect(await entryFeedHealth(p.db, '2026-09-13')).toEqual({
      due: 1,
      oldestOpenDay: '2026-09-12',
      lastProgressAt: null,
    });
    // Before the first pass completes, the accepted import is the last progress.
    p.sqlite.exec(`UPDATE registry_entry_state SET baseline_completed_at='2026-09-11T20:00:00Z'`);
    expect((await entryFeedHealth(p.db, '2026-09-13')).lastProgressAt).toBe('2026-09-11T20:00:00Z');
    await recordEntryPage(p.db, await p.pass(), { items: [], hasMore: false, total: 0 }, NOW);
    // The day's second, fourteen-day pass is still open but not yet due.
    expect(await entryFeedHealth(p.db, '2026-09-13')).toEqual({
      due: 0,
      oldestOpenDay: '2026-09-12',
      lastProgressAt: NOW,
    });
  });

  it('holds every portal pass back until the portal deferral has passed', async () => {
    const p = await onePass();
    await deferPortal(p.db, '2026-09-13T06:00:00Z');
    expect(await nextEntryPass(p.db, '2026-09-13', '2026-09-13T05:59:59Z')).toBeNull();
    expect((await nextEntryPass(p.db, '2026-09-13', '2026-09-13T06:00:00Z'))?.day).toBe(
      '2026-09-12',
    );
  });
});

describe('derivePublicOwnership', () => {
  it('finds companies the state or a municipality controls, directly or through their companies', async () => {
    const { sqlite, db } = served();
    const role = (eik: string, role: string, id: string, name: string, share: string | null) =>
      `('${eik}','0000','${role === 'sole_owner' ? '00230' : '00190'}','${role}','entity','${id}','${name}',${share === null ? 'NULL' : `'${share}'`},'e1','2020-01-01')`;
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS state_owned_eik (eik TEXT PRIMARY KEY, ownership_kind TEXT, canonical_name TEXT);
      INSERT INTO state_owned_eik VALUES ('900000009','state','ХОЛДИНГ ЕАД');
      INSERT INTO authorities (id, name, type, type_group) VALUES
        ('auth:999000200', 'НАЦИОНАЛЕН ТЕСТОВ ИНСТИТУТ', 'Публичноправна организация', 'друго'),
        ('auth:130000000', 'ВОДА ЧАСТНА АД', 'Комунални услуги', 'държавна компания');
      INSERT INTO registry_roles (eik, sub_uic, field_ident, role, subject_kind, subject_id, subject_name, share, entry_number, added_on) VALUES
        ${[
          role('100000001', 'sole_owner', '000999011', 'Столична община', null),
          role('100000002', 'sole_owner', '100000001', 'ОБЩИНСКО ЕАД', null),
          role('100000003', 'partner', '000999022', 'Министерство на тестовете', '600'),
          role('100000003', 'partner', 'x', 'ЧАСТНИК ООД', '400'),
          role('100000004', 'partner', '000999033', 'ОБЩИНА ТЕСТ', '100'),
          role('100000004', 'partner', 'y', 'ЧАСТНИК ООД', '900'),
          role('100000005', 'sole_owner', '900000009', 'ХОЛДИНГ ЕАД', null),
          role('100000006', 'sole_owner', 'z', 'ЧАСТНИК ООД', null),
          role('100000007', 'sole_owner', '999000200', 'НАЦИОНАЛЕН ТЕСТОВ ИНСТИТУТ', null),
          role('100000008', 'sole_owner', '130000000', 'ВОДА ЧАСТНА АД', null),
        ].join(',')};
    `);
    expect(await derivePublicOwnership(db)).toBe(5);
    expect(
      sqlite
        .prepare('SELECT eik, ownership_kind FROM public_owned_eik ORDER BY eik')
        .all()
        .map((r) => ({ ...r })),
    ).toEqual([
      { eik: '100000001', ownership_kind: 'municipal' },
      { eik: '100000002', ownership_kind: 'municipal' },
      { eik: '100000003', ownership_kind: 'state' },
      { eik: '100000005', ownership_kind: 'state' },
      { eik: '100000007', ownership_kind: 'state' },
    ]);
    // A district administration is not a municipality (ADR-0053); what it owns still is municipal, and only
    // because the authority its ЕИК begins with is one.
    sqlite.exec(`
      INSERT INTO authorities (id, name, type, type_group) VALUES
        ('auth:999000300', 'Кмет на община Тест', 'Местен орган', 'община'),
        ('auth:9990003000011', 'РАЙОН ТЕСТ', 'Местен орган', 'друго'),
        ('auth:9990002000011', 'КЛОН ТЕСТ', 'Местен орган', 'друго');
      INSERT INTO registry_roles (eik, sub_uic, field_ident, role, subject_kind, subject_id, subject_name, share, entry_number, added_on) VALUES
        ${[
          role('100000011', 'sole_owner', '9990003000011', 'РАЙОН ТЕСТ', null),
          role('100000012', 'sole_owner', '9990002000011', 'КЛОН ТЕСТ', null),
        ].join(',')};
    `);
    expect(await derivePublicOwnership(db)).toBe(7);
    expect(
      sqlite
        .prepare(
          "SELECT eik, ownership_kind FROM public_owned_eik WHERE eik > '100000010' ORDER BY 1",
        )
        .all()
        .map((r) => ({ ...r })),
    ).toEqual([
      { eik: '100000011', ownership_kind: 'municipal' },
      { eik: '100000012', ownership_kind: 'state' },
    ]);
    sqlite.exec("DELETE FROM registry_roles WHERE eik > '100000010'");
    // Rebuilt, not accumulated.
    sqlite.exec("DELETE FROM registry_roles WHERE eik = '100000005'");
    expect(await derivePublicOwnership(db)).toBe(4);
    sqlite.close();
  });

  // The owners as a whole: every standing owner public (no share recorded for any), or the public side
  // holding the majority of a fully recorded capital between them — and a company held through one of those.
  const together = (
    eik: string,
    role: string,
    kind: string,
    id: string,
    name: string,
    share: string | null,
  ) =>
    `('${eik}','0000','${role === 'sole_owner' ? '00230' : '00190'}','${role}','${kind}','${id}','${name}',${share === null ? 'NULL' : `'${share}'`},'e1','2020-01-01')`;
  const ownedTogether = () => {
    const s = served();
    s.sqlite.exec(`
      INSERT INTO registry_roles (eik, sub_uic, field_ident, role, subject_kind, subject_id, subject_name, share, entry_number, added_on) VALUES
        ${[
          // Three municipalities, no share recorded for any of them.
          together('300000001', 'partner', 'entity', '000000011', 'Община Тестово', null),
          together('300000001', 'partner', 'entity', '000000012', 'ОБЩИНА ПРИМЕРНО', null),
          together('300000001', 'partner', 'entity', '000000013', 'община Образцово', null),
          // Two municipalities with 30 % each beside a person with 40 %.
          together('300000002', 'partner', 'entity', '000000011', 'Община Тестово', '300'),
          together('300000002', 'partner', 'entity', '000000012', 'ОБЩИНА ПРИМЕРНО', '300'),
          together('300000002', 'partner', 'person', 'p1', 'ИВАН ТЕСТОВ ПРИМЕРОВ', '400'),
          // Held by the first one alone.
          together('300000003', 'sole_owner', 'entity', '300000001', 'ТЕСТ ВОДА ООД', null),
          // A company the register has not been read for holds 60 %, a municipality 40 %.
          together('300000004', 'partner', 'entity', '300000099', 'ТЕСТ ГРУП ООД', '600'),
          together('300000004', 'partner', 'entity', '000000011', 'Община Тестово', '400'),
          // A municipality with no share recorded beside a person with one.
          together('300000005', 'partner', 'entity', '000000011', 'Община Тестово', null),
          together('300000005', 'partner', 'person', 'p2', 'МАРИЯ ТЕСТОВА ПРИМЕРОВА', '500'),
          // A person with 60 %, a municipality with 40 %: private, and nothing about it is open.
          together('300000006', 'partner', 'person', 'p3', 'ПЕТЪР ТЕСТОВ ПРИМЕРОВ', '600'),
          together('300000006', 'partner', 'entity', '000000011', 'Община Тестово', '400'),
        ].join(',')};
    `);
    return s;
  };

  it('finds a company public by its owners together, and a company held through one', async () => {
    const { sqlite, db } = ownedTogether();
    expect(await derivePublicOwnership(db)).toBe(3);
    expect(
      sqlite
        .prepare('SELECT eik, ownership_kind FROM public_owned_eik ORDER BY eik')
        .all()
        .map((r) => ({ ...r })),
    ).toEqual([
      { eik: '300000001', ownership_kind: 'municipal' },
      { eik: '300000002', ownership_kind: 'municipal' },
      { eik: '300000003', ownership_kind: 'municipal' },
    ]);
    sqlite.close();
  });

  it('takes the kind from the owner in control, else municipal when a municipality is among the public owners', async () => {
    const { sqlite, db } = served();
    sqlite.exec(`
      INSERT INTO registry_roles (eik, sub_uic, field_ident, role, subject_kind, subject_id, subject_name, share, entry_number, added_on) VALUES
        ${[
          // A ministry and a municipality, neither share recorded: public together, and municipal because a
          // municipality is among them.
          together(
            '300000007',
            'partner',
            'entity',
            '000000021',
            'Министерство на тестовете',
            null,
          ),
          together('300000007', 'partner', 'entity', '000000011', 'Община Тестово', null),
          // Held by a state company through a recorded majority: state.
          together('300000008', 'partner', 'entity', '300000009', 'ДЪРЖАВНО ТЕСТ ЕАД', '700'),
          together('300000008', 'partner', 'entity', '000000011', 'Община Тестово', '300'),
          together(
            '300000009',
            'sole_owner',
            'entity',
            '000000021',
            'Министерство на тестовете',
            null,
          ),
        ].join(',')};
    `);
    await derivePublicOwnership(db);
    expect(
      sqlite
        .prepare('SELECT eik, ownership_kind FROM public_owned_eik ORDER BY eik')
        .all()
        .map((r) => ({ ...r })),
    ).toEqual([
      { eik: '300000007', ownership_kind: 'municipal' },
      { eik: '300000008', ownership_kind: 'state' },
      { eik: '300000009', ownership_kind: 'state' },
    ]);
    sqlite.close();
  });

  it('names the companies whose ownership is still open, with the owners whose partida would settle it', async () => {
    const { sqlite, db } = ownedTogether();
    await derivePublicOwnership(db);
    const open = sqlite
      .prepare(PUBLIC_OWNER_UNSETTLED_SQL)
      .all()
      .map((r) => ({ ...r }));
    // 300000004: a public owner beside a company never read. 300000005: a public owner whose share is
    // not recorded. 300000006 is private and settled; the public ones are settled too.
    expect([...new Set(open.map((r) => r.eik))]).toEqual(['300000004', '300000005']);
    expect(open.filter((r) => r.unread === 1).map((r) => r.owner)).toEqual(['300000099']);
    // Once that partida is read and shows no public owner, the open question is the share alone — and the
    // company with every share recorded drops out.
    sqlite.exec(
      "INSERT INTO registry_deeds (eik, name, legal_form, outcome, fetched_at) VALUES ('300000099', 'ТЕСТ ГРУП', 'OOD', 'ok', '2026-10-01')",
    );
    expect([
      ...new Set(
        sqlite
          .prepare(PUBLIC_OWNER_UNSETTLED_SQL)
          .all()
          .map((r) => (r as { eik: string }).eik),
      ),
    ]).toEqual(['300000005']);
    sqlite.close();
  });

  it('retains read corporate owners of co-owned companies even after settlement', async () => {
    const { sqlite, db } = ownedTogether();
    await derivePublicOwnership(db);
    // Add an absent deed, a non-9-digit owner, a state-owned curated owner, a removed owner, and a private-only company.
    sqlite.exec(`
      INSERT INTO state_owned_eik (eik, ownership_kind, canonical_name)
        VALUES ('300000088', 'state', 'ДЪРЖАВНО ПРЕДПРИЯТИЕ ТЕСТ');
      INSERT INTO registry_roles (eik, sub_uic, field_ident, role, subject_kind, subject_id, subject_name, share, entry_number, added_on, removed_on) VALUES
        ('300000004', '0000', '00190', 'partner', 'entity', '300000088', 'ДЪРЖАВНО ПРЕДПРИЯТИЕ ТЕСТ', '10', 'e1', '2020-01-01', NULL),
        ('300000004', '0000', '00190', 'partner', 'entity', '3000000770001', 'КЛОН ТЕСТ ООД', '10', 'e1', '2020-01-01', NULL),
        ('300000004', '0000', '00190', 'partner', 'entity', '300000066', 'ПРЕМАХНАТ ТЕСТ ООД', '10', 'e1', '2020-01-01', '2024-01-01'),
        ('300000050', '0000', '00230', 'sole_owner', 'entity', '300000051', 'ЧАСТЕН ТЕСТ ООД', NULL, 'e1', '2020-01-01', NULL);
      INSERT INTO registry_deeds (eik, name, legal_form, outcome, fetched_at) VALUES
        ('300000099', 'ТЕСТ ГРУП', 'OOD', 'absent', '2026-10-01'),
        ('300000088', 'ДЪРЖАВНО ПРЕДПРИЯТИЕ ТЕСТ', 'EAD', 'ok', '2026-10-01'),
        ('300000066', 'ПРЕМАХНАТ ТЕСТ', 'OOD', 'ok', '2026-10-01'),
        ('300000051', 'ЧАСТЕН ТЕСТ', 'OOD', 'ok', '2026-10-01');
    `);
    await derivePublicOwnership(db);
    // Neither 300000001 nor 300000099 has an 'ok' deed yet; excluded rows do not appear.
    expect(sqlite.prepare(PUBLIC_OWNERSHIP_OWNERS_SQL).all()).toEqual([]);

    // Once 300000099 (corporate owner of 300000004) and 300000001 (settled municipal parent of 300000003)
    // have outcome='ok' deeds, both are retained — even after 300000004 settles into public_owned_eik.
    sqlite.exec(`
      UPDATE registry_deeds SET outcome = 'ok' WHERE eik = '300000099';
      INSERT INTO registry_deeds (eik, name, legal_form, outcome, fetched_at)
        VALUES ('300000001', 'ТЕСТ ВОДА', 'OOD', 'ok', '2026-10-01');
      INSERT INTO registry_roles (eik, sub_uic, field_ident, role, subject_kind, subject_id, subject_name, share, entry_number, added_on)
        VALUES ${together('300000099', 'sole_owner', 'entity', '000000011', 'Община Тестово', null)};
    `);
    await derivePublicOwnership(db);
    expect(
      sqlite
        .prepare(
          "SELECT eik FROM public_owned_eik WHERE eik IN ('300000003','300000004') ORDER BY eik",
        )
        .all()
        .map((r) => (r as { eik: string }).eik),
    ).toEqual(['300000003', '300000004']);
    expect(
      sqlite
        .prepare(PUBLIC_OWNERSHIP_OWNERS_SQL)
        .all()
        .map((r) => ({ ...r })),
    ).toEqual([
      { eik: '300000003', owner: '300000001', name: 'ТЕСТ ВОДА ООД' },
      { eik: '300000004', owner: '300000099', name: 'ТЕСТ ГРУП ООД' },
    ]);
    sqlite.close();
  });
});
