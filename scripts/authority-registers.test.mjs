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
  }));
  assert.doesNotThrow(() => assertAuthorityRegisters(() => good, 'x'));
  assert.throws(
    () =>
      assertAuthorityRegisters(
        () => [
          { ...good[0], unknown: 1, incomplete: 1, altered: 1 },
          { ...good[1], incomplete: 1, altered: 1 },
          { ...good[2], altered: 1 },
          { ...good[0], register: 'other', unknown: 1 },
        ],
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
});

test('ship-domain refuses a work DB with other registers before it calls the target', (t) => {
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
  assert.match(ship(), /work DB: the authority registers cannot be read/);
  const migrations = new URL('../packages/db/migrations/', import.meta.url);
  for (const file of readdirSync(migrations).sort())
    if (file.endsWith('.sql')) db.exec(readFileSync(new URL(file, migrations), 'utf8'));
  assert.match(ship(), /work DB: refusing the authority registers.*\(unknown version\)/);
  db.exec(read('./seed-authority-registers.sql'));
  db.exec("DELETE FROM authority_register_eik WHERE register = 'hospitals'");
  assert.match(ship(), /hospitals \(incomplete\)/);
  assert.equal(existsSync(calls), false, 'the target was not reached');
  // With the expected registers it goes on, and the first call to the target is what stops it here.
  db.exec(read('./seed-authority-registers.sql'));
  assert.doesNotMatch(ship(), /authority registers/);
  assert.match(readFileSync(calls, 'utf8'), /^d1 migrations apply /);
});
