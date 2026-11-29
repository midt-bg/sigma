// audit.mjs is the independent libel gate over PUBLISHED interest_links. ADR-0028 made declared_eik
// links publish as tier A_eik — deterministic by the declarant-provided ЕИК, even behind a name shared by
// >1 winner. The gate's invariant A ("the name key resolves to EXACTLY ONE valid ЕИК") is legitimately
// violated by such a link, so for A_eik it is REPLACED by two checks that keep the gate just as strong:
//   A_eik_not_winner    — the published ЕИК must be a valid winner BEARING that name-key (not a stray ЕИК).
//   A_eik_no_provenance — a declaration by the person must carry that ЕИК AND the winner name (the
//                         double-lock load.mjs required) — re-proven here so a loader bug can't smuggle a
//                         fabricated attach past the gate.
// These tests pin: (1) a colliding-name A_eik link with a real double-lock PASSES (was a false A_multi_eik);
// (2) a stray-ЕИК A_eik link is caught; (3) a provenance-less A_eik link is caught; (4) a NON-A_eik
// (name-based) colliding link STILL fails A_multi_eik — the relaxation must not weaken the name gate.
// Run: node --import ./scripts/cacbg/register-ts.mjs --test scripts/cacbg/audit.test.mjs
import { test, after } from 'node:test';
import { RULES_VERSION } from '../tr/evidence.mjs';
import { CONTINUITY_RULE } from './declaration-continuity.mjs';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const { companyNameKey: K } = await import('../../packages/shared/src/company-name-key.ts');
const dirs = [];

// Build a fixture DB (bidders + declarations + declared_interests + interest_links), run audit.mjs against
// it as a subprocess, and return { threw, out } — threw=true iff the audit exited non-zero (a hard finding).
function buildAndAudit({
  bidders,
  decls = [],
  dis = [],
  links,
  seals = [],
  snapshot = null,
  history = [],
  extraSql = '',
  inventory = [],
  rebuild = false,
}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cacbg-audit-'));
  dirs.push(dir);
  const DB = path.join(dir, 'fixture.sqlite');
  const staging = path.join(dir, 'staging');
  fs.mkdirSync(staging, { recursive: true });
  // The pre-wipe export load.mjs writes before it drops the CACBG tables. Absent === a first run.
  if (snapshot)
    fs.writeFileSync(path.join(staging, 'published-snapshot.json'), JSON.stringify(snapshot));
  if (inventory.length)
    fs.writeFileSync(
      path.join(staging, 'inventory-conflicts.jsonl'),
      inventory.map((r) => JSON.stringify(r)).join('\n'),
    );
  const db = new DatabaseSync(DB);
  db.exec(`
    CREATE TABLE bidders(id TEXT PRIMARY KEY, name TEXT, eik_normalized TEXT, eik_valid INT);
    CREATE TABLE declarations(id TEXT PRIMARY KEY, person_id TEXT);
    CREATE TABLE declared_interests(id INTEGER PRIMARY KEY, declaration_id TEXT, entity_raw TEXT);
    CREATE TABLE interest_links(
      id TEXT PRIMARY KEY, link_key TEXT, person_id TEXT, eik TEXT, entity_key TEXT, match_method TEXT,
      publish_tier TEXT, bidder_id TEXT, relation TEXT, contemporaneous INT, contract_value_eur REAL, status TEXT);
    -- The evidence seal (#279, migration 0006). The audit LEFT JOINs it, so it must exist even when a
    -- case deliberately leaves a link unsealed — an unsealed published link is itself a finding.
    CREATE TABLE interest_link_evidence(
      link_key TEXT PRIMARY KEY, evidence_kind TEXT, registry_role TEXT, matched_fact TEXT,
      entry_number TEXT, entry_date TEXT, lookup_date TEXT, rules_version TEXT, live_status TEXT);
    ${bidders.map((b) => `INSERT INTO bidders VALUES (${b});`).join('\n')}
    ${decls.map((d) => `INSERT INTO declarations VALUES (${d});`).join('\n')}
    ${dis.map((d) => `INSERT INTO declared_interests(declaration_id, entity_raw) VALUES (${d});`).join('\n')}
    ${links.map((l) => `INSERT INTO interest_links VALUES (${l});`).join('\n')}
    ${seals.map((e) => `INSERT INTO interest_link_evidence(link_key,evidence_kind,registry_role,matched_fact,lookup_date,rules_version,live_status) VALUES (${e});`).join('\n')}
    ALTER TABLE interest_links ADD COLUMN first_declared_year TEXT DEFAULT '2021';
    ALTER TABLE interest_links ADD COLUMN last_declared_year TEXT DEFAULT '2021';
    CREATE TABLE interest_link_history(link_key TEXT, later_declaration_year TEXT, registry_role_ended_on TEXT);
    ${history.map((h) => `INSERT INTO interest_link_history VALUES (${h});`).join('\n')}
  `);
  if (extraSql) db.exec(extraSql);
  db.close();

  let threw = false;
  let out = '';
  try {
    out = execFileSync(
      'node',
      ['--import', path.join(HERE, 'register-ts.mjs'), path.join(HERE, 'audit.mjs')],
      {
        cwd: ROOT,
        env: {
          ...process.env,
          CACBG_DB: DB,
          CACBG_STAGING: staging,
          SIGMA_REBUILD: rebuild ? '1' : '',
        },
        encoding: 'utf8',
        stdio: 'pipe',
      },
    );
  } catch (e) {
    threw = true; // execFileSync throws on non-zero exit (a hard finding fired)
    out = `${e.stdout ?? ''}${e.stderr ?? ''}`;
  }
  const withheldFile = path.join(staging, 'audit-withheld.json');
  const withheld = fs.existsSync(withheldFile) ? JSON.parse(fs.readFileSync(withheldFile)) : null;
  return { threw, out, withheld };
}

after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

// Two real winners fold to the same name key but carry distinct valid ЕИК → the "colliding name" case.
const COLLIDING_BIDDERS = [`'b1','„ОБЩ" ЕООД','100000001',1`, `'b2','ОБЩ ЕООД','200000002',1`];
const KEY = K('„ОБЩ" ЕООД'); // == K('ОБЩ ЕООД') — the shared key both winners map to

const registryMigrations = ['0013_registry.sql', '0017_registry_identity_observations.sql']
  .map((file) => fs.readFileSync(path.join(ROOT, 'packages/db/migrations', file), 'utf8'))
  .join('\n');
const companySearchMigration = fs.readFileSync(
  path.join(ROOT, 'packages/db/migrations/0032_registry_company_name_search.sql'),
  'utf8',
);

