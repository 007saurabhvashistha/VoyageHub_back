-- WhatsApp alerts: per-user opt-in with a verified number, per-type alert choices and a delivery outbox.
-- Phone numbers are stored in E.164 form for sending only; API responses and logs show them masked.

CREATE TABLE IF NOT EXISTS user_whatsapp_contacts (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  phone_e164 VARCHAR(16) NOT NULL CHECK (phone_e164 ~ '^\+[1-9][0-9]{7,14}$'),
  status VARCHAR(16) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'verified', 'opted_out')),
  -- Explicit consent to receive WhatsApp alerts, recorded when the user submits the number.
  consent_at TIMESTAMPTZ NOT NULL,
  verified_at TIMESTAMPTZ,
  opted_out_at TIMESTAMPTZ,
  opt_out_source VARCHAR(16) CHECK (opt_out_source IN ('user', 'inbound_stop')),
  -- One-time verification code: only a salted HMAC is kept, never the code itself.
  code_hash VARCHAR(64),
  code_salt VARCHAR(32),
  code_expires_at TIMESTAMPTZ,
  code_attempts SMALLINT NOT NULL DEFAULT 0 CHECK (code_attempts >= 0),
  code_window_started_at TIMESTAMPTZ,
  codes_sent_in_window SMALLINT NOT NULL DEFAULT 0 CHECK (codes_sent_in_window >= 0),
  last_code_sent_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS user_whatsapp_contacts_phone_idx ON user_whatsapp_contacts(phone_e164);

-- A row means the user wants this notification type on WhatsApp (off unless chosen).
CREATE TABLE IF NOT EXISTS user_whatsapp_alert_types (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  event_type VARCHAR(40) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, event_type)
);

CREATE TABLE IF NOT EXISTS whatsapp_outbox (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- One message per notification and recipient (alerts) or per code request (verification).
  idempotency_key VARCHAR(160) NOT NULL UNIQUE,
  kind VARCHAR(16) NOT NULL CHECK (kind IN ('alert', 'verification')),
  notification_id UUID REFERENCES notifications(id) ON DELETE CASCADE,
  recipient_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  event_type VARCHAR(40),
  provider VARCHAR(16),
  status VARCHAR(16) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'retrying', 'sent', 'delivered', 'read', 'failed', 'dead_letter', 'suppressed', 'blocked_config')),
  attempts SMALLINT NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  locked_at TIMESTAMPTZ,
  provider_message_id VARCHAR(160),
  last_error_code VARCHAR(80),
  last_error_at TIMESTAMPTZ,
  sent_at TIMESTAMPTZ,
  delivered_at TIMESTAMPTZ,
  read_at TIMESTAMPTZ,
  failed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS whatsapp_outbox_pending_idx
  ON whatsapp_outbox(status, available_at, id)
  WHERE status IN ('pending', 'retrying', 'processing');
CREATE UNIQUE INDEX IF NOT EXISTS whatsapp_outbox_provider_message_idx
  ON whatsapp_outbox(provider, provider_message_id)
  WHERE provider_message_id IS NOT NULL;

CREATE OR REPLACE FUNCTION enqueue_whatsapp_outbox_rows()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO whatsapp_outbox (idempotency_key, kind, notification_id, recipient_user_id, event_type)
  SELECT 'alert:' || NEW.id::text || ':' || membership.user_id::text, 'alert', NEW.id, membership.user_id, NEW.event_type
  FROM organization_memberships membership
  JOIN user_whatsapp_contacts contact ON contact.user_id = membership.user_id AND contact.status = 'verified'
  JOIN user_whatsapp_alert_types chosen ON chosen.user_id = membership.user_id AND chosen.event_type = NEW.event_type
  WHERE membership.organization_id = NEW.organization_id
  ON CONFLICT (idempotency_key) DO NOTHING;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS notifications_enqueue_whatsapp ON notifications;
CREATE TRIGGER notifications_enqueue_whatsapp AFTER INSERT ON notifications FOR EACH ROW EXECUTE FUNCTION enqueue_whatsapp_outbox_rows();

INSERT INTO schema_migrations(version) VALUES (45) ON CONFLICT (version) DO NOTHING;
