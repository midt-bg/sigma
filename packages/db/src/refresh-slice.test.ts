/// <reference types="node" />
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { BASE_SCHEMA } from './base-schema';
import { assertIntegrity, runIntegrityChecks } from '../../../scripts/integrity-checks.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const migration1Path = resolve(root, 'packages/db/migrations/0001_flow_pairs_bidder_index.sql');
const migration2Path = resolve(root, 'packages/db/migrations/0002_current_value_currency.sql');
// refresh-slice.sql / precompute.sql officials block reads interest_links (0003) — build it in every chain.
const migration3Path = resolve(root, 'packages/db/migrations/0003_related_persons_foundation.sql');
// …and 0006, joined by the officials block for the Trade Register evidence gate (#279, ADR-0033).
const migration9Path = resolve(root, 'packages/db/migrations/0009_interest_link_evidence.sql');
// The officials search rows read person_registry_links (0014), interest_link_observations (0015) and
// person_sources (0018).
const personMigrationPaths = [
  // The officials search figure reads the Trade Register's roles (registry_roles, uncertain_after).
  'packages/db/migrations/0013_registry.sql',
  'packages/db/migrations/0014_person_profile.sql',
  'packages/db/migrations/0015_person_observations.sql',
  'packages/db/migrations/0017_registry_identity_observations.sql',
  'packages/db/migrations/0018_person_entities.sql',
  // The derives read the authority registers (ADR-0053) and refuse to run without them.
  'packages/db/migrations/0037_authority_registers.sql',
  'scripts/seed-authority-registers.sql',
].map((p) => resolve(root, p));
// #305 Tier-2: served amendments gained value_restated/value_treatment (refresh-slice promotes them).
const migration6Path = resolve(root, 'packages/db/migrations/0006_amendment_restated.sql');
// #305 residual: served amendments gained value_suspect (refresh-slice promotes it).
const migration7Path = resolve(root, 'packages/db/migrations/0007_amendment_value_suspect.sql');
const refreshSlicePath = resolve(root, 'scripts/refresh-slice.sql');
const normalizePath = resolve(root, 'scripts/normalize-raw.sql');
const deriveAmendmentsPath = resolve(root, 'scripts/derive-amendments.sql');
const promoteAmendmentsPath = resolve(root, 'scripts/promote-amendments.sql');
const precomputePath = resolve(root, 'scripts/precompute.sql');
const workStagingSchemaPath = resolve(root, 'scripts/work-staging-schema.sql');

function sqlite(dbPath: string, sql: string): string {
  return execFileSync('sqlite3', [dbPath], { input: sql, encoding: 'utf8' });
}

function sqliteJson<T>(dbPath: string, sql: string): T[] {
  const out = execFileSync('sqlite3', ['-json', dbPath, sql], { encoding: 'utf8' }).trim();
  return out ? (JSON.parse(out) as T[]) : [];
}

function sqlValue(value: string | number | null): string {
  if (value === null) return 'NULL';
  if (typeof value === 'number') return String(value);
  return `'${value.replaceAll("'", "''")}'`;
}

function readScript(dbPath: string, path: string): void {
  execFileSync('sqlite3', [dbPath], {
    input: `PRAGMA foreign_keys=ON;\n.read ${path}\n`,
    stdio: 'pipe',
  });
}

function resetRawStaging(dbPath: string): void {
  const rows = sqliteJson<{ name: string }>(
    dbPath,
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'raw_%' ORDER BY name DESC",
  );
  for (const row of rows) sqlite(dbPath, `DROP TABLE IF EXISTS "${row.name}";`);
  readScript(dbPath, workStagingSchemaPath);
}

function dropRawStaging(dbPath: string): void {
  const rows = sqliteJson<{ name: string }>(
    dbPath,
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'raw_%' ORDER BY name DESC",
  );
  for (const row of rows) sqlite(dbPath, `DROP TABLE IF EXISTS "${row.name}";`);
}

function seedEopBaseDay(dbPath: string): void {
  sqlite(
    dbPath,
    `PRAGMA foreign_keys=ON;
INSERT INTO raw_tenders
  (source, dataset_year, fetched_at, unp, tender_id, procedure_type, procurement_subject,
   cpv_code, cpv_description, contract_kind, estimated_value, currency, legal_basis,
   award_criteria, authority_name, authority_eik, authority_type, main_activity, deadline,
   notice_type, lot_id, lot_name, num_lots, eu_funded, published_at)
VALUES
  ('eop:tenders:2026-06-01', 2026, '2026-06-07T00:00:00Z', 'UNP-CE-1', 'TENDER-CE-1',
   'open', 'Base tender', '45000000', 'Construction', 'works', 2000, 'BGN', 'basis',
   'lowest', 'Authority CE', '123456786', 'public', 'activity', '2026-06-10', 'notice',
   NULL, NULL, 1, 0, '2026-06-01'),
  ('eop:tenders:2026-06-01', 2026, '2026-06-07T00:00:00Z', 'UNP-CE-1', 'TENDER-CE-1',
   'open', 'Base tender', '45000000', 'Construction', 'works', 2000, 'BGN', 'basis',
   'lowest', 'Authority CE', '123456786', 'public', 'activity', '2026-06-10', 'notice',
   '1', 'Lot 1', 1, 0, '2026-06-01');

INSERT INTO raw_contracts
  (source, dataset_year, dataset_variant, fetched_at, needs_enrichment, document_number,
   published_at, unp, tender_ext_id, procedure_type, procurement_subject, cpv_code,
   cpv_description, contract_kind, estimated_value, procurement_currency, legal_basis,
   award_criteria, authority_name, authority_eik, authority_type, main_activity, notice_type,
   lot_id, contract_number, contract_date, signing_value, currency, contract_subject,
   awarded_to_group, contractor_eik, contractor_name, contractor_country, winner_size,
   eu_funded, bids_received, bids_sme, bids_rejected, bids_non_eea, duration_days)
VALUES
  ('eop:contracts:2026-06-01', 2026, 'eop', '2026-06-07T00:00:00Z', 0, 'DOC-CE-1',
   '2026-06-01', 'UNP-CE-1', 'TENDER-CE-1', 'open', 'Base tender', '45000000',
   'Construction', 'works', 2000, 'BGN', 'basis', 'lowest', 'Authority CE', '123456786',
   'public', 'activity', 'notice', '1', 'CONTRACT-CE-1', '2026-06-02', 1000, 'BGN',
   'Base contract', 0, '987654308', 'Bidder CE', 'BG', 'small', 0, 3, 1, 0, 0, 30),
  ('ocds:2026-06-01', 2026, 'ocds', '2026-06-07T00:00:00Z', 0, 'DOC-CO-1',
   '2026-06-01', 'OCDS-CO-1', 'TENDER-CO-1', 'open', 'OCDS tender', '45000000',
   'Construction', 'works', 5000, 'BGN', 'basis', 'lowest', 'Authority CE', '123456786',
   'public', 'activity', 'notice', NULL, 'CONTRACT-CO-1', '2026-06-02', 1000, 'BGN',
   'OCDS contract', 0, '987654322', 'Bidder CO', 'BG', 'small', 0, 3, 1, 0, 0, 30);

INSERT INTO raw_amendments
  (source, dataset_year, dataset_variant, fetched_at, seq_no, document_number,
   contract_number, contract_date, published_at, unp, authority_eik, authority_name,
   procurement_subject, contract_kind, value_before, value_after, value_delta,
   currency, description)
VALUES
  ('eop:annexes:2026-06-01', 2026, 'eop', '2026-06-07T00:00:00Z', '1', 'AMD-CE-1',
   'CONTRACT-CE-1', '2026-06-02', '2026-06-03', 'UNP-CE-1', '123456786', 'Authority CE',
   'Base tender', 'works', 1000, 1200, 200, 'BGN', 'Increase'),
  ('ocds:2026-06-01', 2026, 'ocds', '2026-06-07T00:00:00Z', '1', 'AMD-CO-1',
   'CONTRACT-CO-1', '2026-06-02', '2026-06-03', 'OCDS-CO-1', '123456786', 'Authority CE',
   'OCDS tender', 'works', 1000, 1300, 300, 'BGN', 'OCDS increase');
`,
  );
}

function seedRepeatedAnnexOnly(dbPath: string): void {
  sqlite(
    dbPath,
    `INSERT INTO raw_amendments
      (source, dataset_year, dataset_variant, fetched_at, seq_no, document_number,
       contract_number, contract_date, published_at, unp, authority_eik, authority_name,
       procurement_subject, contract_kind, value_before, value_after, value_delta,
       currency, description)
    VALUES
      ('eop:annexes:2026-06-02', 2026, 'eop', '2026-06-08T00:00:00Z', '1', 'AMD-CE-1',
       'CONTRACT-CE-1', '2026-06-02', '2026-06-03', 'UNP-CE-1', '123456786', 'Authority CE',
       'Base tender', 'works', 1000, 1200, 200, 'BGN', 'Increase');`,
  );
}

function seedEopOnlySharedNumber(dbPath: string): void {
  sqlite(
    dbPath,
    `INSERT INTO raw_tenders
      (source, dataset_year, fetched_at, unp, tender_id, procedure_type, procurement_subject,
       cpv_code, cpv_description, contract_kind, estimated_value, currency, legal_basis,
       award_criteria, authority_name, authority_eik, authority_type, main_activity, deadline,
       notice_type, lot_id, lot_name, num_lots, eu_funded, published_at)
    VALUES
      ('eop:tenders:2026-06-01', 2026, '2026-06-07T00:00:00Z', 'UNP-SHARED', 'TENDER-SHARED',
       'open', 'Shared tender', '45000000', 'Construction', 'works', 5000, 'BGN', 'basis',
       'lowest', 'Authority Shared', '223456787', 'public', 'activity', '2026-06-10', 'notice',
       NULL, NULL, 1, 0, '2026-06-01');

    INSERT INTO raw_contracts
      (source, dataset_year, dataset_variant, fetched_at, needs_enrichment, document_number,
       published_at, unp, tender_ext_id, procedure_type, procurement_subject, cpv_code,
       cpv_description, contract_kind, estimated_value, procurement_currency, legal_basis,
       award_criteria, authority_name, authority_eik, authority_type, main_activity, notice_type,
       lot_id, contract_number, contract_date, signing_value, currency, contract_subject,
       awarded_to_group, contractor_eik, contractor_name, contractor_country, winner_size,
       eu_funded, bids_received, bids_sme, bids_rejected, bids_non_eea, duration_days)
    VALUES
      ('eop:contracts:2026-06-01', 2026, 'eop', '2026-06-07T00:00:00Z', 0, 'DOC-SHARED',
       '2026-06-01', 'UNP-SHARED', 'TENDER-SHARED', 'open', 'Shared tender', '45000000',
       'Construction', 'works', 5000, 'BGN', 'basis', 'lowest', 'Authority Shared', '223456787',
       'public', 'activity', 'notice', NULL, 'CONTRACT-SHARED', '2026-06-02', 1000, 'BGN',
       'Shared contract', 0, '887654321', 'Bidder Shared', 'BG', 'small', 0, 3, 1, 0, 0, 30);`,
  );
}

function seedOcdsOnlySharedNumber(dbPath: string): void {
  sqlite(
    dbPath,
    `INSERT INTO raw_contracts
      (source, dataset_year, dataset_variant, fetched_at, needs_enrichment, document_number,
       published_at, unp, tender_ext_id, procedure_type, procurement_subject, cpv_code,
       cpv_description, contract_kind, estimated_value, procurement_currency, legal_basis,
       award_criteria, authority_name, authority_eik, authority_type, main_activity, notice_type,
       lot_id, contract_number, contract_date, signing_value, currency, contract_subject,
       awarded_to_group, contractor_eik, contractor_name, contractor_country, winner_size,
       eu_funded, bids_received, bids_sme, bids_rejected, bids_non_eea, duration_days)
    VALUES
      ('ocds:2026-06-02', 2026, 'ocds', '2026-06-08T00:00:00Z', 0, 'DOC-SHARED-O',
       '2026-06-02', 'OCDS-SHARED', 'TENDER-SHARED-O', 'open', 'Shared tender ocds', '45000000',
       'Construction', 'works', 5000, 'BGN', 'basis', 'lowest', 'Authority Shared', '223456787',
       'public', 'activity', 'notice', NULL, 'CONTRACT-SHARED', '2026-06-02', 1000, 'BGN',
       'Shared contract ocds', 0, '887654321', 'Bidder Shared', 'BG', 'small', 0, 3, 1, 0, 0, 30);`,
  );
}

function initWorkDb(dbPath: string): void {
  for (const file of BASE_SCHEMA) readScript(dbPath, file);
  readScript(dbPath, migration1Path);
  readScript(dbPath, migration2Path);
  readScript(dbPath, migration3Path);
  readScript(dbPath, migration9Path);
  for (const path of personMigrationPaths) readScript(dbPath, path);
  readScript(dbPath, migration6Path);
  readScript(dbPath, migration7Path);
  readScript(dbPath, workStagingSchemaPath);
}

function seedCrossCurrencyAmendment(dbPath: string): void {
  sqlite(
    dbPath,
    `INSERT INTO raw_tenders
      (source, dataset_year, fetched_at, unp, tender_id, procedure_type, procurement_subject,
       cpv_code, cpv_description, contract_kind, estimated_value, currency, authority_name,
       authority_eik, authority_type, published_at)
    VALUES
      ('eop:tenders:2025-06-01', 2025, '2026-06-08T00:00:00Z', 'UNP-CROSS-CURRENCY',
       'TENDER-CROSS-CURRENCY', 'open', 'Cross-currency tender', '45000000', 'Construction',
       'works', 300000000, 'EUR', 'Authority Cross Currency', '133456789', 'public',
       '2025-06-01');

    INSERT INTO raw_contracts
      (source, dataset_year, dataset_variant, fetched_at, needs_enrichment, document_number,
       published_at, unp, tender_ext_id, procedure_type, procurement_subject, cpv_code,
       cpv_description, contract_kind, estimated_value, procurement_currency, authority_name,
       authority_eik, authority_type, contract_number, contract_date, signing_value, currency,
       contract_subject, awarded_to_group, contractor_eik, contractor_name)
    VALUES
      ('eop:contracts:2025-06-01', 2025, 'eop', '2026-06-08T00:00:00Z', 0,
       'DOC-CROSS-CURRENCY', '2025-06-01', 'UNP-CROSS-CURRENCY', 'TENDER-CROSS-CURRENCY',
       'open', 'Cross-currency tender', '45000000', 'Construction', 'works', 300000000,
       'EUR', 'Authority Cross Currency', '133456789', 'public', 'CONTRACT-CROSS-CURRENCY',
       '2025-06-02', 136580250, 'BGN', 'Cross-currency contract', 0, '997654321',
       'Bidder Cross Currency');

    INSERT INTO raw_amendments
      (source, dataset_year, dataset_variant, fetched_at, seq_no, document_number,
       contract_number, contract_date, published_at, unp, authority_eik, authority_name,
       procurement_subject, contract_kind, value_before, value_after, value_delta, currency,
       description)
    VALUES
      ('eop:annexes:2026-06-01', 2026, 'eop', '2026-06-08T00:00:00Z', '1',
       'AMD-CROSS-CURRENCY', 'CONTRACT-CROSS-CURRENCY', '2025-06-02', '2026-06-03',
       'UNP-CROSS-CURRENCY', '133456789', 'Authority Cross Currency', 'Cross-currency tender',
       'works', 136580250, 104748559.44, -31831690.56, 'EUR',
       'Post-switch EUR amendment');`,
  );
}

function seedCrossCurrencyFlagBoundary(dbPath: string): void {
  sqlite(
    dbPath,
    `INSERT INTO raw_tenders
      (source, dataset_year, fetched_at, unp, tender_id, procedure_type, procurement_subject,
       cpv_code, estimated_value, currency, authority_name, authority_eik, authority_type)
    VALUES
      ('eop:tenders:2025-06-01', 2025, '2026-06-08T00:00:00Z', 'UNP-FX-FLAG',
       'TENDER-FX-FLAG', 'open', 'Currency flag tender', '45000000', 1500, 'EUR',
       'Authority Currency Flag', '143456789', 'public');
    INSERT INTO raw_contracts
      (source, dataset_year, dataset_variant, fetched_at, needs_enrichment, unp, tender_ext_id,
       procedure_type, procurement_subject, cpv_code, estimated_value, procurement_currency,
       authority_name, authority_eik, authority_type, contract_number, contract_date, signing_value,
       currency, contract_subject, awarded_to_group, contractor_eik, contractor_name)
    VALUES
      ('eop:contracts:2025-06-01', 2025, 'eop', '2026-06-08T00:00:00Z', 0,
       'UNP-FX-FLAG', 'TENDER-FX-FLAG', 'open', 'Currency flag tender', '45000000', 1500,
       'EUR', 'Authority Currency Flag', '143456789', 'public', 'CONTRACT-FX-FLAG',
       '2025-06-02', 10000, 'BGN', 'Currency flag contract', 0, '987654322',
       'Bidder Currency Flag');
    INSERT INTO raw_amendments
      (source, dataset_year, dataset_variant, fetched_at, document_number, contract_number,
       published_at, unp, value_before, value_after, value_delta, currency)
    VALUES
      ('eop:annexes:2026-06-01', 2026, 'eop', '2026-06-08T00:00:00Z', 'AMD-FX-FLAG',
       'CONTRACT-FX-FLAG', '2026-06-03', 'UNP-FX-FLAG', 10000, 20000, 10000, 'EUR');`,
  );
}