const scopeFixture = `
  ${registryMigrations}
  ${companySearchMigration}
  CREATE TABLE contracts (bidder_id TEXT);
  INSERT INTO contracts VALUES ('winner'), ('invalid');
  INSERT INTO registry_requested_names VALUES
    ('ТЕСТ ТЪРСЕНЕ','fixture-1','ТЕСТ ТЪРСЕНЕ ЕООД'),
    ('ТЕСТ ТЪРСЕНЕ','fixture-2','ТЕСТ ТЪРСЕНЕ ЕООД'),
    ('ТЕСТ БЕЗ РЕЗУЛТАТ','fixture-1','ТЕСТ БЕЗ РЕЗУЛТАТ ЕООД'),
    ('ТЕСТ БЕЗ РЕЗУЛТАТ','fixture-2','ТЕСТ БЕЗ РЕЗУЛТАТ ЕООД'),
    ('ТЕСТ ПОПАДЕНИЕ','fixture-1','ТЕСТ ПОПАДЕНИЕ ЕООД');
  INSERT INTO registry_company_searches VALUES
    ('ТЕСТ БЕЗ РЕЗУЛТАТ','2026-11-01',0,1,'empty'),
    ('ТЕСТ ПОПАДЕНИЕ','2026-11-01',1,1,'found'),
    ('ТЕСТ СТАРО ИМЕ','2026-11-01',2,1,'incomplete');
  INSERT INTO registry_requested_companies VALUES ('999000102','fixture-1','ТЕСТ ПО ЕИК ЕООД');
  INSERT INTO registry_company_hits VALUES
    ('ТЕСТ ПОПАДЕНИЕ','999000103'),
    ('ТЕСТ СТАРО ИМЕ','999000104');
  INSERT INTO registry_deeds (eik,outcome,fetched_at) VALUES
    ('999000101','ok','2026-11-01'),
    ('999000102','ok','2026-11-01'),
    ('999000103','ok','2026-11-01'),
    ('999000104','ok','2026-11-01'),
    ('999000105','ok','2026-11-01'),
    ('999000106','ok','2026-11-01'),
    ('999000107','absent','2026-11-01');
`;

function auditRegistryScope({ rebuild = false, changes = '' } = {}) {
  const result = buildAndAudit({
    bidders: [
      "'winner','ТЕСТ ИЗПЪЛНИТЕЛ ЕООД','999000101',1",
      "'contractless','ТЕСТ БЕЗ ДОГОВОР ЕООД','999000105',1",
      "'invalid','ТЕСТ НЕВАЛИДЕН ЕИК ЕООД','999000106',0",
    ],
    links: [],
    extraSql: scopeFixture + changes,
    rebuild,
  });
  const event = result.out
    .split('\n')
    .find((line) => line.startsWith('{"event":"declarations_registry_scope",'));
  assert.ok(event, result.out);
  return { ...result, registryScope: JSON.parse(event).registryScope };
}

test('audit omits registry scope for databases without migration 0032', () => {
  const result = buildAndAudit({ bidders: [], links: [], extraSql: registryMigrations });
  assert.equal(result.threw, false, result.out);
  assert.doesNotMatch(result.out, /registryScope/);
});

test('steady-state registry audit reports distinct names and history-only deeds without blocking', () => {
  const result = auditRegistryScope();
  assert.deepEqual(result.registryScope, {
    unsearchedNames: 1,
    incompleteNames: 0,
    emptyNames: 1,
    historyOnlyDeeds: 3,
  });
  assert.equal(result.threw, false, result.out);
  assert.equal(result.withheld, null);
});

test('a currently requested name with incomplete results is a structural finding', () => {
  const result = auditRegistryScope({
    changes: `INSERT INTO registry_company_searches
      VALUES ('ТЕСТ ТЪРСЕНЕ','2026-11-01',2,1,'incomplete');`,
  });
  assert.equal(result.registryScope.incompleteNames, 1);
  assert.equal(result.threw, true, result.out);
  assert.match(result.out, /incompleteNames: 1/);
  assert.deepEqual(result.withheld, { links: [], structural: 1 });
});

const searchRemainingName = `INSERT INTO registry_company_searches
  VALUES ('ТЕСТ ТЪРСЕНЕ','2026-11-01',0,1,'empty');`;
const removeHistoryOnly = `DELETE FROM registry_deeds
  WHERE eik IN ('999000104','999000105','999000106');`;

test('a rebuild audit blocks on unsearched names even when there are no history-only deeds', () => {
  const result = auditRegistryScope({ rebuild: true, changes: removeHistoryOnly });
  assert.equal(result.threw, true, result.out);
  assert.match(result.out, /\[\-\] unsearchedNames: 1/);
  assert.deepEqual(result.withheld, { links: [], structural: 1 });
});

test('a rebuild audit blocks on history-only deeds even when every name has been searched', () => {
  const result = auditRegistryScope({ rebuild: true, changes: searchRemainingName });
  assert.equal(result.threw, true, result.out);
  assert.match(result.out, /\[\-\] historyOnlyDeeds: 3/);
  assert.deepEqual(result.withheld, { links: [], structural: 1 });
});

test('a rebuild audit passes with all searches complete and all read deeds in scope', () => {
  const result = auditRegistryScope({
    rebuild: true,
    changes: searchRemainingName + removeHistoryOnly,
  });
  assert.deepEqual(result.registryScope, {
    unsearchedNames: 0,
    incompleteNames: 0,
    emptyNames: 2,
    historyOnlyDeeds: 0,
  });
  assert.equal(result.threw, false, result.out);
  assert.equal(result.withheld, null);
});

test('history requires dated provenance and never overrides a withholding evidence verdict', () => {
  for (const [kind, live, history, axis] of [
    ['confirmed', 'terminated', [`'p1|100000001','2022',NULL`], null],
    ['confirmed', 'terminated', [], 'H_missing_history'],
    ['confirmed', 'terminated', [`'p1|100000001','2020',NULL`], 'H_later_declaration'],
    ['confirmed', 'live', [`'p1|100000001',NULL,'2022-01-01'`], 'H_registry_period'],
    ['unknown', 'terminated', [`'p1|100000001','2022',NULL`], 'C_withholding_evidence'],
    ['refuted', 'terminated', [`'p1|100000001','2022',NULL`], 'C_withholding_evidence'],
  ]) {
    const { threw, out } = buildAndAudit({
      bidders: [`'b1','„ОБЩ" ЕООД','100000001',1`],
      links: [
        `'il1','p1|100000001','p1','100000001','${KEY}','exact_name_key','${kind}','b1','owns',0,1000,'published'`,
      ],
      seals: [`'p1|100000001','${kind}',NULL,NULL,'2026-08-05','${RULES_VERSION}','${live}'`],
      history,
    });
    assert.equal(threw, Boolean(axis), out);
    if (axis) assert.ok(out.includes(axis), out);
  }
});

