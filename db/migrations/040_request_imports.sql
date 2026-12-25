-- Leads imported from an agency's CRM (CSV). external_reference is the CRM's own lead id, kept only for the agency:
-- it never enters the seller-visible snapshot, and one agency cannot import the same CRM lead twice.
ALTER TABLE marketplace_requests ADD COLUMN IF NOT EXISTS external_reference VARCHAR(80);
ALTER TABLE marketplace_requests ADD COLUMN IF NOT EXISTS imported_at TIMESTAMPTZ;

CREATE UNIQUE INDEX IF NOT EXISTS marketplace_requests_external_reference_idx
  ON marketplace_requests(agency_organization_id, external_reference) WHERE external_reference IS NOT NULL;

INSERT INTO schema_migrations(version) VALUES (40) ON CONFLICT (version) DO NOTHING;
