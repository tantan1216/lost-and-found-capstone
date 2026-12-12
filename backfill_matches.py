import sqlite3
from db import DB_PATH
from matcher import compute_match

conn = sqlite3.connect(DB_PATH)
conn.row_factory = sqlite3.Row
losts = conn.execute("SELECT * FROM reports WHERE kind='lost' AND status IN ('open','matched')").fetchall()
founds = conn.execute("SELECT * FROM reports WHERE kind='found' AND status IN ('open','matched')").fetchall()

created = 0
for l in losts:
    for f in founds:
        # avoid if same user? not required by spec, but usually fine; skip self-match if same user
        if int(l["user_id"]) == int(f["user_id"]):
            continue
        result = compute_match(dict(l), dict(f))
        if not result:
            continue
        try:
            cur = conn.execute(
                "INSERT INTO match_records (lost_report_id, found_report_id, confidence_score, match_reasons, status, created_at, updated_at)"
                " VALUES (?, ?, ?, ?, 'pending', datetime('now','localtime'), datetime('now','localtime'))",
                (int(l["id"]), int(f["id"]), float(result["confidence"]), str(result["reasons"]))
            )
            match_id = cur.lastrowid
            # notify lost owner
            conn.execute(
                "INSERT INTO notifications (user_id, type, match_id, report_id, other_report_id, title, message, is_read, created_at)"
                " VALUES (?, 'match', ?, ?, ?, ?, ?, 0, datetime('now','localtime'))",
                (int(l["user_id"]), match_id, int(l["id"]), int(f["id"]),
                 "Potential match found for your lost item",
                 f"Someone reported a found item that may match: {f['item_name'] or 'an item'}.")
            )
            # notify found owner
            conn.execute(
                "INSERT INTO notifications (user_id, type, match_id, report_id, other_report_id, title, message, is_read, created_at)"
                " VALUES (?, 'match', ?, ?, ?, ?, ?, 0, datetime('now','localtime'))",
                (int(f["user_id"]), match_id, int(f["id"]), int(l["id"]),
                 "Potential match found for your found item",
                 f"Someone reported a lost item that may match: {l['item_name'] or 'an item'}.")
            )
            created += 1
            print(f"created match {match_id} for lost {l['id']} / found {f['id']} score={result['confidence']}")
        except Exception as e:
            print('skip', e)
conn.commit()
conn.close()
print('done', created)
