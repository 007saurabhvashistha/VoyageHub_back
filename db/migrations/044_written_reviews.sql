-- Written reviews attached to an existing booking rating. Nothing is public until a platform admin publishes it.
ALTER TABLE organization_reviews
  ADD COLUMN IF NOT EXISTS comment VARCHAR(2000),
  ADD COLUMN IF NOT EXISTS comment_status VARCHAR(16),
  ADD COLUMN IF NOT EXISTS comment_submitted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS comment_updated_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS comment_moderated_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS comment_moderated_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS comment_moderation_note VARCHAR(500),
  ADD COLUMN IF NOT EXISTS reply VARCHAR(1000),
  ADD COLUMN IF NOT EXISTS reply_status VARCHAR(16),
  ADD COLUMN IF NOT EXISTS reply_submitted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS reply_moderated_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS reply_moderated_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS reply_moderation_note VARCHAR(500);

ALTER TABLE organization_reviews DROP CONSTRAINT IF EXISTS organization_reviews_comment_status_check;
ALTER TABLE organization_reviews ADD CONSTRAINT organization_reviews_comment_status_check CHECK (
  (comment IS NULL AND comment_status IS NULL)
  OR (comment IS NOT NULL AND comment_status IN ('pending', 'published', 'rejected'))
);
ALTER TABLE organization_reviews DROP CONSTRAINT IF EXISTS organization_reviews_reply_status_check;
ALTER TABLE organization_reviews ADD CONSTRAINT organization_reviews_reply_status_check CHECK (
  (reply IS NULL AND reply_status IS NULL)
  OR (reply IS NOT NULL AND reply_status IN ('pending', 'published', 'rejected'))
);

CREATE INDEX IF NOT EXISTS organization_reviews_published_comment_idx
  ON organization_reviews(reviewee_organization_id, comment_moderated_at DESC) WHERE comment_status = 'published';
CREATE INDEX IF NOT EXISTS organization_reviews_moderation_queue_idx
  ON organization_reviews(comment_updated_at) WHERE comment_status = 'pending' OR reply_status = 'pending';

-- A published written review can be reported through the existing report flow.
ALTER TABLE abuse_reports DROP CONSTRAINT IF EXISTS abuse_reports_target_type_check;
ALTER TABLE abuse_reports ADD CONSTRAINT abuse_reports_target_type_check
  CHECK (target_type IN ('request', 'offer', 'message', 'organization', 'review'));
