import { documentFingerprint } from './source-identity.mjs';
import { buildPersonRelatives } from './relatives.mjs';
import { rebuildPersonEntities, declarationSourceId } from './person-entities.mjs';
import { declarantGuid } from './declarant-guid.mjs';
import { resolveOffices } from './declaration-office.mjs';
import { buildPersonRegistryLinks } from './person-registry-links.mjs';
import { IDENTITY_RULES_VERSION, declaredCompanyResolver } from './registry-identity.mjs';
import { recordBuild } from './build-proof.mjs';
import { namesCompany } from './resolve-company.mjs';
import { companyCandidates, declaredEiks } from './extract-companies.mjs';
import { CACBG_HOST } from './tls.mjs';
// Phase 1 — productionized loader/resolver. Reads the extracted staging (holdings.jsonl / related.jsonl),
// resolves each declared interest to a winning bidder's ЕИК via the ONE production normalizer, and
// persists the свързани-лица domain (persons / declarations / declared_interests / interest_links /
// related_persons_internal) into the target SQLite/D1 per migration 0002. Idempotent: it rebuilds the
// domain tables from staging each run; suppressions are external (version-controlled list, ADR-0031).
//
// The resolver requires one consistent company identity; ambiguous names and contradictory identifiers
// are withheld. Publication additionally requires a current Trade Register evidence seal. These checks
// constrain the inference; they do not guarantee the source itself is correct. Every link carries
// provenance + matcher_version, and labelled identity tests cover the normalization boundary (ADR-0027).
//
// Run: node --import ./scripts/cacbg/register-ts.mjs scripts/cacbg/load.mjs
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  temporalStatus,
  localityToken,
  closelyHeldForm,
  norm,
  authOwn,
  OWN_RANK,
  interestClassOf,
  declaresPostNotStake,
} from './classify.mjs';
import {
  openCache,
  coverage,
  readVerdict,
  splitLinkRecord,
  verdictIsCurrent,
} from '../tr/cache.mjs';
import { TR_DB } from '../tr/paths.mjs';
// evidenceVerdict and reconcileTermination are deliberately NOT imported: both need the registry facts,
// which the decision pass (scripts/tr/decide.mjs) reads and this pass does not. It calls them; this pass
// reads what they decided.
import { isSealedFact, RULES_VERSION } from '../tr/evidence.mjs';
import {
  PUBLIC_OWNERSHIP_OWNERS_SQL,
  PUBLIC_OWNER_UNSETTLED_SQL,
} from '../../apps/etl/src/public-ownership.ts';
import {
  fingerprint,
  loadCorrections,
  loadSuppressions,
  SUPPRESSION_KEY_VERSION,
} from './suppressions.mjs';
import {
  canonicalInstitution,
  declarationInstitution,
  identityInstitution,
  institutionMatchKey,
} from './institutions.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DB = process.env.CACBG_DB || path.join(ROOT, 'data/work/backfill.sqlite');
const STAGING = process.env.CACBG_STAGING || path.join(ROOT, 'scratch/cacbg/staging');
const MIGRATION = path.join(ROOT, 'packages/db/migrations/0003_related_persons_foundation.sql');
// 0006 attaches the Trade Register evidence seal (#279, ADR-0033). Applied here as well as 0003
// because this loader rebuilds the CACBG tables from the migrations on every run — a seal table
// missing from the work DB would make every evidence write fail at ship time instead of at load.
const MIGRATION_EVIDENCE = path.join(
  ROOT,
  'packages/db/migrations/0009_interest_link_evidence.sql',
);
// 0012 retains an empty legacy table in the schema. No old URL redirects are generated.
const MIGRATION_REDIRECTS = path.join(ROOT, 'packages/db/migrations/0012_person_redirects.sql');
const REPORT = path.join(STAGING, 'findings.md');
// Bumped for #279: classify-2 (КДА added to the joint-stock bar) + tr-1 (identity now rests on a
// Trade Register fact, not on name distinctiveness). RULES_VERSION versions the EVIDENCE rules
// separately — the audit's list of removed links keys on that one, not on this.
const MATCHER_VERSION = 'cnk-1+classify-3+tr-1+resolve-7';
const TR_CACHE_DB = process.env.TR_CACHE_DB || TR_DB;
// Bootstrap mode: write the decision pass's input list and stop, successfully. The list is derived from
// the resolved corpus, so only this script can produce it, but the full run refuses without the very
// verdicts the list is used to decide. Ignoring the refusal's exit code instead would erase the difference
// between „no verdicts yet" and „this run is broken".
//
// The bootstrap rebuilds the corpus tables on a throwaway copy. It puts only the registry requests
// back into the work DB, for the catch-up pass to read before decisions. The work DB's existing
// persons, links and monotonicity snapshot are preserved for the final load.
const EMIT_CANDIDATES_ONLY = process.argv.includes('--emit-candidates');
const { companyNameKey, companyNameStem, isMatchableKey, registryCompanyName } =
  await import('../../packages/shared/src/company-name-key.ts');
const { officeOrganizationEik } = await import('../../packages/shared/src/office-organizations.ts');

const yr = (s) => {
  const m = String(s ?? '').match(/\b(20\d{2})\b/);
  return m ? Number(m[1]) : NaN;
};
const readJsonl = (f) =>
  fs.existsSync(f)
    ? fs
        .readFileSync(f, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];

// Bootstrap mode works on a THROWAWAY COPY, and that is not a convenience. Reaching the candidate list
// means rebuilding the corpus tables, which drops interest_links; the pass itself never publishes, so it
// would leave the table EMPTY. The next real run would then read that empty table as its prior-published
// set, and the carried person ids and the audit's list of removed links would both be lost.
// Copying here rather than asking the caller to do it keeps the flag safe wherever it is invoked from.
const WORK_DB = EMIT_CANDIDATES_ONLY ? `${DB}.bootstrap` : DB;
const SQLITE_SIDECARS = ['-journal', '-wal', '-shm'];
// Check compatibility before opening or rebuilding the database.
const stagingManifest = path.join(STAGING, 'manifest.json');
const sourceGroupsFile = path.join(STAGING, 'source-groups.jsonl');
if (
  !fs.existsSync(stagingManifest) ||
  JSON.parse(fs.readFileSync(stagingManifest, 'utf8')).schemaVersion !== 8 ||
  !fs.existsSync(sourceGroupsFile) ||
  !fs.existsSync(path.join(STAGING, 'filings.jsonl')) ||
  JSON.parse(fs.readFileSync(stagingManifest, 'utf8')).filingsHash !==
    documentFingerprint(fs.readFileSync(path.join(STAGING, 'filings.jsonl'))) ||
  JSON.parse(fs.readFileSync(stagingManifest, 'utf8')).sourceGroupsHash !==
    documentFingerprint(fs.readFileSync(sourceGroupsFile))
)
  throw new Error('Stale declaration staging: run extract.mjs before load.mjs');
for (const rec of readJsonl(path.join(STAGING, 'filings.jsonl'))) {
  if (
    /^(встъпителни и финални декларации|ежегодни декларации)$/iu.test(rec.institution ?? '') &&
    (!Object.hasOwn(rec, 'work') || !Object.hasOwn(rec, 'category'))
  )
    throw new Error(
      'Stale declaration staging lacks work/category: run extract.mjs before load.mjs',
    );
}
if (EMIT_CANDIDATES_ONLY) {
  fs.copyFileSync(DB, WORK_DB);
  for (const suffix of SQLITE_SIDECARS) {
    try {
      fs.copyFileSync(`${DB}${suffix}`, `${WORK_DB}${suffix}`);
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      // A stopped bootstrap may have left sidecars from a different copy of the DB.
      fs.rmSync(`${WORK_DB}${suffix}`, { force: true });
    }
  }
}
const db = new DatabaseSync(WORK_DB);
fs.rmSync(`${WORK_DB}.build.json`, { force: true });
fs.rmSync(`${WORK_DB}.audited.json`, { force: true });
// A registry-backed rebuild must not silently revert to extraction by names alone.
if (
  db.prepare("SELECT 1 FROM sqlite_master WHERE name='registry_roles'").get() &&
  JSON.parse(fs.readFileSync(stagingManifest, 'utf8')).identityRules !== IDENTITY_RULES_VERSION
) {
  db.close();
  throw new Error(
    'Registry identity evidence is required: extract with CACBG_REGISTRY_DB set to the local registry snapshot',
  );
}

db.exec('PRAGMA foreign_keys=ON');
// Suppressions live in a VERSION-CONTROLLED, HMAC-fingerprinted list (ADR-0031), NOT a DB table — so a
// takedown survives a fresh-CI-runner rebuild and never ships the „who was taken down" signal to prod.
// Loaded before the wipe; fail-closed if the list is non-empty but SUPPRESSION_SALT is unset.
const SUPP_LIST =
  process.env.CACBG_SUPP_LIST || path.join(ROOT, 'scripts/cacbg/link-suppressions.jsonl');
const SUPP_SALT = process.env.SUPPRESSION_SALT ?? '';
const suppEntries = loadSuppressions(SUPP_LIST, SUPP_SALT, SUPPRESSION_KEY_VERSION);
const suppressedFp = new Set(suppEntries.map((e) => e.fp));
// B3 unused-suppression gate: every listed fingerprint MUST match exactly one built link. Track which get
// used; a fingerprint that matched nothing (a stale/mis-keyed takedown) fails the build after the load loop.
const usedSuppressions = new Set();
// Export the CURRENT published surface before anything is dropped — ADR-0033 decision 6.
//
// The rebuild below is total, so the previous run's published set exists only in this instant. The
// audit compares against this file and hard-fails on a link that was published last run and is not
// published now under an UNCHANGED rules_version: nothing licensed that removal, so it is a silent
// recall regression. rules_version travels per key, because a link that vanished under a rules BUMP is
// an intentional removal and must degrade to a printed diff instead.
//
// Held and withdrawn links are deliberately excluded: they were never a public claim, so their absence
// next run is not a regression. On a first run the tables do not exist yet and the export is an empty
// set — written, not skipped, so a missing file means „the loader never ran", not „nothing published".
const priorPublished = (() => {
  try {
    return (
      db
        .prepare(
          `SELECT il.link_key AS link_key, e.rules_version AS rules_version
           FROM interest_links il
           LEFT JOIN interest_link_evidence e ON e.link_key = il.link_key
          WHERE il.status = 'published'`,
        )
        .all()
        // rules_version is NOT NULL in interest_link_evidence, so a null here means the LEFT JOIN
        // missed — the link was published under a regime that had no evidence table at all (before
        // #309 introduced it). That is exactly the case §8's gate must treat as a rules bump: the
        // regime that licensed it is gone, so its vanishing under the current regime is intentional,
        // not a silent recall. Defaulting to RULES_VERSION here erased that distinction and turned a
        // legitimate one-way transition into 37 hard findings on the first post-#309 staging run
        // (32736025202). Keep the null; audit.mjs's declaredRemoval reads null !== RULES_VERSION.
        .map((r) => ({ link_key: r.link_key, rules_version: r.rules_version }))
    );
  } catch (e) {
    // A first run: interest_links does not exist yet. Any OTHER failure must surface — swallowing it
    // would turn a broken export into a permanently silent gate.
    if (!/no such table/i.test(e.message)) throw e;
    return [];
  }
})();
// Preserve the identity attached to each exact source document before rebuilding. This
// carries audit claims through category→institution corrections without matching names.
const priorDocumentPersons = new Map();
try {
  for (const row of db.prepare('SELECT folder_year, xml_file, person_id FROM declarations').all())
    priorDocumentPersons.set(`${row.folder_year}:${row.xml_file}`, row.person_id);
} catch (e) {
  if (!/no such table/i.test(e.message)) throw e;
}
// Decision 6's SECOND sanctioned removal: „a correction of wrong input". A link whose input was wrong
// should never have been published, but correcting the input UNBUILDS it — so a suppression on it
// would match no built link and trip the B3 gate above, while doing nothing leaves a permanent hard
// finding. The acknowledgement is therefore recorded here, against the set the gate actually compares:
// each prior-published key whose fingerprint is listed is exported flagged, and audit.mjs reads the
// flag as a declared removal. Fingerprinted for ADR-0031's reason — `pid|eik` in git would record which
// named official was tied to which company for ever.
const CORRECTIONS_LIST =
  process.env.CACBG_CORRECTIONS_LIST || path.join(ROOT, 'scripts/cacbg/link-corrections.jsonl');
