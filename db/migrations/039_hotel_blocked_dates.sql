-- Stop-sell ranges for a hotel organization. room_type NULL blocks every room type (the whole property).
-- Dates are inclusive: a block from 2027-01-10 to 2027-01-12 closes the nights of the 10th, 11th and 12th.
CREATE TABLE IF NOT EXISTS hotel_blocked_dates (
  id UUID PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  room_type VARCHAR(120),
  start_date DATE NOT NULL,
  end_date DATE NOT NULL,
  reason VARCHAR(200),
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT hotel_blocked_dates_range_check CHECK (end_date >= start_date AND end_date - start_date <= 365)
);

CREATE INDEX IF NOT EXISTS hotel_blocked_dates_range_idx ON hotel_blocked_dates(organization_id, end_date, start_date);

INSERT INTO schema_migrations(version) VALUES (39) ON CONFLICT (version) DO NOTHING;
