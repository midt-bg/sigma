import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { PUBLIC_BODIES } from './appk-public-enterprises.mjs';
import {
  REGISTERS,
  assertAuthorityRegisters,
  checkedRegister,
  expectedLines,
  isValidEik,
  publicEnterprises,
  seedSql,
} from './authority-registers.mjs';

// Every name and ЕИК below is invented; the control digits hold.
const eik = (body) => [...'0123456789'].map((d) => body + d).find(isValidEik);
const [municipalities] = REGISTERS;
const definition = { ...municipalities, expected: 2 };
const A = { eik: eik('99910001'), name: 'Тест А' };
const B = { eik: eik('99910002'), name: 'Тест Б' };
const read = (name) => readFileSync(new URL(name, import.meta.url), 'utf8');
// What a derive writes down with its categories, by its own statement.
const CATEGORY_BASIS = [
  read('./work-staging-schema.sql').match(
    /^CREATE VIEW IF NOT EXISTS raw_authority_register_versions [\s\S]+?;\n/m,
  )[0],
  read('./normalize-raw.sql').match(/^INSERT INTO authority_category_basis [\s\S]+?;\n/m)[0],
  'DROP VIEW raw_authority_register_versions;',
].join('');

test('the control digits of 9 and 13 digits, with their second weights', () => {
  assert.ok(isValidEik(A.eik) && isValidEik(eik(`${A.eik}001`)));
  assert.equal(isValidEik(`${A.eik.slice(0, 8)}${(Number(A.eik[8]) + 1) % 10}`), false);
  // A body whose first weights leave 10 takes the second ones.
  const second = Array.from({ length: 99 }, (_, i) => `999100${String(i).padStart(2, '0')}`).find(
    (b) => [...b].reduce((s, d, i) => s + (i + 1) * d, 0) % 11 === 10,
  );
  const control = ([...second].reduce((s, d, i) => s + (i + 3) * d, 0) % 11) % 10;
  assert.ok(isValidEik(`${second}${control}`));
  for (const bad of ['', '12345678', `${A.eik}1`, 'ABCDEFGHI'])
    assert.equal(isValidEik(bad), false);
});

test('a register is refused when it is missing, empty, incomplete, duplicated or has a wrong ЕИК', () => {
  const check = (rows, asOf = '2026-01-01') => checkedRegister(definition, { asOf, rows });
  assert.deepEqual(
    check([B, A]).rows.map((r) => r.eik),
    [A.eik, B.eik],
  );
  assert.throws(() => check(undefined), /municipalities: no rows/);
  assert.throws(() => check([]), /no rows/);
  assert.throws(() => check([A]), /1 rows, expected 2/);
  assert.throws(() => check([A, A]), /duplicate ЕИК/);
  assert.throws(() => check([A, { ...B, eik: '999100029' }]), /wrong control digit/);
  assert.throws(() => check([A, { ...B, eik: eik(`${B.eik}001`) }]), /expected length/);
  assert.throws(() => check([A, { ...B, name: ' ' }]), /no name/);
  assert.throws(() => check([A, B], '01.01.2026'), /no date/);
});

test('the enterprises come from the seed of the Agency list, without the bodies kept by hand', () => {
  const { asOf, rows } = publicEnterprises(read('./seed-state-owned.sql'));
  const enterprises = REGISTERS[2];
  assert.equal(rows.length, enterprises.expected);
  const byHand = new Set(PUBLIC_BODIES.map(([e]) => e));
  assert.deepEqual(
    rows.filter((r) => byHand.has(r.eik)),
    [],
  );
  // Regenerating the Agency list without this one leaves the two apart: the committed seed says so here.
  const checked = checkedRegister(enterprises, { asOf, rows });
  const seed = read('./seed-authority-registers.sql');
  assert.ok(seed.endsWith(seedSql([checked]).split('DELETE FROM authority_registers;\n')[1]));
  assert.ok(read('./work-staging-schema.sql').includes(expectedLines([checked])));
});