const correctedFp = new Set(
  loadCorrections(CORRECTIONS_LIST, SUPP_SALT, SUPPRESSION_KEY_VERSION).map((e) => e.fp),
);
const snapshot = priorPublished.map((p) => {
  if (correctedFp.size === 0) return p;
  return correctedFp.has(fingerprint(p.link_key, SUPP_SALT)) ? { ...p, corrected: true } : p;
});
// Not written by the bootstrap pass, which works on a throwaway copy and has no business restating what
// the real run is about to record.
//
// tmp + rename, not a bare write: a crash mid-write leaves a truncated file, and audit.mjs deliberately
// does NOT swallow a parse failure here (only ENOENT is a legitimate first run). A torn snapshot would
// therefore wedge every subsequent audit until a human cleared the file by hand. The raw deeds already
// land this way; the gate's own input deserves the same.
// Written once the links exist — see „the monotonicity snapshot" after the link build: a prior key names
// the official by the id they carried then, and across a change of identity grain it has to be carried to
// the id they carry now before the gate can compare like with like.

// Full idempotent rebuild that also picks up schema changes: drop the CACBG tables (children first —
// FK-safe) and re-apply the migration. Nothing to preserve — suppressions are external now.
for (const t of [
  'interest_link_observations',
  'declaration_identity_evidence',
  'declaration_companies',
  'person_relatives',
  'person_registry_links',
  'declaration_metadata',
  'person_redirects', // no references either way
  'interest_link_history',
  // FIRST: interest_link_evidence references interest_links, so it must go before its parent.
  'interest_link_evidence',
  'interest_link_authorities',
  'interest_links',
  'declared_interests',
  'related_persons_internal',
  'declarations',
  'persons',
])
  db.exec(`DROP TABLE IF EXISTS ${t}`);
db.exec(fs.readFileSync(MIGRATION, 'utf8'));
db.exec(fs.readFileSync(MIGRATION_EVIDENCE, 'utf8'));
db.exec(fs.readFileSync(MIGRATION_REDIRECTS, 'utf8'));
db.exec(fs.readFileSync(path.join(ROOT, 'packages/db/migrations/0014_person_profile.sql'), 'utf8'));
db.exec(
  fs.readFileSync(path.join(ROOT, 'packages/db/migrations/0015_person_observations.sql'), 'utf8'),
);
db.exec(
  fs.readFileSync(path.join(ROOT, 'packages/db/migrations/0022_person_relatives.sql'), 'utf8'),
);
// A link is suppressed when its fingerprint is in the list. Only compute the HMAC when the list is
// non-empty (size>0 ⇒ salt present, else the loader above threw), so the empty common path skips crypto.
// The audit's withheld list (scripts/related-persons-job.mjs): a link that failed the audit stays out of
// the surface for this build, exactly like a takedown, and the rest of the update goes on.
const withheldByAudit = new Set(
  process.env.CACBG_WITHHOLD_LIST
    ? JSON.parse(fs.readFileSync(process.env.CACBG_WITHHOLD_LIST, 'utf8')).links
    : [],
);
const isSuppressed = (linkKey) => {
  if (withheldByAudit.has(linkKey)) return true;
  if (suppressedFp.size === 0) return false;
  const fp = fingerprint(linkKey, SUPP_SALT);
  if (!suppressedFp.has(fp)) return false;
  usedSuppressions.add(fp); // mark this listed suppression as having matched a real link (B3 gate)
  return true;
};

// --- bidder index + libel gate ------------------------------------------------------------------
const bidders = db
  .prepare(
    'SELECT id, name, eik_normalized eik, eik_valid valid, settlement, ownership_kind FROM bidders',
  )
  .all();
// Companies with an established public stake, however small (publicStakeSql): running one is a held position.
// Without the ownership tables — a build from the declarations alone — only the documented stakes are known.
const publicStakeEik = await (async () => {
  const { publicStakeSql, DOCUMENTED_PUBLIC_STAKES } =
    await import('../../packages/shared/src/public-stakes.ts');
  const tables = [
    'registry_roles',
    'state_owned_eik',
    'public_owned_eik',
    'authorities',
    'registry_deeds',
  ];
  if (!tables.every((t) => db.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(t)))
    return new Set(DOCUMENTED_PUBLIC_STAKES.map((s) => s.eik));
  return new Set(
    db
      .prepare(
        `SELECT DISTINCT eik_normalized eik FROM bidders
        WHERE eik_normalized IS NOT NULL AND ${publicStakeSql('eik_normalized')}`,
      )
      .all()
      .map((r) => String(r.eik)),
  );
})();
const byKey = new Map();
const bidderByEik = new Map(); // valid winners, for declared-ЕИК-in-text matching
for (const b of bidders) {
  const k = companyNameKey(b.name);
  // A degenerate bidder name (empty/quote-only) folds to the empty key; indexing it would let every
  // degenerate declared name cross-match into this bucket — an over-merge. Keep it out of the name map
  // (it can still match by ЕИК via bidderByEik below, which is exact).
  if (isMatchableKey(k)) {
    if (!byKey.has(k)) byKey.set(k, new Map());
    byKey.get(k).set(b.eik ?? `name:${b.name}`, b);
  }
  if (b.eik && b.valid) bidderByEik.set(b.eik, b);
}

// Resolve a declared entity string to a single winner ЕИК, deterministically. Strongest signal wins:
//   exact_name_key  — the clean declared name normalizes to exactly one winner ЕИК.
//   declared_eik    — the official wrote the ЕИК in the text AND the winner's name also appears there
//                     (cross-check blocks a typo'd ЕИК pointing at the wrong company).
//   extracted_name  — a „NAME"-ФОРМА pulled from prose normalizes to exactly one winner ЕИК.
// Returns {eik, method} | {ambiguous:true} | null. Never guesses across >1 ЕИК.
//   name_stem       — the фирма without legal form and punctuation names exactly one winner; publishes only
//                     where the register shows the declarant in that company (evidence.mjs rung 2).
//   registry_namesake — the name leads to several winners, every one of their partidas is read, and the
//                     register shows the holder in exactly one of them. It is asked with the holder's name —
//                     the declarant's for their own stake, the relative's for a family stake — so it serves
//                     only the companies a declaration names.
const resolveCompany = declaredCompanyResolver(db);
const LINK_COMPANY_METHODS = new Set([
  'exact_name_key',
  'declared_eik',
  'extracted_name',
  'name_stem',
  'registry_namesake',
]);
const resolveEntity = (entity, holders = []) => {
  const result = resolveCompany(entity, holders);
  // A resolved company need not be a procurement winner. Link loading accepts only its supported
  // evidence methods and winners; the identity stage can also use a registered historic spelling.
  if (result?.eik && (!bidderByEik.has(result.eik) || !LINK_COMPANY_METHODS.has(result.method)))
    return null;
  // A stated EIK is stronger than a stem only with the winner-name cross-check the audit requires.
  // Registry history can prove identity without supplying that separate procurement provenance.
  // Reject this unsupported claim here, before it can outrank a valid claim in another filing.
  if (
    result?.method === 'declared_eik' &&
    !namesCompany(entity, 'declared_eik', [bidderByEik.get(result.eik).name])
  )
    return null;
  return result;
};
// The relatives a declaration names as holders of each family stake: declaration → company key → names.
const stakeHolders = new Map();
for (const r of readJsonl(path.join(STAGING, 'related.jsonl'))) {
  if (r.related_kind !== 'stake_holder' || !r.related_name) continue;
  const did = `decl:${r.folder}:${r.xmlFile}`;
  const byCompany = stakeHolders.get(did) ?? new Map();
  const key = companyNameKey(r.info ?? '');
  byCompany.set(key, [...(byCompany.get(key) ?? []), r.related_name]);
  stakeHolders.set(did, byCompany);
}
// Whose name the register must show for this holding: the declarant's own stake, a relative's stake, or —
// for a holder the declaration does not settle — nobody's.
const holdersOf = (h, did) =>
  h.holderRelation === 'related'
    ? (stakeHolders.get(did)?.get(companyNameKey(h.entity)) ?? [])
    : h.holderRelation === 'unknown'
      ? []
      : [h.person];
const sourceQuarantine = readJsonl(path.join(STAGING, 'source-quarantine.jsonl'));
const hasRegistryRequests = db
  .prepare("SELECT 1 FROM sqlite_master WHERE name='registry_requested_companies'")
  .get();
if (hasRegistryRequests) {
  db.exec('BEGIN; DELETE FROM registry_requested_companies;');
  const putRequest = db.prepare('INSERT OR IGNORE INTO registry_requested_companies VALUES(?,?,?)');
  for (const r of readJsonl(path.join(STAGING, 'registry-requests.jsonl')))
    putRequest.run(r.eik, r.declarationId, r.declaredName);
  // Keep already-read declared EIKs from quarantined declarations in scope so deeds fetched before
  // Pass-2 re-quarantine remain accounted for without requesting unread deeds.
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='registry_deeds'").get()) {
    const hasOkDeed = db.prepare("SELECT 1 FROM registry_deeds WHERE eik = ? AND outcome = 'ok'");
    for (const q of sourceQuarantine) {
      if (!Array.isArray(q.entities)) continue;
      const declarationId = `quarantine:${q.folder}:${q.xmlFile}`;
      for (const entity of q.entities) {
        if (!entity) continue;
        for (const eik of declaredEiks(entity)) {
          if (eik.length === 9 && hasOkDeed.get(eik)) putRequest.run(eik, declarationId, entity);
        }
      }
    }
  }
  db.exec('COMMIT;');
}
const sourceHoldings = readJsonl(path.join(STAGING, 'holdings.jsonl'));
const hasRegistryNames = db
  .prepare("SELECT 1 FROM sqlite_master WHERE name='registry_requested_names'")
  .get();
