CREATE TABLE IF NOT EXISTS agency_request_templates (
  id UUID PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name VARCHAR(80) NOT NULL,
  payload JSONB NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS agency_request_templates_org_name_idx
  ON agency_request_templates(organization_id, LOWER(name));
CREATE INDEX IF NOT EXISTS agency_request_templates_org_updated_idx
  ON agency_request_templates(organization_id, updated_at DESC, name);

INSERT INTO schema_migrations(version) VALUES (36) ON CONFLICT (version) DO NOTHING;