function seedContractIdFixture(dbPath: string): void {
  sqlite(
    dbPath,
    `INSERT INTO raw_tenders
      (source, dataset_year, fetched_at, unp, tender_id, procedure_type, procurement_subject,
       cpv_code, cpv_description, contract_kind, estimated_value, currency, legal_basis,
       award_criteria, authority_name, authority_eik, authority_type, main_activity, deadline,
       notice_type, lot_id, lot_name, num_lots, eu_funded, published_at)
    VALUES
      ('eop:tenders:2026-06-01', 2026, '2026-06-07T00:00:00Z', 'UNP-ID', 'TENDER-ID',
       'open', 'ID tender', '45000000', 'Construction', 'works', 10000, 'BGN', 'basis',
       'lowest', 'Authority ID', '523456782', 'public', 'activity', '2026-06-10', 'notice',
       NULL, NULL, 1, 0, '2026-06-01'),
      ('eop:tenders:2026-06-01', 2026, '2026-06-07T00:00:00Z', 'UNP-ID', 'TENDER-ID',
       'open', 'ID tender', '45000000', 'Construction', 'works', 10000, 'BGN', 'basis',
       'lowest', 'Authority ID', '523456782', 'public', 'activity', '2026-06-10', 'notice',
       '1', 'Lot 1', 1, 0, '2026-06-01');

    INSERT INTO raw_contracts
      (source, dataset_year, dataset_variant, fetched_at, needs_enrichment, document_number,
       published_at, unp, tender_ext_id, procedure_type, procurement_subject, cpv_code,
       cpv_description, contract_kind, estimated_value, procurement_currency, legal_basis,
       award_criteria, authority_name, authority_eik, authority_type, main_activity, notice_type,
       lot_id, contract_number, contract_date, signing_value, currency, contract_subject,
       awarded_to_group, contractor_eik, contractor_name, contractor_country, winner_size,
       eu_funded, bids_received, bids_sme, bids_rejected, bids_non_eea, duration_days)
    VALUES
      ('eop:contracts:2026-06-01', 2026, 'eop', '2026-06-07T00:00:00Z', 0, 'DOC-OLD',
       '2026-06-01', 'UNP-ID', 'TENDER-ID', 'open', 'ID tender', '45000000',
       'Construction', 'works', 10000, 'BGN', 'basis', 'lowest', 'Authority ID', '523456782',
       'public', 'activity', 'notice', '1', 'CONTRACT-ID', '2026-06-02', 1000, 'BGN',
       'Old duplicate', 0, '577777760', 'Bidder ID', 'BG', 'small', 0, 3, 1, 0, 0, 30),
      ('eop:contracts:2026-06-02', 2026, 'eop', '2026-06-08T00:00:00Z', 0, 'DOC-NEW',
       '2026-06-02', 'UNP-ID', 'TENDER-ID', 'open', 'ID tender', '45000000',
       'Construction', 'works', 10000, 'BGN', 'basis', 'lowest', 'Authority ID', '523456782',
       'public', 'activity', 'notice', '1', 'CONTRACT-ID', '2026-06-02', 1000, 'BGN',
       'New duplicate', 0, '577777760', 'Bidder ID', 'BG', 'small', 0, 3, 1, 0, 0, 30),
      ('eop:contracts:2026-06-02', 2026, 'eop', '2026-06-08T00:00:00Z', 0, 'DOC-NULL',
       '2026-06-02', 'UNP-ID', 'TENDER-ID', 'open', 'ID tender', '45000000',
       'Construction', 'works', 10000, 'BGN', 'basis', 'lowest', 'Authority ID', '523456782',
       'public', 'activity', 'notice', NULL, NULL, '2026-06-03', 500, 'BGN',
       'Null number', 0, '577777778', 'Bidder Null', 'BG', 'small', 0, 1, 1, 0, 0, 30),
      ('ocds:2026-06-02', 2026, 'ocds', '2026-06-08T00:00:00Z', 0, 'DOC-OCDS',
       '2026-06-02', 'OCDS-ID', 'TENDER-OCDS', 'open', 'OCDS ID tender', '45000000',
       'Construction', 'works', 10000, 'BGN', 'basis', 'lowest', 'Authority ID', '523456782',
       'public', 'activity', 'notice', 'LOT-0001', 'CONTRACT-OCDS', '2026-06-04', 700, 'BGN',
       'OCDS ID', 0, '577777792', 'Bidder OCDS', 'BG', 'small', 0, 2, 1, 0, 0, 30),
      ('ocds:2026-06-02', 2026, 'ocds', '2026-06-08T00:00:00Z', 0, 'DOC-OCDS-SKIP',
       '2026-06-02', 'OCDS-ID-SKIP', 'TENDER-OCDS-SKIP', 'open', 'OCDS skip tender', '45000000',
       'Construction', 'works', 10000, 'BGN', 'basis', 'lowest', 'Authority ID', '523456782',
       'public', 'activity', 'notice', NULL, 'CONTRACT-ID', '2026-06-04', 700, 'BGN',
       'OCDS skip', 0, '577777760', 'Bidder ID', 'BG', 'small', 0, 2, 1, 0, 0, 30);`,
  );
}

function seedSyntheticWindow(
  dbPath: string,
  values: {
    unp: string;
    source: string;
    subject: string | null;
    cpv: string | null;
    estimated: number | null;
    currency: string | null;
  },
): void {
  sqlite(
    dbPath,
    `INSERT INTO raw_contracts
      (source, dataset_year, dataset_variant, fetched_at, needs_enrichment, document_number,
       published_at, unp, tender_ext_id, procedure_type, procurement_subject, cpv_code,
       cpv_description, contract_kind, estimated_value, procurement_currency, legal_basis,
       award_criteria, authority_name, authority_eik, authority_type, main_activity, notice_type,
       lot_id, contract_number, contract_date, signing_value, currency, contract_subject,
       awarded_to_group, contractor_eik, contractor_name, contractor_country, winner_size,
       eu_funded, bids_received, bids_sme, bids_rejected, bids_non_eea, duration_days)
    VALUES
      (${sqlValue(values.source)}, 2026, 'eop', '2026-06-08T00:00:00Z', 0, ${sqlValue(`DOC-${values.source}`)},
       '2026-06-02', ${sqlValue(values.unp)}, ${sqlValue(`TENDER-${values.unp}`)}, 'open',
       ${sqlValue(values.subject)}, ${sqlValue(values.cpv)},
       'Construction', 'works', ${sqlValue(values.estimated)}, ${sqlValue(values.currency)},
       'basis', 'lowest', 'Authority Synthetic', '623456780', 'public', 'activity', 'notice',
       NULL, ${sqlValue(`CONTRACT-${values.source}`)}, '2026-06-02', 100, ${sqlValue(values.currency)},
       'Synthetic contract', 0, '667777777', 'Bidder Synthetic', 'BG', 'small', 0, 1, 1, 0, 0, 30);`,
  );
}

function seedSyntheticAuthority(dbPath: string): void {
  sqlite(
    dbPath,
    `INSERT OR IGNORE INTO authorities (id, name, bulstat, type, type_group)
     VALUES ('auth:623456780', 'Authority Synthetic', '623456780', 'public', 'other');`,
  );
}

function seedReplayParty(dbPath: string): void {
  sqlite(
    dbPath,
    `INSERT INTO raw_ocds_parties
      (source, fetched_at, ocid, party_id, eik, name, street_address, locality,
       region_nuts, contact_email, contact_phone)
    VALUES
      ('ocds:2026-06-01', '2026-06-08T00:00:00Z', 'ocds-replay', 'party-replay',
       '823456782', 'Replay party', 'Replay street 1', 'Replay city', 'BG411',
       'replay@example.test', '+359000000001'),
      ('ocds:2026-06-01', '2026-06-08T00:00:00Z', NULL, NULL,
       NULL, NULL, NULL, NULL, NULL, NULL, NULL);`,
  );
}

function seedReplayEntity(dbPath: string): void {
  sqlite(
    dbPath,
    `INSERT INTO raw_contracts
      (source, dataset_year, dataset_variant, fetched_at, needs_enrichment, document_number,
       published_at, unp, tender_ext_id, procedure_type, procurement_subject, cpv_code,
       cpv_description, contract_kind, estimated_value, procurement_currency, legal_basis,
       award_criteria, authority_name, authority_eik, authority_type, main_activity, notice_type,
       lot_id, contract_number, contract_date, signing_value, currency, contract_subject,
       awarded_to_group, contractor_eik, contractor_name, contractor_country, winner_size,
       eu_funded, bids_received, bids_sme, bids_rejected, bids_non_eea, duration_days)
    VALUES
      ('eop:contracts:2026-06-02', 2026, 'eop', '2026-06-08T00:00:00Z', 0, 'DOC-REPLAY',
       '2026-06-02', 'UNP-REPLAY', 'TENDER-REPLAY', 'open', 'Replay tender', '45000000',
       'Construction', 'works', 1000, 'BGN', 'basis', 'lowest', 'Replay authority', '823456782',
       'public', 'activity', 'notice', NULL, 'CONTRACT-REPLAY', '2026-06-02', 100, 'BGN',
       'Replay contract', 0, '823456782', 'Replay bidder', 'BG', 'small', 0, 1, 1, 0, 0, 30);`,
  );
}

// Two genuinely-distinct companies that happen to occupy the SAME OCDS positional slot
// (ocid + party_id) on different republish days — the real-world hazard where `ORG-0003`
// means "the 3rd party in THIS package" and the slot is reused per republish. `B` carries the
// later source, so a source-DESC dedup on an (ocid, party_id)-only key would drop `A` entirely.
function seedCollidingPartySlot(dbPath: string): void {
  sqlite(
    dbPath,
    `INSERT INTO raw_ocds_parties
      (source, fetched_at, ocid, party_id, eik, name, street_address, locality,
       region_nuts, contact_email, contact_phone)
    VALUES
      ('ocds:2026-06-01', '2026-06-08T00:00:00Z', 'ocds-shared', 'ORG-0003',
       '111111113', 'Company A', 'Addr A 1', 'City A', 'BG331', 'a@example.test', '+359000000011'),
      ('ocds:2026-06-05', '2026-06-08T00:00:00Z', 'ocds-shared', 'ORG-0003',
       '222222226', 'Company B', 'Addr B 2', 'City B', 'BG421', 'b@example.test', '+359000000022');`,
  );
}

function seedTwoCollidingBidders(dbPath: string): void {
  for (const [eik, name] of [
    ['111111113', 'Company A'],
    ['222222226', 'Company B'],
  ] as const) {
    sqlite(
      dbPath,
      `INSERT INTO raw_contracts
        (source, dataset_year, dataset_variant, fetched_at, needs_enrichment, document_number,
         published_at, unp, tender_ext_id, procedure_type, procurement_subject, cpv_code,
         cpv_description, contract_kind, estimated_value, procurement_currency, legal_basis,
         award_criteria, authority_name, authority_eik, authority_type, main_activity, notice_type,
         lot_id, contract_number, contract_date, signing_value, currency, contract_subject,
         awarded_to_group, contractor_eik, contractor_name, contractor_country, winner_size,
         eu_funded, bids_received, bids_sme, bids_rejected, bids_non_eea, duration_days)
      VALUES
        (${sqlValue(`eop:contracts:2026-06-02:${eik}`)}, 2026, 'eop', '2026-06-08T00:00:00Z', 0,
         ${sqlValue(`DOC-${eik}`)}, '2026-06-02', ${sqlValue(`UNP-${eik}`)}, ${sqlValue(`TENDER-${eik}`)},
         'open', 'Slot tender', '45000000', 'Construction', 'works', 1000, 'BGN', 'basis', 'lowest',
         'Slot authority', '923456783', 'public', 'activity', 'notice', NULL,
         ${sqlValue(`CONTRACT-${eik}`)}, '2026-06-02', 100, 'BGN', 'Slot contract', 0,
         ${sqlValue(eik)}, ${sqlValue(name)}, 'BG', 'small', 0, 1, 1, 0, 0, 30);`,
    );
  }
}

function seedJointAuthorityFixture(dbPath: string, refresh: boolean): void {
  if (refresh) {
    sqlite(
      dbPath,
      `INSERT INTO authorities (id, name, bulstat, type)
         VALUES ('auth:222222222', 'Second Authority', '222222222', 'public');
       INSERT INTO tenders
         (id, source_id, title, authority_id, currency, procedure_type, status)
         VALUES
         ('t:99980-2023-0001', '99980-2023-0001', 'Historical prefix observation',
          'auth:222222222', 'EUR', 'open', 'published');`,
    );
  }

  sqlite(
    dbPath,
    `INSERT INTO raw_tenders
      (source, dataset_year, fetched_at, unp, tender_id, procedure_type, procurement_subject,
       estimated_value, currency, authority_name, authority_eik, authority_type, lot_id, published_at)
    VALUES
      ('eop:tenders:2024-01-01', 2024, '2024-01-02T00:00:00Z', '99980-2023-0001',
       'TENDER-PREFIX-HISTORY', 'open', 'Historical prefix observation', 1000, 'EUR',
       'Second Authority', '222222222', 'public', NULL, '2023-01-01'),
      ('eop:tenders:2024-01-01', 2024, '2024-01-02T00:00:00Z', '99999-2023-0001',
       'TENDER-NAME-HISTORY', 'open', 'Historical name observation', 1000, 'EUR',
       'First Authority', '111111111', 'public', NULL, '2023-01-01'),
      ('eop:tenders:2024-01-01', 2024, '2024-01-02T00:00:00Z', '99980-2024-0030',
       'TENDER-JOINT-PREFIX', 'open', 'Prefix-led joint tender', 1000, 'EUR',
       'First Authority', '111111111;222222222', 'public', NULL, '2024-01-01'),
      ('eop:tenders:2024-01-01', 2024, '2024-01-02T00:00:00Z', 'UNRESOLVED-2024-0001',
       'TENDER-JOINT-FALLBACK', 'open', 'Fallback joint tender', 1000, 'EUR',
       'Third Authority', '333333333;444444444', 'public', NULL, '2024-01-01');

    INSERT INTO raw_contracts
      (source, dataset_year, dataset_variant, fetched_at, needs_enrichment, document_number,
       published_at, unp, tender_ext_id, procedure_type, procurement_subject, estimated_value,
       procurement_currency, authority_name, authority_eik, authority_type, contract_number,
       contract_date, signing_value, currency, contract_subject, awarded_to_group,
       contractor_eik, contractor_name, eu_funded, bids_received)
    VALUES
      ('eop:contracts:2024-01-01', 2024, 'eop', '2024-01-02T00:00:00Z', 0,
       'DOC-JOINT-PREFIX', '2024-01-01', '99980-2024-0030', 'TENDER-JOINT-PREFIX', 'open',
       'Prefix-led joint tender', 1000, 'EUR', 'First Authority', '111111111;222222222',
       'public', 'CONTRACT-JOINT-PREFIX', '2024-01-02', 100, 'EUR', 'Prefix-led contract', 0,
       '777777777', 'Joint Bidder', 0, 1),
      ('eop:contracts:2024-01-01', 2024, 'eop', '2024-01-02T00:00:00Z', 0,
       'DOC-JOINT-FALLBACK', '2024-01-01', 'UNRESOLVED-2024-0001',
       'TENDER-JOINT-FALLBACK', 'open', 'Fallback joint tender', 1000, 'EUR',
       'Third Authority', '333333333;444444444', 'public', 'CONTRACT-JOINT-FALLBACK',
       '2024-01-02', 200, 'EUR', 'Fallback contract', 0, '777777777', 'Joint Bidder', 0, 1);`,
  );
}

