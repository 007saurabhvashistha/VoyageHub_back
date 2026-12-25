-- Billing: subscription plans, seller credits, featured listings, payments through Razorpay or Stripe,
-- idempotent provider webhooks and GST invoices. Everything stays unused while the monetization switches are off.

CREATE TABLE IF NOT EXISTS billing_plans (
  id UUID PRIMARY KEY,
  code VARCHAR(40) NOT NULL UNIQUE CHECK (code ~ '^[a-z0-9][a-z0-9_-]{1,39}$'),
  name VARCHAR(120) NOT NULL,
  description VARCHAR(1000) NOT NULL DEFAULT '',
  billing_interval VARCHAR(8) NOT NULL CHECK (billing_interval IN ('month', 'year')),
  audience VARCHAR(16) NOT NULL DEFAULT 'seller' CHECK (audience IN ('all', 'agency', 'seller', 'dmc', 'hotelier')),
  -- Limits and allowances, for example {"monthlyCredits": 20, "maxOffersPerMonth": 50}. Null limit = unlimited.
  features JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(features) = 'object'),
  active BOOLEAN NOT NULL DEFAULT TRUE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- One price per currency, in minor units and before tax. Provider plan/price ids are created on demand or by
-- `npm run billing:sync-plans`; changing the amount clears them because provider plans are immutable.
CREATE TABLE IF NOT EXISTS billing_plan_prices (
  plan_id UUID NOT NULL REFERENCES billing_plans(id) ON DELETE CASCADE,
  currency CHAR(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  razorpay_plan_id VARCHAR(64) UNIQUE,
  stripe_price_id VARCHAR(64) UNIQUE,
  provider_amount_minor BIGINT CHECK (provider_amount_minor IS NULL OR provider_amount_minor > 0),
  PRIMARY KEY (plan_id, currency)
);

-- One-time products: credit packs and featured listing periods. Prices map currency -> minor units before tax.
CREATE TABLE IF NOT EXISTS billing_catalog_items (
  id UUID PRIMARY KEY,
  kind VARCHAR(20) NOT NULL CHECK (kind IN ('credit_pack', 'featured_listing')),
  code VARCHAR(40) NOT NULL UNIQUE CHECK (code ~ '^[a-z0-9][a-z0-9_-]{1,39}$'),
  name VARCHAR(120) NOT NULL,
  credits INTEGER CHECK (credits IS NULL OR credits > 0),
  duration_days INTEGER CHECK (duration_days IS NULL OR duration_days BETWEEN 1 AND 366),
  prices JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(prices) = 'object'),
  active BOOLEAN NOT NULL DEFAULT TRUE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK ((kind = 'credit_pack' AND credits IS NOT NULL AND duration_days IS NULL)
    OR (kind = 'featured_listing' AND duration_days IS NOT NULL AND credits IS NULL))
);