if (hasRegistryNames) {
  const companyKinds = new Set(['shares', 'participation', 'sole_trader', 'management']);
  const placeholders = new Set(['НЯМА', 'НЯМА ДАННИ', 'НЕПРИЛОЖИМО']);
  const putName = db.prepare(
    'INSERT OR IGNORE INTO registry_requested_names (name_key, declaration_id, declared_name) VALUES(?,?,?)',
  );
  const requestedNameKeys = (entity) => {
    const candidates = companyCandidates(entity);
    const keys = [];
    for (const candidate of candidates.length ? candidates : [entity]) {
      const nameKey = companyNameStem(candidate);
      if (
        nameKey.length >= 2 &&
        nameKey.length <= 200 &&
        /[А-ЯA-Z]/u.test(nameKey) &&
        !placeholders.has(nameKey)
      )
        keys.push(nameKey);
    }
    return keys;
  };
  db.exec('BEGIN; DELETE FROM registry_requested_names;');
  for (const h of sourceHoldings) {
    if (!companyKinds.has(h.kind) || !h.entity) continue;
    const declarationId = `decl:${h.folder}:${h.xmlFile}`;
    for (const nameKey of requestedNameKeys(h.entity))
      putName.run(nameKey, declarationId, h.entity);
  }
  // Keep already-found company searches from quarantined declarations in scope so deeds fetched
  // before Pass-2 re-quarantine remain accounted for without triggering new searches.
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='registry_company_searches'").get()) {
    const hasFoundSearch = db.prepare(
      "SELECT 1 FROM registry_company_searches WHERE name_key = ? AND outcome = 'found'",
    );
    for (const q of sourceQuarantine) {
      if (!Array.isArray(q.entities)) continue;
      const declarationId = `quarantine:${q.folder}:${q.xmlFile}`;
      for (const entity of q.entities) {
        if (!entity) continue;
        for (const nameKey of requestedNameKeys(entity)) {
          if (hasFoundSearch.get(nameKey)) putName.run(nameKey, declarationId, entity);
        }
      }
    }
  }
  db.exec('COMMIT;');
}
// An explicit, name-checked EIK remains stronger when another declaration supplies only a name.
const METHOD_RANK = {
  declared_eik: 3,
  exact_name_key: 2,
  registry_namesake: 2,
  extracted_name: 1,
  name_stem: 0,
};
// Ambiguous name keys — TELEMETRY, not a gate (ADR-0027). A companyNameKey that maps to >1 distinct
// valid winner ЕИК. The resolver already QUARANTINES these (resolveEntity → {ambiguous:true}); they
// never publish, so they carry no libel exposure — this only sizes the ambiguous tail for Phase 0. On the
// real winner corpus every such collision is presentation-only (case/quotes/space): a generic name shared
// by distinct entities (e.g. „ВОДОСНАБДЯВАНЕ И КАНАЛИЗАЦИЯ ЕООД" → several regional utilities) or a
// feed-side duplicate/typo'd ЕИК on one registered name. It is deliberately tied to NO exit code.
// This is NOT the over-merge libel proof: that is the LABELLED company-name-key.test.ts (ground-truth
// companyId, bar 0). A self-comparison of the winner set cannot reproduce it — the previous `strictKey`
// tiebreak stripped a superset of what companyNameKey folds, so it was a structural false-zero that still
// printed „0 over-merges" and could exit(1) (review #226).
const ambiguousKeys = [];
for (const [key, m] of byKey) {
  const valid = [...m.values()].filter((v) => v.eik && v.valid);
  const eiks = new Set(valid.map((v) => v.eik));
  if (eiks.size > 1) {
    ambiguousKeys.push({ key, eiks: [...eiks], names: [...new Set(valid.map((v) => v.name))] });
  }
}

// --- load staging → persons / declarations / declared_interests ; resolve → agg ------------------
const insPerson = db.prepare('INSERT OR IGNORE INTO persons(id,name) VALUES(?,?)');
const insDecl = db.prepare(
  'INSERT OR IGNORE INTO declarations(id,person_id,xml_file,control_hash,folder_year,declared_year,template,category,institution,position,source_url) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
);
const insDI = db.prepare(
  'INSERT INTO declared_interests(id,declaration_id,entity_raw,entity_key,kind,detail,timing,seat) VALUES(?,?,?,?,?,?,?,?)',
);
const insDeclarationCompany = db.prepare(
  'INSERT OR IGNORE INTO declaration_companies(declaration_id,eik,match_method) VALUES(?,?,?)',
);
const insRP = db.prepare(
  'INSERT INTO related_persons_internal(id,declaration_id,related_name,related_kind,info,timing) VALUES(?,?,?,?,?,?)',
);
// An unresolved source view keeps its legacy bucket. Only document-scoped evidence
// may move a filing into a canonical person; names/institutions never prove identity.
const personId = (name, institution) =>
  `person:${companyNameKey(name)}|${companyNameKey(identityInstitution(institution))}`;
const sourcePersonOf = (rec) =>
  `person:${companyNameKey(rec.person)}|${companyNameKey(
    identityInstitution(
      officeInstitution(rec) || `НЕУСТАНОВЕНА ИНСТИТУЦИЯ ${rec.folder}:${rec.xmlFile}`,
    ),
  )}`;
const filings = readJsonl(path.join(STAGING, 'filings.jsonl'));
// The day-job correction (declaration-office.mjs): a filing whose „Месторабота" is a company the corpus
// knows to be private — a winner without public ownership, or a partida with no public owner — is filed
// FOR the office the same declarant named within a year. Public ownership is read from the same columns
// the site reads; a body the corpus does not know is left as the declaration says.
const privateCompanyKeys = new Set();
{
  const has = (t) => !!db.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(t);
  const eiks = (sql) =>
    new Set(
      db
        .prepare(sql)
        .all()
        .map((r) => String(r.eik)),
    );
  const publicEik = new Set([
    ...(has('state_owned_eik') ? eiks('SELECT eik FROM state_owned_eik') : []),
    ...(has('public_owned_eik') ? eiks('SELECT eik FROM public_owned_eik') : []),
  ]);
  // A ministry or a municipality wins contracts too; a winner is not a company just for being one.
  const authorityEik = eiks(
    "SELECT substr(id, 6) AS eik FROM authorities WHERE id GLOB 'auth:[0-9]*'",
  );
  const stem = (eik) => (eik.length === 13 ? eik.slice(0, 9) : eik); // a branch is its enterprise
  const isPublicBody = (eik) =>
    !eik ||
    publicEik.has(eik) ||
    publicEik.has(stem(eik)) ||
    authorityEik.has(eik) ||
    authorityEik.has(stem(eik));
  for (const b of bidders)
    if (b.valid && !b.ownership_kind && b.eik && !isPublicBody(String(b.eik)))
      privateCompanyKeys.add(companyNameKey(b.name));
  // The partidas, only with the ownership lists in hand: without them every partida would read as
  // private and the correction would pull board members of state enterprises off their seats (seen once
  // on dev: 291 filings, the energy holding among them). The register's name history counts too — a
  // declarant names the company as it was called when he signed, and companies get renamed.
  if (has('registry_deeds') && publicEik.size > 0) {
    for (const d of db
      .prepare(
        "SELECT eik, name, legal_form FROM registry_deeds WHERE outcome='ok' AND name IS NOT NULL",
      )
      .all())
      if (!isPublicBody(String(d.eik)))
        privateCompanyKeys.add(companyNameKey(registryCompanyName(d.name, d.legal_form)));
    if (has('registry_company_history'))
      for (const h of db.prepare('SELECT eik, names_json FROM registry_company_history').all()) {
        if (isPublicBody(String(h.eik))) continue;
        let names = [];
        try {
          names = JSON.parse(h.names_json) ?? [];
        } catch {
          continue;
        }
        for (const n of names)
          if (n?.name)
            privateCompanyKeys.add(
              companyNameKey(n.legalForm ? `${n.name} ${n.legalForm}` : n.name),
            );
      }
  }
  for (const a of db.prepare('SELECT name FROM authorities').all())
    privateCompanyKeys.delete(companyNameKey(a.name));
}
// Companies whose ownership the register leaves open (ADR-0047): not public, yet a public owner stands beside a
// company whose partida is not read, or beside a share the register does not record. Running one of them may
// be an office or a private interest, and nothing here can tell which — so such a management link is held, not
// published, and the owners whose partida would settle it are requested from the registry run.
const ownershipUnsettled = new Set();
{
  const columns = (t) =>
    new Set(
      db
        .prepare('SELECT name FROM pragma_table_info(?)')
        .all(t)
        .map((c) => c.name),
    );
  const ready =
    ['registry_roles', 'registry_deeds', 'state_owned_eik', 'public_owned_eik'].every(
      (t) => columns(t).size > 0,
    ) && ['type', 'type_group'].every((c) => columns('authorities').has(c));
  if (ready) {
    const owners = db.prepare(PUBLIC_OWNER_UNSETTLED_SQL).all();
    for (const o of owners) ownershipUnsettled.add(String(o.eik));
    if (hasRegistryRequests) {
      const request = db.prepare(
        'INSERT OR IGNORE INTO registry_requested_companies VALUES(?,?,?)',
      );
      for (const o of owners)
        if (o.unread === 1 && /^\d{9}$/.test(String(o.owner)))
          request.run(String(o.owner), `ownership:${o.eik}`, String(o.name ?? ''));
      for (const o of db.prepare(PUBLIC_OWNERSHIP_OWNERS_SQL).all())
        request.run(String(o.owner), `ownership:${o.eik}`, String(o.name ?? ''));
    }
  }
}
const rawInstitution = declarationInstitution;
const offices = resolveOffices(filings, {
  institutionOf: rawInstitution,
  sourceId: declarationSourceId,
  guidOf: declarantGuid,
  isPrivateCompany: (name) => privateCompanyKeys.has(companyNameKey(name)),
});
function officeInstitution(rec) {
  return offices.get(declarationSourceId(rec)) ?? rawInstitution(rec);
}
console.log(`Day-job filings re-homed to the declarant's office: ${offices.size}`);
const identity = rebuildPersonEntities(
  db,
  db,
  filings,
  sourcePersonOf,
  priorDocumentPersons,
  undefined,
  readJsonl(sourceGroupsFile),
);
console.log(`Person identity: ${JSON.stringify(identity.stats)}`);
const personOf = (rec) => identity.assignments.get(declarationSourceId(rec)) ?? sourcePersonOf(rec);
// The categories the register files the management of a public enterprise under: the boards of state and
// municipal enterprises, the state's and the municipalities' representatives on the bodies of companies they
// hold shares in, the state enterprises created by law and the subsidiaries of the state energy holding.
const PUBLIC_ENTERPRISE_CATEGORY =
  /ОП или ДП|държавно или общинско участие|държавните предприятия|Държавно предприятие|дъщерни дружества/u;
// A declarant who files in one of them and names a company as the office is that company's office-holder: running
// it is the office itself (ADR-0047 §2), whatever the ownership columns say today. Person → companies so named.
const publicEnterpriseOffices = new Map();
for (const f of filings) {
  if (!PUBLIC_ENTERPRISE_CATEGORY.test(f.category ?? '')) continue;
  const office = resolveEntity(officeInstitution(f));
  if (!office?.eik) continue;
  const pid = personOf(f);
  publicEnterpriseOffices.set(pid, (publicEnterpriseOffices.get(pid) ?? new Set()).add(office.eik));
}
// An organization whose own bodies have a category of their own in the register (OFFICE_ORGANIZATIONS): a
// declarant who files in it sits on those bodies as the office the declaration is filed for. For that declarant
// running the organization is the office, as running a public enterprise is; for nobody else, and the
// organization is not public property. Person → organizations so filed for.
const organizationOffices = new Map();
for (const f of filings) {
  const eik = officeOrganizationEik(f.category);
  if (!eik) continue;
  const pid = personOf(f);
  organizationOffices.set(pid, (organizationOffices.get(pid) ?? new Set()).add(eik));
}
// The id the same record carried before ADR-0040 — the listing's institution, abbreviations folded and
// nothing else. Kept only to carry the monotonicity snapshot across the
// change of grain; nothing is keyed on it.
const legacyPersonOf = (rec) =>
  `person:${companyNameKey(rec.person)}|${companyNameKey(canonicalInstitution(rec.institution))}`;
const legacyToCurrent = new Map();
const noteLegacy = (rec, pid) => {
  for (const old of [
    legacyPersonOf(rec),
    priorDocumentPersons.get(`${rec.folder}:${rec.xmlFile}`),
  ]) {
    if (!old) continue;
    const now = legacyToCurrent.get(old) ?? new Set();
    now.add(pid);
    legacyToCurrent.set(old, now);
  }
};
// Financial-interest kinds (a genuine stake), as opposed to management-only or listed securities.
const OWN_KINDS = new Set(['shares', 'participation', 'sole_trader']);
const agg = new Map();
let diN = 0,
  noMatch = 0,
  quarantined = 0,
  immaterialFamily = 0,
  unknownHolder = 0,
  namelessInstitution = 0,
  namelessPerson = 0,
  postDuplicate = 0;
// §2 ал.3 ПЗР canary (rail #3): every MATERIAL family holding must originate from a PUBLIC asset declaration.
// parse.mjs builds family scope SOLELY from parseAssets/<PublicPerson> (templateType 'assets'), so this map —
// material family holdings bucketed by their source declaration's template — must stay 100% 'assets'. Any other
// bucket = a relative's stake leaking from a non-public source (a consent/libel breach). Telemetry tripwire.
const familyMaterialByTemplate = new Map();

