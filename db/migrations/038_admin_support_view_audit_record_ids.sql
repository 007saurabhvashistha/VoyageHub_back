ALTER TABLE admin_support_view_accesses
  ADD COLUMN IF NOT EXISTS record_ids JSONB NOT NULL DEFAULT '{}'::jsonb;

INSERT INTO schema_migrations(version) VALUES (38) ON CONFLICT (version) DO NOTHING;