test('A_eik behind a colliding name, backed by a real ЕИК+name double-lock, PASSES the gate', () => {
  const { threw, out } = buildAndAudit({
    bidders: COLLIDING_BIDDERS,
    decls: [`'d1','p1'`],
    // the declarant wrote BOTH the ЕИК and the фирма → the double-lock the loader required
    dis: [`'d1','„ОБЩ" ЕООД, ЕИК 100000001'`],
    links: [
      `'il1','p1|100000001','p1','100000001','${KEY}','declared_eik','confirmed','b1','owns',0,1000,'published'`,
    ],
    seals: [`'p1|100000001','confirmed',NULL,'eik','2026-08-05','tr-rules-1','live'`],
  });
  assert.equal(
    threw,
    false,
    'a valid A_eik link must not fail the gate — the ЕИК disambiguates the collision',
  );
  assert.equal(/A_multi_eik/.test(out), false, 'the old single-ЕИК rule must not fire for A_eik');
  assert.equal(/hard findings: 0/.test(out), true, 'zero hard findings expected');
});

test('A_eik published on a ЕИК that is NOT a winner bearing the name key → A_eik_not_winner (hard)', () => {
  const { threw, out } = buildAndAudit({
    // b3 is a valid bidder, but its name folds to a DIFFERENT key — so 300000003 is not among KEY's winners
    bidders: [...COLLIDING_BIDDERS, `'b3','ДРУГ ЕООД','300000003',1`],
    decls: [`'d1','p1'`],
    dis: [`'d1','„ОБЩ" ЕООД, ЕИК 300000003'`],
    // entity_key claims the colliding name, but the published eik/bidder is the unrelated 300000003
    links: [
      `'il1','p1|300000003','p1','300000003','${KEY}','declared_eik','confirmed','b3','owns',0,1000,'published'`,
    ],
    seals: [`'p1|300000003','confirmed',NULL,'eik','2026-08-05','tr-rules-1','live'`],
  });
  assert.equal(threw, true, 'a stray-ЕИК A_eik link must fail the gate');
  assert.equal(
    /A_eik_not_winner/.test(out),
    true,
    'the published ЕИК is not a winner for this name key',
  );
});

test('A_eik with no declaration carrying its ЕИК+name → A_eik_no_provenance (hard)', () => {
  const { threw, out } = buildAndAudit({
    bidders: [`'b1','„ОБЩ" ЕООД','100000001',1`], // single winner: old invariant A would have passed
    decls: [`'d1','p1'`],
    dis: [`'d1','нещо съвсем друго без ЕИК'`], // no ЕИК, no фирма → the double-lock cannot be re-proven
    links: [
      `'il1','p1|100000001','p1','100000001','${K('„ОБЩ" ЕООД')}','declared_eik','confirmed','b1','owns',0,1000,'published'`,
    ],
    seals: [`'p1|100000001','confirmed',NULL,'eik','2026-08-05','tr-rules-1','live'`],
  });
  assert.equal(
    threw,
    true,
    'an A_eik link whose double-lock cannot be re-proven must fail the gate',
  );
  assert.equal(
    /A_eik_no_provenance/.test(out),
    true,
    'the ЕИК+name double-lock is missing from any declaration',
  );
});

test('a NON-A_eik (name-based) colliding link STILL fails A_multi_eik — the name gate is untouched', () => {
  const { threw, out } = buildAndAudit({
    bidders: COLLIDING_BIDDERS,
    // exact_name_key published on a name that maps to 2 ЕИК — exactly what the gate must keep rejecting
    links: [
      `'il1','p1|100000001','p1','100000001','${KEY}','exact_name_key','document','b1','owns',0,1000,'published'`,
    ],
    seals: [
      `'p1|100000001','document','owner','role:owner:CR_F_19_L','2026-08-05','tr-rules-1','live'`,
    ],
  });
  assert.equal(threw, true, 'a name-based colliding published link must still fail');
  assert.equal(/A_multi_eik/.test(out), true, 'invariant A still fires for non-A_eik links');
});

// ── C: evidence honesty (#279, ADR-0033) ─────────────────────────────────────────────────────────
// The axis that used to re-derive name distinctiveness now re-derives the PUBLISHING rule, because the
// publishing rule changed: identity rests on a registry fact, and nameDistinctiveness survives only as
// a withholding filter inside the loader. Re-checking distinctiveness here would assert a rule that is
// no longer in force — a test that passes while guarding nothing.
test('a published link with NO evidence seal is a hard finding', () => {
  const { threw, out } = buildAndAudit({
    bidders: [`'b1','УНИК ТЕХ 7 ЕООД','100000001',1`],
    links: [
      `'il1','p1|100000001','p1','100000001','${K('УНИК ТЕХ 7 ЕООД')}','exact_name_key','document','b1','owns',0,1000,'published'`,
    ],
    seals: [], // the whole point: nothing sealed it
  });
  assert.equal(threw, true, 'publishing without evidence must fail the gate');
  assert.equal(/C_no_evidence/.test(out), true, out);
});

test('a link published on a WITHHOLDING rung is a hard finding', () => {
  // bar_joint_stock / unknown / outside_tr never publish. If one ever reaches status='published', the
  // loader and the seal disagree and a claim is on the surface that no evidence supports.
  const { threw, out } = buildAndAudit({
    bidders: [`'b1','УНИК ТЕХ 7 ЕООД','100000001',1`],
    links: [
      `'il1','p1|100000001','p1','100000001','${K('УНИК ТЕХ 7 ЕООД')}','exact_name_key','unknown','b1','owns',0,1000,'published'`,
    ],
    seals: [`'p1|100000001','unknown',NULL,NULL,'2026-08-05','tr-rules-1','live'`],
  });
  assert.equal(threw, true);
  assert.equal(/C_withholding_evidence/.test(out), true, out);
});

test('a tier that disagrees with its own seal is a hard finding', () => {
  const { threw, out } = buildAndAudit({
    bidders: [`'b1','УНИК ТЕХ 7 ЕООД','100000001',1`],
    links: [
      `'il1','p1|100000001','p1','100000001','${K('УНИК ТЕХ 7 ЕООД')}','exact_name_key','document','b1','owns',0,1000,'published'`,
    ],
    seals: [`'p1|100000001','confirmed',NULL,'eik','2026-08-05','tr-rules-1','live'`],
  });
  assert.equal(threw, true);
  assert.equal(/C_tier_evidence_mismatch/.test(out), true, out);
});

test('a matched_fact outside the closed vocabulary is a hard finding — the name-leak rail', () => {
  // #279 §9: the deed's names are read only to produce a boolean and must never reach a served column.
  // A schema cannot enforce a vocabulary, so the audit does. This is the shape a leak would take.
  const { threw, out } = buildAndAudit({
    bidders: [`'b1','УНИК ТЕХ 7 ЕООД','100000001',1`],
    links: [
      `'il1','p1|100000001','p1','100000001','${K('УНИК ТЕХ 7 ЕООД')}','exact_name_key','document','b1','owns',0,1000,'published'`,
    ],
    seals: [
      `'p1|100000001','document','owner','ИВАН ПЕТРОВ ТЕСТОВ','2026-08-05','tr-rules-1','live'`,
    ],
  });
  assert.equal(threw, true, 'a name in matched_fact must fail the gate');
  assert.equal(/C_matched_fact_shape/.test(out), true, out);
});