// Divest horizon, PER DECLARATION TYPE (`${pid}|${template}` → latest year the person filed a declaration of
// that type). A stake declared in a type-T document is only withdrawn when a LATER type-T declaration omits it;
// a later declaration of a DIFFERENT type — which for this person may structurally never carry company holdings
// — must not count, or its silence would read as a sale and drop a TRUE link (#226, Todor B1: 13% of holders
// declare a stake ONLY in the interests declaration). One record per declaration incl. empty / no-material ones,
// so a same-type divest-to-ZERO still advances the horizon. An absent/typeless file just yields no match ⇒ the
// link is kept (fail-safe: never withdraw on missing evidence).
//
// A filing whose <year> is unreadable falls back to its FOLDER year (#279 §1.3). Dropping the record
// instead — the previous behaviour — is not the fail-safe it resembles: an undated filing that vanishes
// never advances the horizon, so `divested` stays false and a stake the official has since SOLD keeps
// naming them on the public surface. That is a stale claim about a real person, which is the failure this
// surface can least afford. The folder year is an APPROXIMATION — it is the publication year and runs
// ahead of the declared year (migration 0003) — so it can advance the horizon by up to a year early. That
// errs toward WITHDRAWING a claim we are no longer sure of, which is the safe direction here.
//
// A filing datable by NEITHER field is still ignored: the fallback dates a filing, it does not invent one.
const filingMaxByPersonType = new Map();
const annualInventoryDocuments = new Map();
const annualDocumentKeys = new Map();
const unresolvedInventoryDocuments = new Set();
const sourceDocumentId = (r) => `decl:${r.folder}:${r.xmlFile}`;
// A holder cell that is only the declarant's first name (ADR-0051). On its own it stays unknown: a son or a
// father often bears the same first name. It is the declarant's own stake where a filing of the SAME year or
// LATER names the declarant in full in the holder cell of the same company and no other holder of it, and
// the filing itself lists no other line for that company, whoever its holder. Only the asset tables have a
// holder cell: an interests line (a stake or a post) says nothing about who holds the shares.
// The company is the same by its name key or by an ЕИК the name states or names exactly — a name-stem
// guess drops the legal form and names a company only, not this one.
const companyTies = (h) => {
  const key = companyNameKey(h.entity);
  const ties = isMatchableKey(key) ? [`key:${key}`] : [];
  const res = resolveEntity(h.entity);
  if (res?.eik && !res.ambiguous && res.method !== 'name_stem') ties.push(`eik:${res.eik}`);
  return ties;
};
const rowYear = (h) => (Number.isFinite(yr(h.year)) ? yr(h.year) : yr(h.folder));
const ownedInFull = new Map(); // person|company → [filing, year] of each holder cell naming the person in full
const companyLines = new Map(); // filing|company → asset lines for it
const otherHolderLines = new Map(); // filing|company → asset lines for it not held by the declarant in full
for (const h of sourceHoldings) {
  if (h.template !== 'assets' || !isMatchableKey(companyNameKey(h.person))) continue;
  for (const tie of companyTies(h)) {
    const line = `${sourceDocumentId(h)}|${tie}`;
    companyLines.set(line, (companyLines.get(line) ?? 0) + 1);
    if (h.holderRelation !== 'self') {
      otherHolderLines.set(line, (otherHolderLines.get(line) ?? 0) + 1);
      continue;
    }
    const key = `${personOf(h)}|${tie}`;
    // The confirming year is the declared one: the folder year runs ahead of it and would make an earlier
    // transfer look like the same year. A transfer in year N happened before that year's 31 December
    // snapshot, so it confirms only an earlier year.
    const y = yr(h.year);
    const until = h.timing === 'disposed' ? y - 1 : y;
    ownedInFull.set(key, [...(ownedInFull.get(key) ?? []), [sourceDocumentId(h), until]]);
  }
}
let firstNameHolder = 0;
const confirmHolder = (h) => {
  if (h.template !== 'assets' || h.holderRelation !== 'unknown' || !h.holderFirstName) return h;
  if (!isMatchableKey(companyNameKey(h.person))) return h;
  const doc = sourceDocumentId(h);
  const year = rowYear(h);
  const ties = companyTies(h);
  if (!Number.isFinite(year) || !ties.length) return h;
  if (ties.some((tie) => (companyLines.get(`${doc}|${tie}`) ?? 0) > 1)) return h;
  const pid = personOf(h);
  const confirmed = ties.some((tie) =>
    (ownedInFull.get(`${pid}|${tie}`) ?? []).some(
      ([other, until]) =>
        other !== doc &&
        Number.isFinite(until) &&
        until >= year &&
        !ties.some((t) => otherHolderLines.get(`${other}|${t}`)),
    ),
  );
  return confirmed ? { ...h, holderRelation: 'self', holderConfirmed: true } : h;
};
const holdingRows = sourceHoldings.map(confirmHolder);
for (const h of holdingRows) {
  if (h.kind === 'shares' && h.timing === 'annual' && h.holderRelation === 'unknown')
    unresolvedInventoryDocuments.add(sourceDocumentId(h));
}
let filingFolderDated = 0,
  filingUndatable = 0;
for (const f of readJsonl(path.join(STAGING, 'filings.jsonl'))) {
  // Only a recognised asset inventory is comparable with a later holding balance.
  // An interests document can report a partial change; its silence is not a full inventory.
  if (
    f.template !== 'assets' ||
    f.assetInventoryComparable === false ||
    unresolvedInventoryDocuments.has(sourceDocumentId(f)) ||
    !['Annualy', 'Annual', 'Yearly', 'Entry', 'Vacate'].includes(f.declarationType)
  )
    continue;
  if (!isMatchableKey(companyNameKey(f.person))) continue;
  let fy = yr(f.year);
  if (!Number.isFinite(fy)) {
    fy = yr(f.folder);
    if (!Number.isFinite(fy)) {
      // Counted, not silently dropped. A horizon we failed to advance is invisible in the output — the
      // link simply stays up — so without this the only symptom of a corpus-wide date regression would be
      // a surface that quietly stopped withdrawing anything.
      filingUndatable++;
      continue;
    }
    filingFolderDated++;
  }
  const k = `${personOf(f)}|${f.template ?? ''}`;
  filingMaxByPersonType.set(k, Math.max(filingMaxByPersonType.get(k) ?? fy, fy));
  // Two annual inventories describe the same 31 December snapshot. Their union
  // is not a correction rule: a positive and a negative statement need review.
  // Entry/final documents have different observation dates and are not compared here.
  if (['Annualy', 'Annual', 'Yearly'].includes(f.declarationType) && Number.isFinite(yr(f.year))) {
    const key = `${personOf(f)}|${fy}`;
    const docs = annualInventoryDocuments.get(key) ?? new Set();
    docs.add(sourceDocumentId(f));
    annualInventoryDocuments.set(key, docs);
    annualDocumentKeys.set(sourceDocumentId(f), key);
  }
}
if (filingFolderDated > 0 || filingUndatable > 0) {
  console.log(
    `  filings: ${filingFolderDated} dated by FOLDER (unreadable <year>), ${filingUndatable} undatable (ignored — no horizon)`,
  );
}

db.exec('BEGIN');
const postKey = (h) =>
  `${h.folder}|${h.xmlFile}|${companyNameKey(h.entity)}|${h.timing ?? 'annual'}`;
