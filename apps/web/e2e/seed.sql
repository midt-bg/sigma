-- Records only the browser checks need, on top of scripts/seed.sql (e2e/prepare.mjs loads both). Invented, like
-- every record there, and tied to its invented authorities and companies. Never loaded into the local dev
-- database: `pnpm run setup` does not know this file.
--
-- 17 contracts of 2024 beside the three of 2022 in scripts/seed.sql: 20 in all, so /contracts has a second
-- page (15 a page, app/lib/filters.ts) and the year filter has something to leave out.

WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 17)
INSERT INTO tenders
  (id, source_id, title, authority_id, cpv_code, estimated_value, currency, procedure_type, contract_kind,
   status, published_at)
SELECT
  't:' || printf('99999-2024-%04d', n),
  printf('99999-2024-%04d', n),
  CASE n
    -- The record the search and detail checks look for: no other record has this word.
    WHEN 1 THEN 'Доставка на микроскопи за училищна лаборатория'
    ELSE CASE n % 3
      WHEN 0 THEN 'Доставка на учебни помагала, партида '
      WHEN 1 THEN 'Поддръжка на зелени площи и съоръжения за игра на открито, участък '
      ELSE 'Ремонт на покриви, обект '
    END || n
  END,
  CASE n % 2 WHEN 0 THEN 'auth:999000166' ELSE 'auth:999000155' END,
  CASE n % 3 WHEN 0 THEN '39162000' WHEN 1 THEN '77310000' ELSE '45261000' END,
  120000 + n * 10000,
  'BGN',
  CASE n % 3
    WHEN 0 THEN 'открита процедура' WHEN 1 THEN 'публично състезание' ELSE 'директно възлагане'
  END,
  CASE n % 3 WHEN 0 THEN 'Доставки' WHEN 1 THEN 'Услуги' ELSE 'Строителство' END,
  'awarded',
  date('2024-01-08', '+' || (n * 14) || ' days')
FROM seq;

-- A group that names two of the companies, for the list of joint contracts on their pages. Precompute reads its
-- members from the name.
INSERT INTO bidders (id, name, bulstat, eik_normalized, eik_valid, kind) VALUES
  ('name:e2e-group', 'АЛФА СТРОЙ ООД; ГАМА ИНВЕСТ АД', NULL, NULL, 0, 'consortium');

-- Contract 14 belongs to that group. Contract 17 has the newest date, so contract 1 is not on the first page of the list. Contract 5 has a value
-- the site shows as being checked instead of a sum.
WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 17)
INSERT INTO contracts
  (id, tender_id, bidder_id, amount, currency, signed_at, contract_number, signing_value, eu_funded,
   bids_received, bids_rejected, contract_kind, value_flag, amount_eur, signing_value_eur)
SELECT
  printf('c:e2e-%02d', n),
  't:' || printf('99999-2024-%04d', n),
  CASE n WHEN 14 THEN 'name:e2e-group' ELSE
    CASE n % 3 WHEN 0 THEN 'eik:999000113' WHEN 1 THEN 'eik:999000120' ELSE 'eik:999000138' END
  END,
  100000 + n * 10000,
  'BGN',
  date('2024-02-05', '+' || (n * 14) || ' days'),
  printf('Д-2024-%03d', n),
  100000 + n * 10000,
  n % 2,
  1 + n % 4,
  0,
  CASE n % 3 WHEN 0 THEN 'Доставки' WHEN 1 THEN 'Услуги' ELSE 'Строителство' END,
  CASE n WHEN 5 THEN 'value_suspect' ELSE 'ok' END,
  CASE n WHEN 5 THEN NULL ELSE round((100000 + n * 10000) / 1.95583, 2) END,
  CASE n WHEN 5 THEN NULL ELSE round((100000 + n * 10000) / 1.95583, 2) END
FROM seq;

-- One annex, so the detail page shows its table of amendments.
INSERT INTO amendments
  (id, natural_key, contract_number, unp, value_before, value_after, value_delta, currency, published_at,
   document_number, description, source)
VALUES
  ('e2e-annex-01', 'e2e-annex-01', 'Д-2024-001', '99999-2024-0001', 110000, 121000, 11000, 'BGN', '2024-06-03',
   'А-1', 'Удължаване на срока за доставка и увеличение на количеството с два микроскопа.', 'admin');
UPDATE contracts
SET annex_count = 1, current_value = 121000, amount = 121000,
    amount_eur = round(121000 / 1.95583, 2), current_value_eur = round(121000 / 1.95583, 2)
WHERE id = 'c:e2e-01';