-- Buyer details used on invoices and provider customer ids.
CREATE TABLE IF NOT EXISTS billing_profiles (
  organization_id UUID PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  legal_name VARCHAR(200),
  gstin VARCHAR(15) CHECK (gstin IS NULL OR gstin ~ '^[0-9]{2}[A-Z0-9]{13}$'),
  state_code CHAR(2) CHECK (state_code IS NULL OR state_code ~ '^[0-9]{2}$'),
  address VARCHAR(500),
  billing_email VARCHAR(254),
  currency CHAR(3) CHECK (currency IS NULL OR currency ~ '^[A-Z]{3}$'),
  preferred_provider VARCHAR(16) CHECK (preferred_provider IS NULL OR preferred_provider IN ('razorpay', 'stripe')),
  stripe_customer_id VARCHAR(64) UNIQUE,
  razorpay_customer_id VARCHAR(64) UNIQUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS billing_subscriptions (
  id UUID PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  plan_id UUID NOT NULL REFERENCES billing_plans(id),
  provider VARCHAR(16) NOT NULL CHECK (provider IN ('razorpay', 'stripe')),
  provider_subscription_id VARCHAR(64),
  provider_checkout_id VARCHAR(80),
  provider_status VARCHAR(32),
  currency CHAR(3) NOT NULL,
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  status VARCHAR(16) NOT NULL DEFAULT 'incomplete'
    CHECK (status IN ('incomplete', 'trialing', 'active', 'past_due', 'canceled', 'expired')),
  current_period_start TIMESTAMPTZ,
  current_period_end TIMESTAMPTZ,
  cancel_at_period_end BOOLEAN NOT NULL DEFAULT FALSE,
  canceled_at TIMESTAMPTZ,
  ended_at TIMESTAMPTZ,
  last_synced_at TIMESTAMPTZ,
  created_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (provider, provider_subscription_id)
);
-- At most one live subscription per organization; abandoned checkouts stay 'incomplete' and expire.
CREATE UNIQUE INDEX IF NOT EXISTS billing_subscriptions_one_live_idx
  ON billing_subscriptions(organization_id) WHERE status IN ('trialing', 'active', 'past_due');
CREATE INDEX IF NOT EXISTS billing_subscriptions_org_idx ON billing_subscriptions(organization_id, created_at DESC);

CREATE TABLE IF NOT EXISTS billing_payments (
  id UUID PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  provider VARCHAR(16) NOT NULL CHECK (provider IN ('razorpay', 'stripe')),
  purpose VARCHAR(20) NOT NULL CHECK (purpose IN ('subscription', 'credit_pack', 'featured_listing')),
  status VARCHAR(20) NOT NULL DEFAULT 'created'
    CHECK (status IN ('created', 'paid', 'failed', 'refunded', 'partially_refunded', 'expired')),
  currency CHAR(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  subtotal_minor BIGINT NOT NULL CHECK (subtotal_minor > 0),
  tax_minor BIGINT NOT NULL DEFAULT 0 CHECK (tax_minor >= 0),
  amount_minor BIGINT NOT NULL CHECK (amount_minor = subtotal_minor + tax_minor),
  refunded_minor BIGINT NOT NULL DEFAULT 0 CHECK (refunded_minor >= 0 AND refunded_minor <= amount_minor),
  -- Razorpay order id or Stripe Checkout Session id (one-time purchases).
  provider_order_id VARCHAR(80),
  -- Razorpay payment id, Stripe PaymentIntent id, or Stripe invoice id for subscription renewals.
  provider_payment_id VARCHAR(80),
  provider_refund_ref VARCHAR(80),
  subscription_id UUID REFERENCES billing_subscriptions(id) ON DELETE SET NULL,
  plan_id UUID REFERENCES billing_plans(id),
  catalog_item_id UUID REFERENCES billing_catalog_items(id),
  credits INTEGER CHECK (credits IS NULL OR credits > 0),
  duration_days INTEGER,
  description VARCHAR(200) NOT NULL,
  raw_event_id VARCHAR(120),
  fulfilled_at TIMESTAMPTZ,
  paid_at TIMESTAMPTZ,
  created_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (provider, provider_payment_id),
  UNIQUE (provider, provider_order_id)
);
CREATE INDEX IF NOT EXISTS billing_payments_org_idx ON billing_payments(organization_id, created_at DESC);

CREATE TABLE IF NOT EXISTS billing_refunds (
  id UUID PRIMARY KEY,
  payment_id UUID NOT NULL REFERENCES billing_payments(id) ON DELETE CASCADE,
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  status VARCHAR(16) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processed', 'failed')),
  provider_refund_id VARCHAR(80),
  reason VARCHAR(500) NOT NULL DEFAULT '',
  credits_reversed INTEGER NOT NULL DEFAULT 0,
  actor_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (provider_refund_id)
);

-- Cached balance; the CHECK plus a row lock on every spend makes a negative balance impossible.
CREATE TABLE IF NOT EXISTS billing_credit_accounts (
  organization_id UUID PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  balance BIGINT NOT NULL DEFAULT 0 CHECK (balance >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Append-only ledger; SUM(amount) per organization always equals the cached balance.
CREATE TABLE IF NOT EXISTS billing_credit_ledger (
  id UUID PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  amount BIGINT NOT NULL CHECK (amount <> 0),
  balance_after BIGINT NOT NULL CHECK (balance_after >= 0),
  reason VARCHAR(24) NOT NULL CHECK (reason IN ('purchase', 'plan_allowance', 'spend_offer', 'spend_lead_unlock', 'admin_grant', 'admin_adjustment', 'refund')),
  reference_type VARCHAR(32),
  reference_id VARCHAR(80),
  payment_id UUID REFERENCES billing_payments(id) ON DELETE SET NULL,
  actor_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  note VARCHAR(500),
  idempotency_key VARCHAR(160) UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS billing_credit_ledger_org_idx ON billing_credit_ledger(organization_id, created_at DESC);

CREATE OR REPLACE FUNCTION billing_credit_ledger_append_only()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  -- Organization deletion cascades are allowed; edits of individual entries are not.
  IF TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM organizations WHERE id = OLD.organization_id) THEN
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.payment_id IS NULL AND OLD.payment_id IS NOT NULL
     AND NEW.id = OLD.id AND NEW.amount = OLD.amount AND NEW.balance_after = OLD.balance_after THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'billing_credit_ledger is append-only';
END;
$$;
DROP TRIGGER IF EXISTS billing_credit_ledger_append_only ON billing_credit_ledger;
CREATE TRIGGER billing_credit_ledger_append_only BEFORE UPDATE OR DELETE ON billing_credit_ledger
  FOR EACH ROW EXECUTE FUNCTION billing_credit_ledger_append_only();

CREATE TABLE IF NOT EXISTS billing_featured_listings (
  id UUID PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  payment_id UUID REFERENCES billing_payments(id) ON DELETE SET NULL,
  starts_at TIMESTAMPTZ NOT NULL,
  ends_at TIMESTAMPTZ NOT NULL,
  canceled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (ends_at > starts_at),
  UNIQUE (payment_id)
);
CREATE INDEX IF NOT EXISTS billing_featured_listings_active_idx ON billing_featured_listings(organization_id, ends_at) WHERE canceled_at IS NULL;

-- Gapless invoice and credit note numbers per Indian financial year (April-March).
CREATE TABLE IF NOT EXISTS billing_invoice_sequences (
  financial_year CHAR(5) NOT NULL,
  document_type VARCHAR(12) NOT NULL CHECK (document_type IN ('invoice', 'credit_note')),
  last_number INTEGER NOT NULL CHECK (last_number > 0),
  PRIMARY KEY (financial_year, document_type)
);

CREATE TABLE IF NOT EXISTS billing_invoices (
  id UUID PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  payment_id UUID NOT NULL REFERENCES billing_payments(id) ON DELETE CASCADE,
  refund_id UUID REFERENCES billing_refunds(id) ON DELETE CASCADE,
  document_type VARCHAR(12) NOT NULL CHECK (document_type IN ('invoice', 'credit_note')),
  invoice_number VARCHAR(16) NOT NULL UNIQUE,
  financial_year CHAR(5) NOT NULL,
  sequence_number INTEGER NOT NULL CHECK (sequence_number > 0),
  issued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  currency CHAR(3) NOT NULL,
  subtotal_minor BIGINT NOT NULL CHECK (subtotal_minor >= 0),
  cgst_minor BIGINT NOT NULL DEFAULT 0 CHECK (cgst_minor >= 0),
  sgst_minor BIGINT NOT NULL DEFAULT 0 CHECK (sgst_minor >= 0),
  igst_minor BIGINT NOT NULL DEFAULT 0 CHECK (igst_minor >= 0),
  total_minor BIGINT NOT NULL CHECK (total_minor = subtotal_minor + cgst_minor + sgst_minor + igst_minor),
  tax_rate_bps INTEGER NOT NULL DEFAULT 0,
  place_of_supply CHAR(2),
  seller_details JSONB NOT NULL,
  buyer_details JSONB NOT NULL,
  line_items JSONB NOT NULL,
  UNIQUE (financial_year, document_type, sequence_number),
  CHECK ((document_type = 'invoice' AND refund_id IS NULL) OR (document_type = 'credit_note' AND refund_id IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS billing_invoices_one_per_payment_idx ON billing_invoices(payment_id) WHERE document_type = 'invoice';
CREATE UNIQUE INDEX IF NOT EXISTS billing_invoices_one_per_refund_idx ON billing_invoices(refund_id) WHERE refund_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS billing_invoices_org_idx ON billing_invoices(organization_id, issued_at DESC);

-- Provider webhook deliveries, deduplicated by provider event id; stored for audit and admin replay.
CREATE TABLE IF NOT EXISTS billing_webhook_events (
  id UUID PRIMARY KEY,
  provider VARCHAR(16) NOT NULL CHECK (provider IN ('razorpay', 'stripe')),
  event_id VARCHAR(120) NOT NULL,
  event_type VARCHAR(80) NOT NULL,
  payload JSONB NOT NULL,
  status VARCHAR(12) NOT NULL DEFAULT 'received' CHECK (status IN ('received', 'processed', 'ignored', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error VARCHAR(500),
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  processed_at TIMESTAMPTZ,
  UNIQUE (provider, event_id)
);
CREATE INDEX IF NOT EXISTS billing_webhook_events_received_idx ON billing_webhook_events(received_at DESC);

-- Platform-level admin actions (plan and catalog edits, credit grants, refunds, webhook replays).
CREATE TABLE IF NOT EXISTS billing_admin_events (
  id UUID PRIMARY KEY,
  organization_id UUID REFERENCES organizations(id) ON DELETE CASCADE,
  actor_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  action VARCHAR(64) NOT NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS billing_admin_events_created_idx ON billing_admin_events(created_at DESC);