const declaredPosts = new Set(holdingRows.filter((h) => h.kind === 'management').map(postKey));
// A company the state or a municipality controls, or the declarant's own office (ADR-0047 §2). A minority
// public stake is not enough: the private partners of such a company own it and often run it too.
const publicEnterprise = (row, res) => {
  if (!res || res.ambiguous) return false;
  if (bidderByEik.get(res.eik)?.ownership_kind) return true;
  const pid = personOf(row);
  return Boolean(
    publicEnterpriseOffices.get(pid)?.has(res.eik) || organizationOffices.get(pid)?.has(res.eik),
  );
};
// Every company a declaration names by the register's pick, and every ЕИК a person states, by claim
// (person, whose stake, company name) — gathered before any holding is filtered out of link formation, so
// a stated ЕИК outranks the pick wherever it was made (see „a person who states the ЕИК" below).
const namesakePicks = [];
const statedEiks = new Map();
for (const row of holdingRows) {
  if (row.holderConfirmed) firstNameHolder++;
  // A participation line in a PUBLIC enterprise whose amount is a post („управител“) declares the office,
  // not a stake: its manager cannot be its private owner. It is recorded and judged as management. In a
  // private company the same word stays a stake — its sole owner is very often its manager too. When the
  // same declaration already lists a post in that company for the period, the line is not recorded twice.
  // The company is asked for as the links ask for it: a name many companies share is the one whose partida
  // names the holder (ADR-0050), and that one may well be a public enterprise.
  const post =
    row.kind === 'participation' &&
    declaresPostNotStake(row.detail) &&
    publicEnterprise(
      row,
      resolveEntity(row.entity, holdersOf(row, `decl:${row.folder}:${row.xmlFile}`)),
    );
  if (post && declaredPosts.has(postKey(row))) {
    postDuplicate++;
    continue;
  }
  const h = post ? { ...row, kind: 'management' } : row;
  // A degenerate official name folds to the empty person key (`person:`), which would MERGE every such
  // official into one identity and mis-attribute their links. Can't attribute a stake to a nameless person
  // — skip the row (bad-input, not a resolvable holding).
  if (!isMatchableKey(companyNameKey(h.person))) {
    namelessPerson++;
    continue;
  }
  const pid = personOf(h);
  noteLegacy(h, pid);
  // Namespace the declaration id by FOLDER, not the bare xmlFile. The register splits years across
  // suffixed folders; keying on the basename alone means two officials whose declarations share an
  // xmlFile across folders collapse to one `did` under INSERT OR IGNORE — the second's interests would
  // attach to the first (cross-person mis-attribution, the libel risk this surface exists to avoid).
  // folder+xmlFile is unique by construction, independent of any GUID-uniqueness assumption.
  const did = `decl:${h.folder}:${h.xmlFile}`;
  insPerson.run(pid, h.person);
  insDecl.run(
    did,
    pid,
    h.xmlFile,
    h.controlHash ?? null,
    h.folder,
    h.year ?? null,
    h.template,
    h.category ?? '',
    officeInstitution(h),
    h.position ?? '',
    `https://${CACBG_HOST}/${h.sourceFolder ?? h.folder}/${h.xmlFile}`,
  );
  const key = companyNameKey(h.entity);
  insDI.run(
    `di:${did}:${diN++}`,
    did,
    h.entity,
    key,
    h.kind,
    h.detail ?? '',
    h.timing ?? 'annual',
    h.seat ?? '',
  );
  const res = resolveEntity(h.entity, holdersOf(h, did));
  if (res && !res.ambiguous) {
    insDeclarationCompany.run(did, res.eik, res.method);
    const claim = `${pid}|${h.holderRelation === 'related' ? 'family' : 'self'}|${companyNameKey(bidderByEik.get(res.eik)?.name ?? '')}`;
    if (res.method === 'registry_namesake') namesakePicks.push({ did, claim, eik: res.eik });
    if (res.method === 'declared_eik')
      statedEiks.set(claim, (statedEiks.get(claim) ?? new Set()).add(res.eik));
  }
  // Preserve historical/disposal rows as source facts, but never let them establish
  // a positive holding during the filing year. "Prior" is appointment-relative,
  // and a disposal alone proves neither the retained balance nor a full exit date.
  if (h.timing === 'unknown') continue;
  const historical = ['disposed', 'prior'].includes(h.timing);
  // Unknown holder (B4): the holder cell is neither confidently the declarant's own name nor confidently a
  // relative's (an ambiguous 1-token-different / initials-only cell). Counted NOWHERE — it forms no link and
  // never advances a scope's ownership horizon — so a name we cannot resolve never pollutes a published
  // number (the self or family leaderboard). Retained in declared_interests for census.
  if (h.holderRelation === 'unknown') {
    unknownHolder++;
    continue;
  }
  // N10: the person grain is (name, institution). An EMPTY institution (after canonicalization) cannot
  // distinguish two same-named officials, so forming a link would risk attributing one person's stake to a
  // homonym (false attribution — libel). Withhold from link formation; the declaration + declared interest
  // are already recorded above for census. Counted so the dropped volume is visible in the Phase-0 report.
  if (!isMatchableKey(companyNameKey(identityInstitution(officeInstitution(h))))) {
    namelessInstitution++;
    continue;
  }
  // scope = whose stake this is. holderRelation='related' ⇒ a CLOSE RELATIVE's stake declared by the
  // official (anonymized downstream — the relative's name never enters staging). Everything else is the
  // official's own. Materiality gate = a real financial-interest kind in a CLOSELY-HELD company; listed
  // securities (АД/ЕАД) and management-only roles are not ownership (the „11 listed shares → €88M" trap).
  const scope = h.holderRelation === 'related' ? 'family' : 'self';
  const material = OWN_KINDS.has(h.kind) && closelyHeldForm(h.entity);
  // A family row is ONLY meaningful as an ownership signal — a relative's management role or listed
  // securities is not a publishable interest — so immaterial family rows form no link (still in declared_interests).
  if (scope === 'family' && !material) {
    immaterialFamily++;
    continue;
  }
  // §2 ал.3 canary: a material family holding reached link formation — bucket it by its source template so the
  // report can prove the rail-3 by-construction invariant (family ⟹ 'assets') actually held on this corpus.
  if (scope === 'family') {
    const t = h.template || '—';
    familyMaterialByTemplate.set(t, (familyMaterialByTemplate.get(t) ?? 0) + 1);
  }
  // resolve (clean name → declared ЕИК → extracted-from-prose name)
  if (!res || res.ambiguous) {
    if (res?.ambiguous) quarantined++;
    else noMatch++;
    continue;
  }
  const eik = res.eik;
  const bidder = bidderByEik.get(eik);
  const gid = `${pid}|${eik}|${scope}`; // self and family stakes in the same company are distinct claims
  let rec = agg.get(gid);
  if (!rec)
    rec = agg
      .set(gid, {
        pid,
        eik,
        scope,
        bidder,
        person: h.person,
        key: companyNameKey(bidder.name),
        kinds: new Set(),
        hasMaterialOwn: false,
        declYears: new Set(),
        ownYears: new Set(),
        observations: new Map(),
        templates: new Set(), // declaration types this stake was declared under — its divest horizon (B1/#226)
        relativeNames: new Set(), // family: the holders the declarations name for this stake (internal)
        institutions: new Set(),
        annualDocuments: new Map(),
        method: res.method,
      })
      .get(gid);
  if (METHOD_RANK[res.method] > METHOD_RANK[rec.method]) rec.method = res.method; // strongest evidence wins
  rec.kinds.add(h.kind);
  if (h.template) rec.templates.add(h.template);
  const y = yr(h.year);
  if (Number.isFinite(y) && !historical) rec.declYears.add(y);
  rec.observations.set(`${did}|${h.kind}|${h.timing ?? 'annual'}`, {
    declarationId: did,
    kind: h.kind,
    timing: h.timing ?? 'annual',
    reportedYear: Number.isFinite(y) ? String(y) : null,
  });
  // Per-company material ownership years (this resolved winner only) — `recOwnMax` below dates the link to its
  // last declaration, compared against the person's latest filing OF THE SAME declaration type(s) to detect
  // divestment (§8/E11). Material-ownership only: management filing cadence is unverified (spec §6). A
  // divest-to-ZERO (sell everything, file an empty same-type declaration) is caught too (B1): filings.jsonl
  // carries a record per declaration, so a stake absent from a later even-empty type-T filing is withdrawn.
  if (material) {
    rec.hasMaterialOwn = true;
    if (Number.isFinite(y) && !historical) rec.ownYears.add(y);
    const inventoryKey = annualDocumentKeys.get(did);
    if (inventoryKey && h.kind === 'shares' && h.timing === 'annual') {
      const docs = rec.annualDocuments.get(inventoryKey) ?? new Set();
      docs.add(did);
      rec.annualDocuments.set(inventoryKey, docs);
    }
  }
  const declaredInstitution = officeInstitution(h);
  if (declaredInstitution) rec.institutions.add(declaredInstitution);
}
const inventoryConflicts = [];
for (const rec of agg.values()) {
  for (const [key, positive] of rec.annualDocuments) {
    const missing = [...annualInventoryDocuments.get(key)].filter((did) => !positive.has(did));
    if (!missing.length) continue;
    const year = key.split('|').at(-1);
    (rec.disputedYears ??= new Set()).add(Number(year));
    for (const did of missing)
      rec.observations.set(`${did}|shares|not_listed`, {
        declarationId: did,
        kind: 'shares',
        timing: 'not_listed',
        reportedYear: year,
      });
    inventoryConflicts.push({
      personId: rec.pid,
      eik: rec.eik,
      scope: rec.scope,
      year: key.split('|').at(-1),
      positiveDocuments: [...positive],
      otherDocuments: missing,
    });
  }
}
fs.writeFileSync(
  path.join(STAGING, 'inventory-conflicts.jsonl'),
  inventoryConflicts.map((r) => JSON.stringify(r) + '\n').join(''),
);
if (inventoryConflicts.length)
  console.log(
    `  ${inventoryConflicts.length} differing annual ownership snapshots — provenance retained; disputed years excluded from declaration timing`,
  );
// related persons (internal/PII)
let rpN = 0;
for (const r of readJsonl(path.join(STAGING, 'related.jsonl'))) {
  // Same folder-namespaced key as the holdings loop — so the related rows of a declaration resolve to
  // the very declaration the holdings loop inserted (and so cross-folder xmlFile clashes can't merge).
  const did = `decl:${r.folder}:${r.xmlFile}`;
  if (!db.prepare('SELECT 1 FROM declarations WHERE id=?').get(did)) {
    insPerson.run(personOf(r), r.person);
    insDecl.run(
      did,
      personOf(r),
      r.xmlFile,
      null,
      r.folder,
      r.year ?? null,
      'interests',
      '',
      officeInstitution(r),
      '',
      `https://${CACBG_HOST}/${r.sourceFolder ?? r.folder}/${r.xmlFile}`,
    );
  }
  if (r.related_kind === 'stake_holder') {
    const res = resolveEntity(r.info ?? '', [r.related_name]);
    const rec = res?.eik ? agg.get(`${personOf(r)}|${res.eik}|family`) : null;
    if (rec) rec.relativeNames.add(r.related_name);
  }
  insRP.run(
    `rp:${did}:${rpN++}`,
    did,
    r.related_name,
    r.related_kind,
    r.info ?? '',
    r.timing ?? 'current',
  );
}
// Retain every attributed filing, including unresolved source records with no company rows.
// Public lists still require published interests; assigning other filings to a canonical identity
// must not silently delete this source record's remaining documents.
const insMetadata = db.prepare('INSERT OR REPLACE INTO declaration_metadata VALUES(?,?,?,?)');
for (const f of readJsonl(path.join(STAGING, 'filings.jsonl'))) {
  const pid = personOf(f);
  if (!f.folder || !f.xmlFile) continue;
  insPerson.run(pid, f.person);
  const did = `decl:${f.folder}:${f.xmlFile}`;
  insDecl.run(
    did,
    pid,
    f.xmlFile,
    f.controlHash ?? null,
    f.folder,
    f.year ?? null,
    f.template ?? 'unknown',
    f.category ?? '',
    officeInstitution(f),
    f.position ?? '',
    `https://${CACBG_HOST}/${f.sourceFolder ?? f.folder}/${f.xmlFile}`,
  );
  noteLegacy(f, pid);
  insMetadata.run(did, f.declarationType ?? null, f.declaredOn ?? null, f.submittedOn ?? null);
}

// Prefer the register's latest individual observation; otherwise the latest dated declaration.
db.exec(`UPDATE persons SET name=COALESCE(
  (SELECT rp.name FROM person_entities e JOIN registry_persons rp ON rp.indent=e.registry_indent WHERE e.id=persons.id),
  (SELECT s.name FROM person_sources s JOIN declarations d ON s.source_key=d.folder_year||':'||d.xml_file
   LEFT JOIN declaration_metadata m ON m.declaration_id=d.id WHERE d.person_id=persons.id AND s.active=1 AND s.namespace='cacbg'
   ORDER BY COALESCE(m.declared_on,d.declared_year) DESC,d.id DESC LIMIT 1),name)`);
db.exec('COMMIT');
buildPersonRegistryLinks(db);

// --- enrich each (person,eik) → interest_links (+ per-authority breakdown) -----------------------
// THE WRITER of contract_count / contract_value_eur. Its join shape (contracts→tenders→authorities→
// bidders) is mirrored by CONTRACT_JOIN in packages/db/src/queries/related-persons.ts, so that the
// read-time subset can never exceed what was stored. `authorities` here IS projected (the per-authority
// breakdown needs the name), unlike on the read side where it looks dead — that asymmetry is why the two
// have to be pinned to each other rather than reasoned about separately. related-persons-sql.test.ts
// asserts they agree; change one only by changing both, and re-baseline ADR-0033 §10 when you do.
const contractStmt = db.prepare(
  "SELECT strftime('%Y', c.signed_at) yr, a.id auth_id, a.name authority, c.amount_eur eur FROM contracts c JOIN tenders t ON t.id=c.tender_id JOIN authorities a ON a.id=t.authority_id JOIN bidders b ON b.id=c.bidder_id WHERE b.eik_normalized=?",
);
const insLink = db.prepare(
  'INSERT INTO interest_links(id,link_key,person_id,bidder_id,eik,entity_key,match_method,matcher_version,publish_tier,relation,interest_class,contemporaneous,own_institution,evidence_count,first_declared_year,last_declared_year,contract_count,contract_value_eur,first_contract_year,last_contract_year,status) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
);
const insILA = db.prepare(
  'INSERT OR IGNORE INTO interest_link_authorities(link_key,authority_id,authority_name,contract_count,value_eur,own) VALUES(?,?,?,?,?,?)',
);
// The evidence seal (#279 §8, migration 0006). Written for EVERY link, not only published ones — the
// seals on held and withdrawn links are what let the review queue explain itself. `matched_fact` is a
// closed vocabulary and must NEVER carry a name; the audit enforces that with a pattern check.
const insEvidence = db.prepare(
  'INSERT OR REPLACE INTO interest_link_evidence(link_key,evidence_kind,registry_role,matched_fact,entry_number,entry_date,lookup_date,rules_version,live_status) VALUES(?,?,?,?,?,?,?,?,?)',
);
const insHistory = db.prepare('INSERT INTO interest_link_history VALUES(?,?,?)');
const insObservation = db.prepare('INSERT INTO interest_link_observations VALUES(?,?,?,?,?)');
// Distinct officials who declared each company (ЕИК). A private interest has ONE owner-declarant; a
// public body's board is declared by MANY rotating members — the deterministic ex-officio tell (ADR-0019).
// ── Trade Register evidence: the candidate set, the fail-closed gate, and the deed reader ─────────
// Identity now rests on a checkable registry fact rather than on the shape of the declared name
// (#279, ADR-0033). A missing cache is an error; each surfaced link must have its own
// current verdict and supporting fact. No arbitrary percentage or link-count floor.
// Complete-build and audit proofs guard publication of the resulting snapshot.
//
// The candidate set is every resolved ЕИК across ALL aggregates, not just the ones that end up
// published: a link held for want of evidence still needs its deed to say so.
const candidateEiks = [...new Set([...agg.values()].map((r) => r.eik))].sort();
fs.writeFileSync(path.join(STAGING, 'candidate-eiks.txt'), candidateEiks.join('\n') + '\n');

