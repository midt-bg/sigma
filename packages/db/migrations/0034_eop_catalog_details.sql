-- Enriched official ЦАИС ЕОП detail columns for procurement_plans and active_tenders,
-- plus sibling-plan index for /plans/item/:itemId.
-- Purely additive schema: does not rebuild tables or modify data-version.json.

ALTER TABLE procurement_plans ADD COLUMN organization_id INTEGER;
ALTER TABLE procurement_plans ADD COLUMN administrative_info TEXT;

CREATE INDEX IF NOT EXISTS idx_procurement_plans_plan_id
  ON procurement_plans (plan_id, year, estimated_value_eur DESC);

ALTER TABLE active_tenders ADD COLUMN organization_id INTEGER;
ALTER TABLE active_tenders ADD COLUMN offer_count INTEGER;
ALTER TABLE active_tenders ADD COLUMN is_framework INTEGER NOT NULL DEFAULT 0;
ALTER TABLE active_tenders ADD COLUMN is_joint INTEGER NOT NULL DEFAULT 0;
ALTER TABLE active_tenders ADD COLUMN is_innovative INTEGER NOT NULL DEFAULT 0;
ALTER TABLE active_tenders ADD COLUMN has_preliminary_control INTEGER NOT NULL DEFAULT 0;
ALTER TABLE active_tenders ADD COLUMN eu_program_codes TEXT;
ALTER TABLE active_tenders ADD COLUMN eu_program_text TEXT;
ALTER TABLE active_tenders ADD COLUMN dossier_links TEXT;
ALTER TABLE active_tenders ADD COLUMN parent_tender_id INTEGER;
ALTER TABLE active_tenders ADD COLUMN parent_tender_number TEXT;
