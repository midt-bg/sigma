-- Indicative Annual Procurement Plans (чл. 230а ЗОП) and Active Published Tenders
-- sourced from the official public ЦАИС ЕОП JSON API (service.eop.bg).
-- Purely additive schema: does not modify existing procurement tables or data-version.json.

CREATE TABLE IF NOT EXISTS procurement_plans (
  item_id                        INTEGER PRIMARY KEY,
  plan_id                        INTEGER NOT NULL,
  year                           INTEGER NOT NULL,
  plan_version                   INTEGER NOT NULL,
  order_number                   INTEGER,
  buyer_eik                      TEXT,
  authority_id                   TEXT,
  buyer_name                     TEXT NOT NULL,
  buyer_batch_number             INTEGER,
  name                           TEXT NOT NULL,
  contract_type                  INTEGER,
  cpv_code                       TEXT,
  cpv_division                   TEXT,
  procedure_type                 INTEGER,
  estimated_value_eur            REAL,
  funding_source                 INTEGER,
  secured_funding                INTEGER,
  estimated_procurement_date     TEXT,
  estimated_contract_date        TEXT,
  estimated_execution_start_date TEXT,
  duration_value                 INTEGER,
  duration_unit                  INTEGER,
  confirmation_date              TEXT,
  published_date                 TEXT,
  additional_info                TEXT,
  related_tender_numbers         TEXT,
  synced_at                      TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_plans_year_value
  ON procurement_plans (year, estimated_value_eur DESC);
CREATE INDEX IF NOT EXISTS idx_plans_year_date
  ON procurement_plans (year, estimated_procurement_date);
CREATE INDEX IF NOT EXISTS idx_plans_year_buyer
  ON procurement_plans (year, buyer_eik);
CREATE INDEX IF NOT EXISTS idx_plans_year_cpv
  ON procurement_plans (year, cpv_division);
CREATE INDEX IF NOT EXISTS idx_plans_year_proc
  ON procurement_plans (year, procedure_type);
CREATE INDEX IF NOT EXISTS idx_plans_year_contract_type
  ON procurement_plans (year, contract_type);
CREATE INDEX IF NOT EXISTS idx_plans_year_secured
  ON procurement_plans (year, secured_funding);
CREATE INDEX IF NOT EXISTS idx_plans_year_funding
  ON procurement_plans (year, funding_source);

CREATE VIRTUAL TABLE IF NOT EXISTS procurement_plans_fts USING fts5(
  name,
  buyer_name,
  buyer_eik,
  cpv_code,
  content = 'procurement_plans',
  content_rowid = 'item_id',
  tokenize = "unicode61 remove_diacritics 2"
);

CREATE TABLE IF NOT EXISTS procurement_plan_stats (
  year            INTEGER NOT NULL,
  dimension       TEXT NOT NULL,
  bucket          TEXT NOT NULL,
  plan_count      INTEGER NOT NULL,
  total_value_eur REAL NOT NULL,
  authority_count INTEGER NOT NULL,
  secured_count   INTEGER NOT NULL,
  eu_count        INTEGER NOT NULL,
  PRIMARY KEY (year, dimension, bucket)
);

CREATE TABLE IF NOT EXISTS active_tenders (
  tender_id           INTEGER PRIMARY KEY,
  published_tender_id INTEGER,
  special_number      TEXT,
  buyer_eik           TEXT,
  authority_id        TEXT,
  buyer_name          TEXT NOT NULL,
  name                TEXT NOT NULL,
  description         TEXT,
  status_code         INTEGER NOT NULL,
  contract_type       INTEGER,
  procedure_type      INTEGER,
  cpv_code            TEXT,
  cpv_division        TEXT,
  estimated_value_eur REAL,
  original_amount     REAL,
  original_currency   TEXT,
  publication_date    TEXT,
  offers_deadline     TEXT,
  lot_count           INTEGER NOT NULL DEFAULT 0,
  is_eu_funded        INTEGER NOT NULL DEFAULT 0,
  is_complained       INTEGER NOT NULL DEFAULT 0,
  is_strategic        INTEGER NOT NULL DEFAULT 0,
  is_eco              INTEGER NOT NULL DEFAULT 0,
  is_social           INTEGER NOT NULL DEFAULT 0,
  criterion           INTEGER,
  synced_at           TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_active_status_deadline
  ON active_tenders (status_code, offers_deadline);
CREATE INDEX IF NOT EXISTS idx_active_status_pub
  ON active_tenders (status_code, publication_date DESC);
CREATE INDEX IF NOT EXISTS idx_active_status_value
  ON active_tenders (status_code, estimated_value_eur DESC);
CREATE INDEX IF NOT EXISTS idx_active_buyer_status
  ON active_tenders (buyer_eik, status_code);
CREATE INDEX IF NOT EXISTS idx_active_cpv_status
  ON active_tenders (cpv_division, status_code);
CREATE INDEX IF NOT EXISTS idx_active_special_number
  ON active_tenders (special_number);

CREATE VIRTUAL TABLE IF NOT EXISTS active_tenders_fts USING fts5(
  name,
  description,
  buyer_name,
  buyer_eik,
  special_number,
  cpv_code,
  content = 'active_tenders',
  content_rowid = 'tender_id',
  tokenize = "unicode61 remove_diacritics 2"
);

CREATE TABLE IF NOT EXISTS active_tender_stats (
  status_code      INTEGER NOT NULL PRIMARY KEY,
  tender_count     INTEGER NOT NULL,
  total_value_eur  REAL NOT NULL,
  authority_count  INTEGER NOT NULL,
  eu_count         INTEGER NOT NULL,
  complained_count INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS eop_catalog_sync (
  kind            TEXT PRIMARY KEY,
  synced_at       TEXT NOT NULL,
  row_count       INTEGER NOT NULL,
  source_total    INTEGER NOT NULL,
  year            INTEGER,
  manifest_sha256 TEXT
);