/**
 * The link identity and the declaration side of its evidence question — the decision pass's input
 * (ADR-0037, ADR-0041), and the key its verdict is read back by. Returns null for an aggregate that
 * forms no link.
 *
 * ONE builder, used by both passes on purpose. A verdict is current only for a hash of this object, so
 * an emit pass and a load pass that built it even slightly differently would hold every link as
 * undecided — a silently emptied surface, not an error.
 *
 * Carries the DECLARANT's name: a public official, published by the source register and by our own
 * surface. For a relative's stake also the holder names the declaration gives for it — internal staging,
 * read by the decision pass only to produce a boolean (ADR-0044). Never anyone from a deed.
 */
const provenIdentities = new Map(
  db
    .prepare('SELECT id,registry_indent FROM person_entities WHERE registry_indent IS NOT NULL')
    .all()
    .map((r) => [r.id, r.registry_indent]),
);
// Family scope = the official's declaration discloses a related person's stake (relation 'related').
// Self scope: owns / manages / owns+manages from material ownership + management roles. One definition: the
// decision pass judges a stake and a management by different rungs (tr-rules-10), so it reads the same answer.
function relationOf(rec) {
  if (rec.scope === 'family') return 'related';
  if (rec.kinds.has('management')) return rec.hasMaterialOwn ? 'owns+manages' : 'manages';
  return 'owns'; // hasMaterialOwn is guaranteed here (immaterial self skipped)
}
function linkRecordFor(rec) {
  // The same skip the decision loop applies: an immaterial self record is census, not a link. Emitting
  // it would ask the decision pass a question no decision ever uses.
  if (rec.scope === 'self' && !rec.hasMaterialOwn && !rec.kinds.has('management')) return null;
  // A management observation must not extend an ownership window.
  const declYears = [...(rec.hasMaterialOwn ? rec.ownYears : rec.declYears)];
  return {
    linkKey: rec.scope === 'family' ? `${rec.pid}|${rec.eik}|family` : `${rec.pid}|${rec.eik}`,
    eik: rec.eik,
    declarantName: rec.person,
    registryIndent: provenIdentities.get(rec.pid) ?? null,
    declaredEik: rec.method === 'declared_eik',
    firstDeclaredYear: declYears.length ? Math.min(...declYears) : null,
    scope: rec.scope,
    relation: relationOf(rec),
    relativeNames: [...rec.relativeNames].sort(),
  };
}
const candidateLinks = [...agg.values()].map(linkRecordFor).filter(Boolean);
fs.writeFileSync(
  path.join(STAGING, 'candidate-links.jsonl'),
  candidateLinks.map((l) => JSON.stringify(l)).join('\n') + '\n',
);

if (EMIT_CANDIDATES_ONLY) {
  try {
    // Hand the request tables to the catch-up pass as one complete replacement, just as in the
    // final load. Keep the candidate pass's rebuilt person and link tables in the throwaway copy.
    const requestTables = [
      ...(hasRegistryRequests ? ['registry_requested_companies'] : []),
      ...(hasRegistryNames ? ['registry_requested_names'] : []),
    ];
    if (requestTables.length) {
      db.prepare('ATTACH DATABASE ? AS work').run(DB);
      db.exec('BEGIN');
      for (const table of requestTables)
        db.exec(
          `DELETE FROM work.${table}; INSERT INTO work.${table} SELECT * FROM main.${table};`,
        );
      db.exec('COMMIT');
    }
  } finally {
    db.close();
    for (const suffix of ['', ...SQLITE_SIDECARS])
      fs.rmSync(`${WORK_DB}${suffix}`, { force: true });
  }
  console.log(
    `${candidateEiks.length} candidate ЕИК / ${candidateLinks.length} link(s) written for the ` +
      `decision pass; stopping (--emit-candidates)`,
  );
  process.exit(0);
}

if (!fs.existsSync(TR_CACHE_DB)) {
  db.close();
  throw new Error(
    `REFUSE TO LOAD: no Trade Register cache at ${TR_CACHE_DB}. Every publishing decision now rests ` +
      `on a registry fact (ADR-0033); without the cache there is no evidence to rest on. Run ` +
      `scripts/tr/decide.mjs --links-file ${path.join(STAGING, 'candidate-links.jsonl')} --registry-db <the work DB> first.`,
  );
}
const trCache = openCache(TR_CACHE_DB);
const trCoverage = coverage(trCache, candidateEiks);
console.log(
  `TR deeds: ${trCoverage.covered}/${trCoverage.wanted} ЕИК covered ` +
    `(fetched ${trCoverage.fetched}, outside ТР ${trCoverage.outsideTr}, missing ${trCoverage.missing})`,
);

// Verdict coverage is telemetry. Each published link still requires its own current evidence.
// `verdictIsCurrent`, not a hand-rolled copy. There were two copies of this predicate here and both
// could be deleted with every test still green — on the LAST fail-closed check before publishing a
// claim about a named person. The duplication is why the cache-side test could not kill the loader-side
// mutation; one definition means one thing to test.
//
// `maxAgeDays` is deliberately omitted: every verdict is decided afresh on every run, against the
// registry as the daily ETL last read it, so its age is the age of that read — and that date travels
// onto the link, where the reader sees it.
const verdictCurrency = { rulesVersion: RULES_VERSION };
const linksAwaitingVerdict = candidateLinks.filter(
  (l) => !verdictIsCurrent(readVerdict(trCache, l.linkKey), splitLinkRecord(l), verdictCurrency),
);
const verdictsCurrent = candidateLinks.length - linksAwaitingVerdict.length;
const verdictRatio = candidateLinks.length === 0 ? 1 : verdictsCurrent / candidateLinks.length;
console.log(
  `TR verdicts: ${verdictsCurrent}/${candidateLinks.length} current ` +
    `(${(verdictRatio * 100).toFixed(1)}%)`,
);
if (linksAwaitingVerdict.length) {
  // ЕИК only, never link_key: the key embeds the official's name, and a name has no business in a CI
  // log (ADR-0033 decision 5). The ЕИК is what the operator needs to see which companies are not read yet.
  const eiks = [...new Set(linksAwaitingVerdict.map((l) => l.eik))].sort();
  console.log(
    `  awaiting a registry verdict: ${eiks.slice(0, 20).join(', ')}` +
      (eiks.length > 20 ? ` … and ${eiks.length - 20} more` : ''),
  );
}
// The lookup date sealed on every link: when the evidence was gathered, not when it was interpreted.
// It is the freshness bound the methodology page has to state, so it comes from the cache rather than
// from `now` — a re-run over an unchanged cache must not make the evidence look fresher than it is.
// Fallback only, for a link with no verdict of its own. A single global MAX would stamp the latest read
// onto a company read weeks earlier and overstate the freshness the methodology page promises — so the
// sealed date is per link, taken from the verdict's own decided_at (the day the registry layer read that
// company), and this is what is left when there is no verdict at all.
const trLookupFallback = (() => {
  const row = trCache.prepare('SELECT MAX(fetched_at) m FROM deeds').get();
  return row?.m ? String(row.m).slice(0, 10) : new Date().toISOString().slice(0, 10);
})();

// Interpretation class (ADR-0047). A stake is a private interest. So is running a private company: its
// manager is treated as its owner, the relation says which. Running a public enterprise — one the state or a
// municipality controls (bidders.ownership_kind) — is a held position, never a private interest; so is running
// the organization whose bodies the declarant files for. A family-scope link is its own class (relative's
// declared stake).
function interestClass(rec, relation) {
  // The office this person's own declarations name — a public enterprise or the organization they file for.
  if (
    rec.scope !== 'family' &&
    relation === 'manages' &&
    (publicEnterpriseOffices.get(rec.pid)?.has(rec.eik) ||
      organizationOffices.get(rec.pid)?.has(rec.eik))
  )
    return 'ex_officio_board';
  return interestClassOf({
    scope: rec.scope,
    relation,
    ownershipKind: rec.bidder.ownership_kind,
    publicStake: publicStakeEik.has(String(rec.bidder.eik)),
  });
}
// A person who states the ЕИК of one namesake in another declaration has said which company the name means:
// the register's pick for a mention without the ЕИК must not add a second company beside it — neither as a
// link nor as the company those declarations are shown to name.
const dropNamesakePick = db.prepare(
  "DELETE FROM declaration_companies WHERE declaration_id=? AND eik=? AND match_method='registry_namesake'",
);
// Contradicted only when the person states other ЕИК and never this one: a pick that agrees with a stated ЕИК
// is the company the person means.
const statedElsewhere = (claim, eik) => {
  const stated = statedEiks.get(claim);
  return Boolean(stated?.size) && !stated.has(eik);
};
for (const [gid, rec] of agg)
  if (
    rec.method === 'registry_namesake' &&
    statedElsewhere(`${rec.pid}|${rec.scope}|${rec.key}`, rec.eik)
  )
    agg.delete(gid);
// One declaration names a company once (declaration_companies is keyed by declaration and ЕИК), whoever's stake
// it is: a row another surviving stake still rests on stays.
const stillNamed = new Set();
for (const rec of agg.values())
  for (const o of rec.observations.values()) stillNamed.add(`${o.declarationId}|${rec.eik}`);
for (const pick of namesakePicks)
  if (statedElsewhere(pick.claim, pick.eik) && !stillNamed.has(`${pick.did}|${pick.eik}`))
    dropNamesakePick.run(pick.did, pick.eik);
