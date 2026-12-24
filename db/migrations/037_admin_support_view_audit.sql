CREATE TABLE IF NOT EXISTS admin_support_view_accesses (
  id UUID PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id),
  admin_user_id UUID NOT NULL,
  reason VARCHAR(500) NOT NULL CHECK (length(reason) BETWEEN 10 AND 500),
  sections TEXT[] NOT NULL,
  result_counts JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS admin_support_view_accesses_org_idx
  ON admin_support_view_accesses(organization_id, created_at DESC);

CREATE OR REPLACE FUNCTION prevent_admin_support_view_access_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Admin support-view access events are immutable';
END;
$$;

CREATE TRIGGER admin_support_view_accesses_immutable
  BEFORE UPDATE OR DELETE ON admin_support_view_accesses
  FOR EACH ROW EXECUTE FUNCTION prevent_admin_support_view_access_mutation();

INSERT INTO schema_migrations(version) VALUES (37) ON CONFLICT (version) DO NOTHING;
