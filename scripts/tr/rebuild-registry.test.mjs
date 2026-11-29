import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { d1FromSqlite } from '../../packages/test-support/src/d1-sqlite.ts';
import { importRegistry } from './rebuild-registry.mjs';

test('reads every winner once, retries a failing read, and accepts the baseline', async () => {
  const db = new DatabaseSync(':memory:');
  for (const f of readdirSync('packages/db/migrations').sort())
    if (f.endsWith('.sql')) db.exec(readFileSync(`packages/db/migrations/${f}`, 'utf8'));
  db.exec(`
    INSERT INTO authorities (id, name) VALUES ('a:1','ОБЩИНА');
    INSERT INTO tenders (id, source_id, title, authority_id, procedure_type) VALUES ('t:1','u','Т','a:1','открита');
    INSERT INTO bidders (id, name, bulstat, eik_normalized, eik_valid, kind) VALUES
      ('eik:111111111','ЕДНО','111111111','111111111',1,'company'),
      ('eik:222222222','ДВЕ','222222222','222222222',1,'company');
    INSERT INTO contracts (id, tender_id, bidder_id, amount, currency, signed_at, contract_number, amount_eur) VALUES
      ('c:1','t:1','eik:111111111',1,'EUR','2024-01-01','1',1),('c:2','t:1','eik:222222222',1,'EUR','2024-01-01','2',1);`);
  const calls = [];
  let flaky = 1;
  const client = {
    deed: async (eik) => {
      calls.push(eik);
      if (eik === '222222222' && flaky-- > 0) throw new Error('timeout');
      return { status: 'absent' };
    },
  };
  const read = await importRegistry(d1FromSqlite(db), client, { runId: 'r', wait: async () => {} });
  assert.equal(read, 2);
  assert.deepEqual(calls, ['111111111', '222222222', '222222222']);
  assert.equal(db.prepare('SELECT baseline_status s FROM registry_entry_state').get().s, 'ready');
  await assert.rejects(
    importRegistry(d1FromSqlite(db), client, { runId: 'again', wait: async () => {} }),
    /not empty/,
  );
  db.close();
});

test('a deferred baseline is accepted only after the declarations name their companies', async () => {
  const db = new DatabaseSync(':memory:');
  for (const f of readdirSync('packages/db/migrations').sort())
    if (f.endsWith('.sql')) db.exec(readFileSync(`packages/db/migrations/${f}`, 'utf8'));
  db.exec(`
    INSERT INTO authorities (id, name) VALUES ('a:1','ОБЩИНА');
    INSERT INTO tenders (id, source_id, title, authority_id, procedure_type) VALUES ('t:1','u','Т','a:1','открита');
    INSERT INTO bidders (id, name, bulstat, eik_normalized, eik_valid, kind) VALUES
      ('eik:111111111','ЕДНО','111111111','111111111',1,'company');
    INSERT INTO contracts (id, tender_id, bidder_id, amount, currency, signed_at, contract_number, amount_eur) VALUES
      ('c:1','t:1','eik:111111111',1,'EUR','2024-01-01','1',1);`);
  const calls = [];
  const client = { deed: async (eik) => (calls.push(eik), { status: 'absent' }) };
  const d1 = d1FromSqlite(db);

  // First pass: the winners only, and the register must not yet call itself complete.
  assert.equal(await importRegistry(d1, client, { runId: 'r', complete: false }), 1);
  assert.deepEqual(calls, ['111111111']);
  assert.equal(
    db.prepare('SELECT baseline_status s FROM registry_entry_state').get().s,
    'building',
  );

  // The declarations name a company that never won a contract.
  db.exec("INSERT INTO registry_requested_companies VALUES('333333333','d:1','ТРИ');");

  // Catch-up pass: the same open baseline, the requested partida read, and only now accepted.
  assert.equal(await importRegistry(d1, client, { runId: 'r' }), 1);
  assert.deepEqual(calls, ['111111111', '333333333']);
  assert.equal(db.prepare('SELECT baseline_status s FROM registry_entry_state').get().s, 'ready');
  db.close();
});