test('a check outside a derive names every register that is not the expected one', () => {
  const good = REGISTERS.map(({ register }) => ({
    register,
    unknown: 0,
    incomplete: 0,
    altered: 0,
    answers: 3,
    stale: 0,
  }));
  assert.doesNotThrow(() => assertAuthorityRegisters(() => good, 'x'));
  assert.throws(
    () =>
      assertAuthorityRegisters(
        () =>
          [
            { ...good[0], unknown: 1, incomplete: 1, altered: 1 },
            { ...good[1], incomplete: 1, altered: 1 },
            { ...good[2], altered: 1 },
            { ...good[0], register: 'other', unknown: 1 },
          ].map((row) => ({ ...row, answers: 4 })),
        'work DB',
      ),
    /^Error: work DB: .*: municipalities \(unknown version\), hospitals \(incomplete\), public-enterprises \(altered\), other \(unknown version\)$/,
  );
  // An answer that says nothing about a register is no pass: wrangler can answer with no rows, or cut.
  for (const answer of [
    [],
    undefined,
    good.slice(0, 2),
    [good[0], good[0], good[2]],
    [...good.slice(0, 2), { register: 'public-enterprises' }],
    [...good.slice(0, 2), { ...good[2], altered: null }],
    [...good.slice(0, 2), { ...good[2], stale: undefined }],
    good.map((row) => ({ ...row, answers: 4 })),
    good.map(({ answers: _, ...row }) => row),
    [{}],
  ])
    assert.throws(
      () => assertAuthorityRegisters(() => answer, 'served D1'),
      /^Error: served D1: the check of the authority registers gave no full answer for all 3$/,
    );
  assert.throws(
    () =>
      assertAuthorityRegisters(() => {
        throw new Error('no such table: authority_registers');
      }, 'work DB'),
    /cannot be read \(apply the migrations first\): no such table/,
  );
  // Other registers behind the stored categories matter only to a database that is about to be served.
  const old = () => good.map((row) => ({ ...row, stale: 1 }));
  assert.doesNotThrow(() => assertAuthorityRegisters(old, 'served D1'));
  assert.throws(
    () => assertAuthorityRegisters(old, 'work DB', { categories: true }),
    /^Error: work DB: the authority categories came from other registers than this code expects/,
  );
});

const migrated = (db) => {
  const migrations = new URL('../packages/db/migrations/', import.meta.url);
  for (const file of readdirSync(migrations).sort())
    if (file.endsWith('.sql')) db.exec(readFileSync(new URL(file, migrations), 'utf8'));
};

test('an answer cut anywhere is refused, also when all that is missing is a register no code knows', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  migrated(db);
  db.exec(read('./seed-authority-registers.sql'));
  const whole = (sql) => db.prepare(sql).all();
  assert.doesNotThrow(() => assertAuthorityRegisters(whole, 'served D1'));
  db.exec(
    "INSERT INTO authority_registers VALUES ('test', 'Тест', 'https://example.test', '2026-12-28', 0)",
  );
  assert.throws(() => assertAuthorityRegisters(whole, 'served D1'), /: test \(unknown version\)$/);
  for (const rows of [1, 2, 3])
    assert.throws(
      () => assertAuthorityRegisters((sql) => whole(sql).slice(0, rows), 'served D1'),
      /gave no full answer for all 3$/,
      `${rows} of 4 rows`,
    );
});

/** A work DB and `ship-domain` from it, against a target that writes its calls down and fails. */
function shipping(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ship-registers-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const calls = join(dir, 'calls.log');
  writeFileSync(join(dir, 'wrangler'), `#!/bin/sh\necho "$@" >> '${calls}'\nexit 1\n`);
  chmodSync(join(dir, 'wrangler'), 0o755);
  const workDb = join(dir, 'work.sqlite');
  const ship = () => {
    const r = spawnSync(process.execPath, ['scripts/ship-domain.mjs', `--work-db=${workDb}`], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      encoding: 'utf8',
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
    });
    assert.notEqual(r.status, 0);
    return r.stderr;
  };
  const db = new DatabaseSync(workDb);
  t.after(() => db.close());
  return { db, calls, ship };
}

