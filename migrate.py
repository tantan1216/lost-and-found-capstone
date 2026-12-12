"""Apply the SQL migration files in ./migrations.

The application also calls db.init_db() on startup, which keeps the schema
up to date idempotently. This script is provided for explicit deployments and
records each applied migration in the schema_migrations table.
"""

from __future__ import annotations

import glob
import os
import sqlite3

from db import BASE_DIR, DB_PATH, connect, init_db

MIGRATIONS_DIR = os.path.join(BASE_DIR, "migrations")


def _statements(sql: str):
    cleaned = "\n".join(line for line in sql.splitlines() if not line.strip().startswith("--"))
    for part in cleaned.split(";"):
        statement = part.strip()
        if statement:
            yield statement


def apply_migrations() -> None:
    init_db()
    conn = connect()
    applied = {row[0] for row in conn.execute("SELECT version FROM schema_migrations")}
    try:
        for path in sorted(glob.glob(os.path.join(MIGRATIONS_DIR, "*.sql"))):
            version = os.path.splitext(os.path.basename(path))[0]
            if version in applied:
                print(f"skip {version} (already applied)")
                continue
            with open(path, "r", encoding="utf-8") as fh:
                sql = fh.read()
            for statement in _statements(sql):
                try:
                    conn.execute(statement)
                except sqlite3.OperationalError as exc:
                    message = str(exc).lower()
                    if "duplicate column name" in message or "already exists" in message:
                        continue
                    raise
            conn.execute("INSERT OR IGNORE INTO schema_migrations (version) VALUES (?)", (version,))
            conn.commit()
            print(f"applied {version}")
    finally:
        conn.close()


if __name__ == "__main__":
    apply_migrations()
    print(f"Database ready: {DB_PATH}")
