"""SQLite database setup for the Lost & Found Portal (no MySQL needed)."""

from __future__ import annotations

import os
import sqlite3

from werkzeug.security import generate_password_hash  # type: ignore

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DB_PATH = os.path.join(BASE_DIR, "lost_and_found.db")
SCHEMA_PATH = os.path.join(BASE_DIR, "schema_sqlite.sql")

DEFAULT_CATEGORIES = [
    "Bags & Backpacks",
    "Wallets & IDs",
    "Phones & Gadgets",
    "Keys",
    "Clothing & Accessories",
    "Books & School Supplies",
    "Water Bottles & Lunch Boxes",
    "Documents",
    "Other",
]

DEFAULT_LOCATIONS = [
    "Main Gate / Security",
    "Lobby / Reception",
    "Library",
    "Cafeteria",
    "Gym / Sports Area",
    "Classroom Building",
    "Laboratory",
    "Restroom",
    "Parking Area",
    "Hallway / Corridor",
    "Other (specify)",
]

DEFAULT_SETTINGS = [
    ("website_name", "Lost and Found Management System"),
    ("website_logo", ""),
    ("contact_information", ""),
    ("report_guidelines", ""),
    ("max_upload_mb", "3"),
    ("retention_days", "180"),
]

DEMO_USERS = [
    {
        "student_no": "2024-00123",
        "full_name": "Maria Santos",
        "role": "student",
        "password": "student123",
        "program": "BS Computer Science",
    },
    {
        "student_no": "2024-00456",
        "full_name": "Jose Reyes",
        "role": "student",
        "password": "student456",
        "program": "BS Business Administration",
    },
    {
        "student_no": "admin",
        "full_name": "Admin",
        "role": "admin",
        "password": "admin123",
        "program": "Lost and Found Office",
    },
]


def connect() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


def seed_demo_users(conn: sqlite3.Connection) -> None:
    for user in DEMO_USERS:
        conn.execute(
            "INSERT INTO users (student_no, full_name, role, password_hash, program)"
            " VALUES (?, ?, ?, ?, ?)",
            (
                user["student_no"],
                user["full_name"],
                user["role"],
                generate_password_hash(user["password"]),
                user["program"],
            ),
        )


def _table_columns(conn: sqlite3.Connection, table: str) -> set[str]:
    return {row[1] for row in conn.execute(f"PRAGMA table_info({table})").fetchall()}


def _ensure_columns(conn: sqlite3.Connection) -> None:
    """Best-effort column migrations for older database files."""
    user_columns = {
        "contact_info": "TEXT DEFAULT NULL",
        "avatar_path": "TEXT DEFAULT NULL",
        "notify_matches": "INTEGER NOT NULL DEFAULT 1",
        "notify_updates": "INTEGER NOT NULL DEFAULT 1",
        "is_active": "INTEGER NOT NULL DEFAULT 1",
    }
    existing_users = _table_columns(conn, "users")
    for col, decl in user_columns.items():
        if col not in existing_users:
            conn.execute(f"ALTER TABLE users ADD COLUMN {col} {decl}")

    report_columns = {
        "moderation_status": "TEXT NOT NULL DEFAULT 'approved'",
        "custody_location": "TEXT DEFAULT NULL",
        "claim_state": "TEXT NOT NULL DEFAULT 'available'",
    }
    existing_reports = _table_columns(conn, "reports")
    for col, decl in report_columns.items():
        if col not in existing_reports:
            conn.execute(f"ALTER TABLE reports ADD COLUMN {col} {decl}")


def _seed_lookup_tables(conn: sqlite3.Connection) -> None:
    count = conn.execute("SELECT COUNT(*) FROM categories").fetchone()[0]
    if count == 0:
        conn.executemany(
            "INSERT OR IGNORE INTO categories (name) VALUES (?)",
            [(name,) for name in DEFAULT_CATEGORIES],
        )
    count = conn.execute("SELECT COUNT(*) FROM locations").fetchone()[0]
    if count == 0:
        conn.executemany(
            "INSERT OR IGNORE INTO locations (name) VALUES (?)",
            [(name,) for name in DEFAULT_LOCATIONS],
        )
    conn.executemany(
        "INSERT OR IGNORE INTO app_settings (key, value) VALUES (?, ?)",
        DEFAULT_SETTINGS,
    )


def init_db() -> None:
    """Create the database/schema if missing and seed demo users once."""
    with open(SCHEMA_PATH, "r", encoding="utf-8") as fh:
        schema = fh.read()

    conn = connect()
    try:
        conn.executescript(schema)
        _ensure_columns(conn)
        _seed_lookup_tables(conn)
        # Ensure optional indexes exist on older database files.
        conn.executescript(
            """
            CREATE INDEX IF NOT EXISTS idx_reports_moderation ON reports (moderation_status);
            CREATE INDEX IF NOT EXISTS idx_claims_user_created ON claims (claimant_user_id, created_at);
            CREATE INDEX IF NOT EXISTS idx_claims_found_status ON claims (found_report_id, status);
            CREATE UNIQUE INDEX IF NOT EXISTS idx_claim_one_successful_per_item
              ON claims (found_report_id) WHERE status IN ('approved', 'returned');
            CREATE INDEX IF NOT EXISTS idx_claim_history_claim ON claim_history (claim_id, created_at);
            CREATE INDEX IF NOT EXISTS idx_match_reviews_match ON match_reviews (match_id, created_at);
            CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs (created_at DESC, id DESC);
            INSERT OR IGNORE INTO schema_migrations (version) VALUES ('001_admin_dashboard');
            INSERT OR IGNORE INTO schema_migrations (version) VALUES ('002_claim_item_state');
            """
        )
        count = conn.execute("SELECT COUNT(*) FROM users").fetchone()[0]
        if count == 0:
            seed_demo_users(conn)
        conn.commit()
    finally:
        conn.close()


if __name__ == "__main__":
    init_db()
    print(f"Database ready: {DB_PATH}")
