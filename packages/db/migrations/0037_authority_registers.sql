-- What an authority is, by the official registers (ADR-0053). The rows come from
-- scripts/seed-authority-registers.sql; a derive stops while they are missing or are not the ones it expects
-- (raw_authority_register_check, scripts/work-staging-schema.sql).
CREATE TABLE authority_registers (
  register      TEXT PRIMARY KEY,
  title         TEXT NOT NULL,
  url           TEXT NOT NULL,
  as_of         TEXT NOT NULL,
  expected_rows INTEGER NOT NULL
);
CREATE TABLE authority_register_eik (
  register   TEXT NOT NULL REFERENCES authority_registers(register),
  eik        TEXT NOT NULL,
  type_group TEXT NOT NULL,
  name       TEXT NOT NULL,
  source     TEXT,             -- where the row comes from, when that is not the register itself
  PRIMARY KEY (register, eik)
) WITHOUT ROWID;
-- The versions the stored categories were worked out from, written in the same batch as the categories. A run
-- whose window is empty compares them with the ones the code expects, instead of reading every authority.
CREATE TABLE authority_category_basis (
  id       INTEGER PRIMARY KEY CHECK (id = 1),
  versions TEXT NOT NULL
);

-- Whether any notice named the authority a public enterprise or a utility. The daily refresh sees only its
-- own window of notices, so without this it could not repeat the category of an authority outside it. The
-- stored category is the proof there is: it was given only for a notice of that authority alone. `type` is
-- not, because a member of a joint procurement took it from the row of the whole group.
ALTER TABLE authorities ADD COLUMN source_public_enterprise INTEGER NOT NULL DEFAULT 0;
UPDATE authorities SET source_public_enterprise = 1
WHERE type_group = 'държавна компания';