test('a resumed catch-up reuses search checkpoints from the slot', async (t) => {
  const { slotFlusher } = await import('../rebuild-slot.mjs');
  const migrated = () => {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    for (const f of readdirSync('packages/db/migrations').sort())
      if (f.endsWith('.sql')) db.exec(readFileSync(`packages/db/migrations/${f}`, 'utf8'));
    return db;
  };
  const db = migrated();
  const slot = migrated();
  const flush = slotFlusher('slot', db, (_label, sql) => slot.exec(sql));
  const scope =
    "INSERT INTO registry_requested_names VALUES ('ТЕСТОВО ИМЕ','decl:fixture','ТЕСТОВО ИМЕ')";
  const eik = '000000401';
  db.exec(scope);
  const options = { runId: 'run-test', searchPaceMs: 0 };
  await assert.rejects(
    importRegistry(
      d1FromSqlite(db),
      {
        searchCompanyName: async () => ({ total: 1, pagesRead: 1, outcome: 'found', eiks: [eik] }),
        deed: () => assert.fail('interrupted before deeds'),
      },
      {
        ...options,
        onSearchBatch: async (keys) => {
          await flush.searches(keys);
          throw new Error('interrupted after checkpoint');
        },
      },
    ),
    /interrupted after checkpoint/,
  );
  assert.equal(slot.prepare('SELECT count(*) n FROM registry_requested_names').get().n, 0);
  assert.equal(
    slot.prepare('SELECT outcome FROM registry_company_searches').get().outcome,
    'found',
  );
  assert.equal(slot.prepare('SELECT eik FROM registry_company_hits').get().eik, eik);
  slot.exec(scope); // The declaration loader regenerates the current requests on resume.
  const calls = [];
  const read = await importRegistry(
    d1FromSqlite(slot),
    {
      searchCompanyName: () => assert.fail('cached name must not be searched again'),
      deed: async (requested) => (calls.push(requested), { status: 'absent' }),
    },
    options,
  );
  assert.equal(read, 1);
  assert.deepEqual(calls, [eik]);
});

// The rebuild sends each batch of partidas into the slot as it is read (scripts/rebuild-slot.mjs), and a
// build resumed after the register takes the register from the slot alone: the import's own batches must
// reach the slot as they are, the person a partida names included.
test('the import’s batches reach the slot as the local build holds them, the people included', async () => {
  const { slotFlusher } = await import('../rebuild-slot.mjs');
  const migrated = () => {
    const db = new DatabaseSync(':memory:');
    for (const f of readdirSync('packages/db/migrations').sort())
      if (f.endsWith('.sql')) db.exec(readFileSync(`packages/db/migrations/${f}`, 'utf8'));
    return db;
  };
  const db = migrated();
  const slot = migrated();
  db.exec(`
    INSERT INTO authorities (id, name) VALUES ('a:1','Община Тест');
    INSERT INTO tenders (id, source_id, title, authority_id, procedure_type) VALUES ('t:1','u','Т','a:1','открита');
    INSERT INTO bidders (id, name, bulstat, eik_normalized, eik_valid, kind) VALUES
      ('eik:000000019','ТЕСТ ГРУП ЕООД','000000019','000000019',1,'company');
    INSERT INTO contracts (id, tender_id, bidder_id, amount, currency, signed_at, contract_number, amount_eur) VALUES
      ('c:1','t:1','eik:000000019',1,'EUR','2024-01-01','1',1);`);
  const indent = 'e'.repeat(64);
  const body = {
    uic: '000000019',
    name: 'ТЕСТ ГРУП ЕООД',
    status: 'N',
    guid: 'g',
    legalForm: 'EOOD',
    subDeeds: [
      {
        subUic: '0014',
        subUicType: 'MainCircumstances',
        status: 'A',
        fields: [
          {
            fieldIdent: '00070',
            element: 'Managers',
            operation: 'Add',
            entryNumber: '20200101100000',
            actionDate: '2020-01-01T10:00:00',
            entryDate: '2020-01-01T10:00:00',
            value: {
              Manager: [
                {
                  RecordID: '1',
                  Person: { Indent: indent, IndentType: 'EGN', Name: 'Петър Иванов Тестов' },
                },
              ],
            },
          },
        ],
      },
    ],
  };
  const client = {
    deed: async () => ({ status: 'ok', deed: { deed: body, deedActualState: body } }),
  };
  const flush = slotFlusher('slot', db, (_label, sql) => slot.exec(sql));
  assert.equal(
    await importRegistry(d1FromSqlite(db), client, { runId: 'r', complete: false, onBatch: flush }),
    1,
  );
  const rows = (from, table) =>
    from
      .prepare(`SELECT * FROM "${table}"`)
      .all()
      .map((r) => JSON.stringify(r))
      .sort();
  const registry = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'registry_%'")
    .all()
    .map((r) => r.name);
  for (const table of registry) assert.deepEqual(rows(slot, table), rows(db, table), table);
  assert.equal(slot.prepare('SELECT COUNT(*) n FROM registry_roles').get().n, 1);
  // The name the person page looks the person up by.
  assert.equal(
    slot.prepare('SELECT name FROM registry_persons WHERE indent = ?').get(indent)?.name,
    'Петър Иванов Тестов',
  );
  db.close();
  slot.close();
});