// …and the rail must catch the shape a leak would ACTUALLY take. `seat:<CITY>` is a legitimate member
// of the vocabulary, so an unbounded `seat:[\p{Lu} -]+` admits `seat:ИВАН ПЕТРОВ ГЕОРГИЕВ` — a full
// three-part Bulgarian name (ЗГР чл. 9) wearing the prefix of a fact we allow. That is precisely the
// value the rail exists to reject, and it is the one a mis-split of the seat field would produce.
// A Bulgarian settlement is one or two tokens („СОФИЯ", „ВЕЛИКО ТЪРНОВО", „ГЕНЕРАЛ ТОШЕВО"); the
// three-part name is exactly three. The bound is deliberately tight: a rarer 3-token seat trips the
// audit and a human adjudicates, which is the correct direction for a rail whose failure mode is
// publishing somebody's name.
test('a THREE-TOKEN seat is a name shape, not a settlement — the rail must catch it', () => {
  const { threw, out } = buildAndAudit({
    bidders: [`'b1','УНИК ТЕХ 7 ЕООД','100000001',1`],
    links: [
      `'il1','p1|100000001','p1','100000001','${K('УНИК ТЕХ 7 ЕООД')}','exact_name_key','confirmed','b1','owns',0,1000,'published'`,
    ],
    seals: [
      `'p1|100000001','confirmed',NULL,'seat:ИВАН ПЕТРОВ ГЕОРГИЕВ','2026-08-05','tr-rules-1','live'`,
    ],
  });
  assert.equal(threw, true, 'a three-part name behind seat: must fail the gate');
  assert.equal(/C_matched_fact_shape/.test(out), true, out);
});

test('a real two-token settlement still passes — the bound must not empty the seat rung', () => {
  const { threw } = buildAndAudit({
    bidders: [`'b1','УНИК ТЕХ 7 ЕООД','100000001',1`],
    links: [
      `'il1','p1|100000001','p1','100000001','${K('УНИК ТЕХ 7 ЕООД')}','exact_name_key','confirmed','b1','owns',0,1000,'published'`,
    ],
    seals: [
      `'p1|100000001','confirmed',NULL,'seat:ВЕЛИКО ТЪРНОВО','2026-08-05','tr-rules-1','live'`,
    ],
  });
  assert.equal(threw, false, 'ВЕЛИКО ТЪРНОВО is a settlement and must survive the rail');
});

test('a well-formed seal passes every C axis (positive control)', () => {
  // Without this, all four negatives above would still pass if the axes fired unconditionally.
  const { threw } = buildAndAudit({
    bidders: [`'b1','УНИК ТЕХ 7 ЕООД','100000001',1`],
    links: [
      `'il1','p1|100000001','p1','100000001','${K('УНИК ТЕХ 7 ЕООД')}','exact_name_key','document','b1','owns',0,1000,'published'`,
    ],
    seals: [
      `'p1|100000001','document','owner','role:owner:CR_F_19_L','2026-08-05','tr-rules-1','live'`,
    ],
  });
  assert.equal(threw, false, 'a correctly sealed link must not fail the gate');
});

// ── D. Monotonicity (ADR-0033 decision 6) ────────────────────────────────────────────────────────
// #279 §8 asked for a seal kept „forever" and strictly-additive recomputation. ADR-0033 showed that is
// false (labels flip, the cache expires, a court can annul an entry): seals are re-derived every run.
// The audit compares the current published set against the pre-wipe export and REPORTS what left. It
// never stops the update over it: a lost link costs that link, a stopped run costs the whole week.
const SEALED = [
  `'p1|100000001','document','owner','role:owner:CR_F_19_L','2026-08-05','${RULES_VERSION}','live'`,
];
const ONE_LINK = {
  bidders: [`'b1','УНИК ТЕХ 7 ЕООД','100000001',1`, `'b2','ВТОРА ФИРМА ЕООД','200000002',1`],
  links: [
    `'il1','p1|100000001','p1','100000001','${K('УНИК ТЕХ 7 ЕООД')}','exact_name_key','document','b1','owns',0,1000,'published'`,
  ],
  seals: SEALED,
};

test('D — a previously published link that vanished under an UNCHANGED rules_version is reported, not a stop', () => {
  const { threw, out } = buildAndAudit({
    ...ONE_LINK,
    snapshot: [
      { link_key: 'p1|100000001', rules_version: RULES_VERSION },
      { link_key: 'p9|200000002', rules_version: RULES_VERSION }, // published last run, gone now
    ],
  });
  assert.equal(threw, false, 'losing a link must not stop the update');
  assert.doesNotMatch(out, /D_monotonicity/);
  assert.match(out, /p9\|200000002 removed/);
  assert.match(out, /"event":"declarations_links_removed"/);
});

test('D — a pre-evidence-regime link (null rules_version) that vanished is a declared removal, not a finding', () => {
  // The transition case #309 introduced and no test covered: links published BEFORE
  // interest_link_evidence existed carry no evidence row, so load.mjs's LEFT JOIN leaves their
  // snapshot rules_version null. The pre-#309 regime is gone, so their disappearance under the current
  // regime is intentional by definition — not a silent recall. Before this test the fallback
  // `?? RULES_VERSION` masked the missing rows and turned the whole legacy set into hard findings on
  // the first post-#309 staging run (32736025202: 37 regressions, 0 declared removals).
  const { threw, out } = buildAndAudit({
    ...ONE_LINK,
    snapshot: [{ link_key: 'p9|200000002', rules_version: null }],
  });
  assert.equal(threw, false, 'a pre-evidence-regime removal must not fail the build');
  assert.match(out, /p9\|200000002/, 'but it must still be reported');
  assert.match(out, /pre-evidence regime/, 'the ground must name the transition, not print "null"');
});

test('D — the same disappearance under a CHANGED rules_version is a printed diff, not a finding', () => {
  // Removal stays an intentional event: bumping the rules version is how you declare one.
  const { threw, out } = buildAndAudit({
    ...ONE_LINK,
    snapshot: [{ link_key: 'p9|200000002', rules_version: 'tr-rules-0' }],
  });
  assert.equal(threw, false, 'a declared rules change must not fail the build');
  assert.match(out, /p9\|200000002/, 'but it must still be reported');
});

test('D — no snapshot (a first run) neither fires nor crashes', () => {
  const { threw } = buildAndAudit(ONE_LINK);
  assert.equal(threw, false);
});

// The gate must also let the two removals ADR-0033 decision 6 actually SANCTIONS through, or it
// deadlocks the mechanisms it points at. Both are declared events with a reviewed paper trail in git;
// neither is a silent recall regression, and the gate exists to tell those apart.

