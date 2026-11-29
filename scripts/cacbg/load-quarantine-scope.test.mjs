// Quarantined declaration registry-scope retention through load.mjs + audit.mjs.
// When a registry_alias declaration is re-quarantined during Pass-2 convergence after its companies
// were already searched or fetched, load.mjs keeps only those already-found searches and already-read
// EIKs in scope — never triggering new searches for ordinary quarantined declarations.
// Run: node --import ./scripts/cacbg/register-ts.mjs --test scripts/cacbg/load-quarantine-scope.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { seedVerdicts } from './tr-fixture.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');

function setupFixture({ includeQuarantine = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cacbg-quarantine-scope-'));
  const dbPath = path.join(dir, 'work.sqlite');
  const trDb = path.join(dir, 'tr-cache.sqlite');
  const trRaw = path.join(dir, 'tr-deeds');
  const staging = path.join(dir, 'staging');
  fs.mkdirSync(staging, { recursive: true });

  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE bidders(id TEXT PRIMARY KEY, name TEXT, eik_normalized TEXT, eik_valid INT, settlement TEXT, ownership_kind TEXT);
    CREATE TABLE authorities(id TEXT PRIMARY KEY, name TEXT, type TEXT, type_group TEXT);
    CREATE TABLE tenders(id TEXT PRIMARY KEY, authority_id TEXT);
    CREATE TABLE contracts(id TEXT PRIMARY KEY, tender_id TEXT, bidder_id TEXT, signed_at TEXT, amount_eur REAL);
    INSERT INTO authorities VALUES ('auth:1','ВЕДОМСТВО ТЕСТ','Местен орган','община');
    INSERT INTO tenders VALUES ('t1','auth:1');
    CREATE TABLE registry_deeds(eik TEXT PRIMARY KEY, name TEXT, legal_form TEXT, outcome TEXT);
    CREATE TABLE state_owned_eik(eik TEXT PRIMARY KEY, ownership_kind TEXT, canonical_name TEXT);
    CREATE TABLE public_owned_eik(eik TEXT PRIMARY KEY, ownership_kind TEXT);
  `);
  for (const m of [
    '0003_related_persons_foundation',
    '0009_interest_link_evidence',
    '0013_registry',
    '0017_registry_identity_observations',
    '0032_registry_company_name_search',
  ])
    db.exec(fs.readFileSync(path.join(ROOT, `packages/db/migrations/${m}.sql`), 'utf8'));

  db.exec(`
    INSERT INTO registry_deeds VALUES
      ('999000101', 'ТЕСТ АКТИВНА', 'EOOD', 'ok'),
      ('999000102', 'ТЕСТ КАРАНТИНА НАМЕРЕНА', 'EOOD', 'ok'),
      ('999000103', 'ТЕСТ КАРАНТИНА НАМЕРЕНА', 'OOD', 'ok'),
      ('999000104', 'ТЕСТ ПРОЗА', 'OOD', 'ok'),
      ('999000105', 'ТЕСТ ЕИК ПРОЧЕТЕН', 'OOD', 'ok'),
      ('999000107', NULL, NULL, 'not_found');
    INSERT INTO registry_company_searches VALUES
      ('ТЕСТ АКТИВНА', '2026-11-29T00:00:00Z', 1, 1, 'found'),
      ('ТЕСТ КАРАНТИНА НАМЕРЕНА', '2026-11-29T00:00:00Z', 2, 1, 'found'),
      ('ТЕСТ ПРОЗА', '2026-11-29T00:00:00Z', 1, 1, 'found'),
      ('ТЕСТ КАРАНТИНА ПРАЗНА', '2026-11-29T00:00:00Z', 0, 1, 'empty'),
      ('ТЕСТ КАРАНТИНА НЕПЪЛНА', '2026-11-29T00:00:00Z', 50, 1, 'incomplete'),
      ('НЯМА', '2026-11-29T00:00:00Z', 1, 1, 'found');
    INSERT INTO registry_company_hits VALUES
      ('ТЕСТ АКТИВНА', '999000101'),
      ('ТЕСТ КАРАНТИНА НАМЕРЕНА', '999000102'),
      ('ТЕСТ КАРАНТИНА НАМЕРЕНА', '999000103'),
      ('ТЕСТ ПРОЗА', '999000104');
  `);
  db.close();

  const activeHolding = {
    folder: '2025',
    xmlFile: 'active.xml',
    year: '2024',
    template: 'assets',
    category: 'Кметове и общински съветници',
    institution: 'Община Тест',
    work: 'Община Тест',
    person: 'Иван Петров Тестов',
    position: 'Общински съветник',
    entity: 'ТЕСТ АКТИВНА ЕООД',
    kind: 'shares',
    detail: '',
    timing: 'annual',
    seat: '',
    holderRelation: 'self',
    controlHash: 'ACT1',
  };
  fs.writeFileSync(path.join(staging, 'holdings.jsonl'), JSON.stringify(activeHolding) + '\n');
  fs.writeFileSync(path.join(staging, 'related.jsonl'), '');
  fs.writeFileSync(path.join(staging, 'registry-requests.jsonl'), '');
  fs.writeFileSync(
    path.join(staging, 'filings.jsonl'),
    JSON.stringify({
      folder: '2025',
      xmlFile: 'active.xml',
      year: '2024',
      template: 'assets',
      person: 'Иван Петров Тестов',
      institution: 'Община Тест',
      category: 'Кметове и общински съветници',
      work: 'Община Тест',
      position: 'Общински съветник',
      controlHash: 'ACT1',
      sourceHash: 'a'.repeat(64),
      declarationType: 'Annualy',
    }) + '\n',
  );
  if (includeQuarantine) {
    fs.writeFileSync(
      path.join(staging, 'source-quarantine.jsonl'),
      [
        {
          folder: '2025',
          xmlFile: 'q1.xml',
          reason: 'declarant_mismatch',
          entities: [
            'ТЕСТ КАРАНТИНА НАМЕРЕНА ЕООД',
            'ТЕСТ КАРАНТИНА ПРАЗНА ЕООД',
            'ТЕСТ КАРАНТИНА НЕТЪРСЕНА ЕООД',
            'ТЕСТ КАРАНТИНА НЕПЪЛНА ЕООД',
            '2 дружествени дяла на „ТЕСТ ПРОЗА“ ООД',
            'ТЕСТ ЕИК ПРОЧЕТЕН ООД, ЕИК 999000105',
            'ТЕСТ ЕИК НЕПРОЧЕТЕН ООД, ЕИК 999000106',
            'ТЕСТ ЕИК НЕНАМЕРЕН ООД, ЕИК 999000107',
            'НЯМА',
          ],
        },
        {
          folder: '2025',
          xmlFile: 'q2.xml',
          reason: 'missing_declarant',
        },
      ]
        .map((r) => JSON.stringify(r))
        .join('\n') + '\n',
    );
  }

  seedVerdicts({ workDb: dbPath, staging, trDb, registryFor: () => null });
  return { dir, dbPath, trDb, trRaw, staging };
}

function runScript(script, { dbPath, staging, trDb, trRaw }, args = [], env = {}) {
  return execFileSync(
    process.execPath,
    ['--import', path.join(HERE, 'register-ts.mjs'), path.join(HERE, script), ...args],
    {
      cwd: ROOT,
      env: {
        ...process.env,
        CACBG_DB: dbPath,
        CACBG_STAGING: staging,
        TR_CACHE_DB: trDb,
        TR_RAW_DIR: trRaw,
        ...env,
      },
      stdio: 'pipe',
      encoding: 'utf8',
    },
  );
}

test('retains only already-found quarantined search names and already-read EIKs and passes rebuild audit', () => {
  const ctx = setupFixture({ includeQuarantine: true });
  try {
    // Both --emit-candidates and full load must retain identical quarantined scope entries.
    for (const args of [['--emit-candidates'], []]) {
      runScript('load.mjs', ctx, args);
      const db = new DatabaseSync(ctx.dbPath, { readOnly: true });
      try {
        const names = db
          .prepare(
            'SELECT name_key, declaration_id, declared_name FROM registry_requested_names ORDER BY name_key, declaration_id',
          )
          .all()
          .map((r) => ({ ...r }));
        assert.deepEqual(names, [
          {
            name_key: 'ТЕСТ АКТИВНА',
            declaration_id: 'decl:2025:active.xml',
            declared_name: 'ТЕСТ АКТИВНА ЕООД',
          },
          {
            name_key: 'ТЕСТ КАРАНТИНА НАМЕРЕНА',
            declaration_id: 'quarantine:2025:q1.xml',
            declared_name: 'ТЕСТ КАРАНТИНА НАМЕРЕНА ЕООД',
          },
          {
            name_key: 'ТЕСТ ПРОЗА',
            declaration_id: 'quarantine:2025:q1.xml',
            declared_name: '2 дружествени дяла на „ТЕСТ ПРОЗА“ ООД',
          },
        ]);

        const companies = db
          .prepare(
            'SELECT eik, declaration_id, declared_name FROM registry_requested_companies ORDER BY eik, declaration_id',
          )
          .all()
          .map((r) => ({ ...r }));
        assert.deepEqual(companies, [
          {
            eik: '999000105',
            declaration_id: 'quarantine:2025:q1.xml',
            declared_name: 'ТЕСТ ЕИК ПРОЧЕТЕН ООД, ЕИК 999000105',
          },
        ]);
      } finally {
        db.close();
      }
    }

    const auditOut = runScript('audit.mjs', ctx, [], { SIGMA_REBUILD: '1' });
    const scopeLine = auditOut
      .split('\n')
      .find((line) => line.includes('"declarations_registry_scope"'));
    assert.ok(scopeLine, `expected declarations_registry_scope event in:\n${auditOut}`);
    assert.deepEqual(JSON.parse(scopeLine).registryScope, {
      unsearchedNames: 0,
      incompleteNames: 0,
      emptyNames: 0,
      historyOnlyDeeds: 0,
    });
  } finally {
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test('fixtures without source-quarantine.jsonl still load cleanly and audit flags out-of-scope deeds', () => {
  const ctx = setupFixture({ includeQuarantine: false });
  try {
    runScript('load.mjs', ctx);
    const db = new DatabaseSync(ctx.dbPath, { readOnly: true });
    try {
      assert.deepEqual(
        db
          .prepare('SELECT name_key, declaration_id FROM registry_requested_names')
          .all()
          .map((r) => ({ ...r })),
        [{ name_key: 'ТЕСТ АКТИВНА', declaration_id: 'decl:2025:active.xml' }],
      );
      assert.equal(db.prepare('SELECT COUNT(*) n FROM registry_requested_companies').get().n, 0);
    } finally {
      db.close();
    }

    assert.throws(
      () => runScript('audit.mjs', ctx, [], { SIGMA_REBUILD: '1' }),
      (err) => /historyOnlyDeeds: 4/.test(String(err.stdout)),
    );
  } finally {
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  }
});
