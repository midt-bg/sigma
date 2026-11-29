CREATE TABLE IF NOT EXISTS registry_requested_names (
  name_key TEXT NOT NULL,
  declaration_id TEXT NOT NULL,
  declared_name TEXT NOT NULL,
  PRIMARY KEY (name_key, declaration_id)
);
CREATE INDEX IF NOT EXISTS idx_registry_requested_names_decl ON registry_requested_names (declaration_id);

CREATE TABLE IF NOT EXISTS registry_company_searches (
  name_key TEXT PRIMARY KEY,
  searched_at TEXT NOT NULL,
  total INTEGER NOT NULL,
  pages_read INTEGER NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('found', 'empty', 'incomplete'))
);

CREATE TABLE IF NOT EXISTS registry_company_hits (
  name_key TEXT NOT NULL,
  eik TEXT NOT NULL,
  PRIMARY KEY (name_key, eik)
);
CREATE INDEX IF NOT EXISTS idx_registry_company_hits_eik ON registry_company_hits (eik);