const heldOwnershipOpen = new Set(); // ЕИК whose management link the open ownership holds back
db.exec('BEGIN');
for (const rec of agg.values()) {
  // Immaterial self record (listed securities / АД-form, no management role): recorded in
  // declared_interests for census, but it is not a publishable financial interest — form no link.
  if (rec.scope === 'self' && !rec.hasMaterialOwn && !rec.kinds.has('management')) continue;
  // A management observation must not extend an ownership window.
  const declYears = [...(rec.hasMaterialOwn ? rec.ownYears : rec.declYears)];
  const instNorms = [...rec.institutions].map(institutionMatchKey).filter(Boolean);
  const instNormsLong = instNorms.filter((i) => i.length >= 12);
  const locTokens = [...rec.institutions].map(localityToken).filter(Boolean);
  // Every word of every declared institution, for the place read from the authority's side.
  const instWords = new Set(
    instNorms.flatMap((i) => i.split(/[^А-ЯЁ]+/u)).filter((w) => w.length >= 4),
  );
  const years = new Set();
  let cCount = 0,
    cValue = 0,
    hasValue = false;
  const perAuth = new Map(); // auth_id → {name, count, value, own}
  for (const r of contractStmt.all(rec.eik)) {
    cCount++;
    if (r.yr) years.add(Number(r.yr));
    if (r.eur != null) {
      cValue += r.eur;
      hasValue = true;
    }
    let a = perAuth.get(r.auth_id);
    if (!a)
      a = perAuth
        .set(r.auth_id, { name: r.authority ?? '', count: 0, value: 0, own: 'none' })
        .get(r.auth_id);
    a.count++;
    if (r.eur != null) a.value += r.eur;
  }
  // ── the evidence ladder replaces the publish tiers (ADR-0033 decision 1) ────────────────────────
  // The company is the resolved ЕИК; a name leading to more than one is quarantined before this point.
  // „Неизвестна" — the withholding verdict, used for every way of ending up with no usable evidence.
  const noEvidence = () => ({
    kind: 'unknown',
    publishable: false,
    registryRole: null,
    matchedFact: null,
    entryNumber: null,
    entryDate: null,
    rulesVersion: RULES_VERSION,
  });
  // A missing or stale verdict yields no evidence: the link is held, never published.
  // The decision was reached by the decision pass, against the registry facts it rests on (ADR-0041).
  // This pass reads it; it never re-derives one.
  //
  // A verdict is usable only if it answers TODAY's question: same rules version, same declaration
  // inputs. Age is deliberately NOT a condition here — the lookup date travels onto the link, where the
  // reader sees it.
  const linkRecord = linkRecordFor(rec);
  const cached = linkRecord ? readVerdict(trCache, linkRecord.linkKey) : null;
  const usable =
    cached != null && verdictIsCurrent(cached, splitLinkRecord(linkRecord), verdictCurrency);
  if (!usable && cached != null) {
    console.error(
      `  ${rec.eik}: verdict is stale (rules or declaration moved) — link held until re-decided`,
    );
  }
  // „Неизвестна" is the honest answer for a link the registry layer has not reached yet: held, never a reason
  // to publish. It is exactly what an uncached ЕИК produced before, so the surface degrades the same
  // way it always did — one link at a time, downward.
  const verdict = usable
    ? {
        kind: cached.kind,
        publishable: cached.publishable,
        registryRole: cached.registryRole,
        matchedFact: cached.matchedFact,
        entryNumber: cached.entryNumber,
        entryDate: cached.entryDate,
        rulesVersion: cached.rulesVersion,
      }
    : noEvidence();
  const tier = verdict.kind;
  const contemporaneous = [...years].some(
    (cy) => !rec.disputedYears?.has(cy) && temporalStatus(declYears, cy) === 'contemporaneous',
  )
    ? 1
    : 0;
  // link-level own_institution = strongest per-authority verdict (exact > name_contains > locality > none)
  let ownInst = 'none';
  for (const [, a] of perAuth) {
    a.own = authOwn(a.name, instNorms, instNormsLong, locTokens, instWords);
    if (OWN_RANK[a.own] > OWN_RANK[ownInst]) ownInst = a.own;
  }
  const relation = relationOf(rec);
  const iClass = interestClass(rec, relation);
  // Self link_key stays `pid|eik` (preserves human-curated suppression keys); family is a distinct claim.
  const linkKey = rec.scope === 'family' ? `${rec.pid}|${rec.eik}|family` : `${rec.pid}|${rec.eik}`;
  // A later comparable omission dates the declaration history. It does not erase
  // the earlier evidence and does not establish an exact sale/termination date.
  const recOwnMax = rec.ownYears.size ? Math.max(...rec.ownYears) : null;
  // Divestment horizon = the person's latest filing year AMONG the declaration type(s) this stake was declared
  // under (rec.templates). A later filing of a different type is ignored: for a holder who declares a company
  // only in the interests declaration, a subsequent asset-only declaration carries no company section, so its
  // silence is not evidence of a sale — counting it would withdraw a TRUE link (#226, Todor B1). Same-type
  // filings (incl. empty ones) still advance it, so a divest-to-ZERO is caught. No same-type later filing ⇒
  // horizon stays at/under recOwnMax ⇒ the link is kept (fail-safe on missing evidence).
  let horizon = -Infinity;
  for (const t of rec.templates) {
    const fm = filingMaxByPersonType.get(`${rec.pid}|${t}`);
    if (fm != null) horizon = Math.max(horizon, fm);
  }
  const divested =
    (relation === 'owns' || relation === 'owns+manages' || relation === 'related') &&
    recOwnMax != null &&
    Number.isFinite(horizon) &&
    horizon > recOwnMax;
  // status must be SELF-DESCRIBING in D1: 'published' means "on the public surface", not merely "passed the
  // tier gate". Both the official's OWN material ownership (private_ownership) AND a close relative's declared
  // stake (family_ownership) surface, identically (ADR-0032, superseding ADR-0030): the public-interest basis
  // is the same declared-stake × procurement-winner signal, and the relative's NAME never enters staging, the
  // DB or the DTO (parse.mjs keeps only holderRelation), nor is the relationship type ever asserted — the card
  // says only „свързано лице". § 2 ал. 3 ПЗР (asset declaration not public for some admin staff) is honored
  // BY CONSTRUCTION: family_ownership can arise only from the ASSET declaration (parse.mjs parseAssets /
  // <PublicPerson>), so a person whose asset declaration is not published at source has no family link to
  // surface — we never exceed the source. A public enterprise's management (ex_officio_board) never surfaces
  // as an interest; it is a held position (ADR-0047). Non-surfaced
  // classes that would otherwise publish get 'internal'; suppressed/withdrawn/held still take precedence.
  // Zero-contract gate (I5): the surface's whole premise is „a stake in a company that WON public money".
  // A match to a bidder with no recorded contracts (cCount===0 — a winner row with every contract deduped/
  // filtered away, or a name-only match to a non-winning entity) has no procurement conflict to show: the
  // card would read „0 договори · 0 €". Such a link is collected but never surfaces — treat it like a
  // non-surfaced class ('internal'), not 'published'. cValue can legitimately be 0 with cCount>0 (contracts
  // whose amount is unknown/NULL) — that is a real conflict of unknown value, so gate on COUNT, not value.
  const surfaces = (iClass === 'private_ownership' || iClass === 'family_ownership') && cCount > 0;
  // §7: „terminated" is an inference from SILENCE, and its commonest cause is a finished mandate, not a
  // sale. Before ADR-0021 E11's withdrawal takes effect, a terminated OWN stake is reconciled against the
  // live deed: a person still registered as an owner has not divested. Family stakes are never reconciled
  // — the registered owner there is the relative, whose name we neither store nor check.
  // PHASE 1 uses only `terminated`; the „и към днешна дата" label is computed and deliberately not
  // rendered (ADR-0033 decision 4 — it asserts a present tense behind an LIA addendum).
  // Read from the verdict, not recomputed: the deed it needs is deliberately gone by now (ADR-0037).
  // Without a usable verdict there is nothing to reconcile against, and the honest fallback is the
  // unreconciled `divested` — the same answer the old code gave for an uncached ЕИК.
  const recon =
    divested && rec.scope === 'self' && usable && cached.reconTerminated != null
      ? { terminated: cached.reconTerminated, label: cached.reconLabel }
      : { terminated: divested, label: null };
  const terminatedEffective = recon.terminated;

  // Order matters and differs from the old ladder: `internal` is now decided BEFORE `published`, so a
  // non-surfaced class (ex-officio board, management-only, zero-contract) can never land in `held`.
  // `held` is the REVIEW QUEUE, and its population is exactly the evidence rungs that withhold —
  // bar_joint_stock, unknown and outside_tr — plus the management of a company whose ownership is open:
  // running it may be an office rather than an interest, so it waits until the register settles it. A stake
  // is a private interest whoever the co-owners are, so only management waits.
  const ownershipOpen =
    relation === 'manages' && iClass === 'private_ownership' && ownershipUnsettled.has(rec.eik);
  const status = isSuppressed(linkKey)
    ? 'suppressed'
    : verdict.kind === 'refuted'
      ? 'withdrawn' // §5.4 — own stakes only; evidence.mjs refuses to refute a family stake
      : !surfaces
        ? 'internal'
        : ownershipOpen
          ? 'held'
          : verdict.publishable
            ? 'published'
            : 'held';
  if (ownershipOpen && surfaces && verdict.publishable) heldOwnershipOpen.add(rec.eik);
  const yrs = [...years];
  insLink.run(
    `il:${linkKey}`,
    linkKey,
    rec.pid,
    rec.bidder.id,
    rec.eik,
    rec.key,
    rec.method,
    MATCHER_VERSION,
    tier,
    relation,
    iClass,
    contemporaneous,
    ownInst,
    rec.kinds.size,
    declYears.length ? String(Math.min(...declYears)) : null,
    declYears.length ? String(Math.max(...declYears)) : null,
    cCount,
    hasValue ? cValue : null,
    yrs.length ? String(Math.min(...yrs)) : null,
    yrs.length ? String(Math.max(...yrs)) : null,
    status,
  );
  // live_status is RE-DERIVED every run and never treated as part of the permanent seal (ADR-0033 R3):
  // it asserts a present tense whose freshness is bounded by the cache refresh cycle.
  const liveStatus = !terminatedEffective
    ? recon.label === 'owner_today'
      ? 'terminated_owner_still'
      : 'live'
    : recon.label === 'manager_today'
      ? 'terminated_manager_still'
      : 'terminated';
  // Refuse at WRITE time, not only in the post-hoc audit. The audit runs after the whole domain is
  // built; by then the name is already in a table, and a run that dies on a suppressed-by-default axis
  // could ship it. `matched_fact` is the one sealed column derived from a deed's text, so it is the one
  // place a third-party name can reach a served row — the rail belongs where the value is produced.
  if (!isSealedFact(verdict.matchedFact))
    throw new Error(
      `REFUSE TO SEAL: matched_fact for ${linkKey} is outside the closed vocabulary — a name may have ` +
        `leaked out of a deed (#279 §9, ADR-0033 decision 5)`,
    );
  insEvidence.run(
    linkKey,
    verdict.kind,
    verdict.registryRole,
    verdict.matchedFact,
    verdict.entryNumber,
    verdict.entryDate,
    usable ? String(cached.decidedAt).slice(0, 10) : trLookupFallback,
    verdict.rulesVersion,
    liveStatus,
  );
  for (const o of rec.observations.values())
    insObservation.run(linkKey, o.declarationId, o.kind, o.timing, o.reportedYear);
  if (divested || (usable && cached.roleEndedOn)) {
    insHistory.run(
      linkKey,
      divested ? String(horizon) : null,
      usable ? (cached.roleEndedOn ?? null) : null,
    );
  }
  for (const [auth_id, a] of perAuth)
    insILA.run(linkKey, auth_id, a.name, a.count, a.value || null, a.own);
}
db.exec('COMMIT');
// ЕИК only, as with the verdicts awaited above: the operator needs the companies, never the names.
if (heldOwnershipOpen.size)
  console.log(
    `  held — ownership still open (a public owner beside an unread company or an unrecorded share): ` +
      [...heldOwnershipOpen].sort().join(', '),
  );

// The monotonicity snapshot (§8). A prior key names the official by the id they carried when it was
// published; across a change of identity grain (ADR-0040) it is carried to the id they carry now before
// the gate compares — the same claim under a new id is not a disappearance. A legacy id that now splits
// (namesakes the old grain merged) resolves by the one id that built this very link; a key that resolves to
// nothing keeps its old form and the gate reports it, which is right: that claim is gone.
//
// Not written by the bootstrap pass (it exited above), which works on a throwaway copy and has no business
// restating what the real run is about to record. tmp + rename, not a bare write: a crash mid-write leaves a
// truncated file, and audit.mjs deliberately does NOT swallow a parse failure here (only ENOENT is a
// legitimate first run), so a torn snapshot would wedge every subsequent audit until cleared by hand.
const builtKeys = new Set(
  db
    .prepare('SELECT link_key FROM interest_links')
    .all()
    .map((r) => r.link_key),
);
// A previous run may already use the ADR-0040 grain. Carry those ids through a later
// conservative institution spelling fix as well (e.g. "ОБЛАСТ ОБЛАСТ ТЪРГОВИЩЕ").
// Require the exact company/scope claim to have been rebuilt; a matching name alone is insufficient.
const splitClaim = (key) => {
  const parts = key.split('|');
  const family = parts.at(-1) === 'family';
  const suffix = parts.splice(family ? -2 : -1).join('|');
  return { pid: parts.join('|'), suffix };
};
for (const prior of snapshot) {
  if (builtKeys.has(prior.link_key)) continue;
  const { pid: old, suffix } = splitClaim(prior.link_key);
  if (!old.includes('|')) continue;
  const [name, institution] = old.replace(/^person:/, '').split('|');
  const pid = personId(name, institution);
  if (pid === old || !builtKeys.has(`${pid}|${suffix}`)) continue;
  const now = legacyToCurrent.get(old) ?? new Set();
  now.add(pid);
  legacyToCurrent.set(old, now);
}
const carryKey = (key) => {
  const { pid, suffix } = splitClaim(key);
  const now = [...(legacyToCurrent.get(pid) ?? [])]
    .map((id) => `${id}|${suffix}`)
    .filter((k) => builtKeys.has(k));
  return now.length === 1 ? now[0] : key;
};
// A reload without the links the audit withheld (scripts/related-persons-job.mjs) rebuilds over the first
// load of this same run, so the work DB no longer holds the last published generation. That load already
// wrote it out, and the audit must keep comparing against it.
const reload = Boolean(process.env.CACBG_WITHHOLD_LIST);
if (!reload || !fs.existsSync(path.join(STAGING, 'published-snapshot.json'))) {
  const snapPath = path.join(STAGING, 'published-snapshot.json');
  const snapTmp = `${snapPath}.tmp`;
  const carried = snapshot.map((p) => ({ ...p, link_key: carryKey(p.link_key) }));
  fs.writeFileSync(snapTmp, JSON.stringify(carried, null, 2) + '\n');
  fs.renameSync(snapTmp, snapPath);
}

