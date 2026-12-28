-- The curated list of public enterprises (ADR-0047), which the site joins for a company's ownership and a
-- person's public stakes (packages/db/src/queries/public-stakes.ts). Until now only the import and the ETL
-- created it, so a database neither had reached answered those pages with „no such table“.
--
-- The definition is the one they write (scripts/seed-state-owned.sql, scripts/precompute.sql,
-- apps/etl/src/public-ownership.ts); IF NOT EXISTS leaves their table and its rows alone. The import fills it.
-- One table per file: scripts/release-schema.mjs marks a file whose objects are all on the target and refuses
-- one that is only partly there, and a database may hold this table without public_owned_eik (0036).
CREATE TABLE IF NOT EXISTS state_owned_eik (
  eik TEXT PRIMARY KEY,
  ownership_kind TEXT NOT NULL CHECK (ownership_kind IN ('state', 'municipal', 'mixed')),
  canonical_name TEXT NOT NULL
);