test('D — a link taken down through the ADR-0031 suppression path is a declared removal, not a regression', () => {
  // Decision 6 names the court-annulled entry (чл. 29 ЗТРРЮЛНЦ) and wires it to ADR-0031. That path
  // flips status published → suppressed, so the link leaves the published set with rules_version
  // unchanged — firing the gate on the ONE removal the ADR explicitly licenses.
  const { threw, out } = buildAndAudit({
    ...ONE_LINK,
    links: [
      ...ONE_LINK.links,
      `'il2','p9|200000002','p9','200000002','${K('ВТОРА ФИРМА ЕООД')}','exact_name_key','document','b2','owns',0,1000,'suppressed'`,
    ],
    snapshot: [
      { link_key: 'p1|100000001', rules_version: RULES_VERSION },
      { link_key: 'p9|200000002', rules_version: RULES_VERSION },
    ],
  });
  assert.equal(threw, false, 'the sanctioned takedown path must not fail the build');
  assert.match(out, /p9\|200000002/, 'but a withdrawn public claim is never silent');
});

test('D — a snapshot entry acknowledged as a corrected input is a declared removal', () => {
  // The other sanctioned ground: the link should never have been published because its INPUT was
  // wrong. Suppression cannot express it — correcting the input unbuilds the link, and load.mjs's B3
  // gate then fails the build for a suppression that matched nothing. Without this the two sanctioned
  // removals fail in opposite directions and there is no way to clear either.
  const { threw, out } = buildAndAudit({
    ...ONE_LINK,
    snapshot: [
      { link_key: 'p1|100000001', rules_version: RULES_VERSION },
      { link_key: 'p9|200000002', rules_version: RULES_VERSION, corrected: true },
    ],
  });
  assert.equal(threw, false, 'an acknowledged correction must not fail the build');
  assert.match(out, /p9\|200000002/);
});

test('a finding on a link lists that link for withholding; the job reloads without it', () => {
  const { threw, out, withheld } = buildAndAudit({ ...ONE_LINK, seals: [] });
  assert.equal(threw, true);
  assert.match(out, /C_no_evidence/);
  assert.deepEqual(withheld, { links: ['p1|100000001'], structural: 0 });
});

test('a clean audit leaves no withheld list', () => {
  assert.equal(buildAndAudit(ONE_LINK).withheld, null);
});

test('D positive control — an unchanged published set produces no monotonicity finding', () => {
  // Without this, a gate that never fires would pass both negatives above.
  const { threw, out } = buildAndAudit({
    ...ONE_LINK,
    snapshot: [{ link_key: 'p1|100000001', rules_version: RULES_VERSION }],
  });
  assert.equal(threw, false);
  assert.doesNotMatch(out, /D_monotonicity/);
});

// The four axes below fire on shapes that no test exercised. Each is a hard finding — the audit is the
// last gate before a named claim ships — so an axis that silently stopped firing would be invisible.

test('A_key_missing: a link whose entity_key is in NO live bidder → hard finding', () => {
  // The key resolved when the link was built and does not now: the winner was renamed, re-keyed or
  // dropped from the corpus. The link still names an official against a company we can no longer find,
  // so it must stop the run rather than ship pointing at nothing.
  const { threw, out } = buildAndAudit({
    bidders: [`'b1','РЕАЛЕН ЕООД','100000001',1`],
    links: [
      `'il1','p1|100000001','p1','100000001','${K('ИЗЧЕЗНАЛ ЕООД')}','exact_name_key','document','b1','owns',0,1000,'published'`,
    ],
    seals: [
      `'p1|100000001','document','owner','role:owner:CR_F_19_L','2026-08-12','tr-rules-1','live'`,
    ],
  });
  assert.equal(threw, true, 'an unresolvable entity_key must fail the gate');
  assert.equal(/A_key_missing/.test(out), true);
});

test('A_eik_mismatch: a name-resolved key pointing at a DIFFERENT ЕИК than it resolves to → hard', () => {
  // The libel case in its purest form: the name resolves to exactly one winner, and the link published a
  // different company against it. Everything on the card — contracts, money, the ЕИК link — would be the
  // wrong company's, under a real official's name.
  const { threw, out } = buildAndAudit({
    bidders: [`'b1','РЕАЛЕН ЕООД','100000001',1`, `'b2','ДРУГ ЕООД','200000002',1`],
    links: [
      `'il1','p1|200000002','p1','200000002','${K('РЕАЛЕН ЕООД')}','exact_name_key','document','b2','owns',0,1000,'published'`,
    ],
    seals: [
      `'p1|200000002','document','owner','role:owner:CR_F_19_L','2026-08-12','tr-rules-1','live'`,
    ],
  });
  assert.equal(threw, true);
  assert.equal(/A_eik_mismatch/.test(out), true);
});

test('B_bidder_eik: the stored bidder row disagrees with the link ЕИК → hard finding', () => {
  // Row integrity. The card renders the BIDDER's name and money but links out on the link's ЕИК, so a
  // disagreement means the reader is shown one company and sent to another.
  const { threw, out } = buildAndAudit({
    bidders: [`'b1','РЕАЛЕН ЕООД','100000001',1`, `'b2','ДРУГ ЕООД','200000002',1`],
    links: [
      `'il1','p1|100000001','p1','100000001','${K('РЕАЛЕН ЕООД')}','exact_name_key','document','b2','owns',0,1000,'published'`,
    ],
    seals: [
      `'p1|100000001','document','owner','role:owner:CR_F_19_L','2026-08-12','tr-rules-1','live'`,
    ],
  });
  assert.equal(threw, true);
  assert.equal(/B_bidder_eik/.test(out), true);
});

test('B_eik_invalid: publishing against a checksum-INVALID ЕИК → hard finding', () => {
  // eik_valid=0 means the ЕИК failed its control digit, so it identifies no company at all. This axis is
  // the rail that keeps such a row off the public surface, and nothing else re-checks it downstream.
  const { threw, out } = buildAndAudit({
    bidders: [`'b1','РЕАЛЕН ЕООД','100000001',0`],
    links: [
      `'il1','p1|100000001','p1','100000001','${K('РЕАЛЕН ЕООД')}','exact_name_key','document','b1','owns',0,1000,'published'`,
    ],
    seals: [
      `'p1|100000001','document','owner','role:owner:CR_F_19_L','2026-08-12','tr-rules-1','live'`,
    ],
  });
  assert.equal(threw, true, 'an invalid-ЕИК publish must fail the gate');
  assert.equal(/B_eik_invalid/.test(out), true);
});

