-- Companies in public hands by the Trade Register (ADR-0047), beyond the curated list in 0035. Read with it by
-- packages/db/src/queries/public-stakes.ts and, like it, until now created only by the import and the ETL
-- (scripts/precompute.sql, apps/etl/src/public-ownership.ts). Same definition; the registry workflow fills it.
CREATE TABLE IF NOT EXISTS public_owned_eik (
  eik TEXT PRIMARY KEY,
  ownership_kind TEXT NOT NULL CHECK (ownership_kind IN ('state', 'municipal'))
);
