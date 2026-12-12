-- 002_claim_item_state
-- Tracks the custody / claim state of found items so only one successful
-- claim can exist per item and returned items cannot be claimed again.

ALTER TABLE reports ADD COLUMN claim_state TEXT NOT NULL DEFAULT 'available';

CREATE UNIQUE INDEX IF NOT EXISTS idx_claim_one_successful_per_item
  ON claims (found_report_id) WHERE status IN ('approved', 'returned');

INSERT OR IGNORE INTO app_settings (key, value) VALUES ('notify_matches', '1');
INSERT OR IGNORE INTO app_settings (key, value) VALUES ('notify_updates', '1');