test('the four axes above are a BOUND: a clean, valid, sealed link passes them all', () => {
  // POSITIVE CONTROL for the whole block. Four assertions that something fails prove nothing unless the
  // correct shape passes — an audit that flagged everything would satisfy every test above.
  const { threw, out } = buildAndAudit({
    bidders: [`'b1','РЕАЛЕН ЕООД','100000001',1`],
    links: [
      `'il1','p1|100000001','p1','100000001','${K('РЕАЛЕН ЕООД')}','exact_name_key','document','b1','owns',0,1000,'published'`,
    ],
    seals: [
      `'p1|100000001','document','owner','role:owner:CR_F_19_L','2026-08-12','tr-rules-1','live'`,
    ],
  });
  assert.equal(threw, false, `a clean link must pass: ${out}`);
  for (const axis of ['A_key_missing', 'A_eik_mismatch', 'B_bidder_eik', 'B_eik_invalid'])
    assert.equal(new RegExp(axis).test(out), false, `${axis} must not fire on a clean link`);
});

test('a public source profile cannot conceal competing registry identities behind a name key', () => {
  const { threw, out, withheld } = buildAndAudit({
    bidders: ["'b1','РЕАЛЕН ЕООД','100000001',1"],
    decls: ["'d1','p1'", "'d2','p1'"],
    links: [
      `'il1','p1|100000001','p1','100000001','${K('РЕАЛЕН ЕООД')}','exact_name_key','document','b1','owns',0,1000,'published'`,
    ],
    seals: [
      "'p1|100000001','document','owner','role:owner:CR_F_19_L','2026-08-12','tr-rules-1','live'",
    ],
    extraSql: `CREATE TABLE persons(id); INSERT INTO persons VALUES('p1');
      CREATE TABLE person_registry_links(person_id,registry_indent);
      INSERT INTO person_registry_links VALUES('p1','a'),('p1','b');
      ALTER TABLE declarations ADD COLUMN folder_year; ALTER TABLE declarations ADD COLUMN xml_file;
      ${fs.readFileSync(path.join(ROOT, 'packages/db/migrations/0018_person_entities.sql'), 'utf8')}
      INSERT INTO person_entities VALUES('p1','a','2026-01-01');`,
  });
  assert.equal(threw, true);
  assert.match(out, /I_source_identity/);
  // The defect is the person's: withholding the link would publish the page on the broken identity.
  assert.deepEqual(withheld, { links: [], structural: 1 });
});

test('inventory differences retain proven links only with both dated comparison sources', () => {
  for (const variant of ['complete', 'missing', 'wrong_year']) {
    const { threw, out } = buildAndAudit({
      bidders: ["'b1','РЕАЛЕН ЕООД','100000001',1"],
      decls: ["'positive','p1'", "'empty','p1'"],
      links: [
        `'il1','p1|100000001','p1','100000001','${K('РЕАЛЕН ЕООД')}','exact_name_key','document','b1','owns',0,1000,'published'`,
      ],
      seals: [
        "'p1|100000001','document','owner','role:owner:CR_F_19_L','2026-08-12','tr-rules-1','live'",
      ],
      inventory: [
        {
          personId: 'p1',
          eik: '100000001',
          scope: 'self',
          year: '2021',
          positiveDocuments: ['positive'],
          otherDocuments: ['empty'],
        },
      ],
      extraSql: `CREATE TABLE interest_link_observations(link_key,declaration_id,kind,timing,reported_year);
        INSERT INTO interest_link_observations VALUES('p1|100000001','positive','shares','annual','2021');
        ${variant === 'missing' ? '' : `INSERT INTO interest_link_observations VALUES('p1|100000001','empty','shares','not_listed','${variant === 'wrong_year' ? '2022' : '2021'}');`}`,
    });
    assert.equal(threw, variant !== 'complete', out);
    if (threw) assert.match(out, /H_inventory_provenance/);
  }
});

test('identity evidence must be automatic and match active source versions', () => {
  const schema = fs.readFileSync(
    path.join(ROOT, 'packages/db/migrations/0018_person_entities.sql'),
    'utf8',
  );
  for (const variant of ['current', 'reviewed', 'stale', 'revoked', 'unproven_continuity']) {
    const { threw, out } = buildAndAudit({
      bidders: [],
      links: [],
      extraSql: `
      CREATE TABLE persons(id); CREATE TABLE person_registry_links(person_id,registry_indent);
      ALTER TABLE declarations ADD COLUMN folder_year; ALTER TABLE declarations ADD COLUMN xml_file;
      ${schema}
      INSERT INTO person_sources(id,namespace,source_key,source_hash,name) VALUES('a','cacbg','a','v1','Лице'),('b','cacbg','b','v2','Лице');
      INSERT INTO person_identity_evidence VALUES('edge','a','b','${variant === 'stale' ? 'old' : 'v1'}','v2','same','${variant === 'revoked' ? 'revoked' : 'accepted'}','${variant === 'reviewed' || variant === 'revoked' ? 'reviewed' : 'automatic'}','${variant === 'unproven_continuity' ? CONTINUITY_RULE : 'source-groups-1'}','{}','2026-01-01');`,
    });
    assert.equal(threw, ['reviewed', 'stale', 'unproven_continuity'].includes(variant), out);
    if (threw)
      assert.match(
        out,
        variant === 'unproven_continuity' ? /I_declaration_continuity/ : /I_automatic_evidence/,
      );
  }
});

test('a registry_namesake link holds only on the one read partida that names the holder', () => {
  const personEntities = fs.readFileSync(
    path.join(ROOT, 'packages/db/migrations/0018_person_entities.sql'),
    'utf8',
  );
  const observations = fs.readFileSync(
    path.join(ROOT, 'packages/db/migrations/0017_registry_identity_observations.sql'),
    'utf8',
  );
  const person = (eik, name) =>
    `INSERT INTO registry_identity_observations VALUES('${eik}','1','00190','1','2019-01-01',0,
      '${'a'.repeat(64)}','EGN','${name}','${name}','person','${'f'.repeat(64)}','2026-01-01');`;
  for (const [label, eik, bidder, extra, axis] of [
    ['named in its partida alone', '200000002', 'b2', '', null],
    ['not named there', '100000001', 'b1', '', 'A_namesake_unproven'],
    [
      'the other partida is unread',
      '200000002',
      'b2',
      "DELETE FROM registry_identity_snapshots WHERE eik='100000001';",
      'A_namesake_unproven',
    ],
    // The declaration of this person carries another spelling; the register shows that one.
    [
      'named under another spelling of the same person',
      '200000002',
      'b2',
      `UPDATE persons SET name='Иван Петров Тестов-Друг';
       INSERT INTO person_entities VALUES('p1',NULL,'2026-01-01');
       INSERT INTO person_sources(id,namespace,source_key,source_hash,name,entity_id,active)
         VALUES('s1','cacbg','k1','h1','Иван Петров Тестов','p1',1);`,
      null,
    ],
  ]) {
    const { threw, out } = buildAndAudit({
      bidders: COLLIDING_BIDDERS,
      links: [
        `'il1','p1|${eik}','p1','${eik}','${KEY}','registry_namesake','document','${bidder}','owns',0,1000,'published'`,
      ],
      seals: [
        `'p1|${eik}','document','owner','role:owner:CR_F_19_L','2026-08-05','tr-rules-1','live'`,
      ],
      extraSql: `CREATE TABLE registry_roles(eik,subject_id,subject_name,entry_number,subject_kind,role);
        ${observations}
        CREATE TABLE persons(id TEXT PRIMARY KEY, name TEXT);
        CREATE TABLE person_registry_links(person_id,registry_indent);
        ALTER TABLE declarations ADD COLUMN folder_year; ALTER TABLE declarations ADD COLUMN xml_file;
        ${personEntities}
        INSERT INTO persons VALUES('p1','Иван Петров Тестов');
        INSERT INTO registry_identity_snapshots VALUES('100000001','h','2026-01-01'),('200000002','h','2026-01-01');
        ${person('200000002', 'Иван Петров Тестов')}
        ${extra}`,
    });
    assert.equal(/A_multi_eik/.test(out), false, `${label}: ${out}`);
    assert.equal(/A_namesake_unproven/.test(out), Boolean(axis), `${label}: ${out}`);
    assert.equal(threw, Boolean(axis), `${label}: ${out}`);
  }
});

