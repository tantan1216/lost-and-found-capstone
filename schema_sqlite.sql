-- Lost & Found Portal (Flask + SQLite) schema
-- The server creates/updates this automatically on startup.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  student_no TEXT NOT NULL UNIQUE,
  full_name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'student' CHECK (role IN ('student', 'admin')),
  password_hash TEXT NOT NULL,
  program TEXT DEFAULT NULL,
  contact_info TEXT DEFAULT NULL,
  avatar_path TEXT DEFAULT NULL,
  notify_matches INTEGER NOT NULL DEFAULT 1,
  notify_updates INTEGER NOT NULL DEFAULT 1,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);

CREATE TABLE IF NOT EXISTS reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ref TEXT NOT NULL UNIQUE,
  user_id INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('lost', 'found')),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'matched', 'returned', 'recovered', 'closed')),
  moderation_status TEXT NOT NULL DEFAULT 'approved' CHECK (moderation_status IN ('pending', 'approved', 'rejected')),
  claim_state TEXT NOT NULL DEFAULT 'available' CHECK (claim_state IN ('available', 'claimed', 'returned')),
  custody_location TEXT DEFAULT NULL,
  item_name TEXT NOT NULL,
  category TEXT NOT NULL,
  brand TEXT DEFAULT NULL,
  color TEXT DEFAULT NULL,
  location_area TEXT NOT NULL,
  location_detail TEXT NOT NULL,
  event_date TEXT NOT NULL,
  description TEXT DEFAULT NULL,
  unique_mark TEXT DEFAULT NULL,
  contact_info TEXT NOT NULL,
  photo_path TEXT DEFAULT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  status_updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_reports_user_created ON reports (user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_reports_public ON reports (status, category, location_area, event_date);
CREATE INDEX IF NOT EXISTS idx_reports_kind_status ON reports (kind, status);
CREATE INDEX IF NOT EXISTS idx_reports_moderation ON reports (moderation_status);

CREATE TABLE IF NOT EXISTS match_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  lost_report_id INTEGER NOT NULL,
  found_report_id INTEGER NOT NULL,
  confidence_score REAL NOT NULL DEFAULT 0,
  match_reasons TEXT DEFAULT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'rejected', 'invalidated')),
  created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  FOREIGN KEY (lost_report_id) REFERENCES reports(id) ON DELETE CASCADE,
  FOREIGN KEY (found_report_id) REFERENCES reports(id) ON DELETE CASCADE,
  UNIQUE(lost_report_id, found_report_id)
);

CREATE INDEX IF NOT EXISTS idx_match_lost ON match_records (lost_report_id);
CREATE INDEX IF NOT EXISTS idx_match_found ON match_records (found_report_id);
CREATE INDEX IF NOT EXISTS idx_match_status ON match_records (status);

CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  type TEXT NOT NULL DEFAULT 'match',
  match_id INTEGER DEFAULT NULL,
  report_id INTEGER DEFAULT NULL,
  other_report_id INTEGER DEFAULT NULL,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  is_read INTEGER NOT NULL DEFAULT 0 CHECK (is_read IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  read_at TEXT DEFAULT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (match_id) REFERENCES match_records(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_notifications_user_read ON notifications (user_id, is_read);
CREATE INDEX IF NOT EXISTS idx_notifications_user_created ON notifications (user_id, created_at);

-- ---------------------------------------------------------------------------
-- Admin dashboard tables
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);

CREATE TABLE IF NOT EXISTS locations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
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

CREATE INDEX IF NOT EXISTS idx_claims_user_created ON claims (claimant_user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_claims_found_status ON claims (found_report_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS idx_claim_one_successful_per_item
  ON claims (found_report_id) WHERE status IN ('approved', 'returned');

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

CREATE INDEX IF NOT EXISTS idx_claim_history_claim ON claim_history (claim_id, created_at);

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

CREATE INDEX IF NOT EXISTS idx_match_reviews_match ON match_reviews (match_id, created_at);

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

CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs (created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);
