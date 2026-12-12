-- 001_admin_dashboard
-- Adds the tables needed by the administrator dashboard. Safe to re-run on
-- databases that already contain part of the schema.

CREATE TABLE IF NOT EXISTS categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);

CREATE TABLE IF NOT EXISTS locations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);

CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_by INTEGER DEFAULT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  FOREIGN KEY (updated_by) REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS claims (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  found_report_id INTEGER NOT NULL,
  lost_report_id INTEGER DEFAULT NULL,
  claimant_user_id INTEGER NOT NULL,
  explanation TEXT NOT NULL,
  identifying_details TEXT DEFAULT NULL,
  internal_notes TEXT DEFAULT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'verification', 'info_required', 'approved', 'rejected', 'returned')),
  verified_by INTEGER DEFAULT NULL,
  verified_at TEXT DEFAULT NULL,
  released_at TEXT DEFAULT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  FOREIGN KEY (found_report_id) REFERENCES reports(id) ON DELETE RESTRICT,
  FOREIGN KEY (lost_report_id) REFERENCES reports(id) ON DELETE SET NULL,
  FOREIGN KEY (claimant_user_id) REFERENCES users(id) ON DELETE RESTRICT,
  FOREIGN KEY (verified_by) REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS claim_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  claim_id INTEGER NOT NULL,
  actor_id INTEGER DEFAULT NULL,
  action TEXT NOT NULL,
  previous_status TEXT DEFAULT NULL,
  new_status TEXT DEFAULT NULL,
  note TEXT DEFAULT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  FOREIGN KEY (claim_id) REFERENCES claims(id) ON DELETE RESTRICT,
  FOREIGN KEY (actor_id) REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS match_reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id INTEGER NOT NULL,
  admin_id INTEGER DEFAULT NULL,
  action TEXT NOT NULL,
  previous_status TEXT DEFAULT NULL,
  new_status TEXT DEFAULT NULL,
  note TEXT DEFAULT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  FOREIGN KEY (match_id) REFERENCES match_records(id) ON DELETE RESTRICT,
  FOREIGN KEY (admin_id) REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS admin_announcements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  admin_id INTEGER DEFAULT NULL,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  recipient_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  FOREIGN KEY (admin_id) REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  admin_id INTEGER DEFAULT NULL,
  admin_name TEXT NOT NULL,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT DEFAULT NULL,
  description TEXT NOT NULL,
  previous_value TEXT DEFAULT NULL,
  updated_value TEXT DEFAULT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  FOREIGN KEY (admin_id) REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);

ALTER TABLE users ADD COLUMN is_active INTEGER NOT NULL DEFAULT 1;
ALTER TABLE reports ADD COLUMN moderation_status TEXT NOT NULL DEFAULT 'approved';
ALTER TABLE reports ADD COLUMN custody_location TEXT DEFAULT NULL;

CREATE INDEX IF NOT EXISTS idx_reports_moderation ON reports (moderation_status);
CREATE INDEX IF NOT EXISTS idx_claims_user_created ON claims (claimant_user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_claims_found_status ON claims (found_report_id, status);
CREATE INDEX IF NOT EXISTS idx_claim_history_claim ON claim_history (claim_id, created_at);
CREATE INDEX IF NOT EXISTS idx_match_reviews_match ON match_reviews (match_id, created_at);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs (created_at DESC, id DESC);

INSERT OR IGNORE INTO categories (name) VALUES ('Bags & Backpacks');
INSERT OR IGNORE INTO categories (name) VALUES ('Wallets & IDs');
INSERT OR IGNORE INTO categories (name) VALUES ('Phones & Gadgets');
INSERT OR IGNORE INTO categories (name) VALUES ('Keys');
INSERT OR IGNORE INTO categories (name) VALUES ('Clothing & Accessories');
INSERT OR IGNORE INTO categories (name) VALUES ('Books & School Supplies');
INSERT OR IGNORE INTO categories (name) VALUES ('Water Bottles & Lunch Boxes');
INSERT OR IGNORE INTO categories (name) VALUES ('Documents');
INSERT OR IGNORE INTO categories (name) VALUES ('Other');
INSERT OR IGNORE INTO locations (name) VALUES ('Main Gate / Security');
INSERT OR IGNORE INTO locations (name) VALUES ('Lobby / Reception');
INSERT OR IGNORE INTO locations (name) VALUES ('Library');
INSERT OR IGNORE INTO locations (name) VALUES ('Cafeteria');
INSERT OR IGNORE INTO locations (name) VALUES ('Gym / Sports Area');
INSERT OR IGNORE INTO locations (name) VALUES ('Classroom Building');
INSERT OR IGNORE INTO locations (name) VALUES ('Laboratory');
INSERT OR IGNORE INTO locations (name) VALUES ('Restroom');
INSERT OR IGNORE INTO locations (name) VALUES ('Parking Area');
INSERT OR IGNORE INTO locations (name) VALUES ('Hallway / Corridor');
INSERT OR IGNORE INTO locations (name) VALUES ('Other (specify)');
INSERT OR IGNORE INTO app_settings (key, value) VALUES ('website_name', 'Lost and Found Management System');
INSERT OR IGNORE INTO app_settings (key, value) VALUES ('website_logo', '');
INSERT OR IGNORE INTO app_settings (key, value) VALUES ('contact_information', '');
INSERT OR IGNORE INTO app_settings (key, value) VALUES ('report_guidelines', '');
INSERT OR IGNORE INTO app_settings (key, value) VALUES ('max_upload_mb', '3');
INSERT OR IGNORE INTO app_settings (key, value) VALUES ('retention_days', '180');
