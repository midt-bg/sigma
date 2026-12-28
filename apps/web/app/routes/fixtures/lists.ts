/// <reference types="node" />
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const root = resolve(import.meta.dirname, '../../../../..');
const read = (path: string) => readFileSync(resolve(root, path), 'utf8');

// Seven authorities, one of each kind; four companies, a consortium and the parties to a framework agreement,
// whose contract has no summed value and so is in no leaderboard.
const FIXTURE = `
INSERT INTO authorities (id, name, bulstat, type_group) VALUES
  ('auth:100000001', 'Община Тест', '100000001', 'община'),
  ('auth:100000002', 'Агенция Тест', '100000002', 'агенция'),
  ('auth:100000003', 'Болница Тест', '100000003', 'болница'),
  ('auth:100000004', 'Министерство Тест', '100000004', 'министерство'),
  ('auth:100000005', 'Училище Тест', '100000005', 'образование'),
  ('auth:100000006', 'Предприятие Тест', '100000006', 'държавна компания'),
  ('auth:100000007', 'Служба Тест', '100000007', 'друго');
INSERT INTO bidders (id, name, bulstat, eik_normalized, eik_valid, kind) VALUES
  ('eik:200000001', 'АЛФА ТЕСТ ЕООД', '200000001', '200000001', 1, 'company'),
  ('eik:200000002', 'БЕТА ТЕСТ ООД', '200000002', '200000002', 1, 'company'),
  ('eik:200000003', 'ВЕГА ТЕСТ АД', '200000003', '200000003', 1, 'company'),
  ('eik:200000004', 'ГАМА ТЕСТ ЕООД', '200000004', '200000004', 1, 'company'),
  ('eik:200000005', 'ДЗЗД ДЕЛТА ТЕСТ', '200000005', '200000005', 1, 'consortium'),
  ('eik:200000006', 'СТРАНИ ТЕСТ', NULL, NULL, 0, 'framework_parties');
INSERT INTO tenders (id, source_id, title, authority_id, cpv_code, procedure_type, status) VALUES
  ('t:1', 'UNP-1', 'Поръчка 1', 'auth:100000001', '45000000', 'Открита процедура', 'awarded'),
  ('t:2', 'UNP-2', 'Поръчка 2', 'auth:100000002', '45233120', 'Открита процедура', 'awarded'),
  ('t:3', 'UNP-3', 'Поръчка 3', 'auth:100000003', '72000000', 'Публично състезание', 'awarded'),
  ('t:4', 'UNP-4', 'Поръчка 4', 'auth:100000004', '45000000', 'Открита процедура', 'awarded'),
  ('t:5', 'UNP-5', 'Поръчка 5', 'auth:100000005', '72000000', 'Открита процедура', 'awarded'),
  ('t:6', 'UNP-6', 'Поръчка 6', 'auth:100000006', '72000000', 'Открита процедура', 'awarded'),
  ('t:7', 'UNP-7', 'Поръчка 7', 'auth:100000007', NULL, 'Открита процедура', 'awarded');
INSERT INTO contracts
  (id, tender_id, bidder_id, amount, currency, signed_at, bids_received, eu_funded, value_flag, amount_eur)
VALUES
  ('c:01', 't:1', 'eik:200000001', 50000, 'EUR', '2024-01-01', 1, 1, 'ok', 50000),
  ('c:02', 't:1', 'eik:200000001', 500000, 'EUR', '2024-12-31', 2, 0, 'ok', 500000),
  ('c:03', 't:2', 'eik:200000002', 60000, 'EUR', '2023-12-31', 1, 0, 'ok', 60000),
  ('c:04', 't:3', 'eik:200000003', 70000, 'EUR', '2023-05-01', 3, NULL, 'ok', 70000),
  ('c:05', 't:4', 'eik:200000004', 80000, 'EUR', '2024-06-15', 1, 0, 'ok', 80000),
  ('c:06', 't:5', 'eik:200000005', 90000, 'EUR', '2024-03-01', 2, 0, 'ok', 90000),
  ('c:07', 't:6', 'eik:200000003', 2000000, 'EUR', '2023-03-01', 2, 1, 'ok', 2000000),
  ('c:08', 't:7', 'eik:200000001', 55000, 'EUR', NULL, 2, 0, 'ok', 55000),
  ('c:09', 't:1', 'eik:200000006', 40000, 'EUR', '2024-02-02', 4, 0, 'ok', NULL);
`;

/** The tables of every migration, still empty. */
export function emptyDatabase(): DatabaseSync {
  const db = new DatabaseSync(':memory:', { enableForeignKeyConstraints: false });
  const migrations = 'packages/db/migrations';
  for (const file of readdirSync(resolve(root, migrations)).sort())
    if (file.endsWith('.sql')) db.exec(read(`${migrations}/${file}`));
  return db;
}

/** The invented records and any `changes` to them, with the rollups a refresh builds unless it has not run yet. */
export function listDatabase({ refreshed = true, changes = '' } = {}): DatabaseSync {
  const db = emptyDatabase();
  db.exec(FIXTURE);
  if (changes) db.exec(changes);
  if (refreshed) db.exec(read('scripts/precompute.sql'));
  return db;
}