test('a family registry_namesake link is re-proven by the relative the declaration names', () => {
  const observations = fs.readFileSync(
    path.join(ROOT, 'packages/db/migrations/0017_registry_identity_observations.sql'),
    'utf8',
  );
  for (const [registered, axis] of [
    ['Мария Иванова Тестова', null],
    ['Иван Петров Тестов', 'A_namesake_unproven'],
  ]) {
    const { threw, out } = buildAndAudit({
      bidders: COLLIDING_BIDDERS,
      decls: [`'d1','p1'`],
      links: [
        `'il1','p1|200000002|family','p1','200000002','${KEY}','registry_namesake','document','b2','related',0,1000,'published'`,
      ],
      seals: [
        `'p1|200000002|family','document','owner','role:owner:CR_F_19_L','2026-08-05','tr-rules-1','live'`,
      ],
      extraSql: `CREATE TABLE registry_roles(eik,subject_id,subject_name,entry_number,subject_kind,role);
        ${observations}
        CREATE TABLE persons(id TEXT PRIMARY KEY, name TEXT);
        CREATE TABLE related_persons_internal(id,declaration_id,related_name,related_kind,info,timing);
        INSERT INTO persons VALUES('p1','Иван Петров Тестов');
        INSERT INTO related_persons_internal VALUES('r1','d1','Мария Иванова Тестова','stake_holder','„ОБЩ“ ЕООД','annual');
        INSERT INTO registry_identity_snapshots VALUES('100000001','h','2026-01-01'),('200000002','h','2026-01-01');
        INSERT INTO registry_identity_observations VALUES('200000002','1','00190','1','2019-01-01',0,
          '${'b'.repeat(64)}','EGN','${registered}','${registered}','person','${'f'.repeat(64)}','2026-01-01');`,
    });
    assert.equal(/A_namesake_unproven/.test(out), Boolean(axis), `${registered}: ${out}`);
    assert.equal(threw, Boolean(axis), `${registered}: ${out}`);
  }
});

test('two declarations naming two relatives for one name are each settled on their own', () => {
  const observations = fs.readFileSync(
    path.join(ROOT, 'packages/db/migrations/0017_registry_identity_observations.sql'),
    'utf8',
  );
  const observe = (eik, n, name) =>
    `('${eik}','1','00190','${n}','2019-01-01',0,'${String(n).repeat(64)}','EGN','${name}','${name}','person','${'f'.repeat(64)}','2026-01-01')`;
  const { threw, out } = buildAndAudit({
    bidders: COLLIDING_BIDDERS,
    decls: [`'d1','p1'`, `'d2','p1'`],
    links: [
      `'il1','p1|200000002|family','p1','200000002','${KEY}','registry_namesake','document','b2','related',0,1000,'published'`,
    ],
    seals: [
      `'p1|200000002|family','document','owner','role:owner:CR_F_19_L','2026-08-05','tr-rules-1','live'`,
    ],
    extraSql: `CREATE TABLE registry_roles(eik,subject_id,subject_name,entry_number,subject_kind,role);
      ${observations}
      CREATE TABLE persons(id TEXT PRIMARY KEY, name TEXT);
      CREATE TABLE related_persons_internal(id,declaration_id,related_name,related_kind,info,timing);
      INSERT INTO persons VALUES('p1','Иван Петров Тестов');
      INSERT INTO related_persons_internal VALUES
        ('r1','d1','Мария Иванова Тестова','stake_holder','„ОБЩ“ ЕООД','annual'),
        ('r2','d2','Петър Иванов Тестов','stake_holder','ОБЩ ЕООД','annual');
      INSERT INTO registry_identity_snapshots VALUES('100000001','h','2026-01-01'),('200000002','h','2026-01-01');
      INSERT INTO registry_identity_observations VALUES
        ${observe('200000002', 1, 'Мария Иванова Тестова')},
        ${observe('100000001', 2, 'Петър Иванов Тестов')};`,
  });
  assert.equal(/A_namesake_unproven/.test(out), false, out);
  assert.equal(threw, false, out);
});

test('a relative declared against another company does not unsettle a family namesake link', () => {
  const observations = fs.readFileSync(
    path.join(ROOT, 'packages/db/migrations/0017_registry_identity_observations.sql'),
    'utf8',
  );
  const observe = (eik, n, name) =>
    `('${eik}','1','00190','${n}','2019-01-01',0,'${String(n).repeat(64)}','EGN','${name}','${name}','person','${'f'.repeat(64)}','2026-01-01')`;
  const { threw, out } = buildAndAudit({
    bidders: COLLIDING_BIDDERS,
    decls: [`'d1','p1'`],
    links: [
      `'il1','p1|200000002|family','p1','200000002','${KEY}','registry_namesake','document','b2','related',0,1000,'published'`,
    ],
    seals: [
      `'p1|200000002|family','document','owner','role:owner:CR_F_19_L','2026-08-05','tr-rules-1','live'`,
    ],
    extraSql: `CREATE TABLE registry_roles(eik,subject_id,subject_name,entry_number,subject_kind,role);
      ${observations}
      CREATE TABLE persons(id TEXT PRIMARY KEY, name TEXT);
      CREATE TABLE related_persons_internal(id,declaration_id,related_name,related_kind,info,timing);
      INSERT INTO persons VALUES('p1','Иван Петров Тестов');
      INSERT INTO related_persons_internal VALUES
        ('r1','d1','Мария Иванова Тестова','stake_holder','„ОБЩ“ ЕООД','annual'),
        ('r2','d1','Петър Иванов Тестов','stake_holder','ДРУГА ТЕСТ ЕООД','annual');
      INSERT INTO registry_identity_snapshots VALUES('100000001','h','2026-01-01'),('200000002','h','2026-01-01');
      INSERT INTO registry_identity_observations VALUES
        ${observe('200000002', 1, 'Мария Иванова Тестова')},
        ${observe('100000001', 2, 'Петър Иванов Тестов')};`,
  });
  assert.equal(/A_namesake_unproven/.test(out), false, out);
  assert.equal(threw, false, out);
});

