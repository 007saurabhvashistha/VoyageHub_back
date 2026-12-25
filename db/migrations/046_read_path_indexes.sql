-- Indexes for the hottest read paths (see docs/runbooks/load-testing.md, "Performance budget").

-- Notification feed: WHERE organization_id = $1 ORDER BY created_at DESC LIMIT n.
-- notifications_org_unread_idx (organization_id, read_at, created_at) serves the unread count, but the feed
-- needs every row of the organization in created_at order, which that index cannot give without a sort.
CREATE INDEX IF NOT EXISTS notifications_org_created_idx ON notifications(organization_id, created_at DESC);

-- Seller offer inbox (GET /v1/marketplace/offers for DMCs and hotels): WHERE seller_organization_id = $1
-- ORDER BY created_at DESC. The existing offer indexes all lead with request_id. Also serves the
-- ON DELETE CASCADE from organizations.
CREATE INDEX IF NOT EXISTS offers_seller_created_idx ON offers(seller_organization_id, created_at DESC);

INSERT INTO schema_migrations(version) VALUES (46) ON CONFLICT (version) DO NOTHING;