describe('joint-procurement authority attribution', () => {
  it.each([
    ['full normalize', false],
    ['slice refresh', true],
  ] as const)(
    'uses the УНП prefix and keeps participation value non-summable on %s',
    (_label, refresh) => {
      const dir = mkdtempSync(resolve(tmpdir(), 'sigma-joint-authorities-'));
      const dbPath = resolve(dir, 'test.sqlite');
      try {
        initWorkDb(dbPath);
        seedJointAuthorityFixture(dbPath, refresh);
        readScript(dbPath, refresh ? refreshSlicePath : normalizePath);
        if (!refresh) readScript(dbPath, precomputePath);

        expect(
          sqliteJson<{ source_id: string; authority_id: string }>(
            dbPath,
            `SELECT source_id, authority_id FROM tenders
             WHERE source_id IN ('99980-2024-0030', 'UNRESOLVED-2024-0001')
             ORDER BY source_id`,
          ),
        ).toEqual([
          { source_id: '99980-2024-0030', authority_id: 'auth:222222222' },
          { source_id: 'UNRESOLVED-2024-0001', authority_id: 'auth:333333333' },
        ]);

        expect(
          sqliteJson<{ source_id: string; authority_id: string; ordinal: number }>(
            dbPath,
            `SELECT t.source_id, cca.authority_id, cca.ordinal
             FROM contract_co_authorities cca
             JOIN contracts c ON c.id = cca.contract_id
             JOIN tenders t ON t.id = c.tender_id
             WHERE cca.ordinal = 0
             ORDER BY t.source_id`,
          ),
        ).toEqual([
          { source_id: '99980-2024-0030', authority_id: 'auth:222222222', ordinal: 0 },
          { source_id: 'UNRESOLVED-2024-0001', authority_id: 'auth:333333333', ordinal: 0 },
        ]);

        expect(
          sqliteJson<{
            authority_id: string;
            joint_contract_participations: number;
            joint_contract_value_eur: number;
          }>(
            dbPath,
            `SELECT authority_id, joint_contract_participations, joint_contract_value_eur
             FROM authority_joint_participation
             WHERE authority_id IN ('auth:111111111', 'auth:222222222')
             ORDER BY authority_id`,
          ),
        ).toEqual([
          {
            authority_id: 'auth:111111111',
            joint_contract_participations: 1,
            joint_contract_value_eur: 100,
          },
          {
            authority_id: 'auth:222222222',
            joint_contract_participations: 1,
            joint_contract_value_eur: 100,
          },
        ]);

        expect(
          sqliteJson<{ spent_eur: number }>(
            dbPath,
            `SELECT COALESCE((SELECT spent_eur FROM authority_totals
               WHERE authority_id = 'auth:111111111'), 0) AS spent_eur`,
          )[0]?.spent_eur,
        ).toBe(0);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

describe('refresh-slice lot values', () => {
  // The window's OCDS lots fill the served lots by their domain id: only an empty field is filled, the
  // latest OCDS row of a lot wins, `LOT-n` and `n` are the same lot, and a lot outside the window or an
  // OCDS lot with no served row is left alone.
  it('fills only the empty fields of the window lots, from the latest OCDS row of each', () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'sigma-refresh-lot-values-'));
    const dbPath = resolve(dir, 'test.sqlite');
    try {
      initWorkDb(dbPath);
      seedEopBaseDay(dbPath);
      sqlite(
        dbPath,
        `INSERT INTO authorities (id, name, bulstat, type)
           VALUES ('auth:323456789', 'Authority LV', '323456789', 'public');
         INSERT INTO tenders (id, source_id, title, authority_id, currency, procedure_type, status)
           VALUES ('t:UNP-LV-1', 'UNP-LV-1', 'Lot tender', 'auth:323456789', 'BGN', 'open', 'published'),
                  ('t:UNP-LV-2', 'UNP-LV-2', 'Other tender', 'auth:323456789', 'BGN', 'open', 'published');
         INSERT INTO lots (id, tender_id, title, value_amount, value_currency) VALUES
           ('lot:UNP-LV-1:1', 't:UNP-LV-1', 'Empty lot', NULL, NULL),
           ('lot:UNP-LV-1:2', 't:UNP-LV-1', 'Valued, no currency', 7, NULL),
           ('lot:UNP-LV-1:A3', 't:UNP-LV-1', 'Fully valued', 9, 'BGN'),
           ('lot:UNP-LV-1:4', 't:UNP-LV-1', 'No amount upstream', NULL, NULL),
           ('lot:UNP-LV-2:1', 't:UNP-LV-2', 'Outside the window', NULL, NULL);
         INSERT INTO raw_tenders
           (source, dataset_year, fetched_at, unp, tender_id, procedure_type, procurement_subject,
            estimated_value, currency, authority_name, authority_eik, authority_type, lot_id, published_at)
         VALUES ('ocds:2026-06-01', 2026, '2026-06-07T00:00:00Z', 'UNP-LV-1', 'TENDER-LV-1', 'open',
                 'Lot tender', 1000, 'BGN', 'Authority LV', '323456789', 'public', NULL, '2026-06-01');
         INSERT INTO raw_ocds_lots (id, source, fetched_at, tender_id, lot_id, value_amount, value_currency)
         VALUES (1, 'ocds:2026-06-01', '2026-06-07T00:00:00Z', 'TENDER-LV-1', 'LOT-1', 100, 'EUR'),
                (2, 'ocds:2026-06-01', '2026-06-07T00:00:00Z', 'TENDER-LV-1', '1', 150, 'BGN'),
                (3, 'ocds:2026-06-01', '2026-06-07T00:00:00Z', 'TENDER-LV-1', 'LOT-2', 200, 'EUR'),
                (4, 'ocds:2026-06-01', '2026-06-07T00:00:00Z', 'TENDER-LV-1', 'A3', 300, 'EUR'),
                (5, 'ocds:2026-06-01', '2026-06-07T00:00:00Z', 'TENDER-LV-1', '4', NULL, 'EUR'),
                (6, 'ocds:2026-06-01', '2026-06-07T00:00:00Z', 'TENDER-LV-1', '99', 5, 'EUR');`,
      );

      readScript(dbPath, refreshSlicePath);

      expect(
        sqliteJson<{ id: string; value_amount: number | null; value_currency: string | null }>(
          dbPath,
          "SELECT id, value_amount, value_currency FROM lots WHERE id GLOB 'lot:UNP-LV-*' ORDER BY id",
        ),
      ).toEqual([
        { id: 'lot:UNP-LV-1:1', value_amount: 150, value_currency: 'BGN' },
        { id: 'lot:UNP-LV-1:2', value_amount: 7, value_currency: 'EUR' },
        { id: 'lot:UNP-LV-1:4', value_amount: null, value_currency: 'EUR' },
        { id: 'lot:UNP-LV-1:A3', value_amount: 9, value_currency: 'BGN' },
        { id: 'lot:UNP-LV-2:1', value_amount: null, value_currency: null },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('refresh-slice tender status', () => {
  it('marks a served tender awarded when the window brings its contract, and no other', () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'sigma-refresh-awarded-'));
    const dbPath = resolve(dir, 'test.sqlite');
    try {
      initWorkDb(dbPath);
      sqlite(
        dbPath,
        `INSERT INTO authorities (id, name, bulstat, type)
           VALUES ('auth:223456787', 'Authority Shared', '223456787', 'public');
         INSERT INTO tenders (id, source_id, title, authority_id, currency, procedure_type, status)
           VALUES ('t:UNP-SHARED', 'UNP-SHARED', 'Shared tender', 'auth:223456787', 'BGN', 'open', 'published'),
                  ('t:UNP-QUIET', 'UNP-QUIET', 'Quiet tender', 'auth:223456787', 'BGN', 'open', 'published');`,
      );
      // A contract for an already served tender, with no tender header in the window.
      seedEopOnlySharedNumber(dbPath);
      sqlite(dbPath, "DELETE FROM raw_tenders WHERE unp = 'UNP-SHARED';");

      readScript(dbPath, refreshSlicePath);

      expect(
        sqliteJson<{ id: string; status: string }>(
          dbPath,
          "SELECT id, status FROM tenders WHERE id IN ('t:UNP-SHARED', 't:UNP-QUIET') ORDER BY id",
        ),
      ).toEqual([
        { id: 't:UNP-QUIET', status: 'published' },
        { id: 't:UNP-SHARED', status: 'awarded' },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('refresh-slice rewrites only what changed', () => {
  // flow_pairs and the entity rows of the search index are recomputed in full on every run, so a drift in
  // them heals — but a row that already holds its value is left as it is, not deleted and written again.
  it('heals flow_pairs and the entity search rows without touching the unchanged ones', () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'sigma-refresh-writes-'));
    const dbPath = resolve(dir, 'test.sqlite');
    try {
      initWorkDb(dbPath);
      seedEopBaseDay(dbPath);
      readScript(dbPath, refreshSlicePath);

      type Pair = { authority_id: string; bidder_id: string; won_eur: number };
      const pairsSql = `SELECT authority_id, bidder_id, authority_name, bidder_name, bidder_kind,
          round(won_eur, 6) AS won_eur, contracts FROM flow_pairs ORDER BY authority_id, bidder_id`;
      const entitySql = `SELECT rowid AS rid, kind, ref, title, ident, subtitle, round(amount, 6) AS amount
          FROM search_index WHERE kind IN ('company', 'authority') ORDER BY kind, ref`;
      const pairs = sqliteJson<Pair>(dbPath, pairsSql);
      const entities = sqliteJson<{ rid: number; kind: string; ref: string }>(dbPath, entitySql);
      const companies = entities.filter((e) => e.kind === 'company');
      const authority = entities.find((e) => e.kind === 'authority');
      expect(pairs).toHaveLength(2);
      expect(companies).toHaveLength(2);
      expect(authority).toBeDefined();
      const [drifted, kept] = pairs as [Pair, Pair];
      const [renamed, untouched] = companies as [(typeof companies)[0], (typeof companies)[0]];

      // The drifts an earlier fault could leave behind: a pair with no contracts, a pair with a wrong
      // sum, a stale company row, a company row with a wrong title, an authority row gone missing.
      sqlite(
        dbPath,
        `CREATE TABLE pair_writes (op TEXT, authority_id TEXT, bidder_id TEXT);
         CREATE TRIGGER pair_insert AFTER INSERT ON flow_pairs
           BEGIN INSERT INTO pair_writes VALUES ('insert', new.authority_id, new.bidder_id); END;
         CREATE TRIGGER pair_update AFTER UPDATE ON flow_pairs
           BEGIN INSERT INTO pair_writes VALUES ('update', new.authority_id, new.bidder_id); END;
         CREATE TRIGGER pair_delete AFTER DELETE ON flow_pairs
           BEGIN INSERT INTO pair_writes VALUES ('delete', old.authority_id, old.bidder_id); END;
         INSERT INTO flow_pairs VALUES ('auth:123456786', 'eik:000000000', 'Stale', 'Stale', 'company', 1, 1);
         UPDATE flow_pairs SET won_eur = won_eur + 1
           WHERE authority_id = ${sqlValue(drifted.authority_id)} AND bidder_id = ${sqlValue(drifted.bidder_id)};
         INSERT INTO search_index (kind, ref, title, ident, subtitle, amount)
           VALUES ('company', 'eik:000000000', 'Stale', '000000000', '', 1);
         UPDATE search_index SET title = 'Wrong title' WHERE rowid = ${renamed.rid};
         DELETE FROM search_index WHERE rowid = ${authority?.rid};
         DELETE FROM pair_writes;`,
      );

      readScript(dbPath, refreshSlicePath);

      expect(sqliteJson(dbPath, pairsSql)).toEqual(pairs);
      expect(
        sqliteJson(dbPath, 'SELECT op, authority_id, bidder_id FROM pair_writes ORDER BY op'),
      ).toEqual([
        { op: 'delete', authority_id: 'auth:123456786', bidder_id: 'eik:000000000' },
        { op: 'update', authority_id: drifted.authority_id, bidder_id: drifted.bidder_id },
      ]);
      expect(kept.bidder_id).not.toBe(drifted.bidder_id);

      const healed = sqliteJson<{ rid: number; kind: string; ref: string }>(dbPath, entitySql);
      const content = (rows: { rid: number }[]) => rows.map(({ rid: _rid, ...rest }) => rest);
      expect(content(healed)).toEqual(content(entities));
      const rid = (ref: string) => healed.find((e) => e.ref === ref)?.rid;
      expect(rid(untouched.ref)).toBe(untouched.rid);
      expect(rid(renamed.ref)).not.toBe(renamed.rid);
      expect(rid(authority!.ref)).not.toBe(authority!.rid);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('refresh-slice EOP base derivation', () => {
  it('derives new eop base rows as c:e contracts and is idempotent', () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'sigma-refresh-slice-'));
    const dbPath = resolve(dir, 'test.sqlite');
    try {
      for (const file of BASE_SCHEMA) readScript(dbPath, file);
      readScript(dbPath, migration1Path);
      readScript(dbPath, migration2Path);
      readScript(dbPath, migration3Path);
      readScript(dbPath, migration9Path);
      for (const path of personMigrationPaths) readScript(dbPath, path);
      readScript(dbPath, migration6Path);
      readScript(dbPath, migration7Path);
      readScript(dbPath, workStagingSchemaPath);
      seedEopBaseDay(dbPath);

      readScript(dbPath, refreshSlicePath);

      const firstContracts = sqliteJson<{ id: string; amount_eur: number }>(
        dbPath,
        "SELECT id, amount_eur FROM contracts WHERE id GLOB 'c:e:*' ORDER BY id",
      );
      expect(firstContracts.length).toBeGreaterThan(0);
      expect(firstContracts[0]?.amount_eur).toBeCloseTo(1200 / 1.95583, 6);
      expect(sqliteJson<{ n: number }>(dbPath, 'SELECT COUNT(*) AS n FROM amendments')[0]?.n).toBe(
        2,
      );
      expect(
        sqliteJson<{ annex_count: number; current_value: number }>(
          dbPath,
          "SELECT annex_count, current_value FROM contracts WHERE id GLOB 'c:e:*'",
        )[0],
      ).toEqual({ annex_count: 1, current_value: 1200 });
      const ocdsContract = sqliteJson<{
        annex_count: number;
        current_value: number;
        amount_eur: number;
      }>(
        dbPath,
        "SELECT annex_count, current_value, amount_eur FROM contracts WHERE id GLOB 'c:o:*'",
      )[0];
      expect(ocdsContract?.annex_count).toBe(1);
      expect(ocdsContract?.current_value).toBe(1300);
      expect(ocdsContract?.amount_eur).toBeCloseTo(1300 / 1.95583, 6);

      expect(
        sqliteJson<{ n: number }>(dbPath, 'SELECT COUNT(*) AS n FROM company_totals')[0]?.n,
      ).toBe(2);
      expect(
        sqliteJson<{ n: number }>(dbPath, 'SELECT COUNT(*) AS n FROM authority_totals')[0]?.n,
      ).toBe(1);
      expect(
        sqliteJson<{ n: number }>(
          dbPath,
          "SELECT COUNT(*) AS n FROM search_index WHERE kind = 'contract' AND ref GLOB 'c:[eo]:*'",
        )[0]?.n,
      ).toBe(firstContracts.length + 1);
      expect(sqlite(dbPath, 'PRAGMA foreign_key_check;').trim()).toBe('');

      readScript(dbPath, refreshSlicePath);

      const secondContracts = sqliteJson<{ id: string; amount_eur: number }>(
        dbPath,
        "SELECT id, amount_eur FROM contracts WHERE id GLOB 'c:e:*' ORDER BY id",
      );
      expect(secondContracts).toEqual(firstContracts);
      resetRawStaging(dbPath);
      seedRepeatedAnnexOnly(dbPath);
      readScript(dbPath, refreshSlicePath);
      expect(
        sqliteJson<{ n: number }>(
          dbPath,
          "SELECT COUNT(*) AS n FROM amendments WHERE contract_number = 'CONTRACT-CE-1'",
        )[0]?.n,
      ).toBe(1);
      expect(
        sqliteJson<{ annex_count: number; current_value: number }>(
          dbPath,
          "SELECT annex_count, current_value FROM contracts WHERE contract_number = 'CONTRACT-CE-1'",
        )[0],
      ).toEqual({ annex_count: 1, current_value: 1200 });
      expect(sqlite(dbPath, 'PRAGMA foreign_key_check;').trim()).toBe('');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('bridges an OCDS-only annex to its УНП on the slice path (issue #286)', () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'sigma-refresh-slice-ocds-'));
    const dbPath = resolve(dir, 'test.sqlite');
    try {
      for (const file of BASE_SCHEMA) readScript(dbPath, file);
      readScript(dbPath, migration1Path);
      readScript(dbPath, migration2Path);
      readScript(dbPath, migration3Path);
      // 0006 too: refresh-slice.sql's свързани-лица block reads interest_link_evidence (#279), so the
      // script cannot parse against a DB that stops at 0003 — every site here applies both.
      readScript(dbPath, migration9Path);
      for (const path of personMigrationPaths) readScript(dbPath, path);
      readScript(dbPath, migration6Path);
      readScript(dbPath, migration7Path);
      readScript(dbPath, workStagingSchemaPath);

      // An EOP procedure (tender + base contract) with УНП UNP-SLICE / tender.id TENDER-SLICE. An
      // OCDS-only annex arrives keyed by the OCID, carrying tender_ext_id = TENDER-SLICE and NO EOP
      // twin. The slice path's bridge must recover UNP-SLICE so the annex links to the served contract
      // instead of staying a dead OCID row — the #286 fix, exercised through refresh-slice.sql.
      sqlite(
        dbPath,
        `INSERT INTO raw_tenders
           (source, dataset_year, fetched_at, unp, tender_id, procedure_type, procurement_subject,
            cpv_code, cpv_description, contract_kind, estimated_value, currency, authority_name,
            authority_eik, authority_type, published_at)
         VALUES
           ('eop:tenders:2026-06-01', 2026, '2026-06-07T00:00:00Z', 'UNP-SLICE', 'TENDER-SLICE',
            'open', 'Slice tender', '45000000', 'Construction', 'works', 5000, 'BGN',
            'Authority Slice', '733456781', 'public', '2026-06-01');

         INSERT INTO raw_contracts
           (source, dataset_year, dataset_variant, fetched_at, needs_enrichment, document_number,
            published_at, unp, tender_ext_id, procedure_type, procurement_subject, cpv_code,
            cpv_description, contract_kind, estimated_value, procurement_currency, legal_basis,
            award_criteria, authority_name, authority_eik, authority_type, main_activity, notice_type,
            lot_id, contract_number, contract_date, signing_value, currency, contract_subject,
            awarded_to_group, contractor_eik, contractor_name, contractor_country, winner_size,
            eu_funded, bids_received, bids_sme, bids_rejected, bids_non_eea, duration_days)
         VALUES
           ('eop:contracts:2026-06-01', 2026, 'eop', '2026-06-07T00:00:00Z', 0, 'DOC-SLICE',
            '2026-06-01', 'UNP-SLICE', 'TENDER-SLICE', 'open', 'Slice tender', '45000000',
            'Construction', 'works', 5000, 'BGN', 'basis', 'lowest', 'Authority Slice', '733456781',
            'public', 'activity', 'notice', NULL, 'CONTRACT-SLICE', '2026-06-02', 1000, 'BGN',
            'Slice contract', 0, '787777778', 'Bidder Slice', 'BG', 'small', 0, 1, 1, 0, 0, 30);

         INSERT INTO raw_amendments
           (source, dataset_year, dataset_variant, fetched_at, seq_no, document_number,
            contract_number, contract_date, published_at, unp, tender_ext_id, authority_eik,
            authority_name, procurement_subject, contract_kind, value_before, value_after, value_delta,
            currency, description)
         VALUES
           ('ocds:2026-06-02', 2026, 'ocds', '2026-06-08T00:00:00Z', '1', 'AMD-SLICE-O',
            'CONTRACT-SLICE', '2026-06-02', '2026-06-03', 'ocds-e82gsb-555', 'TENDER-SLICE',
            '733456781', 'Authority Slice', 'Slice tender', 'works', 1000, NULL, NULL, 'BGN',
            'OCDS-only annex');`,
      );

      readScript(dbPath, refreshSlicePath);

      // No served amendment keeps an OCID — the OCDS-only annex bridged to the real УНП.
      expect(
        sqliteJson<{ n: number }>(
          dbPath,
          "SELECT COUNT(*) AS n FROM amendments WHERE unp LIKE 'ocds-%'",
        )[0]?.n,
      ).toBe(0);

      // The annex is served against CONTRACT-SLICE, keyed by the recovered УНП (not the OCID).
      expect(
        sqliteJson<{ unp: string; source: string }>(
          dbPath,
          `SELECT unp, CASE WHEN source LIKE 'ocds:%' THEN 'ocds' ELSE 'eop' END AS source
           FROM amendments WHERE contract_number = 'CONTRACT-SLICE'`,
        ),
      ).toEqual([{ unp: 'UNP-SLICE', source: 'ocds' }]);

      // …and it shows on the contract (annex_count = 1); current_value stays NULL — OCDS never sets
      // an after-value, so nothing is fabricated.
      expect(
        sqliteJson<{ annex_count: number; current_value: number | null }>(
          dbPath,
          "SELECT annex_count, current_value FROM contracts WHERE contract_number = 'CONTRACT-SLICE'",
        )[0],
      ).toEqual({ annex_count: 1, current_value: null });

      expect(sqlite(dbPath, 'PRAGMA foreign_key_check;').trim()).toBe('');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reconciles OCDS twins against the cumulative served amendments across windows (#286, HIGH 1)', () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'sigma-refresh-slice-xwindow-'));
    try {
      // A base EOP procedure (tender + contract) with УНП UNP-XW / tender.id TXW. `source` varies per
      // window so a later slice re-reads the same contract (same derived id → INSERT OR REPLACE, no dup).
      const base = (source: string): string =>
        `INSERT INTO raw_tenders
           (source, dataset_year, fetched_at, unp, tender_id, procedure_type, procurement_subject,
            cpv_code, cpv_description, contract_kind, estimated_value, currency, authority_name,
            authority_eik, authority_type, published_at)
         VALUES
           ('eop:tenders:${source}', 2026, '2026-06-09T00:00:00Z', 'UNP-XW', 'TXW', 'open',
            'Cross-window tender', '45000000', 'Construction', 'works', 5000, 'BGN',
            'Authority XW', '833456781', 'public', '2026-06-01');
         INSERT INTO raw_contracts
           (source, dataset_year, dataset_variant, fetched_at, needs_enrichment, document_number,
            published_at, unp, tender_ext_id, procedure_type, procurement_subject, cpv_code,
            cpv_description, contract_kind, estimated_value, procurement_currency, legal_basis,
            award_criteria, authority_name, authority_eik, authority_type, main_activity, notice_type,
            lot_id, contract_number, contract_date, signing_value, currency, contract_subject,
            awarded_to_group, contractor_eik, contractor_name, contractor_country, winner_size,
            eu_funded, bids_received, bids_sme, bids_rejected, bids_non_eea, duration_days)
         VALUES
           ('eop:contracts:${source}', 2026, 'eop', '2026-06-09T00:00:00Z', 0, 'DOC-XW',
            '2026-06-01', 'UNP-XW', 'TXW', 'open', 'Cross-window tender', '45000000',
            'Construction', 'works', 5000, 'BGN', 'basis', 'lowest', 'Authority XW', '833456781',
            'public', 'activity', 'notice', NULL, 'CONTRACT-XW', '2026-06-02', 1000, 'BGN',
            'Cross-window contract', 0, '887777778', 'Bidder XW', 'BG', 'small', 0, 1, 1, 0, 0, 30);`;

      const eopAnnex = `INSERT INTO raw_amendments
           (source, dataset_year, dataset_variant, fetched_at, seq_no, document_number,
            contract_number, contract_date, published_at, unp, authority_eik, authority_name,
            procurement_subject, contract_kind, value_before, value_after, value_delta, currency, description)
         VALUES
           ('eop:annexes:2026-06-01', 2026, 'eop', '2026-06-09T00:00:00Z', '1', 'AMD-XW-E',
            'CONTRACT-XW', '2026-06-02', '2026-06-03', 'UNP-XW', '833456781', 'Authority XW',
            'Cross-window tender', 'works', 1000, 1500, 500, 'BGN', 'EOP annex');`;

      const ocdsTwin = (source: string): string =>
        `INSERT INTO raw_amendments
           (source, dataset_year, dataset_variant, fetched_at, seq_no, document_number,
            contract_number, contract_date, published_at, unp, tender_ext_id, authority_eik,
            authority_name, procurement_subject, contract_kind, value_before, value_after, value_delta,
            currency, description)
         VALUES
           ('ocds:${source}', 2026, 'ocds', '2026-06-09T00:00:00Z', '1', 'AMD-XW-O',
            'CONTRACT-XW', '2026-06-02', '2026-06-03', 'ocds-e82gsb-321', 'TXW', '833456781',
            'Authority XW', 'Cross-window tender', 'works', 1000, NULL, NULL, 'BGN', 'OCDS twin');`;

      const servedRows = (dbPath: string) =>
        sqliteJson<{ unp: string; source: string }>(
          dbPath,
          `SELECT unp, CASE WHEN source LIKE 'ocds:%' THEN 'ocds' ELSE 'eop' END AS source
           FROM amendments WHERE contract_number = 'CONTRACT-XW'`,
        );
      const rollup = (dbPath: string) =>
        sqliteJson<{ annex_count: number; current_value: number | null }>(
          dbPath,
          "SELECT annex_count, current_value FROM contracts WHERE contract_number = 'CONTRACT-XW'",
        )[0];

      // Direction A — EOP annex served first, OCDS twin arrives in a LATER window (the EOP annex is not
      // in that window's raw_amendments). Pre-fix, the twin bridged, survived the raw-only DELETE, and
      // promoted into the cumulative served table → annex_count = 2. The served-table check must drop it.
      const dbA = resolve(dir, 'a.sqlite');
      initWorkDb(dbA);
      sqlite(dbA, `${base('2026-06-01')}\n${eopAnnex}`);
      readScript(dbA, refreshSlicePath);
      expect(servedRows(dbA)).toEqual([{ unp: 'UNP-XW', source: 'eop' }]);

      resetRawStaging(dbA);
      sqlite(dbA, `${base('2026-06-05')}\n${ocdsTwin('2026-06-05')}`);
      readScript(dbA, refreshSlicePath);
      expect(servedRows(dbA)).toEqual([{ unp: 'UNP-XW', source: 'eop' }]); // NOT doubled
      expect(rollup(dbA)).toEqual({ annex_count: 1, current_value: 1500 });
      expect(sqlite(dbA, 'PRAGMA foreign_key_check;').trim()).toBe('');

      // Direction B — OCDS-only annex served first (net-new, no EOP twin yet), then the EOP annex arrives
      // in a later window. The convergence DELETE must drop the stale served OCDS row so promotion of the
      // EOP annex leaves exactly one served row (not two).
      const dbB = resolve(dir, 'b.sqlite');
      initWorkDb(dbB);
      sqlite(dbB, `${base('2026-06-01')}\n${ocdsTwin('2026-06-01')}`);
      readScript(dbB, refreshSlicePath);
      expect(servedRows(dbB)).toEqual([{ unp: 'UNP-XW', source: 'ocds' }]);

      resetRawStaging(dbB);
      sqlite(dbB, `${base('2026-06-05')}\n${eopAnnex}`);
      readScript(dbB, refreshSlicePath);
      expect(servedRows(dbB)).toEqual([{ unp: 'UNP-XW', source: 'eop' }]); // OCDS twin converged away
      expect(rollup(dbB)).toEqual({ annex_count: 1, current_value: 1500 });
      expect(sqlite(dbB, 'PRAGMA foreign_key_check;').trim()).toBe('');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('bridges an OCDS annex through the served tenders when its procedure is outside the window', () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'sigma-refresh-slice-served-bridge-'));
    try {
      // A procedure with УНП `unp` / tender.id `tenderId` and one contract. `withHeader: false` stages it
      // contract-only (no raw_tenders row) — the served tender is then synthetic and takes its EOP id
      // from the contract.
      const procedure = (o: {
        unp: string;
        tenderId: string;
        contract: string;
        eik: string;
        withHeader?: boolean;
      }): string =>
        `${
          o.withHeader === false
            ? ''
            : `INSERT INTO raw_tenders
           (source, dataset_year, fetched_at, unp, tender_id, procedure_type, procurement_subject,
            cpv_code, cpv_description, contract_kind, estimated_value, currency, authority_name,
            authority_eik, authority_type, published_at)
         VALUES
           ('eop:tenders:2026-06-01', 2026, '2026-06-09T00:00:00Z', '${o.unp}', '${o.tenderId}', 'open',
            'Old tender', '45000000', 'Construction', 'works', 5000, 'BGN',
            'Authority SB', '${o.eik}', 'public', '2026-06-01');`
        }
         INSERT INTO raw_contracts
           (source, dataset_year, dataset_variant, fetched_at, needs_enrichment, document_number,
            published_at, unp, tender_ext_id, procedure_type, procurement_subject, cpv_code,
            cpv_description, contract_kind, estimated_value, procurement_currency, legal_basis,
            award_criteria, authority_name, authority_eik, authority_type, main_activity, notice_type,
            lot_id, contract_number, contract_date, signing_value, currency, contract_subject,
            awarded_to_group, contractor_eik, contractor_name, contractor_country, winner_size,
            eu_funded, bids_received, bids_sme, bids_rejected, bids_non_eea, duration_days)
         VALUES
           ('eop:contracts:2026-06-01', 2026, 'eop', '2026-06-09T00:00:00Z', 0, 'DOC-${o.contract}',
            '2026-06-01', '${o.unp}', '${o.tenderId}', 'open', 'Old tender', '45000000',
            'Construction', 'works', 5000, 'BGN', 'basis', 'lowest', 'Authority SB', '${o.eik}',
            'public', 'activity', 'notice', NULL, '${o.contract}', '2026-06-02', 1000, 'BGN',
            'Old contract', 0, '887777778', 'Bidder SB', 'BG', 'small', 0, 1, 1, 0, 0, 30);`;

      const eopAnnex = (unp: string, contract: string): string =>
        `INSERT INTO raw_amendments
           (source, dataset_year, dataset_variant, fetched_at, seq_no, document_number,
            contract_number, contract_date, published_at, unp, authority_eik, authority_name,
            procurement_subject, contract_kind, value_before, value_after, value_delta, currency, description)
         VALUES
           ('eop:annexes:2026-06-01', 2026, 'eop', '2026-06-09T00:00:00Z', '1', 'AMD-E-${contract}',
            '${contract}', '2026-06-02', '2026-06-03', '${unp}', '833456781', 'Authority SB',
            'Old tender', 'works', 1000, 1500, 500, 'BGN', 'EOP annex');`;

      // The OCDS amendment exactly as a later window stages it: keyed by the OCID, carrying only the
      // tender.id — and NOTHING else of its procedure in the window.
      const ocdsAnnex = (o: { ocid: string; tenderId: string; contract: string }): string =>
        `INSERT INTO raw_amendments
           (source, dataset_year, dataset_variant, fetched_at, seq_no, document_number,
            contract_number, contract_date, published_at, unp, tender_ext_id, authority_eik,
            authority_name, procurement_subject, contract_kind, value_before, value_after, value_delta,
            currency, description)
         VALUES
           ('ocds:2026-09-01', 2026, 'ocds', '2026-09-02T00:00:00Z', '1', 'REL-${o.contract}',
            '${o.contract}', '2026-06-02', '2026-09-01', '${o.ocid}', '${o.tenderId}', '833456781',
            'Authority SB', 'Old tender', 'works', 1000, NULL, NULL, 'BGN', 'OCDS annex');`;

      const served = (dbPath: string, contract: string) =>
        sqliteJson<{ unp: string; source: string }>(
          dbPath,
          `SELECT unp, CASE WHEN source LIKE 'ocds:%' THEN 'ocds' ELSE 'eop' END AS source
           FROM amendments WHERE contract_number = '${contract}' ORDER BY source`,
        );
      const annexCount = (dbPath: string, contract: string) =>
        sqliteJson<{ annex_count: number }>(
          dbPath,
          `SELECT annex_count FROM contracts WHERE contract_number = '${contract}'`,
        )[0]?.annex_count;
      const ocidRows = (dbPath: string) =>
        sqliteJson<{ n: number }>(
          dbPath,
          "SELECT COUNT(*) AS n FROM amendments WHERE unp LIKE 'ocds-%'",
        )[0]?.n;

      // Twin — the EOP annex is already served; months later the OCDS release of the same annex arrives
      // alone. It must resolve through the served tender and be dropped as a twin, not served beside it.
      const twin = resolve(dir, 'twin.sqlite');
      initWorkDb(twin);
      sqlite(
        twin,
        `${procedure({ unp: 'UNP-SB', tenderId: 'TSB', contract: 'C-SB', eik: '833456781' })}
         ${eopAnnex('UNP-SB', 'C-SB')}`,
      );
      readScript(twin, refreshSlicePath);
      resetRawStaging(twin);
      sqlite(twin, ocdsAnnex({ ocid: 'ocds-e82gsb-TSB', tenderId: 'TSB', contract: 'C-SB' }));
      readScript(twin, refreshSlicePath);
      expect(served(twin, 'C-SB')).toEqual([{ unp: 'UNP-SB', source: 'eop' }]);
      expect(ocidRows(twin)).toBe(0);
      expect(annexCount(twin, 'C-SB')).toBe(1);

      // OCDS-only — no EOP annex exists. The amendment is served on its contract under the УНП, through a
      // header tender and through a contract-only (synthetic) one alike.
      for (const withHeader of [true, false]) {
        const only = resolve(dir, `only-${withHeader}.sqlite`);
        initWorkDb(only);
        sqlite(
          only,
          procedure({
            unp: 'UNP-SB',
            tenderId: 'TSB',
            contract: 'C-SB',
            eik: '833456781',
            withHeader,
          }),
        );
        readScript(only, refreshSlicePath);
        resetRawStaging(only);
        sqlite(only, ocdsAnnex({ ocid: 'ocds-e82gsb-TSB', tenderId: 'TSB', contract: 'C-SB' }));
        readScript(only, refreshSlicePath);
        expect(served(only, 'C-SB')).toEqual([{ unp: 'UNP-SB', source: 'ocds' }]);
        expect(annexCount(only, 'C-SB')).toBe(1);
        expect(sqlite(only, 'PRAGMA foreign_key_check;').trim()).toBe('');
      }

      // Refusals — the OCID stays as the honest residual when the served tenders do not name exactly one
      // УНП for the id: no served procedure carries it, or two do.
      const refused = resolve(dir, 'refused.sqlite');
      initWorkDb(refused);
      sqlite(
        refused,
        `${procedure({ unp: 'UNP-SB', tenderId: 'TSB', contract: 'C-SB', eik: '833456781' })}
         ${procedure({ unp: 'UNP-SB-2', tenderId: 'TSB2', contract: 'C-SB-2', eik: '833456781' })}`,
      );
      readScript(refused, refreshSlicePath);
      sqlite(refused, "UPDATE tenders SET eop_tender_id = 'TSB' WHERE source_id = 'UNP-SB-2';");
      resetRawStaging(refused);
      sqlite(
        refused,
        `${ocdsAnnex({ ocid: 'ocds-e82gsb-TSB', tenderId: 'TSB', contract: 'C-SB' })}
         ${ocdsAnnex({ ocid: 'ocds-e82gsb-NONE', tenderId: 'T-NONE', contract: 'C-NONE' })}`,
      );
      readScript(refused, refreshSlicePath);
      expect(
        sqliteJson<{ unp: string }>(
          refused,
          "SELECT unp FROM amendments WHERE source LIKE 'ocds:%' ORDER BY unp",
        ),
      ).toEqual([{ unp: 'ocds-e82gsb-NONE' }, { unp: 'ocds-e82gsb-TSB' }]);
      expect(annexCount(refused, 'C-SB')).toBe(0);

      // Convergence — an earlier window served the amendment under its OCID (the state this fallback
      // ends). When the overlapping next window stages it again it is bridged, and the old row must go
      // with it: no dead OCID row is left beside the EOP annex, nor beside the re-keyed OCDS-only one.
      for (const withEop of [true, false]) {
        const stale = resolve(dir, `stale-${withEop}.sqlite`);
        initWorkDb(stale);
        sqlite(
          stale,
          `${procedure({ unp: 'UNP-SB', tenderId: 'TSB', contract: 'C-SB', eik: '833456781' })}
           ${withEop ? eopAnnex('UNP-SB', 'C-SB') : ''}`,
        );
        readScript(stale, refreshSlicePath);
        sqlite(
          stale,
          `INSERT INTO amendments (id, natural_key, contract_number, unp, value_before, currency,
             published_at, document_number, source)
           VALUES
             ('am:ocds-e82gsb-TSB:C-SB:REL-C-SB', 'am:ocds-e82gsb-TSB:C-SB:REL-C-SB', 'C-SB',
              'ocds-e82gsb-TSB', 1000, 'BGN', '2026-09-01', 'REL-C-SB', 'ocds:2026-09-01'),
             -- another amendment of the same procedure, served under the OCID but NOT staged again.
             -- Beside an EOP annex it is a twin all the same and the served-twin removal takes it;
             -- without one it is no twin, and nothing in this window speaks for it, so it stays.
             ('am:ocds-e82gsb-TSB:C-SB:REL-OLDER', 'am:ocds-e82gsb-TSB:C-SB:REL-OLDER', 'C-SB',
              'ocds-e82gsb-TSB', 900, 'BGN', '2026-08-01', 'REL-OLDER', 'ocds:2026-08-01');`,
        );
        resetRawStaging(stale);
        sqlite(stale, ocdsAnnex({ ocid: 'ocds-e82gsb-TSB', tenderId: 'TSB', contract: 'C-SB' }));
        readScript(stale, refreshSlicePath);
        expect(
          sqliteJson<{ unp: string; document_number: string }>(
            stale,
            'SELECT unp, document_number FROM amendments ORDER BY document_number',
          ),
        ).toEqual(
          withEop
            ? [{ unp: 'UNP-SB', document_number: 'AMD-E-C-SB' }]
            : [
                { unp: 'UNP-SB', document_number: 'REL-C-SB' },
                { unp: 'ocds-e82gsb-TSB', document_number: 'REL-OLDER' },
              ],
        );
        expect(annexCount(stale, 'C-SB')).toBe(1);
      }

      // The scratch tables of the fallback do not outlive the batch that made them.
      expect(
        sqliteJson<{ name: string }>(
          twin,
          "SELECT name FROM sqlite_master WHERE name LIKE 'refresh_amendment_%'",
        ),
      ).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not insert an OCDS duplicate after an existing EOP contract', () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'sigma-refresh-slice-'));
    const dbPath = resolve(dir, 'test.sqlite');
    try {
      for (const file of BASE_SCHEMA) readScript(dbPath, file);
      readScript(dbPath, migration1Path);
      readScript(dbPath, migration2Path);
      readScript(dbPath, migration3Path);
      readScript(dbPath, migration9Path);
      for (const path of personMigrationPaths) readScript(dbPath, path);
      readScript(dbPath, migration6Path);
      readScript(dbPath, migration7Path);
      readScript(dbPath, workStagingSchemaPath);
      seedEopOnlySharedNumber(dbPath);
      readScript(dbPath, refreshSlicePath);

      resetRawStaging(dbPath);
      seedOcdsOnlySharedNumber(dbPath);
      readScript(dbPath, refreshSlicePath);

      expect(
        sqliteJson<{ n: number }>(
          dbPath,
          "SELECT COUNT(*) AS n FROM contracts WHERE contract_number = 'CONTRACT-SHARED'",
        )[0]?.n,
      ).toBe(1);
      expect(
        sqliteJson<{ n: number }>(
          dbPath,
          "SELECT COUNT(*) AS n FROM contracts WHERE contract_number = 'CONTRACT-SHARED' AND id GLOB 'c:o:*'",
        )[0]?.n,
      ).toBe(0);
      expect(
        sqliteJson<{ n: number }>(
          dbPath,
          `SELECT COUNT(*) AS n
           FROM (
             SELECT contract_number
             FROM contracts
             GROUP BY contract_number
             HAVING SUM(id GLOB 'c:e:*') > 0 AND SUM(id GLOB 'c:o:*') > 0
           )`,
        )[0]?.n,
      ).toBe(0);
      expect(
        sqliteJson<{ total: number }>(
          dbPath,
          "SELECT ROUND(SUM(amount_eur), 2) AS total FROM contracts WHERE contract_number = 'CONTRACT-SHARED'",
        )[0]?.total,
      ).toBeCloseTo(1000 / 1.95583, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('recomputes value_flag from amendment rollup instead of keeping stale flags', () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'sigma-refresh-slice-'));
    const dbPath = resolve(dir, 'test.sqlite');
    try {
      for (const file of BASE_SCHEMA) readScript(dbPath, file);
      readScript(dbPath, migration1Path);
      readScript(dbPath, migration2Path);
      readScript(dbPath, migration3Path);
      readScript(dbPath, migration9Path);
      for (const path of personMigrationPaths) readScript(dbPath, path);
      readScript(dbPath, migration6Path);
      readScript(dbPath, migration7Path);
      readScript(dbPath, workStagingSchemaPath);
      sqlite(
        dbPath,
        `INSERT INTO authorities (id, name, bulstat, type) VALUES ('auth:323456788', 'Authority Flag', '323456788', 'public');
         INSERT INTO bidders (id, name, bulstat, eik_normalized, eik_valid, kind) VALUES ('eik:777777771', 'Bidder Flag', '777777771', '777777771', 1, 'company');
         INSERT INTO tenders (id, source_id, title, authority_id, estimated_value, currency, procedure_type, status)
           VALUES ('t:UNP-FLAG', 'UNP-FLAG', 'Flag tender', 'auth:323456788', 1000, 'BGN', 'open', 'awarded');
         INSERT INTO contracts
           (id, tender_id, bidder_id, amount, currency, signed_at, contract_number, signing_value,
            current_value, annex_count, value_flag, amount_eur, signing_value_eur)
           VALUES
           ('c:e:flag', 't:UNP-FLAG', 'eik:777777771', 100, 'BGN', '2026-06-02',
            'CONTRACT-FLAG', 100, 10000, 1, 'annex_suspect', NULL, 100 / 1.95583);
         INSERT INTO raw_amendments
           (source, dataset_year, dataset_variant, fetched_at, seq_no, document_number,
            contract_number, contract_date, published_at, unp, authority_eik, authority_name,
            procurement_subject, contract_kind, value_before, value_after, value_delta,
            currency, description)
         VALUES
           ('eop:annexes:2026-06-02', 2026, 'eop', '2026-06-08T00:00:00Z', '2', 'AMD-FLAG-2',
            'CONTRACT-FLAG', '2026-06-02', '2026-06-03', 'UNP-FLAG', '323456788', 'Authority Flag',
            'Flag tender', 'works', 10000, 120, -9880, 'BGN', 'Normalize');`,
      );

      readScript(dbPath, refreshSlicePath);
      const row = sqliteJson<{
        value_flag: string;
        amount: number;
        amount_eur: number;
        signing_value_eur: number;
      }>(
        dbPath,
        "SELECT value_flag, amount, amount_eur, signing_value_eur FROM contracts WHERE id = 'c:e:flag'",
      )[0];
      expect(row?.value_flag).toBe('ok');
      expect(row?.amount).toBe(120);
      expect(row?.amount_eur).toBeCloseTo(120 / 1.95583, 6);
      expect(row?.signing_value_eur).toBeCloseTo(100 / 1.95583, 6);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('converts current_value_eur from the amendment currency, not the contract signing currency (#245)', () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'sigma-refresh-slice-'));
    const dbPath = resolve(dir, 'test.sqlite');
    try {
      for (const file of BASE_SCHEMA) readScript(dbPath, file);
      readScript(dbPath, migration1Path);
      readScript(dbPath, migration2Path);
      readScript(dbPath, migration3Path);
      readScript(dbPath, migration9Path);
      for (const path of personMigrationPaths) readScript(dbPath, path);
      readScript(dbPath, migration6Path);
      readScript(dbPath, migration7Path);
      readScript(dbPath, workStagingSchemaPath);
      sqlite(
        dbPath,
        `INSERT INTO authorities (id, name, bulstat, type) VALUES ('auth:523456789', 'Authority Eur', '523456789', 'public');
         INSERT INTO bidders (id, name, bulstat, eik_normalized, eik_valid, kind) VALUES ('eik:877777777', 'Bidder Eur', '877777777', '877777777', 1, 'company');
         INSERT INTO tenders (id, source_id, title, authority_id, estimated_value, currency, procedure_type, status)
           VALUES ('t:UNP-EUR', 'UNP-EUR', 'Eur tender', 'auth:523456789', 5000, 'BGN', 'open', 'awarded');
         INSERT INTO contracts
           (id, tender_id, bidder_id, amount, currency, signed_at, contract_number, signing_value,
            current_value, current_value_currency, annex_count, value_flag, amount_eur, signing_value_eur, current_value_eur)
           VALUES
           ('c:e:eurannex', 't:UNP-EUR', 'eik:877777777', 500, 'BGN', '2025-06-02',
            'CONTRACT-EUR', 1000, 500, 'BGN', 1, 'ok', 500 / 1.95583, 1000 / 1.95583, 500 / 1.95583);
         INSERT INTO raw_amendments
           (source, dataset_year, dataset_variant, fetched_at, seq_no, document_number,
            contract_number, contract_date, published_at, unp, authority_eik, authority_name,
            procurement_subject, contract_kind, value_before, value_after, value_delta,
            currency, description)
         VALUES
           ('eop:annexes:2026-06-02', 2026, 'eop', '2026-06-08T00:00:00Z', '2', 'AMD-EUR-2',
            'CONTRACT-EUR', '2026-06-02', '2026-06-03', 'UNP-EUR', '523456789', 'Authority Eur',
            'Eur tender', 'works', 500, 2000, 1500, 'EUR', 'Post-switch EUR annex');`,
      );

      readScript(dbPath, refreshSlicePath);
      const row = sqliteJson<{
        value_flag: string;
        current_value: number;
        current_value_currency: string;
        amount_eur: number;
        current_value_eur: number;
        signing_value_eur: number;
      }>(
        dbPath,
        `SELECT value_flag, current_value, current_value_currency, amount_eur, current_value_eur, signing_value_eur
         FROM contracts WHERE id = 'c:e:eurannex'`,
      )[0];
      expect(row?.value_flag).toBe('ok');
      expect(row?.current_value).toBe(2000);
      expect(row?.current_value_currency).toBe('EUR');
      // The amendment's own EUR value, unconverted — NOT divided by the BGN peg a second time.
      expect(row?.amount_eur).toBeCloseTo(2000, 6);
      expect(row?.current_value_eur).toBeCloseTo(2000, 6);
      expect(
        sqliteJson<{ won_eur: number }>(
          dbPath,
          "SELECT won_eur FROM company_totals WHERE bidder_id = 'eik:877777777'",
        )[0]?.won_eur,
      ).toBeCloseTo(2000, 6);
      // signing_value stays denominated in the contract's own (BGN) signing currency — unaffected.
      expect(row?.signing_value_eur).toBeCloseTo(1000 / 1.95583, 6);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('normalizes amount_eur and full rollups from a non-BGN amendment currency', () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'sigma-normalize-currency-'));
    const dbPath = resolve(dir, 'test.sqlite');
    try {
      initWorkDb(dbPath);
      seedCrossCurrencyAmendment(dbPath);
      readScript(dbPath, deriveAmendmentsPath);
      readScript(dbPath, normalizePath);
      readScript(dbPath, promoteAmendmentsPath);
      readScript(dbPath, precomputePath);

      const expected = 104748559.44;
      const contract = sqliteJson<{
        value_flag: string;
        current_value_currency: string;
        amount_eur: number;
        current_value_eur: number;
      }>(
        dbPath,
        `SELECT value_flag, current_value_currency, amount_eur, current_value_eur
         FROM contracts WHERE contract_number = 'CONTRACT-CROSS-CURRENCY'`,
      )[0];
      expect(contract?.value_flag).toBe('ok');
      expect(contract?.current_value_currency).toBe('EUR');
      expect(contract?.amount_eur).toBeCloseTo(expected, 2);
      expect(contract?.current_value_eur).toBeCloseTo(expected, 2);

      for (const [table, column] of [
        ['company_totals', 'won_eur'],
        ['authority_totals', 'spent_eur'],
        ['sector_totals', 'value_eur'],
        ['home_totals', 'value_eur'],
        ['flow_pairs', 'won_eur'],
      ] as const) {
        expect(
          sqliteJson<{ total: number }>(dbPath, `SELECT ${column} AS total FROM ${table}`)[0]
            ?.total,
          `${table}.${column}`,
        ).toBeCloseTo(expected, 2);
      }
      expect(
        sqliteJson<{ amount: number }>(
          dbPath,
          "SELECT amount FROM search_index WHERE kind = 'contract'",
        )[0]?.amount,
      ).toBeCloseTo(expected, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('classifies cross-currency amendments identically in full and slice derives', () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'sigma-currency-flag-parity-'));
    const fullDb = resolve(dir, 'full.sqlite');
    const sliceDb = resolve(dir, 'slice.sqlite');
    try {
      for (const dbPath of [fullDb, sliceDb]) {
        initWorkDb(dbPath);
        seedCrossCurrencyFlagBoundary(dbPath);
        readScript(dbPath, deriveAmendmentsPath);
      }
      readScript(fullDb, normalizePath);
      readScript(sliceDb, refreshSlicePath);

      const valueSql = `SELECT value_flag, ROUND(amount_eur, 2) AS amount_eur
        FROM contracts WHERE contract_number = 'CONTRACT-FX-FLAG'`;
      // A euro annex doubling its own base on a lev contract is a doubled annex like a lev one: the contract
      // falls back to its signing value (10 000 BGN at the peg), on both paths.
      expect(sqliteJson(fullDb, valueSql)).toEqual([
        { value_flag: 'annex_total_suspect', amount_eur: 5112.92 },
      ]);
      expect(sqliteJson(sliceDb, valueSql)).toEqual(sqliteJson(fullDb, valueSql));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves value_low precedence and compares amendment amounts in euros in both derives', () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'sigma-contract-value-parity-'));
    try {
      const cases: Array<{
        key: string;
        signed: number | null;
        currency: string;
        before?: number;
        after?: number;
        delta?: number;
        annex?: string;
        ceiling?: boolean;
      }> = [
        // Symbolic signing still takes precedence over an implausible annex-to-signing multiple.
        { key: 'LOW', signed: 1, currency: 'BGN', after: 100, annex: 'EUR' },
        // 125x in native units, but only ~64x in EUR. There is no recorded 10x annex step.
        { key: 'RATIO', signed: 2000, currency: 'EUR', after: 250000, annex: 'BGN' },
        // A doubled annex falls back to signing and hides the suspect current amount.
        {
          key: 'DOUBLE',
          signed: 19558.3,
          currency: 'BGN',
          before: 10000,
          after: 20000,
          annex: 'EUR',
        },
        // A conflicting source delta invalidates the arithmetic model, even after promotion.
        {
          key: 'DELTA',
          signed: 10000,
          currency: 'EUR',
          before: 10000,
          after: 20000,
          delta: 1000,
          annex: 'EUR',
        },
        // Foreign annexes use their own signing-date rate, with the existing 10-day bound.
        { key: 'FX', signed: 10000, currency: 'EUR', after: 15000, annex: 'USD' },
        { key: 'NO-FX', signed: 10000, currency: 'EUR', after: 15000, annex: 'CHF' },
        { key: 'STORED-FX', signed: 10000, currency: 'CAD', after: 12000, annex: 'CAD' },
        { key: 'NEG', signed: 2000, currency: 'EUR', after: -10, annex: 'EUR' },
        { key: 'ZERO', signed: 0, currency: 'EUR' },
        { key: 'NULL', signed: null, currency: 'EUR' },
        { key: 'CEILING', signed: 5000, currency: 'EUR', after: 5500, annex: 'EUR', ceiling: true },
      ];
      const paths = ['full derive', 'daily derive', 'annex-only refresh'] as const;
      const results = paths.map((path, index) => {
        const dbPath = resolve(dir, `${index}.sqlite`);
        initWorkDb(dbPath);
        sqlite(
          dbPath,
          `INSERT INTO fx_rates VALUES
             ('USD', '2026-06-01', 0.8, 'test', '2026-06-01'),
             ('CAD', '2026-06-01', 0.5, 'test', '2026-06-01'),
             ('CHF', '2026-05-22', 1.1, 'test', '2026-05-22'),
             ('CHF', '2026-06-03', 1.2, 'test', '2026-06-03');`,
        );
        for (const { key, signed, currency, before, after, delta, annex, ceiling } of cases) {
          sqlite(
            dbPath,
            `INSERT INTO raw_tenders (source, fetched_at, unp, authority_eik, authority_name,
                 estimated_value, currency)
             VALUES ('eop:tenders:2026-06-01', '2026-06-01', '${key}', 'TEST', 'Община Тест', 100000, 'EUR');
             INSERT INTO raw_contracts (source, fetched_at, unp, authority_eik, authority_name,
                 contract_number, contract_date, signing_value, currency, estimated_value,
                 procurement_currency, contractor_name, framework_notice)
             VALUES ('eop:contracts:2026-06-01', '2026-06-01', '${key}', 'TEST', 'Община Тест',
                 '${key}', '2026-06-02', ${sqlValue(signed)}, '${currency}', 100000, 'EUR', 'ТЕСТ ГРУП ЕООД',
                 ${ceiling ? 1 : 0});`,
          );
          if (after !== undefined) {
            sqlite(
              dbPath,
              `INSERT INTO raw_amendments (source, fetched_at, unp, document_number, contract_number,
                   published_at, value_before, value_after, value_delta, currency)
               VALUES ('eop:annexes:2026-06-03', '2026-06-03', '${key}', 'A-${key}', '${key}',
                   '2026-06-03', ${sqlValue(before ?? null)}, ${after}, ${sqlValue(delta ?? null)},
                   ${sqlValue(annex ?? null)});`,
            );
          }
        }
        if (path === 'full derive') {
          readScript(dbPath, deriveAmendmentsPath);
          readScript(dbPath, normalizePath);
          readScript(dbPath, promoteAmendmentsPath);
          readScript(dbPath, precomputePath);
        } else if (path === 'annex-only refresh') {
          sqlite(
            dbPath,
            'CREATE TABLE test_later_annexes AS SELECT * FROM raw_amendments; DELETE FROM raw_amendments;',
          );
          readScript(dbPath, normalizePath);
          readScript(dbPath, precomputePath);
          resetRawStaging(dbPath);
          // Older served contracts can still have a signing quote after the reference row is gone.
          sqlite(
            dbPath,
            "INSERT INTO raw_amendments SELECT * FROM test_later_annexes; DELETE FROM fx_rates WHERE base_currency = 'CAD';",
          );
          readScript(dbPath, refreshSlicePath);
        } else {
          readScript(dbPath, refreshSlicePath);
        }
        return sqliteJson(
          dbPath,
          `SELECT contract_number, value_flag, ROUND(amount_eur, 2) AS amount_eur,
             ROUND(current_value_eur, 2) AS current_value_eur
           FROM contracts ORDER BY contract_number`,
        );
      });
      const expected = [
        { contract_number: 'CEILING', value_flag: 'ok', amount_eur: null, current_value_eur: 5500 },
        { contract_number: 'DELTA', value_flag: 'ok', amount_eur: 20000, current_value_eur: 20000 },
        {
          contract_number: 'DOUBLE',
          value_flag: 'annex_total_suspect',
          amount_eur: 10000,
          current_value_eur: null,
        },
        { contract_number: 'FX', value_flag: 'ok', amount_eur: 12000, current_value_eur: 12000 },
        {
          contract_number: 'LOW',
          value_flag: 'value_low',
          amount_eur: 100,
          current_value_eur: 100,
        },
        {
          contract_number: 'NEG',
          value_flag: 'value_low',
          amount_eur: -10,
          current_value_eur: -10,
        },
        { contract_number: 'NO-FX', value_flag: 'ok', amount_eur: null, current_value_eur: null },
        {
          contract_number: 'RATIO',
          value_flag: 'ok',
          amount_eur: 127822.97,
          current_value_eur: 127822.97,
        },
        {
          contract_number: 'STORED-FX',
          value_flag: 'ok',
          amount_eur: 6000,
          current_value_eur: 6000,
        },
        {
          contract_number: 'ZERO',
          value_flag: 'value_low',
          amount_eur: 0,
          current_value_eur: null,
        },
      ];
      paths.forEach((path, index) => expect.soft(results[index], path).toEqual(expected));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('classifies amendment rollups from the contract-row estimated value', () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'sigma-refresh-slice-'));
    const dbPath = resolve(dir, 'test.sqlite');
    try {
      for (const file of BASE_SCHEMA) readScript(dbPath, file);
      readScript(dbPath, migration1Path);
      readScript(dbPath, migration2Path);
      readScript(dbPath, migration3Path);
      readScript(dbPath, migration9Path);
      for (const path of personMigrationPaths) readScript(dbPath, path);
      readScript(dbPath, migration6Path);
      readScript(dbPath, migration7Path);
      readScript(dbPath, workStagingSchemaPath);
      sqlite(
        dbPath,
        `INSERT INTO raw_tenders
          (source, dataset_year, fetched_at, unp, tender_id, procedure_type, procurement_subject,
           cpv_code, cpv_description, contract_kind, estimated_value, currency, legal_basis,
           award_criteria, authority_name, authority_eik, authority_type, main_activity, deadline,
           notice_type, lot_id, lot_name, num_lots, eu_funded, published_at)
        VALUES
          ('eop:tenders:2026-06-01', 2026, '2026-06-07T00:00:00Z', 'UNP-MISMATCH', 'TENDER-MISMATCH',
           'open', 'Mismatch tender', '45000000', 'Construction', 'works', 500000, 'BGN', 'basis',
           'lowest', 'Authority Mismatch', '423456789', 'public', 'activity', '2026-06-10', 'notice',
           NULL, NULL, 1, 0, '2026-06-01');

        INSERT INTO raw_contracts
          (source, dataset_year, dataset_variant, fetched_at, needs_enrichment, document_number,
           published_at, unp, tender_ext_id, procedure_type, procurement_subject, cpv_code,
           cpv_description, contract_kind, estimated_value, procurement_currency, legal_basis,
           award_criteria, authority_name, authority_eik, authority_type, main_activity, notice_type,
           lot_id, contract_number, contract_date, signing_value, currency, contract_subject,
           awarded_to_group, contractor_eik, contractor_name, contractor_country, winner_size,
           eu_funded, bids_received, bids_sme, bids_rejected, bids_non_eea, duration_days)
        VALUES
          ('eop:contracts:2026-06-01', 2026, 'eop', '2026-06-07T00:00:00Z', 0, 'DOC-MISMATCH',
           '2026-06-01', 'UNP-MISMATCH', 'TENDER-MISMATCH', 'open', 'Mismatch tender', '45000000',
           'Construction', 'works', 1000, 'BGN', 'basis', 'lowest', 'Authority Mismatch', '423456789',
           'public', 'activity', 'notice', NULL, 'CONTRACT-MISMATCH', '2026-06-02', 1000, 'BGN',
           'Mismatch contract', 0, '677777779', 'Bidder Mismatch', 'BG', 'small', 0, 3, 1, 0, 0, 30);

        INSERT INTO raw_amendments
          (source, dataset_year, dataset_variant, fetched_at, seq_no, document_number,
           contract_number, contract_date, published_at, unp, authority_eik, authority_name,
           procurement_subject, contract_kind, value_before, value_after, value_delta,
           currency, description)
        VALUES
          ('eop:annexes:2026-06-01', 2026, 'eop', '2026-06-07T00:00:00Z', '1', 'AMD-MISMATCH',
           'CONTRACT-MISMATCH', '2026-06-02', '2026-06-03', 'UNP-MISMATCH', '423456789', 'Authority Mismatch',
           'Mismatch tender', 'works', 1000, 500000, 499000, 'EUR', 'Huge increase');`,
      );

      readScript(dbPath, refreshSlicePath);
      const row = sqliteJson<{
        value_flag: string;
        amount: number;
        amount_eur: number | null;
        current_value_currency: string;
        signing_value_eur: number | null;
      }>(
        dbPath,
        "SELECT value_flag, amount, amount_eur, current_value_currency, signing_value_eur FROM contracts WHERE contract_number = 'CONTRACT-MISMATCH'",
      )[0];
      expect(row?.value_flag).toBe('annex_suspect');
      expect(row?.amount).toBe(1000);
      expect(row?.current_value_currency).toBe('EUR');
      // The suspect EUR amendment is rejected, so the selected signing_value still converts as BGN.
      expect(row?.amount_eur).toBeCloseTo(1000 / 1.95583, 6);
      expect(row?.signing_value_eur).toBeCloseTo(1000 / 1.95583, 6);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('matches full normalize contract ids for the same staging rows', () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'sigma-refresh-slice-'));
    const fullDb = resolve(dir, 'full.sqlite');
    const sliceDb = resolve(dir, 'slice.sqlite');
    try {
      initWorkDb(fullDb);
      initWorkDb(sliceDb);
      seedContractIdFixture(fullDb);
      seedContractIdFixture(sliceDb);

      readScript(fullDb, normalizePath);
      readScript(sliceDb, refreshSlicePath);

      const fullRows = sqliteJson<{
        id: string;
        contract_number: string | null;
        tender_id: string;
        bidder_id: string;
        amount_eur: number;
      }>(
        fullDb,
        `SELECT id, contract_number, tender_id, bidder_id, ROUND(amount_eur, 6) AS amount_eur
         FROM contracts ORDER BY id`,
      );
      const sliceRows = sqliteJson<{
        id: string;
        contract_number: string | null;
        tender_id: string;
        bidder_id: string;
        amount_eur: number;
      }>(
        sliceDb,
        `SELECT id, contract_number, tender_id, bidder_id, ROUND(amount_eur, 6) AS amount_eur
         FROM contracts ORDER BY id`,
      );
      expect(sliceRows).toEqual(fullRows);
      expect(sliceRows.some((row) => row.contract_number === null && row.id.includes('::'))).toBe(
        true,
      );
      expect(sliceRows.every((row) => row.id !== null && row.id.length > 0)).toBe(true);
      expect(sliceRows.filter((row) => row.contract_number === 'CONTRACT-ID')).toHaveLength(1);
      expect(
        sliceRows.some((row) => row.id.startsWith('c:o:') && row.contract_number === 'CONTRACT-ID'),
      ).toBe(false);
      expect(sqlite(sliceDb, 'PRAGMA foreign_key_check;').trim()).toBe('');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps contract ids stable across post-amendment and pre-amendment staging', () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'sigma-refresh-slice-'));
    const fullDb = resolve(dir, 'full.sqlite');
    const sliceDb = resolve(dir, 'slice.sqlite');
    try {
      initWorkDb(fullDb);
      initWorkDb(sliceDb);
      for (const dbPath of [fullDb, sliceDb]) {
        sqlite(
          dbPath,
          `INSERT INTO raw_tenders
            (source, dataset_year, fetched_at, unp, tender_id, procedure_type, procurement_subject,
             cpv_code, cpv_description, contract_kind, estimated_value, currency, legal_basis,
             award_criteria, authority_name, authority_eik, authority_type, main_activity, deadline,
             notice_type, lot_id, lot_name, num_lots, eu_funded, published_at)
          VALUES
            ('eop:tenders:2026-06-01', 2026, '2026-06-07T00:00:00Z', 'UNP-ORD', 'TENDER-ORD',
             'open', 'Ordinal tender', '45000000', 'Construction', 'works', 10000, 'BGN', 'basis',
             'lowest', 'Authority Ordinal', '723456781', 'public', 'activity', '2026-06-10', 'notice',
             NULL, NULL, 1, 0, '2026-06-01');

          INSERT INTO raw_amendments
            (source, dataset_year, dataset_variant, fetched_at, seq_no, document_number,
             contract_number, contract_date, published_at, unp, authority_eik, authority_name,
             procurement_subject, contract_kind, value_before, value_after, value_delta,
             currency, description)
          VALUES
            ('eop:annexes:2026-06-01', 2026, 'eop', '2026-06-07T00:00:00Z', '1', 'AMD-ORD',
             'CONTRACT-ORD', '2026-06-02', '2026-06-03', 'UNP-ORD', '723456781', 'Authority Ordinal',
             'Ordinal tender', 'works', 100, 150, 50, 'BGN', 'Increase');`,
        );
      }
      sqlite(
        fullDb,
        `INSERT INTO raw_contracts
          (source, dataset_year, dataset_variant, fetched_at, needs_enrichment, document_number,
           published_at, unp, tender_ext_id, procedure_type, procurement_subject, cpv_code,
           cpv_description, contract_kind, estimated_value, procurement_currency, legal_basis,
           award_criteria, authority_name, authority_eik, authority_type, main_activity, notice_type,
           lot_id, contract_number, contract_date, signing_value, current_value, annex_count, currency, contract_subject,
           awarded_to_group, contractor_eik, contractor_name, contractor_country, winner_size,
           eu_funded, bids_received, bids_sme, bids_rejected, bids_non_eea, duration_days)
        VALUES
          ('eop:contracts:2026-06-01', 2026, 'eop', '2026-06-07T00:00:00Z', 0, 'DOC-A',
           '2026-06-01', 'UNP-ORD', 'TENDER-ORD', 'open', 'Ordinal tender', '45000000',
           'Construction', 'works', 10000, 'BGN', 'basis', 'lowest', 'Authority Ordinal', '723456781',
           'public', 'activity', 'notice', NULL, 'CONTRACT-ORD', '2026-06-02', 100, 150, 1, 'BGN',
           'Ordinal A', 0, '777777771', 'Bidder Ordinal', 'BG', 'small', 0, 1, 1, 0, 0, 30),
          ('eop:contracts:2026-06-01', 2026, 'eop', '2026-06-07T00:00:00Z', 0, 'DOC-B',
           '2026-06-01', 'UNP-ORD', 'TENDER-ORD', 'open', 'Ordinal tender', '45000000',
           'Construction', 'works', 10000, 'BGN', 'basis', 'lowest', 'Authority Ordinal', '723456781',
           'public', 'activity', 'notice', NULL, 'CONTRACT-ORD', '2026-06-02', 100, 150, 1, 'BGN',
           'Ordinal B', 0, '777777771', 'Bidder Ordinal', 'BG', 'small', 0, 1, 1, 0, 0, 30);`,
      );
      sqlite(
        sliceDb,
        `INSERT INTO raw_contracts
          (source, dataset_year, dataset_variant, fetched_at, needs_enrichment, document_number,
           published_at, unp, tender_ext_id, procedure_type, procurement_subject, cpv_code,
           cpv_description, contract_kind, estimated_value, procurement_currency, legal_basis,
           award_criteria, authority_name, authority_eik, authority_type, main_activity, notice_type,
           lot_id, contract_number, contract_date, signing_value, current_value, annex_count, currency, contract_subject,
           awarded_to_group, contractor_eik, contractor_name, contractor_country, winner_size,
           eu_funded, bids_received, bids_sme, bids_rejected, bids_non_eea, duration_days)
        VALUES
          ('eop:contracts:2026-06-01', 2026, 'eop', '2026-06-07T00:00:00Z', 0, 'DOC-A',
           '2026-06-01', 'UNP-ORD', 'TENDER-ORD', 'open', 'Ordinal tender', '45000000',
           'Construction', 'works', 10000, 'BGN', 'basis', 'lowest', 'Authority Ordinal', '723456781',
           'public', 'activity', 'notice', NULL, 'CONTRACT-ORD', '2026-06-02', 100, NULL, 0, 'BGN',
           'Ordinal A', 0, '777777771', 'Bidder Ordinal', 'BG', 'small', 0, 1, 1, 0, 0, 30),
          ('eop:contracts:2026-06-01', 2026, 'eop', '2026-06-07T00:00:00Z', 0, 'DOC-B',
           '2026-06-01', 'UNP-ORD', 'TENDER-ORD', 'open', 'Ordinal tender', '45000000',
           'Construction', 'works', 10000, 'BGN', 'basis', 'lowest', 'Authority Ordinal', '723456781',
           'public', 'activity', 'notice', NULL, 'CONTRACT-ORD', '2026-06-02', 100, NULL, 0, 'BGN',
           'Ordinal B', 0, '777777771', 'Bidder Ordinal', 'BG', 'small', 0, 1, 1, 0, 0, 30);`,
      );

      readScript(fullDb, normalizePath);
      readScript(sliceDb, refreshSlicePath);

      expect(sqliteJson<{ id: string }>(fullDb, 'SELECT id FROM contracts ORDER BY id')).toEqual(
        sqliteJson<{ id: string }>(sliceDb, 'SELECT id FROM contracts ORDER BY id'),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('folds synthetic tender values monotonically across windows', () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'sigma-refresh-slice-'));
    const dbPath = resolve(dir, 'test.sqlite');
    try {
      initWorkDb(dbPath);
      seedSyntheticAuthority(dbPath);
      seedSyntheticWindow(dbPath, {
        unp: 'UNP-SYN',
        source: 'eop:contracts:2026-06-01',
        subject: 'Real subject',
        cpv: '50000000',
        estimated: 500,
        currency: 'EUR',
      });
      readScript(dbPath, refreshSlicePath);

      resetRawStaging(dbPath);
      seedSyntheticAuthority(dbPath);
      seedSyntheticWindow(dbPath, {
        unp: 'UNP-SYN',
        source: 'eop:contracts:2026-06-02',
        subject: null,
        cpv: '30000000',
        estimated: 300,
        currency: null,
      });
      readScript(dbPath, refreshSlicePath);

      expect(
        sqliteJson<{
          title: string;
          cpv_code: string;
          estimated_value: number;
          currency: string;
        }>(
          dbPath,
          "SELECT title, cpv_code, estimated_value, currency FROM tenders WHERE id = 't:UNP-SYN'",
        )[0],
      ).toEqual({
        title: 'Real subject',
        cpv_code: '30000000',
        estimated_value: 300,
        currency: 'EUR',
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves the raw EOP tenderId on real and synthetic tenders', () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'sigma-refresh-slice-'));
    const realDb = resolve(dir, 'real.sqlite');
    const synDb = resolve(dir, 'syn.sqlite');
    try {
      // Real tender — the EOP id is the header row's tender_id (raw_tenders.tender_id).
      initWorkDb(realDb);
      seedEopBaseDay(realDb);
      readScript(realDb, normalizePath);
      expect(
        sqliteJson<{ eop_tender_id: string | null }>(
          realDb,
          "SELECT eop_tender_id FROM tenders WHERE source_id = 'UNP-CE-1'",
        )[0],
      ).toEqual({ eop_tender_id: 'TENDER-CE-1' });

      // Synthetic tender — no header, so the EOP id is folded from the contract feed (tender_ext_id).
      initWorkDb(synDb);
      seedSyntheticAuthority(synDb);
      seedSyntheticWindow(synDb, {
        unp: 'UNP-SYN',
        source: 'eop:contracts:2026-06-01',
        subject: 'Synthetic',
        cpv: '50000000',
        estimated: 500,
        currency: 'EUR',
      });
      readScript(synDb, refreshSlicePath);
      expect(
        sqliteJson<{ procedure_type: string; eop_tender_id: string | null }>(
          synDb,
          "SELECT procedure_type, eop_tender_id FROM tenders WHERE id = 't:UNP-SYN'",
        )[0],
      ).toEqual({ procedure_type: 'неизвестна', eop_tender_id: 'TENDER-UNP-SYN' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not fold synthetic values over a real header with null procedure type', () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'sigma-refresh-slice-'));
    const dbPath = resolve(dir, 'test.sqlite');
    try {
      initWorkDb(dbPath);
      sqlite(
        dbPath,
        `INSERT INTO raw_tenders
          (source, dataset_year, fetched_at, unp, tender_id, procedure_type, procurement_subject,
           cpv_code, cpv_description, contract_kind, estimated_value, currency, legal_basis,
           award_criteria, authority_name, authority_eik, authority_type, main_activity, deadline,
           notice_type, lot_id, lot_name, num_lots, eu_funded, published_at)
        VALUES
          ('eop:tenders:2026-06-01', 2026, '2026-06-07T00:00:00Z', 'UNP-REAL', 'TENDER-REAL',
           NULL, 'Real header', '99000000', 'Header', 'works', 990, 'EUR', 'basis',
           'lowest', 'Authority Synthetic', '623456780', 'public', 'activity', '2026-06-10', 'notice',
           NULL, NULL, 1, 0, '2026-06-01');`,
      );
      seedSyntheticWindow(dbPath, {
        unp: 'UNP-REAL',
        source: 'eop:contracts:2026-06-01',
        subject: 'Contract subject',
        cpv: '11000000',
        estimated: 110,
        currency: 'BGN',
      });

      readScript(dbPath, refreshSlicePath);

      expect(
        sqliteJson<{ cpv_code: string; estimated_value: number; currency: string }>(
          dbPath,
          "SELECT cpv_code, estimated_value, currency FROM tenders WHERE id = 't:UNP-REAL'",
        )[0],
      ).toEqual({ cpv_code: '99000000', estimated_value: 990, currency: 'EUR' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('replays served parties so later-born entities match full normalize enrichment', () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'sigma-refresh-slice-'));
    const fullDb = resolve(dir, 'full.sqlite');
    const sliceDb = resolve(dir, 'slice.sqlite');
    try {
      initWorkDb(fullDb);
      initWorkDb(sliceDb);

      seedReplayParty(fullDb);
      seedReplayEntity(fullDb);
      readScript(fullDb, normalizePath);

      seedReplayParty(sliceDb);
      readScript(sliceDb, refreshSlicePath);
      const partiesAfterWindow1 = sqliteJson<{
        party_key: string;
        eik: string | null;
        source: string;
      }>(sliceDb, 'SELECT party_key, eik, source FROM parties ORDER BY party_key');
      expect(partiesAfterWindow1.length).toBe(2);

      resetRawStaging(sliceDb);
      seedReplayEntity(sliceDb);
      readScript(sliceDb, refreshSlicePath);

      const authoritySql =
        "SELECT id, nuts, settlement, address, contact_email, contact_phone FROM authorities WHERE id='auth:823456782'";
      const bidderSql =
        "SELECT id, nuts, settlement, address, contact_email, contact_phone FROM bidders WHERE id='eik:823456782'";
      const fullAuthorities = sqliteJson(fullDb, authoritySql);
      const sliceAuthorities = sqliteJson(sliceDb, authoritySql);
      const fullBidders = sqliteJson(fullDb, bidderSql);
      const sliceBidders = sqliteJson(sliceDb, bidderSql);
      expect(fullAuthorities).not.toHaveLength(0);
      expect(sliceAuthorities).toEqual(fullAuthorities);
      expect(fullBidders).not.toHaveLength(0);
      expect(sliceBidders).toEqual(fullBidders);

      const partiesAfterWindow2 = sqliteJson(sliceDb, 'SELECT * FROM parties ORDER BY party_key');
      const authorityAfterWindow2 = sqliteJson(sliceDb, authoritySql);
      const bidderAfterWindow2 = sqliteJson(sliceDb, bidderSql);

      // The same window again changes no enrichment field, so the enrichment writes no row at all.
      sqlite(
        sliceDb,
        `CREATE TABLE enrich_writes (tbl TEXT, id TEXT);
         CREATE TRIGGER enrich_authority AFTER UPDATE OF nuts, settlement, address, contact_email, contact_phone
           ON authorities BEGIN INSERT INTO enrich_writes VALUES ('authorities', new.id); END;
         CREATE TRIGGER enrich_bidder AFTER UPDATE OF nuts, settlement, address, contact_email, contact_phone
           ON bidders BEGIN INSERT INTO enrich_writes VALUES ('bidders', new.id); END;`,
      );
      readScript(sliceDb, refreshSlicePath);
      expect(sqliteJson(sliceDb, 'SELECT * FROM enrich_writes')).toEqual([]);
      expect(sqliteJson(sliceDb, 'SELECT * FROM parties ORDER BY party_key')).toEqual(
        partiesAfterWindow2,
      );
      expect(sqliteJson(sliceDb, authoritySql)).toEqual(authorityAfterWindow2);
      expect(sqliteJson(sliceDb, bidderSql)).toEqual(bidderAfterWindow2);
      expect(sqlite(sliceDb, 'PRAGMA foreign_key_check;').trim()).toBe('');

      dropRawStaging(sliceDb);
      expect(
        sqliteJson<{ n: number }>(
          sliceDb,
          "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name LIKE 'raw_%'",
        )[0]?.n,
      ).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps distinct EIKs that share an OCDS positional party slot, in both paths', () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'sigma-refresh-slice-'));
    const fullDb = resolve(dir, 'full.sqlite');
    const sliceDb = resolve(dir, 'slice.sqlite');
    try {
      const partyByEik =
        "SELECT eik, locality, street_address, contact_email FROM parties WHERE eik IN ('111111113','222222226') ORDER BY eik";
      const bidderByEik =
        "SELECT eik_normalized AS eik, settlement, address, contact_email FROM bidders WHERE eik_normalized IN ('111111113','222222226') ORDER BY eik_normalized";
      // Each company must be enriched from its OWN party row, not the latest slot occupant's.
      const expectedParties = [
        {
          eik: '111111113',
          locality: 'City A',
          street_address: 'Addr A 1',
          contact_email: 'a@example.test',
        },
        {
          eik: '222222226',
          locality: 'City B',
          street_address: 'Addr B 2',
          contact_email: 'b@example.test',
        },
      ];
      const expectedBidders = [
        {
          eik: '111111113',
          settlement: 'City A',
          address: 'Addr A 1',
          contact_email: 'a@example.test',
        },
        {
          eik: '222222226',
          settlement: 'City B',
          address: 'Addr B 2',
          contact_email: 'b@example.test',
        },
      ];

      for (const [db, script] of [
        [fullDb, normalizePath],
        [sliceDb, refreshSlicePath],
      ] as const) {
        initWorkDb(db);
        seedTwoCollidingBidders(db);
        seedCollidingPartySlot(db);
        readScript(db, script);
        // Both companies survive the projection (old positional key dropped the earlier one).
        expect(sqliteJson(db, partyByEik)).toEqual(expectedParties);
        // …and each bidder is enriched from its own data, never cross-contaminated.
        expect(sqliteJson(db, bidderByEik)).toEqual(expectedBidders);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// Same contract_number+unp+lot, two windows. The bidder regression changes the contractor while
// holding authority constant; the authority regression promotes the same synthetic tender to a real
// header with a different authority.
function seedReattrContract(
  dbPath: string,
  source: string,
  eik: string,
  name: string,
  authorityEik = '923456783',
  authorityName = 'Reattr authority',
): void {
  sqlite(
    dbPath,
    `INSERT INTO raw_contracts
      (source, dataset_year, dataset_variant, fetched_at, needs_enrichment, document_number,
       published_at, unp, tender_ext_id, procedure_type, procurement_subject, cpv_code,
       cpv_description, contract_kind, estimated_value, procurement_currency, legal_basis,
       award_criteria, authority_name, authority_eik, authority_type, main_activity, notice_type,
       lot_id, contract_number, contract_date, signing_value, currency, contract_subject,
       awarded_to_group, contractor_eik, contractor_name, contractor_country, winner_size,
       eu_funded, bids_received, bids_sme, bids_rejected, bids_non_eea, duration_days)
    VALUES
      (${sqlValue(source)}, 2026, 'eop', '2026-06-08T00:00:00Z', 0, 'DOC-REATTR',
       '2026-06-02', 'UNP-REATTR', 'TENDER-REATTR', 'open', 'Reattr tender', '45000000',
       'Construction', 'works', 1000, 'BGN', 'basis', 'lowest', ${sqlValue(authorityName)},
       ${sqlValue(authorityEik)}, 'public', 'activity', 'notice', '1', 'CONTRACT-REATTR',
       '2026-06-02', 100, 'BGN',
       'Reattr contract', 0, ${sqlValue(eik)}, ${sqlValue(name)}, 'BG', 'small', 0, 1, 1, 0, 0, 30);`,
  );
}

function seedReattrTender(
  dbPath: string,
  source: string,
  authorityEik: string,
  authorityName: string,
): void {
  sqlite(
    dbPath,
    `INSERT INTO raw_tenders
      (source, dataset_year, fetched_at, unp, tender_id, procedure_type, procurement_subject,
       cpv_code, cpv_description, contract_kind, estimated_value, currency, legal_basis,
       award_criteria, authority_name, authority_eik, authority_type, main_activity, deadline,
       notice_type, lot_id, lot_name, num_lots, eu_funded, published_at)
    VALUES
      (${sqlValue(source)}, 2026, '2026-06-11T00:00:00Z', 'UNP-REATTR', 'TENDER-REATTR',
       'open', 'Reattr tender', '45000000', 'Construction', 'works', 1000, 'BGN', 'basis',
       'lowest', ${sqlValue(authorityName)}, ${sqlValue(authorityEik)}, 'public', 'activity',
       '2026-06-10', 'notice', NULL, NULL, 1, 0, '2026-06-05');`,
  );
}

describe('refresh-slice integrity gate', () => {
  // The slice path rebuilds authority_totals/company_totals scoped to the touched entity set, then the
  // import calls assertIntegrity. The headline rollup reconciliation holds only if the touched set
  // includes the OLD entity on re-attribution — otherwise the old rollup row goes stale and the gate
  // would exit 1 on the daily refresh. refresh-slice captures the old bidder/authority BEFORE the
  // delete and the new one AFTER the insert; this regression test locks that in.
  it('stays green after a bidder re-attribution (old + new rollups both rebuilt)', async () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'sigma-slice-gate-'));
    const dbPath = resolve(dir, 'test.sqlite');
    const run = (sql: string) => sqliteJson<Record<string, unknown>>(dbPath, sql);
    const wonEur = (eik: string) =>
      sqliteJson<{ won_eur: number }>(
        dbPath,
        `SELECT won_eur FROM company_totals WHERE bidder_id = 'eik:${eik}'`,
      )[0]?.won_eur ?? 0;
    try {
      initWorkDb(dbPath);
      // window 1: contract attributed to bidder A
      seedReattrContract(dbPath, 'eop:contracts:2026-06-02', '111111113', 'Company A');
      readScript(dbPath, refreshSlicePath);
      expect(wonEur('111111113')).toBeGreaterThan(0);

      // window 2: same contract_number+unp re-imported with a different contractor → re-attribution
      resetRawStaging(dbPath);
      seedReattrContract(dbPath, 'eop:contracts:2026-06-05', '222222226', 'Company B');
      readScript(dbPath, refreshSlicePath);

      // A's scoped rollup was rebuilt to empty (the value moved), B now carries it…
      expect(wonEur('111111113')).toBe(0);
      expect(wonEur('222222226')).toBeGreaterThan(0);

      // …so the gate reconciles on the slice-built DB (rollup check runs; staging self-skips here).
      const results = await assertIntegrity(run, { label: 'test-slice', exit: false });
      expect(results.every((r) => r.ok)).toBe(true);
      expect(results.find((r) => r.name === 'rollup-reconciliation')?.skipped).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('stays green after a tender authority re-attribution (old + new rollups both rebuilt)', async () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'sigma-slice-authority-gate-'));
    const dbPath = resolve(dir, 'test.sqlite');
    const run = (sql: string) => sqliteJson<Record<string, unknown>>(dbPath, sql);
    const spentEur = (eik: string) =>
      sqliteJson<{ spent_eur: number }>(
        dbPath,
        `SELECT spent_eur FROM authority_totals WHERE authority_id = 'auth:${eik}'`,
      )[0]?.spent_eur ?? 0;
    try {
      initWorkDb(dbPath);
      // window 1: a contract-derived synthetic tender attributed to authority A
      seedReattrContract(
        dbPath,
        'eop:contracts:2026-06-02',
        '111111111',
        'Company A',
        '333333333',
        'Authority A',
      );
      readScript(dbPath, refreshSlicePath);
      expect(spentEur('333333333')).toBeGreaterThan(0);

      // window 2: the real tender header promotes the same UNP under authority B
      resetRawStaging(dbPath);
      seedReattrTender(dbPath, 'eop:tenders:2026-06-05', '444444444', 'Authority B');
      seedReattrContract(
        dbPath,
        'eop:contracts:2026-06-05',
        '111111111',
        'Company A',
        '444444444',
        'Authority B',
      );
      readScript(dbPath, refreshSlicePath);

      expect(spentEur('333333333')).toBe(0);
      expect(spentEur('444444444')).toBeGreaterThan(0);

      const results = await assertIntegrity(run, { label: 'test-slice-authority', exit: false });
      expect(results.every((r) => r.ok)).toBe(true);
      expect(results.find((r) => r.name === 'rollup-reconciliation')?.skipped).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('refresh-slice served OCID annex twins', () => {
  // Before the served-tenders bridge, a window that could not resolve an OCDS amendment's procedure served
  // it under its OCID — beside the annex it duplicates, where no (unp, contract_number) comparison sees it.
  // Older such rows are never staged again, so only a removal over the served table converges them. The
  // gate (`amendment-twin-dedup`) and the removal share one definition (AMENDMENT_OCID_TWINS_SQL).
  const EIK = '833456781';
  const tender = (unp: string, tenderId: string): string =>
    `INSERT INTO raw_tenders
       (source, dataset_year, fetched_at, unp, tender_id, procedure_type, procurement_subject,
        cpv_code, cpv_description, contract_kind, estimated_value, currency, authority_name,
        authority_eik, authority_type, published_at)
     VALUES
       ('eop:tenders:2026-06-01', 2026, '2026-06-09T00:00:00Z', '${unp}', '${tenderId}', 'open',
        'Test tender', '45000000', 'Construction', 'works', 500000, 'BGN',
        'Община Тест', '${EIK}', 'public', '2026-06-01');`;
  const contract = (unp: string, tenderId: string, number: string, signing: number): string =>
    `INSERT INTO raw_contracts
       (source, dataset_year, dataset_variant, fetched_at, needs_enrichment, document_number,
        published_at, unp, tender_ext_id, procedure_type, procurement_subject, cpv_code,
        cpv_description, contract_kind, estimated_value, procurement_currency, legal_basis,
        award_criteria, authority_name, authority_eik, authority_type, main_activity, notice_type,
        lot_id, contract_number, contract_date, signing_value, currency, contract_subject,
        awarded_to_group, contractor_eik, contractor_name, contractor_country, winner_size,
        eu_funded, bids_received, bids_sme, bids_rejected, bids_non_eea, duration_days)
     VALUES
       ('eop:contracts:2026-06-01', 2026, 'eop', '2026-06-09T00:00:00Z', 0, 'DOC-${number}',
        '2026-06-01', '${unp}', '${tenderId}', 'open', 'Test tender', '45000000',
        'Construction', 'works', 500000, 'BGN', 'basis', 'lowest', 'Община Тест', '${EIK}',
        'public', 'activity', 'notice', NULL, '${number}', '2026-06-02', ${signing}, 'BGN',
        'Test contract', 0, '887777778', 'ТЕСТ ГРУП ЕООД', 'BG', 'small', 0, 1, 1, 0, 0, 30);`;
  const eopAnnex = (o: {
    unp: string;
    number: string;
    doc: string;
    published: string;
    before: number;
    after: number;
  }): string =>
    `INSERT INTO raw_amendments
       (source, dataset_year, dataset_variant, fetched_at, seq_no, document_number,
        contract_number, contract_date, published_at, unp, authority_eik, authority_name,
        procurement_subject, contract_kind, value_before, value_after, value_delta, currency, description)
     VALUES
       ('eop:annexes:${o.published}', 2026, 'eop', '2026-09-09T00:00:00Z', '1', '${o.doc}',
        '${o.number}', '2026-06-02', '${o.published}', '${o.unp}', '${EIK}', 'Община Тест',
        'Test tender', 'works', ${o.before}, ${o.after}, ${o.after - o.before}, 'BGN', 'annex ${o.doc}');`;
  // The release value repeats the signing value, as an OCDS-only release almost always does; one that moves
  // it is a source correction and would become the contract's current value.
  const ocdsAnnex = (o: {
    ocid: string;
    tenderId: string;
    number: string;
    doc: string;
    release: number;
  }): string =>
    `INSERT INTO raw_amendments
       (source, dataset_year, dataset_variant, fetched_at, seq_no, document_number,
        contract_number, contract_date, published_at, unp, tender_ext_id, authority_eik,
        authority_name, procurement_subject, contract_kind, value_before, value_after, value_delta,
        currency, description)
     VALUES
       ('ocds:2026-09-01', 2026, 'ocds', '2026-09-02T00:00:00Z', '1', '${o.doc}',
        '${o.number}', '2026-06-02', '2026-09-01', '${o.ocid}', '${o.tenderId}', '${EIK}',
        'Община Тест', 'Test tender', 'works', ${o.release}, NULL, NULL, 'BGN', 'OCDS annex');`;
  // A served OCDS row keyed by its OCID, written the way an earlier window promoted it.
  const servedOcid = (ocid: string, number: string, doc: string): string =>
    `INSERT INTO amendments (id, natural_key, contract_number, unp, value_before, currency,
       published_at, document_number, source)
     VALUES ('am:${ocid}:${number}:${doc}', 'am:${ocid}:${number}:${doc}', '${number}', '${ocid}',
       1000, 'BGN', '2026-08-17', '${doc}', 'ocds:2026-08-17');`;

  // The served state the twins sit in, built through refresh-slice itself.
  //   UNP-A (tender.id TA): C-A1 has EOP annexes of the legitimate shapes — two on one date with different
  //     content, the same amount on two dates, and a later correction; C-A2 has only an OCDS annex, bridged
  //     to the УНП; C-A3 has none.
  //   UNP-B / UNP-B2 both carry tender.id TB (an ambiguous procedure); UNP-C (tender.id TC) has a contract
  //   also served under its own OCID (an OCDS-only procedure keyed by the OCID).
  function buildServed(dbPath: string): void {
    initWorkDb(dbPath);
    sqlite(
      dbPath,
      `${tender('UNP-A', 'TA')}
       ${contract('UNP-A', 'TA', 'C-A1', 100000)}
       ${contract('UNP-A', 'TA', 'C-A2', 50000)}
       ${contract('UNP-A', 'TA', 'C-A3', 20000)}
       ${eopAnnex({ unp: 'UNP-A', number: 'C-A1', doc: 'A1-1', published: '2026-07-01', before: 100000, after: 110000 })}
       ${eopAnnex({ unp: 'UNP-A', number: 'C-A1', doc: 'A1-2', published: '2026-07-01', before: 110000, after: 115000 })}
       ${eopAnnex({ unp: 'UNP-A', number: 'C-A1', doc: 'A1-3', published: '2026-07-20', before: 115000, after: 120000 })}
       ${eopAnnex({ unp: 'UNP-A', number: 'C-A1', doc: 'A1-4', published: '2026-08-03', before: 115000, after: 120000 })}
       ${eopAnnex({ unp: 'UNP-A', number: 'C-A1', doc: 'A1-5', published: '2026-08-20', before: 120000, after: 118000 })}
       ${ocdsAnnex({ ocid: 'ocds-e82gsb-TA', tenderId: 'TA', number: 'C-A2', doc: 'REL-A2', release: 50000 })}
       ${tender('UNP-B', 'TB')}
       ${contract('UNP-B', 'TB', 'C-B1', 30000)}
       ${eopAnnex({ unp: 'UNP-B', number: 'C-B1', doc: 'B1-1', published: '2026-07-01', before: 30000, after: 33000 })}
       ${tender('UNP-B2', 'TB2')}
       ${contract('UNP-B2', 'TB2', 'C-B2', 40000)}
       ${tender('UNP-C', 'TC')}
       ${contract('UNP-C', 'TC', 'C-C1', 60000)}
       ${eopAnnex({ unp: 'UNP-C', number: 'C-C1', doc: 'C1-1', published: '2026-07-01', before: 60000, after: 66000 })}`,
    );
    readScript(dbPath, refreshSlicePath);
    // The second procedure claims tender.id TB too, and a contract hangs on the OCDS-only procedure of TC.
    sqlite(
      dbPath,
      `UPDATE tenders SET eop_tender_id = 'TB' WHERE source_id = 'UNP-B2';
       CREATE TEMP TABLE ocid_tender AS SELECT * FROM tenders WHERE source_id = 'UNP-C';
       UPDATE ocid_tender SET id = 't:ocds-e82gsb-TC', source_id = 'ocds-e82gsb-TC', eop_tender_id = NULL;
       INSERT INTO tenders SELECT * FROM ocid_tender;
       CREATE TEMP TABLE ocid_contract AS SELECT * FROM contracts WHERE contract_number = 'C-C1';
       UPDATE ocid_contract SET id = 'c:o:test-c', tender_id = 't:ocds-e82gsb-TC', annex_count = 0,
         current_value = NULL, amount_eur = NULL, document_number = 'DOC-OCID-C1';
       INSERT INTO contracts SELECT * FROM ocid_contract;`,
    );
    // One ordinary run over an empty window so every rollup reflects the fixture.
    resetRawStaging(dbPath);
    readScript(dbPath, refreshSlicePath);
    resetRawStaging(dbPath);
  }

  const TWINS = [
    // beside the EOP annexes of C-A1: a twin by the prefer-EOP rule
    ['ocds-e82gsb-TA', 'C-A1', 'ocds-e82gsb-TA-1/2026-08-17-contractamendment'],
    ['ocds-e82gsb-TA', 'C-A1', 'ocds-e82gsb-TA-2/2026-08-19-contractamendment'],
    // the same OCDS publication C-A2 already serves under the УНП: its stale alias
    ['ocds-e82gsb-TA', 'C-A2', 'REL-A2'],
  ] as const;
  const KEPT = [
    // another OCDS publication of C-A2, which has no EOP annex: no twin of anything served
    ['ocds-e82gsb-TA', 'C-A2', 'REL-A2-OTHER'],
    // a contract number with no annex served under the УНП
    ['ocds-e82gsb-TA', 'C-A3', 'REL-A3'],
    // two served procedures claim the tender.id: no single УНП, so no twin can be proved
    ['ocds-e82gsb-TB', 'C-B1', 'REL-B1'],
    // the OCID carries a contract of its own: there it is the key the annex hangs on
    ['ocds-e82gsb-TC', 'C-C1', 'REL-C1'],
    // no served procedure carries the tender.id at all
    ['ocds-e82gsb-TNONE', 'C-N1', 'REL-N1'],
  ] as const;

  const amendmentRows = (dbPath: string) =>
    sqliteJson<{ unp: string; contract_number: string; document_number: string; source: string }>(
      dbPath,
      `SELECT unp, contract_number, document_number, substr(source, 1, 4) AS source
       FROM amendments ORDER BY unp, contract_number, document_number`,
    );
  const contractValues = (dbPath: string) =>
    sqliteJson<Record<string, unknown>>(
      dbPath,
      `SELECT id, annex_count, current_value, amount_eur, value_flag FROM contracts ORDER BY id`,
    );
  const sums = (dbPath: string) =>
    sqliteJson<Record<string, unknown>>(
      dbPath,
      `SELECT (SELECT contracts || '/' || value_eur FROM home_totals) AS home,
              (SELECT group_concat(authority_id || '=' || spent_eur || '/' || contracts) FROM authority_totals) AS auth,
              (SELECT group_concat(bidder_id || '=' || won_eur || '/' || contracts) FROM company_totals) AS comp`,
    )[0];
  const gate = (dbPath: string) =>
    runIntegrityChecks((sql: string) => sqliteJson<Record<string, unknown>>(dbPath, sql));
  const twinGate = async (dbPath: string) =>
    (await gate(dbPath)).find((r) => r.name === 'amendment-twin-dedup')!;

  it('the gate sees OCID twins, the refresh removes exactly them, and nothing derived moves', async () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'sigma-refresh-ocid-twins-'));
    const dbPath = resolve(dir, 'test.sqlite');
    try {
      buildServed(dbPath);
      const valuesBefore = contractValues(dbPath);
      const sumsBefore = sums(dbPath);
      // What refresh-slice derived from the annexes: C-A1 counts its five EOP annexes and stands at the
      // latest after-value; C-A2 counts its one bridged OCDS annex, which carries no after-value.
      const byNumber = (n: string) =>
        sqliteJson<{ annex_count: number; current_value: number | null; amount_eur: number }>(
          dbPath,
          `SELECT annex_count, current_value, amount_eur FROM contracts WHERE id GLOB 'c:e:*' AND contract_number = '${n}'`,
        )[0];
      expect(byNumber('C-A1')).toMatchObject({ annex_count: 5, current_value: 118000 });
      expect(byNumber('C-A1')!.amount_eur).toBeCloseTo(118000 / 1.95583, 2);
      expect(byNumber('C-A2')).toMatchObject({ annex_count: 1, current_value: null });

      sqlite(dbPath, [...TWINS, ...KEPT].map(([o, n, d]) => servedOcid(o, n, d)).join('\n'));
      const served = amendmentRows(dbPath);

      // Before: the gate fails on the three twins and only on them.
      const before = await twinGate(dbPath);
      expect(before.ok).toBe(false);
      expect(before.detail).toMatch(/^3 OCDS amendment\(s\) are served under their OCID/);
      expect((await gate(dbPath)).filter((r) => !r.ok).map((r) => r.name)).toEqual([
        'amendment-twin-dedup',
      ]);

      // An ordinary refresh with nothing new in its window converges them.
      readScript(dbPath, refreshSlicePath);
      const removed = TWINS.map(([unp, contract_number, document_number]) => ({
        unp,
        contract_number,
        document_number,
      }));
      const after = amendmentRows(dbPath);
      expect(after).toEqual(
        served.filter(
          (r) =>
            !removed.some(
              (t) =>
                t.unp === r.unp &&
                t.contract_number === r.contract_number &&
                t.document_number === r.document_number,
            ),
        ),
      );
      // Every legitimate row survives: all EOP annexes (same date with different content, the same amount
      // on two dates, the later correction), the bridged OCDS annex, and each kept OCID row.
      expect(after.filter((r) => r.source === 'eop:')).toHaveLength(7);
      for (const [unp, contract_number, document_number] of KEPT)
        expect(after).toContainEqual({ unp, contract_number, document_number, source: 'ocds' });
      expect(after).toContainEqual({
        unp: 'UNP-A',
        contract_number: 'C-A2',
        document_number: 'REL-A2',
        source: 'ocds',
      });

      // The removed rows were no contract's annex input, so every derived value and sum holds.
      expect(contractValues(dbPath)).toEqual(valuesBefore);
      expect(sums(dbPath)).toEqual(sumsBefore);
      // Before the removal the twin check is the only one that fails; after it the whole gate passes.
      const gateAfter = await gate(dbPath);
      expect(gateAfter.filter((r) => !r.ok)).toEqual([]);
      expect(gateAfter.find((r) => r.name === 'amendment-twin-dedup')?.detail).toMatch(
        /prefer-EOP dedup intact/,
      );

      // A second run changes nothing.
      resetRawStaging(dbPath);
      readScript(dbPath, refreshSlicePath);
      expect(amendmentRows(dbPath)).toEqual(after);
      expect(contractValues(dbPath)).toEqual(valuesBefore);

      // The value rule applied again to the same annexes gives the same values: replay C-A1's annexes.
      resetRawStaging(dbPath);
      sqlite(
        dbPath,
        `${tender('UNP-A', 'TA')}
         ${contract('UNP-A', 'TA', 'C-A1', 100000)}
         ${eopAnnex({ unp: 'UNP-A', number: 'C-A1', doc: 'A1-1', published: '2026-07-01', before: 100000, after: 110000 })}
         ${eopAnnex({ unp: 'UNP-A', number: 'C-A1', doc: 'A1-2', published: '2026-07-01', before: 110000, after: 115000 })}
         ${eopAnnex({ unp: 'UNP-A', number: 'C-A1', doc: 'A1-3', published: '2026-07-20', before: 115000, after: 120000 })}
         ${eopAnnex({ unp: 'UNP-A', number: 'C-A1', doc: 'A1-4', published: '2026-08-03', before: 115000, after: 120000 })}
         ${eopAnnex({ unp: 'UNP-A', number: 'C-A1', doc: 'A1-5', published: '2026-08-20', before: 120000, after: 118000 })}`,
      );
      readScript(dbPath, refreshSlicePath);
      expect(contractValues(dbPath)).toEqual(valuesBefore);
      expect(sqlite(dbPath, 'PRAGMA foreign_key_check;').trim()).toBe('');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
