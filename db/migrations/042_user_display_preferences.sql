-- Per-user display currency. Display only: stored offer/booking amounts are never converted.
CREATE TABLE IF NOT EXISTS user_display_preferences (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  display_currency CHAR(3) NOT NULL CHECK (display_currency ~ '^[A-Z]{3}$'),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