// Legacy URL membership is retained in person_source_aliases, including split destinations.

// B3 unused-suppression gate: every entry in the version-controlled list MUST have matched exactly one built
// link. A fingerprint that matched NOTHING (a changed institution in the key, a reformatted ЕИК, or a wrong
// salt) means a taken-down link would silently return to the public surface — the exact defect this
// mechanism exists to prevent. Fail the build (non-zero exit) instead of shipping a silent un-suppression.
const unusedSupp = [...suppressedFp].filter((fp) => !usedSuppressions.has(fp));
if (unusedSupp.length > 0) {
  trCache.close();
  db.close();
  throw new Error(
    `${unusedSupp.length} suppression(s) matched NO built link — a stale/mis-keyed takedown would silently ` +
      `un-suppress a contested link. Fix or remove the entry (or re-fingerprint after a key rotation). ` +
      `Unmatched fingerprints: ${unusedSupp.map((f) => f.slice(0, 12) + '…').join(', ')}`,
  );
}

// --- integrity + report -------------------------------------------------------------------------
const q = (sql, ...a) => db.prepare(sql).all(...a);
const one = (sql, ...a) => db.prepare(sql).get(...a);
const links = one('SELECT COUNT(*) n FROM interest_links').n;
const pub = one("SELECT COUNT(*) n FROM interest_links WHERE status='published'").n;
// Per-interest-class € deduped per ЕИК (money is per-winner, not per-link — see published_contract_value_eur).
// Own map so the value SUMs per (class, ЕИК) while the link COUNT below stays per-link, without a nested
// correlated subquery.
const classValueByClass = new Map(
  q(
    "SELECT interest_class, ROUND(COALESCE(SUM(v),0)) v FROM (SELECT interest_class, eik, MAX(contract_value_eur) v FROM interest_links WHERE status='published' GROUP BY interest_class, eik) GROUP BY interest_class",
  ).map((r) => [r.interest_class, r.v]),
);
// Relatives the register confirms at the declared company, after every link has its observations.
const relativesLinked = buildPersonRelatives(db);
const S = {
  persons: one('SELECT COUNT(*) n FROM persons').n,
  relatives_linked: relativesLinked,
  declarations: one('SELECT COUNT(*) n FROM declarations').n,
  declared_interests: one('SELECT COUNT(*) n FROM declared_interests').n,
  related_internal: one('SELECT COUNT(*) n FROM related_persons_internal').n,
  interest_links: links,
  published: pub,
  held_for_census: one("SELECT COUNT(*) n FROM interest_links WHERE status='held'").n,
  // Companies whose management link the register would let publish, held while their ownership is open.
  held_ownership_open_companies: heldOwnershipOpen.size,
  suppressed: one("SELECT COUNT(*) n FROM interest_links WHERE status='suppressed'").n,
  withdrawn_divested: one("SELECT COUNT(*) n FROM interest_links WHERE status='withdrawn'").n, // E11 expiry
  officials_linked: one('SELECT COUNT(DISTINCT person_id) n FROM interest_links').n,
  officials_managing: one(
    "SELECT COUNT(DISTINCT person_id) n FROM interest_links WHERE relation LIKE '%manages%'",
  ).n,
  contemporaneous: one('SELECT COUNT(*) n FROM interest_links WHERE contemporaneous=1').n,
  own_institution_exact: one("SELECT COUNT(*) n FROM interest_links WHERE own_institution='exact'")
    .n,
  own_institution_name_contains: one(
    "SELECT COUNT(*) n FROM interest_links WHERE own_institution='name_contains'",
  ).n,
  own_institution_locality: one(
    "SELECT COUNT(*) n FROM interest_links WHERE own_institution='locality'",
  ).n,
  // Money is a COMPANY-level quantity keyed on ЕИК, not per-link: contract_value_eur is the winner's total,
  // identical on every link to that ЕИК. Two DIFFERENT officials on one winner yield two links (the redundant-
  // family collapse only merges a SAME official's own + relative stake), so a plain SUM(contract_value_eur)
  // over links double-counts that winner once per extra official — the same defect fixed in the UI headline
  // (conflicts.ts conflictHeadline, #226). Dedup per ЕИК via MAX (exact, since it is constant within a ЕИК)
  // before summing; COUNT/COUNT(DISTINCT person) stay per-link/per-official.
  published_contract_value_eur: Math.round(
    one(
      "SELECT COALESCE(SUM(v),0) v FROM (SELECT MAX(contract_value_eur) v FROM interest_links WHERE status='published' GROUP BY eik)",
    ).v,
  ),
  // headline conflict number = PRIVATE ownership only (ADR-0019); ex-officio state boards excluded
  published_private_ownership_links: one(
    "SELECT COUNT(*) n FROM interest_links WHERE status='published' AND interest_class='private_ownership'",
  ).n,
  published_private_ownership_value_eur: Math.round(
    one(
      "SELECT COALESCE(SUM(v),0) v FROM (SELECT MAX(contract_value_eur) v FROM interest_links WHERE status='published' AND interest_class='private_ownership' GROUP BY eik)",
    ).v,
  ),
  // family (close-relative) ownership — now published on the named surface identically to self stakes
  // (ADR-0032, superseding ADR-0030); the relative's name is never stored/shown, the relation never asserted.
  published_family_ownership_links: one(
    "SELECT COUNT(*) n FROM interest_links WHERE status='published' AND interest_class='family_ownership'",
  ).n,
  published_family_ownership_value_eur: Math.round(
    one(
      "SELECT COALESCE(SUM(v),0) v FROM (SELECT MAX(contract_value_eur) v FROM interest_links WHERE status='published' AND interest_class='family_ownership' GROUP BY eik)",
    ).v,
  ),
  family_officials: one(
    "SELECT COUNT(DISTINCT person_id) n FROM interest_links WHERE interest_class='family_ownership'",
  ).n,
  // §2 ал.3 ПЗР canary (rail #3): material family holdings by source declaration template — must be 100% 'assets'.
  family_material_by_source_template: Object.fromEntries(familyMaterialByTemplate),
  // links per-link, value_eur deduped per ЕИК (classValueByClass, computed above).
  published_by_interest_class: Object.fromEntries(
    q(
      "SELECT interest_class, COUNT(*) n FROM interest_links WHERE status='published' GROUP BY interest_class",
    ).map((r) => [
      r.interest_class,
      { links: r.n, value_eur: classValueByClass.get(r.interest_class) ?? 0 },
    ]),
  ),
  // interest_link_authorities.value_eur is per (link, authority) but company-level: two officials on one ЕИК
  // carry the SAME value for the SAME authority. Dedup per (ЕИК, authority) via MAX before summing.
  published_own_institution_value_eur: Math.round(
    one(
      "SELECT COALESCE(SUM(v),0) v FROM (SELECT MAX(ila.value_eur) v FROM interest_link_authorities ila JOIN interest_links il ON il.link_key=ila.link_key WHERE il.status='published' AND ila.own='exact' GROUP BY il.eik, ila.authority_id)",
    ).v,
  ),
  // strongest signal: material ownership (self OR family) whose company sold to the official's OWN institution
  published_own_institution_links: one(
    "SELECT COUNT(*) n FROM interest_links WHERE status='published' AND own_institution='exact' AND interest_class IN ('private_ownership','family_ownership')",
  ).n,
  by_match_method: Object.fromEntries(
    q('SELECT match_method, COUNT(*) n FROM interest_links GROUP BY match_method').map((r) => [
      r.match_method,
      r.n,
    ]),
  ),
  // Every evidence rung's count, publishing and withholding alike (ADR-0033 decision 1). `publish_tier`
  // IS the verdict kind since #279.
  by_evidence_kind: Object.fromEntries(
    q('SELECT publish_tier, COUNT(*) n FROM interest_links GROUP BY publish_tier').map((r) => [
      r.publish_tier,
      r.n,
    ]),
  ),
  // ADR-0035's residual: links where the register named this person in the resolved company but nothing
  // established that the company is the declared one. This is the number F8's hand-labelled sample reads
  // to decide whether the distinctiveness gate tightens to strict ЕИК/seat corroboration. Reported
  // separately from the map above because it is a DECISION input, not just a tally.
  document_uncorroborated: one(
    "SELECT COUNT(*) n FROM interest_links WHERE publish_tier='document_uncorroborated'",
  ).n,
  ambiguous_name_keys: ambiguousKeys.length,
  ambiguous_name_key_examples: ambiguousKeys,
  noMatch,
  quarantined,
  immaterialFamilySkipped: immaterialFamily,
  unknownHolderSkipped: unknownHolder,
  firstNameHolderConfirmed: firstNameHolder,
  namelessInstitutionSkipped: namelessInstitution,
  namelessPersonSkipped: namelessPerson,
  postAlreadyDeclaredSkipped: postDuplicate,
};
console.log(JSON.stringify(S, null, 2));

const examples = q(
  'SELECT p.name official, d.institution, b.name winner, il.eik, il.relation, il.publish_tier, il.status, ' +
    'il.contemporaneous, il.own_institution, il.contract_count, ROUND(il.contract_value_eur) value_eur, ' +
    "il.first_contract_year||'–'||il.last_contract_year contract_years, " +
    "(SELECT GROUP_CONCAT(authority_name,' | ') FROM interest_link_authorities WHERE link_key=il.link_key AND own='exact') own_bought_by " +
    'FROM interest_links il JOIN persons p ON p.id=il.person_id JOIN bidders b ON b.id=il.bidder_id ' +
    'JOIN declarations d ON d.person_id=il.person_id ' +
    "GROUP BY il.id ORDER BY (il.own_institution='exact')*4+(il.relation LIKE '%manages%')*2+il.contemporaneous+(il.status='published') DESC, il.contract_value_eur DESC LIMIT 25",
);
const md = [
  '# Свързани лица — resolved domain (Phase 1 load)',
  '',
  `_matcher ${MATCHER_VERSION}; DB ${path.relative(ROOT, DB)}_`,
  '',
  '## Persisted domain',
  '```json',
  JSON.stringify(S, null, 1),
  '```',
  '',
  '## Strongest published leads',
  '```json',
  JSON.stringify(examples, null, 1),
  '```',
  '',
].join('\n');
fs.writeFileSync(REPORT, md);
console.log(
  ambiguousKeys.length
    ? `\nℹ ${ambiguousKeys.length} ambiguous name keys (>1 valid ЕИК) — quarantined, never published (telemetry, not a gate; ADR-0027)`
    : '\nℹ 0 ambiguous name keys',
);
// §2 ал.3 rail-3 tripwire: any material family holding from a non-'assets' template is a relative's stake
// pulled from a non-public source — investigate before ship. Telemetry (ADR-0027 stance), not a hard gate.
const familyLeak = [...familyMaterialByTemplate].filter(([t]) => t !== 'assets');
console.log(
  familyLeak.length
    ? `⚠ §2 ал.3 CANARY: ${familyLeak.length} family holding template(s) ≠ 'assets' — non-public source: ${familyLeak
        .map(([t, n]) => `${t}:${n}`)
        .join(', ')} (rail #3, ADR-0032)`
    : "✓ §2 ал.3 canary: all material family holdings sourced from 'assets' declarations (rail #3, ADR-0032)",
);
console.log(`report → ${REPORT}`);
// Close both stores before marking this build complete.
trCache.close();
db.close();
recordBuild(DB, STAGING);
// No exit code is tied to ambiguity — it is expected, quarantined, and safe. The over-merge libel proof
// is the labelled company-name-key.test.ts; the loader fails only on an actual exception.