test('ship-domain refuses a work DB with other registers before it calls the target', (t) => {
  const { db, calls, ship } = shipping(t);
  assert.match(ship(), /work DB: the authority registers cannot be read/);
  migrated(db);
  assert.match(ship(), /work DB: refusing the authority registers.*\(unknown version\)/);
  db.exec(read('./seed-authority-registers.sql'));
  db.exec("DELETE FROM authority_register_eik WHERE register = 'hospitals'");
  assert.match(ship(), /hospitals \(incomplete\)/);
  // The expected registers, but the categories were worked out before them or from others.
  db.exec(read('./seed-authority-registers.sql'));
  assert.match(ship(), /work DB: the authority categories came from other registers/);
  db.exec("INSERT INTO authority_category_basis VALUES (1, 'hospitals 2020-01-01 1')");
  assert.match(ship(), /work DB: the authority categories came from other registers/);
  assert.equal(existsSync(calls), false, 'the target was not reached');
  // With both it goes on, and the first call to the target is what stops it here.
  db.exec(CATEGORY_BASIS);
  assert.doesNotMatch(ship(), /authority registers/);
  assert.match(readFileSync(calls, 'utf8'), /^d1 migrations apply /);
});

test('ship-domain refuses a full build cut after its contracts before it calls the target', (t) => {
  const { db, calls, ship } = shipping(t);
  migrated(db);
  db.exec(read('./work-staging-schema.sql'));
  db.exec(read('./seed-authority-registers.sql'));
  db.exec(`INSERT INTO raw_contracts (source, fetched_at, unp, contract_number, contract_date, published_at,
      authority_eik, authority_name, authority_type, procurement_subject, signing_value, currency,
      contractor_eik, contractor_name)
    VALUES ('eop:contracts:2026-06-01', '2026-06-01', 'TEST', 'C-TEST', '2026-06-01', '2026-06-01',
      '${eik('99910020')};${eik('99910021')}', 'Тест Едно;Тест Две', 'Публичноправна организация', 'Тест',
      1000, 'EUR', '', 'ТЕСТ ГРУП ЕООД')`);
  const build = read('./normalize-raw.sql');
  const count = (table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
  const at = (marker) => {
    const end = build.indexOf(marker);
    assert.notEqual(end, -1, marker);
    db.exec(build.slice(0, end));
  };
  for (const [marker, links, freshness] of [
    ['-- Every joint contract is linked', 0, 0],
    ['INSERT INTO data_freshness', 2, 0],
    ['CREATE TABLE IF NOT EXISTS pipeline_stats', 2, 1],
    ['DROP TABLE contractor_identity;\nDROP TABLE joint_tender_leads', 2, 1],
  ]) {
    at(marker);
    assert.deepEqual(
      ['contracts', 'contract_co_authorities', 'data_freshness'].map(count),
      [1, links, freshness],
      marker,
    );
    assert.match(ship(), /work DB: the authority categories came from other registers/, marker);
    assert.equal(existsSync(calls), false, `the target was not reached: ${marker}`);
  }
  // Finished, it goes on: the first call to the target is what stops it here.
  db.exec(build);
  assert.doesNotMatch(ship(), /authority registers|authority categories/);
  const reached = readFileSync(calls, 'utf8');
  assert.match(reached, /^d1 migrations apply /);
  // The next build of the same file, cut: the versions of the finished one are gone.
  at('-- Every joint contract is linked');
  assert.match(ship(), /work DB: the authority categories came from other registers/);
  assert.equal(readFileSync(calls, 'utf8'), reached);
});
