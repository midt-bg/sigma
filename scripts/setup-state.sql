-- What a local database already holds, asked by scripts/setup.mjs before it adds the sample data. A file and not
-- a --command: on Windows wrangler is a .cmd shim, where quotes and brackets in an argument are not safe.
SELECT
  -- Samples from a scripts/seed.sql that had no key prefixes: their addresses answer 404, and next to the
  -- samples of today every one of them would be counted twice.
  EXISTS (SELECT 1 FROM authorities WHERE id IN ('auth-sofia', 'auth-mrrb', 'auth-plovdiv'))
    OR EXISTS (SELECT 1 FROM contracts WHERE id IN ('c-conflict-01', 'c-conflict-02', 'c-conflict-03'))
    AS old_samples,
  -- Records of an import: invented ones do not belong in its sums. The import writes table by table
  -- (scripts/import.mjs, scripts/ship-domain.mjs, scripts/ship-related-persons.mjs), so one that stopped
  -- halfway can leave any of these without a single contract. Every table scripts/seed.sql fills is asked for
  -- rows other than its own: those are what an earlier setup left, also one that stopped halfway.
  EXISTS (
    SELECT 1 FROM authorities
    WHERE id NOT IN ('auth:000696327', 'auth:999000166', 'auth:999000155')
      -- The one sample under a real ЕИК, so an import can bring the same key with the published name.
      OR (id = 'auth:000696327' AND name <> 'Община София')
  )
    OR EXISTS (
      SELECT 1 FROM tenders
      WHERE id NOT IN ('demo-tender', 't-build-01', 't-conflict-01', 't-conflict-02', 't-conflict-03')
    )
    OR EXISTS (
      SELECT 1 FROM bidders
      WHERE id NOT IN (
        'bidder-a', 'bidder-b', 'bidder-c', 'eik:999000113', 'eik:999000120', 'eik:999000138'
      )
    )
    OR EXISTS (
      SELECT 1 FROM contracts WHERE id NOT IN ('c:c-conflict-01', 'c:c-conflict-02', 'c:c-conflict-03')
    )
    OR EXISTS (
      SELECT 1 FROM persons
      WHERE id NOT IN (
        'person:ИВАН ПЕТРОВ ТЕСТОВ|ОБЩИНА ПРИМЕР', 'person:МАРИЯ ГЕОРГИЕВА ОБРАЗЦОВА|ОБЩИНА СОФИЯ'
      )
    )
    OR EXISTS (
      SELECT 1 FROM declarations
      WHERE id NOT IN ('decl:2023:demo-ivan.xml', 'decl:2023:demo-maria.xml')
    )
    OR EXISTS (
      SELECT 1 FROM declared_interests
      WHERE declaration_id NOT IN ('decl:2023:demo-ivan.xml', 'decl:2023:demo-maria.xml')
    )
    OR EXISTS (SELECT 1 FROM interest_links WHERE matcher_version <> 'seed-demo')
    OR EXISTS (
      SELECT 1 FROM interest_link_authorities
      WHERE link_key NOT IN (SELECT link_key FROM interest_links)
    )
    OR EXISTS (
      SELECT 1 FROM interest_link_evidence
      WHERE link_key NOT IN (SELECT link_key FROM interest_links)
    )
    -- Setup and the migrations leave these empty. An import fills the reference tables before its first
    -- record, and they stay when it stops there.
    OR EXISTS (SELECT 1 FROM parties)
    OR EXISTS (SELECT 1 FROM amendments)
    OR EXISTS (SELECT 1 FROM fx_rates)
    OR EXISTS (SELECT 1 FROM nuts_regions)
    OR EXISTS (SELECT 1 FROM state_owned_eik)
    -- Staging exists only while an import runs, or after one that was killed before it could clean up.
    OR EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name GLOB 'raw_*')
    AS other_records;