test('a name_stem link with a colliding non-winner deed holds only when all stem-sharing partidas prove the holder', () => {
  const observations = fs.readFileSync(
    path.join(ROOT, 'packages/db/migrations/0017_registry_identity_observations.sql'),
    'utf8',
  );
  const historyMigration = fs.readFileSync(
    path.join(ROOT, 'packages/db/migrations/0020_registry_company_history.sql'),
    'utf8',
  );
  const observe = (eik, n, name) =>
    `('${eik}','1','00190','${n}','2019-01-01',0,'${String(n).repeat(64)}','EGN','${name}','${name}','person','${'f'.repeat(64)}','2026-01-01')`;
  const stemKey = K('ТЕСТ СТЕМ ЕООД');
  const baseDeeds = `
    CREATE TABLE registry_roles(eik,subject_id,subject_name,entry_number,subject_kind,role);
    CREATE TABLE registry_deeds(eik TEXT PRIMARY KEY, name TEXT, legal_form TEXT, outcome TEXT);
    ${observations}
    ${historyMigration}
    CREATE TABLE persons(id TEXT PRIMARY KEY, name TEXT);
    INSERT INTO persons VALUES('p1','Иван Петров Тестов');
    INSERT INTO registry_deeds VALUES
      ('100000001','ТЕСТ СТЕМ','EOOD','ok'),
      ('200000002','ТЕСТ СТЕМ','OOD','ok');
    INSERT INTO registry_identity_snapshots VALUES('100000001','h','2026-01-01'),('200000002','h','2026-01-01');
  `;
  for (const [label, extra, axis] of [
    [
      'unique holder in winner partida passes',
      `INSERT INTO registry_identity_observations VALUES ${observe('100000001', 1, 'Иван Петров Тестов')};`,
      null,
    ],
    [
      'unread non-winner stem-mate fails',
      `DELETE FROM registry_identity_snapshots WHERE eik='200000002';
       INSERT INTO registry_identity_observations VALUES ${observe('100000001', 1, 'Иван Петров Тестов')};`,
      'A_namesake_unproven',
    ],
    [
      'holder also in non-winner stem-mate fails',
      `INSERT INTO registry_identity_observations VALUES
         ${observe('100000001', 1, 'Иван Петров Тестов')},
         ${observe('200000002', 2, 'Иван Петров Тестов')};`,
      'A_namesake_unproven',
    ],
    [
      'historic name collision in another unread partida fails',
      `DELETE FROM registry_deeds WHERE eik='200000002';
       INSERT INTO registry_deeds VALUES ('300000003','ДРУГО ИМЕ','OOD','ok');
       INSERT INTO registry_identity_snapshots VALUES ('300000003','h3','2026-01-01');
       INSERT INTO registry_company_history VALUES ('300000003','[{"name":"ТЕСТ СТЕМ","legalForm":"ООД"}]','h3','2026-01-01');
       INSERT INTO registry_identity_observations VALUES
         ${observe('100000001', 1, 'Иван Петров Тестов')},
         ${observe('300000003', 2, 'Иван Петров Тестов')};`,
      'A_namesake_unproven',
    ],
  ]) {
    const { threw, out } = buildAndAudit({
      bidders: [`'b1','ТЕСТ СТЕМ ЕООД','100000001',1`],
      decls: [`'d1','p1'`],
      dis: [`'d1','ТЕСТ СТЕМ'`],
      links: [
        `'il1','p1|100000001','p1','100000001','${stemKey}','name_stem','document','b1','owns',0,1000,'published'`,
      ],
      seals: [
        `'p1|100000001','document','owner','role:owner:CR_F_19_L','2026-08-05','tr-rules-1','live'`,
      ],
      extraSql: baseDeeds + extra,
    });
    assert.equal(threw, Boolean(axis), `${label}: ${out}`);
    if (axis) assert.match(out, new RegExp(axis), `${label}: ${out}`);
  }

  // Family name_stem link with stem collision uses name_stem matching to collect the relative's name.
  for (const [registered, axis] of [
    ['Мария Иванова Тестова', null],
    ['Иван Петров Тестов', 'A_namesake_unproven'],
  ]) {
    const { threw, out } = buildAndAudit({
      bidders: [`'b1','ТЕСТ СТЕМ ЕООД','100000001',1`],
      decls: [`'d1','p1'`],
      dis: [`'d1','ТЕСТ СТЕМ'`],
      links: [
        `'il1','p1|100000001|family','p1','100000001','${stemKey}','name_stem','document','b1','related',0,1000,'published'`,
      ],
      seals: [
        `'p1|100000001|family','document','owner','role:owner:CR_F_19_L','2026-08-05','tr-rules-1','live'`,
      ],
      extraSql: `${baseDeeds}
        CREATE TABLE related_persons_internal(id,declaration_id,related_name,related_kind,info,timing);
        INSERT INTO related_persons_internal VALUES('r1','d1','Мария Иванова Тестова','stake_holder','ТЕСТ СТЕМ','annual');
        INSERT INTO registry_identity_observations VALUES ${observe('100000001', 1, registered)};`,
    });
    assert.equal(threw, Boolean(axis), `family ${registered}: ${out}`);
    if (axis) assert.match(out, new RegExp(axis), `family ${registered}: ${out}`);
  }

  // Legacy unique-stem fixture without registry identity tables still passes.
  const legacy = buildAndAudit({
    bidders: [`'b1','ТЕСТ СТЕМ ЕООД','100000001',1`],
    decls: [`'d1','p1'`],
    dis: [`'d1','ТЕСТ СТЕМ'`],
    links: [
      `'il1','p1|100000001','p1','100000001','${stemKey}','name_stem','document','b1','owns',0,1000,'published'`,
    ],
    seals: [
      `'p1|100000001','document','owner','role:owner:CR_F_19_L','2026-08-05','tr-rules-1','live'`,
    ],
  });
  assert.equal(legacy.threw, false, legacy.out);

  // Stray EIK on a name_stem link is still caught by A_eik_mismatch.
  const mismatch = buildAndAudit({
    bidders: [`'b1','ТЕСТ СТЕМ ЕООД','100000001',1`, `'b2','ДРУГА ТЕСТ ЕООД','200000002',1`],
    decls: [`'d1','p1'`],
    dis: [`'d1','ТЕСТ СТЕМ'`],
    links: [
      `'il1','p1|200000002','p1','200000002','${stemKey}','name_stem','document','b2','owns',0,1000,'published'`,
    ],
    seals: [
      `'p1|200000002','document','owner','role:owner:CR_F_19_L','2026-08-05','tr-rules-1','live'`,
    ],
  });
  assert.equal(mismatch.threw, true, mismatch.out);
  assert.match(mismatch.out, /A_eik_mismatch/, mismatch.out);
});
