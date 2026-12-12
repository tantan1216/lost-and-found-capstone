from __future__ import annotations

import csv
import datetime as dt
import functools
import io
import json
import os
import re
import secrets

from flask import Flask, Response, g, jsonify, request, send_from_directory, session  # type: ignore
from werkzeug.security import check_password_hash, generate_password_hash  # type: ignore

from db import BASE_DIR, DB_PATH, connect, init_db
from matcher import compute_match

STATIC_DIR = os.path.join(BASE_DIR, "static")
UPLOAD_DIR = os.path.join(BASE_DIR, "uploads")
SECRET_PATH = os.path.join(BASE_DIR, ".flask_secret")

MAX_PHOTO_BYTES = 3 * 1024 * 1024
VALID_KINDS = ("lost", "found")
VALID_STATUSES = ("open", "matched", "returned", "recovered", "closed")
VALID_MODERATION = ("pending", "approved", "rejected")
VALID_CLAIM_STATUSES = ("pending", "verification", "info_required", "approved", "rejected", "returned")
ADMIN_STATUS_LABELS = {
    "pending_review": "Pending Review",
    "approved": "Approved",
    "potential_match": "Potential Match",
    "claim_pending": "Claim Pending",
    "resolved": "Resolved",
    "rejected": "Rejected",
}
CLAIM_STATUS_LABELS = {
    "pending": "Pending",
    "verification": "Under Verification",
    "info_required": "Additional Information Required",
    "approved": "Approved",
    "rejected": "Rejected",
    "returned": "Released / Returned",
}
MATCH_STATUS_LABELS = {
    "pending": "Pending Review",
    "confirmed": "Confirmed Match",
    "rejected": "Dismissed",
    "invalidated": "Dismissed",
}

IMAGE_TYPES = {
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
}

REPORT_SELECT = (
    "SELECT r.*, u.full_name AS owner_name, u.student_no AS owner_student_no"
    " FROM reports r JOIN users u ON u.id = r.user_id"
)
REPORT_SELECT_ONE = REPORT_SELECT + " WHERE r.id = ? LIMIT 1"


def _load_secret_key() -> bytes:
    secret_key = os.environ.get("SECRET_KEY")
    if secret_key:
        return secret_key.encode("utf-8")

    try:
        with open(SECRET_PATH, "rb") as fh:
            data = fh.read()
        if len(data) >= 32:
            return data
    except OSError:
        pass
    data = secrets.token_bytes(32)
    try:
        with open(SECRET_PATH, "wb") as fh:
            fh.write(data)
    except OSError:
        pass
    return data


app = Flask(__name__, static_folder=STATIC_DIR, static_url_path="/static")
app.config["MAX_CONTENT_LENGTH"] = 10 * 1024 * 1024
app.config["SESSION_COOKIE_HTTPONLY"] = True
app.config["SESSION_COOKIE_SAMESITE"] = "Lax"
app.config["SESSION_COOKIE_SECURE"] = os.environ.get(
    "SESSION_COOKIE_SECURE", "false"
).strip().lower() in {"1", "true", "yes"}
app.config["PERMANENT_SESSION_LIFETIME"] = dt.timedelta(hours=8)
app.secret_key = _load_secret_key()


class ApiFail(Exception):
    def __init__(self, message: str, status: int = 400, extra: dict | None = None):
        super().__init__(message)
        self.message = message
        self.status = status
        self.extra = extra


@app.errorhandler(ApiFail)
def handle_api_fail(err: ApiFail):
    return fail(err.message, err.status, err.extra)


@app.errorhandler(404)
def handle_404(_err):
    return fail("Not found.", 404)


@app.errorhandler(405)
def handle_405(_err):
    return fail("Method not allowed.", 405)


@app.errorhandler(413)
def handle_413(_err):
    return fail("The uploaded file is too large.", 400)


@app.errorhandler(500)
def handle_500(_err):
    return fail("Server error.", 500)


# ---------------------------------------------------------------------------
# Database
# ---------------------------------------------------------------------------

def get_db():
    if "db" not in g:
        conn = connect()
        g.db = conn
    return g.db


@app.teardown_appcontext
def close_db(_exc):
    conn = g.pop("db", None)
    if conn is not None:
        conn.close()


# ---------------------------------------------------------------------------
# Small helpers (mirroring the old PHP helpers)
# ---------------------------------------------------------------------------

def fail(message: str, status: int = 400, extra: dict | None = None):
    payload = {"ok": False, "error": message}
    if extra:
        payload.update(extra)
    return jsonify(payload), status


def ok(payload: dict | None = None):
    data = {"ok": True}
    if payload:
        data.update(payload)
    return jsonify(data)


def json_input() -> dict:
    data = request.get_json(silent=True)
    return data if isinstance(data, dict) else {}


def src_input() -> dict:
    """Form fields for multipart/urlencoded requests, otherwise JSON."""
    if request.form:
        return {key: request.form[key] for key in request.form}
    return json_input()


def sanitize_string(value, max_len: int) -> str:
    text = "" if value is None else str(value)
    text = re.sub(r"[\x00-\x1F\x7F]", "", text).strip()
    return text[:max_len]


def normalize_spaces(value: str) -> str:
    return re.sub(r"\s+", " ", value).strip()


def is_valid_date_ymd(value: str) -> bool:
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", value):
        return False
    try:
        dt.date.fromisoformat(value)
        return True
    except ValueError:
        return False


def today_ymd() -> str:
    return dt.date.today().isoformat()


def now_sql() -> str:
    return dt.datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def make_ref(kind: str) -> str:
    prefix = "F" if kind == "found" else "L"
    date_part = dt.datetime.now().strftime("%Y%m%d")
    return f"LF-{prefix}-{date_part}-{secrets.token_hex(2).upper()}"


STATUS_LABELS = {
    "open": "Open",
    "matched": "Matched",
    "returned": "Returned",
    "recovered": "Recovered",
    "closed": "Closed",
}


def user_public(row) -> dict:
    data = dict(row)
    avatar_path = data.get("avatar_path") or ""
    return {
        "id": int(data["id"]),
        "student_no": data["student_no"],
        "full_name": data["full_name"],
        "role": data["role"],
        "program": data.get("program") or "",
        "contact_info": data.get("contact_info") or "",
        "avatar_path": avatar_path,
        "avatar_url": ("uploads/" + str(avatar_path).lstrip("/")) if avatar_path else "",
        "notify_matches": bool(data.get("notify_matches", 1)),
        "notify_updates": bool(data.get("notify_updates", 1)),
        "is_active": bool(data.get("is_active", 1)),
        "created_at": data.get("created_at") or "",
    }


def _notify_report_status_change(
    db, report_id: int, owner_id: int, item_name: str, new_status: str, actor_id: int
) -> None:
    """Notify a report owner when someone else (e.g., staff) changes its status."""
    if int(owner_id) == int(actor_id):
        return
    pref = db.execute(
        "SELECT notify_updates FROM users WHERE id = ? LIMIT 1", (int(owner_id),)
    ).fetchone()
    if pref is not None and not bool(pref["notify_updates"]):
        return
    label = STATUS_LABELS.get(new_status, new_status.replace("_", " ").title())
    db.execute(
        "INSERT INTO notifications (user_id, type, match_id, report_id, other_report_id, title, message, is_read, created_at)"
        " VALUES (?, 'report', NULL, ?, NULL, ?, ?, 0, ?)",
        (
            int(owner_id),
            int(report_id),
            "Report status updated",
            f'Your report for "{item_name or "your item"}" is now marked as {label}.',
            now_sql(),
        ),
    )


def current_user() -> dict | None:
    user = session.get("user")
    return user if isinstance(user, dict) else None


def csrf_token() -> str:
    token = session.get("csrf_token")
    if not isinstance(token, str) or len(token) < 20:
        token = secrets.token_urlsafe(32)
        session["csrf_token"] = token
    return token


@app.before_request
def enforce_active_session():
    """End sessions for deactivated students and refresh the stored role."""
    if not request.path.startswith("/api/"):
        return None
    if request.path in ("/api/login", "/api/register"):
        return None
    stored = current_user()
    if not stored:
        return None
    row = get_db().execute(
        "SELECT id, role, is_active FROM users WHERE id = ? LIMIT 1",
        (int(stored["id"]),),
    ).fetchone()
    if row is None or not bool(row["is_active"]):
        session.clear()
        if request.path == "/api/me":
            return None
        return fail("This account is deactivated. Please contact the Lost & Found office.", 403)
    if row["role"] != stored.get("role"):
        stored["role"] = row["role"]
        session["user"] = stored
    return None


@app.before_request
def verify_csrf_token():
    """Reject state-changing API calls that are missing the session CSRF token."""
    if request.method not in ("POST", "PUT", "PATCH", "DELETE"):
        return None
    if not request.path.startswith("/api/"):
        return None
    if request.path in ("/api/login", "/api/register"):
        return None
    if not current_user():
        return None
    supplied = request.headers.get("X-CSRF-Token", "")
    expected = session.get("csrf_token", "")
    if not expected or not supplied or not secrets.compare_digest(str(supplied), str(expected)):
        return fail("Your session expired. Please refresh the page and try again.", 403)
    return None


def admin_required(view):
    """Require an active administrator and a CSRF token on state changes."""

    @functools.wraps(view)
    def wrapped(*args, **kwargs):
        user = current_user()
        if not user:
            return fail("Authentication required.", 401)
        if user.get("role") != "admin":
            return fail("Admin access required.", 403)
        if request.method in ("POST", "PUT", "PATCH", "DELETE"):
            supplied = request.headers.get("X-CSRF-Token", "")
            expected = session.get("csrf_token", "")
            if not expected or not supplied or not secrets.compare_digest(str(supplied), str(expected)):
                return fail("Your session expired. Please sign in again.", 403)
        return view(*args, **kwargs)

    return wrapped


def audit_log(
    db,
    admin: dict,
    action: str,
    entity_type: str,
    entity_id,
    description: str,
    previous_value: str | None = None,
    updated_value: str | None = None,
) -> None:
    db.execute(
        "INSERT INTO audit_logs (admin_id, admin_name, action, entity_type, entity_id,"
        " description, previous_value, updated_value, created_at)"
        " VALUES (?,?,?,?,?,?,?,?,?)",
        (
            int(admin["id"]),
            admin.get("full_name") or "Administrator",
            action,
            entity_type,
            None if entity_id is None else str(entity_id),
            description,
            previous_value,
            updated_value,
            now_sql(),
        ),
    )


def notify_user(
    db,
    user_id: int,
    title: str,
    message: str,
    notif_type: str = "system",
    report_id=None,
    other_report_id=None,
    match_id=None,
) -> None:
    db.execute(
        "INSERT INTO notifications (user_id, type, match_id, report_id, other_report_id,"
        " title, message, is_read, created_at) VALUES (?,?,?,?,?,?,?,0,?)",
        (
            int(user_id),
            notif_type,
            match_id,
            report_id,
            other_report_id,
            title[:160],
            message[:1000],
            now_sql(),
        ),
    )


def int_arg(value, default: int, minimum: int = 0, maximum: int = 100000) -> int:
    try:
        number = int(value)
    except (TypeError, ValueError):
        return default
    return max(minimum, min(maximum, number))


def paged(total: int, page: int, per_page: int) -> dict:
    pages = max(1, (total + per_page - 1) // per_page)
    return {"total": total, "page": page, "per_page": per_page, "pages": pages}


def report_display_status(row) -> tuple[str, str]:
    """Return the administrator-facing status key and label for a report."""
    data = dict(row)
    moderation = data.get("moderation_status") or "approved"
    state = data.get("claim_state") or "available"
    status = data.get("status") or "open"
    if moderation == "rejected":
        return "rejected", ADMIN_STATUS_LABELS["rejected"]
    if moderation == "pending":
        return "pending_review", ADMIN_STATUS_LABELS["pending_review"]
    if status in ("returned", "recovered", "closed") or state == "returned":
        return "resolved", ADMIN_STATUS_LABELS["resolved"]
    if state == "claimed":
        return "claim_pending", ADMIN_STATUS_LABELS["claim_pending"]
    if status == "matched" or int(data.get("has_match") or 0):
        return "potential_match", ADMIN_STATUS_LABELS["potential_match"]
    return "approved", ADMIN_STATUS_LABELS["approved"]


def report_row_to_api(row, include_private: bool = False) -> dict:
    data = dict(row)
    photo_path = data.get("photo_path")
    photo_url = ("uploads/" + str(photo_path).lstrip("/")) if photo_path else None

    payload = {
        "id": int(data["id"]),
        "ref": data["ref"],
        "user_id": int(data["user_id"]),
        "owner_name": data.get("owner_name"),
        "owner_student_no": data.get("owner_student_no"),
        "kind": data["kind"],
        "status": data["status"],
        "moderation_status": data.get("moderation_status") or "approved",
        "claim_state": data.get("claim_state") or "available",
        "custody_location": data.get("custody_location") or "",
        "item_name": data["item_name"],
        "category": data["category"],
        "brand": data.get("brand") or "",
        "color": data.get("color") or "",
        "location_area": data["location_area"],
        "location_detail": data["location_detail"],
        "event_date": data["event_date"],
        "description": data.get("description") or "",
        "unique_mark": data.get("unique_mark") or "",
        "photo_path": photo_path,
        "photo_url": photo_url,
        "created_at": data["created_at"],
        "updated_at": data["updated_at"],
        "status_updated_at": data["status_updated_at"],
    }
    admin_status, admin_status_label = report_display_status(data)
    payload["admin_status"] = admin_status
    payload["admin_status_label"] = admin_status_label
    payload["has_match"] = bool(int(data.get("has_match") or 0))
    if include_private:
        payload["contact_info"] = data.get("contact_info") or ""
    return payload


# ---------------------------------------------------------------------------
# Validation + uploads
# ---------------------------------------------------------------------------

def validate_report_payload(src: dict) -> tuple[dict, dict]:
    kind = sanitize_string(src.get("kind"), 10)
    item = normalize_spaces(sanitize_string(src.get("item_name"), 120))
    category = normalize_spaces(sanitize_string(src.get("category"), 80))
    brand = normalize_spaces(sanitize_string(src.get("brand"), 80))
    color = normalize_spaces(sanitize_string(src.get("color"), 40))
    location_area = normalize_spaces(sanitize_string(src.get("location_area"), 120))
    location_detail = normalize_spaces(sanitize_string(src.get("location_detail"), 160))
    event_date = sanitize_string(src.get("event_date"), 20)
    description = sanitize_string(src.get("description"), 1000).strip()
    unique_mark = sanitize_string(src.get("unique_mark"), 500).strip()
    contact_info = sanitize_string(src.get("contact_info"), 160).strip()

    errors: dict[str, str] = {}
    if kind not in VALID_KINDS:
        errors["kind"] = "Invalid report type."
    if not item:
        errors["item_name"] = "Item name is required."
    if not category:
        errors["category"] = "Category is required."
    if not location_area:
        errors["location_area"] = "Location area is required."
    if not location_detail:
        errors["location_detail"] = "Location detail is required."
    if not is_valid_date_ymd(event_date):
        errors["event_date"] = "A valid date is required."
    elif event_date > today_ymd():
        errors["event_date"] = "Date cannot be in the future."
    if not contact_info:
        errors["contact_info"] = "Contact or handover info is required."

    if kind == "found" and not unique_mark:
        errors["unique_mark"] = "A distinct mark is required for found items."
    if kind == "lost" and contact_info:
        email_ok = re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", contact_info) is not None
        phone_ok = re.fullmatch(r"[0-9+()\-\s]{7,20}", contact_info) is not None
        if not email_ok and not phone_ok:
            errors["contact_info"] = "Enter a valid phone number or email address."

    data = {
        "kind": kind,
        "item_name": item,
        "category": category,
        "brand": brand or None,
        "color": color or None,
        "location_area": location_area,
        "location_detail": location_detail,
        "event_date": event_date,
        "description": description or None,
        "unique_mark": unique_mark or None,
        "contact_info": contact_info,
    }
    return data, errors


def sniff_image_mime(data: bytes) -> str | None:
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if len(data) >= 12 and data[0:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    return None


def max_photo_bytes() -> int:
    try:
        row = get_db().execute("SELECT value FROM app_settings WHERE key = 'max_upload_mb' LIMIT 1").fetchone()
        mb = int(row["value"]) if row is not None else 3
    except (OSError, TypeError, ValueError):
        mb = 3
    mb = max(1, min(10, mb))
    return mb * 1024 * 1024


def save_uploaded_photo(file_storage) -> str | None:
    if file_storage is None or not getattr(file_storage, "filename", ""):
        return None

    data = file_storage.read()
    limit = max_photo_bytes()
    if not data:
        raise ApiFail("Photo upload failed.", 400)
    if len(data) > limit:
        raise ApiFail(f"Photo must be less than {limit // (1024 * 1024)} MB.", 400)

    mime = sniff_image_mime(data)
    if mime is None:
        raise ApiFail("Photo must be a JPG, PNG, or WebP image.", 400)

    ext = IMAGE_TYPES[mime]
    name = (
        "photo_"
        + dt.datetime.now().strftime("%Y%m%d_%H%M%S")
        + "_"
        + secrets.token_hex(6)
        + "."
        + ext
    )
    os.makedirs(UPLOAD_DIR, exist_ok=True)
    with open(os.path.join(UPLOAD_DIR, name), "wb") as fh:
        fh.write(data)
    return name


def delete_photo_file(photo_path) -> None:
    if not photo_path:
        return
    name = os.path.basename(str(photo_path))
    full = os.path.join(UPLOAD_DIR, name)
    if os.path.isfile(full):
        try:
            os.remove(full)
        except OSError:
            pass


# ---------------------------------------------------------------------------
# Static frontend
# ---------------------------------------------------------------------------

@app.get("/")
def index():
    return send_from_directory(BASE_DIR, "index.html")


@app.get("/index.html")
def index_html():
    return send_from_directory(BASE_DIR, "index.html")


@app.get("/uploads/<path:filename>")
def uploaded_file(filename: str):
    return send_from_directory(UPLOAD_DIR, filename)


# ---------------------------------------------------------------------------
# Auth endpoints
# ---------------------------------------------------------------------------

@app.post("/api/login")
def login():
    data = json_input() or request.form.to_dict()
    student_no = sanitize_string(data.get("student_no"), 30)
    password = str(data.get("password") or "")

    if not student_no or not password:
        return fail("Student number and password are required.", 422)

    row = get_db().execute(
        "SELECT id, student_no, full_name, role, password_hash, program,"
        " contact_info, avatar_path, notify_matches, notify_updates, is_active, created_at"
        " FROM users WHERE student_no = ? LIMIT 1",
        (student_no,),
    ).fetchone()

    if row is None or not check_password_hash(row["password_hash"], password):
        return fail("Incorrect student number or password.", 401)
    if not bool(row["is_active"]):
        return fail("This account is deactivated. Please contact the Lost & Found office.", 403)

    session.permanent = True
    session["user"] = user_public(row)
    token = csrf_token()
    return ok({"user": session["user"], "csrf_token": token})


@app.post("/api/register")
def register():
    data = json_input() or request.form.to_dict()
    student_no = sanitize_string(data.get("student_no"), 30)
    full_name = normalize_spaces(sanitize_string(data.get("full_name"), 80))
    password = str(data.get("password") or "")
    program = normalize_spaces(sanitize_string(data.get("program"), 80))
    contact_info = sanitize_string(data.get("contact_info"), 160).strip()

    errors: dict[str, str] = {}
    if not re.fullmatch(r"\d{4}-\d{5}", student_no):
        errors["student_no"] = "Student number must look like 2024-00123."
    if len(full_name) < 2:
        errors["full_name"] = "Please enter your full name."
    if len(password) < 6:
        errors["password"] = "Password must be at least 6 characters."
    if errors:
        return fail("Please fix the highlighted fields.", 422, {"fields": errors})

    db = get_db()
    exists = db.execute("SELECT 1 FROM users WHERE student_no = ? LIMIT 1", (student_no,)).fetchone()
    if exists:
        return fail("An account with that student number already exists.", 409)
    db.execute(
        "INSERT INTO users (student_no, full_name, role, password_hash, program, contact_info, is_active)"
        " VALUES (?, ?, 'student', ?, ?, ?, 1)",
        (student_no, full_name, generate_password_hash(password), program or None, contact_info or None),
    )
    db.commit()
    row = db.execute(
        "SELECT id, student_no, full_name, role, program, contact_info, avatar_path,"
        " notify_matches, notify_updates, is_active, created_at FROM users WHERE student_no = ? LIMIT 1",
        (student_no,),
    ).fetchone()
    if row is None:
        return fail("Account created but could not be loaded.", 500)
    session.permanent = True
    session["user"] = user_public(row)
    return ok({"user": session["user"], "csrf_token": csrf_token()})


@app.post("/api/logout")
def logout():
    session.clear()
    return ok({"logged_out": True})


@app.get("/api/me")
def me():
    user = current_user()
    return ok({"authenticated": user is not None, "user": user, "csrf_token": csrf_token() if user else ""})


@app.post("/api/profile/update")
def profile_update():
    user = current_user()
    if not user:
        return fail("Authentication required.", 401)
    data = json_input() or request.form.to_dict()
    full_name = normalize_spaces(sanitize_string(data.get("full_name"), 80))
    program = normalize_spaces(sanitize_string(data.get("program"), 80))
    contact_info = sanitize_string(data.get("contact_info"), 160).strip()
    if not full_name:
        return fail("Full name is required.", 422)
    db = get_db()

    sets = ["full_name = ?", "program = ?", "contact_info = ?"]
    params: list = [full_name, program or None, contact_info or None]
    for key in ("notify_matches", "notify_updates"):
        if key in data:
            raw = data.get(key)
            if isinstance(raw, str):
                enabled = raw.strip().lower() not in ("0", "false", "off", "no", "")
            else:
                enabled = bool(raw)
            sets.append(f"{key} = ?")
            params.append(1 if enabled else 0)
    params.append(int(user["id"]))

    db.execute("UPDATE users SET " + ", ".join(sets) + " WHERE id = ?", tuple(params))
    db.commit()
    row = db.execute(
        "SELECT id, student_no, full_name, role, program, contact_info,"
        " avatar_path, notify_matches, notify_updates FROM users WHERE id = ? LIMIT 1",
        (int(user["id"]),),
    ).fetchone()
    if row is None:
        return fail("Account not found.", 404)
    session["user"] = user_public(row)
    return ok({"user": session["user"]})


@app.post("/api/profile/avatar")
def profile_avatar():
    user = current_user()
    if not user:
        return fail("Authentication required.", 401)
    file = request.files.get("avatar") or request.files.get("photo")
    if file is None or not getattr(file, "filename", ""):
        return fail("Choose an image to upload.", 422)
    new_path = save_uploaded_photo(file)

    db = get_db()
    old = db.execute(
        "SELECT avatar_path FROM users WHERE id = ? LIMIT 1", (int(user["id"]),)
    ).fetchone()
    db.execute(
        "UPDATE users SET avatar_path = ? WHERE id = ?",
        (new_path, int(user["id"])),
    )
    db.commit()
    if old is not None and old["avatar_path"]:
        delete_photo_file(old["avatar_path"])
    row = db.execute(
        "SELECT id, student_no, full_name, role, program, contact_info,"
        " avatar_path, notify_matches, notify_updates FROM users WHERE id = ? LIMIT 1",
        (int(user["id"]),),
    ).fetchone()
    if row is None:
        return fail("Account not found.", 404)
    session["user"] = user_public(row)
    return ok({"user": session["user"]})


@app.post("/api/profile/password")
def profile_password():
    user = current_user()
    if not user:
        return fail("Authentication required.", 401)
    data = json_input() or request.form.to_dict()
    current_password = str(data.get("current_password") or "")
    new_password = str(data.get("new_password") or "")
    if not current_password or not new_password:
        return fail("Current and new password are required.", 422)
    if len(new_password) < 8:
        return fail("New password must be at least 8 characters.", 422)
    db = get_db()
    row = db.execute("SELECT password_hash FROM users WHERE id = ? LIMIT 1", (int(user["id"]),)).fetchone()
    if row is None:
        return fail("Account not found.", 404)
    if not check_password_hash(row["password_hash"], current_password):
        return fail("Current password is incorrect.", 401)
    db.execute("UPDATE users SET password_hash = ? WHERE id = ?", (generate_password_hash(new_password), int(user["id"])))
    db.commit()
    return ok({"updated": True})


# ---------------------------------------------------------------------------
# Reports endpoints
# ---------------------------------------------------------------------------

@app.get("/api/reports/public")
def reports_public():
    status = sanitize_string(request.args.get("status", "all"), 20)
    kind = sanitize_string(request.args.get("kind", "all"), 10)
    category = sanitize_string(request.args.get("category", "all"), 80)
    location = sanitize_string(request.args.get("location", "all"), 120)
    q = normalize_spaces(sanitize_string(request.args.get("q", ""), 120))

    where: list[str] = ["r.moderation_status = 'approved'"]
    params: list = []

    if status and status != "all":
        if status not in VALID_STATUSES:
            return fail("Invalid status filter.", 422)
        where.append("r.status = ?")
        params.append(status)
    else:
        where.append("r.status IN ('open','matched')")

    if kind and kind != "all":
        if kind not in VALID_KINDS:
            return fail("Invalid type filter.", 422)
        where.append("r.kind = ?")
        params.append(kind)

    if category and category != "all":
        where.append("r.category = ?")
        params.append(category)

    if location and location != "all":
        where.append("r.location_area = ?")
        params.append(location)

    if q:
        like = f"%{q}%"
        where.append(
            "(r.item_name LIKE ? OR r.description LIKE ? OR r.brand LIKE ?"
            " OR r.color LIKE ? OR r.location_detail LIKE ? OR r.category LIKE ?"
            " OR r.ref LIKE ?)"
        )
        params.extend([like] * 7)

    sql = (
        "SELECT r.id, r.ref, r.user_id, r.kind, r.status, r.item_name, r.category,"
        " r.brand, r.color, r.location_area, r.location_detail, r.event_date,"
        " r.description, r.unique_mark, r.photo_path, r.created_at, r.updated_at,"
        " r.status_updated_at FROM reports r"
    )
    if where:
        sql += " WHERE " + " AND ".join(where)
    sql += " ORDER BY r.created_at DESC, r.id DESC LIMIT 200"

    rows = get_db().execute(sql, params).fetchall()
    return ok({"reports": [report_row_to_api(row, False) for row in rows]})


@app.get("/api/reports/mine")
def reports_mine():
    user = current_user()
    if not user:
        return fail("Authentication required.", 401)

    rows = get_db().execute(
        REPORT_SELECT
        + " WHERE r.user_id = ? ORDER BY r.created_at DESC, r.id DESC",
        (int(user["id"]),),
    ).fetchall()
    return ok({"reports": [report_row_to_api(row, True) for row in rows]})


@app.get("/api/admin/reports")
@admin_required
def admin_reports():
    args = request.args
    kind = sanitize_string(args.get("kind", "all"), 10)
    status = sanitize_string(args.get("status", "all"), 30)
    category = sanitize_string(args.get("category", "all"), 80)
    location = sanitize_string(args.get("location", "all"), 120)
    q = normalize_spaces(sanitize_string(args.get("q", ""), 120))
    date_from = sanitize_string(args.get("from", ""), 20)
    date_to = sanitize_string(args.get("to", ""), 20)
    sort = sanitize_string(args.get("sort", "newest"), 20)
    page = int_arg(args.get("page"), 1, 1, 100000)
    per_page = int_arg(args.get("per_page"), 10, 5, 100)

    where: list[str] = []
    params: list = []
    if kind in VALID_KINDS:
        where.append("r.kind = ?")
        params.append(kind)
    if category and category != "all":
        where.append("r.category = ?")
        params.append(category)
    if location and location != "all":
        where.append("r.location_area = ?")
        params.append(location)
    if date_from and is_valid_date_ymd(date_from):
        where.append("r.event_date >= ?")
        params.append(date_from)
    if date_to and is_valid_date_ymd(date_to):
        where.append("r.event_date <= ?")
        params.append(date_to)
    if q:
        like = f"%{q}%"
        where.append(
            "(r.item_name LIKE ? OR r.description LIKE ? OR r.brand LIKE ? OR r.color LIKE ?"
            " OR r.location_detail LIKE ? OR r.ref LIKE ? OR u.full_name LIKE ? OR u.student_no LIKE ?)"
        )
        params.extend([like] * 8)

    active_match = (
        "EXISTS (SELECT 1 FROM match_records mr WHERE"
        " (mr.lost_report_id = r.id OR mr.found_report_id = r.id)"
        " AND mr.status IN ('pending','confirmed'))"
    )
    if status == "pending_review":
        where.append("r.moderation_status = 'pending'")
    elif status == "rejected":
        where.append("r.moderation_status = 'rejected'")
    elif status == "resolved":
        where.append("(r.status IN ('returned','recovered','closed') OR r.claim_state = 'returned')")
    elif status == "claim_pending":
        where.append("(r.claim_state = 'claimed' AND r.status NOT IN ('returned','recovered','closed'))")
    elif status == "potential_match":
        where.append(f"(r.moderation_status = 'approved' AND ({active_match} OR r.status = 'matched'))")
    elif status == "approved":
        where.append(
            "r.moderation_status = 'approved' AND r.status IN ('open','matched')"
            " AND r.claim_state = 'available' AND NOT " + active_match
        )
    elif status and status != "all":
        return fail("Invalid status filter.", 422)

    where_sql = (" WHERE " + " AND ".join(where)) if where else ""
    order_sql = " ORDER BY r.created_at ASC, r.id ASC"
    if sort == "oldest":
        order_sql = " ORDER BY r.created_at ASC, r.id ASC"
    elif sort == "updated":
        order_sql = " ORDER BY r.updated_at DESC, r.id DESC"
    elif sort == "newest":
        order_sql = " ORDER BY r.created_at DESC, r.id DESC"
    else:
        return fail("Invalid sort option.", 422)

    db = get_db()
    total = int(
        db.execute(
            "SELECT COUNT(*) FROM reports r JOIN users u ON u.id = r.user_id" + where_sql,
            params,
        ).fetchone()[0]
    )
    rows = db.execute(
        "SELECT r.*, u.full_name AS owner_name, u.student_no AS owner_student_no,"
        f" {active_match} AS has_match,"
        " (SELECT COUNT(*) FROM claims c WHERE c.found_report_id = r.id) AS claims_count,"
        " (SELECT c.status FROM claims c WHERE c.found_report_id = r.id"
        "  ORDER BY c.created_at DESC, c.id DESC LIMIT 1) AS latest_claim_status"
        " FROM reports r JOIN users u ON u.id = r.user_id"
        + where_sql
        + order_sql
        + " LIMIT ? OFFSET ?",
        params + [per_page, (page - 1) * per_page],
    ).fetchall()
    reports = []
    for row in rows:
        payload = report_row_to_api(row, True)
        payload["claims_count"] = int(dict(row).get("claims_count") or 0)
        payload["latest_claim_status"] = dict(row).get("latest_claim_status") or ""
        reports.append(payload)
    return ok({"reports": reports, **paged(total, page, per_page)})


@app.post("/api/reports/create")
def reports_create():
    user = current_user()
    if not user:
        return fail("Authentication required.", 401)

    src = src_input()
    data, errors = validate_report_payload(src)
    if errors:
        return fail("Please fix the highlighted fields.", 422, {"fields": errors})

    photo_path = save_uploaded_photo(request.files.get("photo"))
    if data["kind"] == "found" and not photo_path:
        return fail(
            "A photo is required for found item reports.",
            422,
            {"fields": {"photo": "Please upload a photo."}},
        )

    db = get_db()
    ref = None
    for _ in range(5):
        candidate = make_ref(data["kind"])
        exists = db.execute(
            "SELECT 1 FROM reports WHERE ref = ? LIMIT 1", (candidate,)
        ).fetchone()
        if not exists:
            ref = candidate
            break
    if ref is None:
        return fail("Could not generate a reference ID. Please try again.", 500)

    now = now_sql()
    moderation = "approved" if user.get("role") == "admin" else "pending"
    cur = db.execute(
        "INSERT INTO reports (ref, user_id, kind, status, moderation_status, item_name, category, brand,"
        " color, location_area, location_detail, event_date, description, unique_mark,"
        " contact_info, photo_path, created_at, updated_at, status_updated_at)"
        " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (
            ref,
            int(user["id"]),
            data["kind"],
            "open",
            moderation,
            data["item_name"],
            data["category"],
            data["brand"],
            data["color"],
            data["location_area"],
            data["location_detail"],
            data["event_date"],
            data["description"],
            data["unique_mark"],
            data["contact_info"],
            photo_path,
            now,
            now,
            now,
        ),
    )
    db.commit()

    if moderation == "pending":
        for admin in db.execute("SELECT id FROM users WHERE role = 'admin' AND is_active = 1").fetchall():
            notify_user(
                db,
                int(admin["id"]),
                "New report awaiting review",
                f'A new {data["kind"]} item report for "{data["item_name"]}" was submitted.',
                notif_type="admin",
                report_id=int(cur.lastrowid),
            )
        db.commit()

    row = db.execute(REPORT_SELECT_ONE, (cur.lastrowid,)).fetchone()
    if row is None:
        return fail("Report was created but could not be loaded.", 500)
    try:
        _run_matching_for_new_report(db, row)
        db.commit()
    except Exception:
        db.rollback()
    # Reload row (status may have been changed to matched by matching logic in future; currently not changed)
    row = db.execute(REPORT_SELECT_ONE, (cur.lastrowid,)).fetchone()
    if row is None:
        return fail("Report was created but could not be loaded.", 500)
    return ok({"report": report_row_to_api(row, True)})


@app.post("/api/reports/update")
def reports_update():
    user = current_user()
    if not user:
        return fail("Authentication required.", 401)

    src = src_input()
    try:
        report_id = int(src.get("id") or 0)
    except (TypeError, ValueError):
        report_id = 0
    if report_id <= 0:
        return fail("Report ID is required.", 422)

    db = get_db()
    existing = db.execute(REPORT_SELECT_ONE, (report_id,)).fetchone()
    if existing is None:
        return fail("Report not found.", 404)

    is_admin = user.get("role") == "admin"
    is_owner = int(existing["user_id"]) == int(user["id"])
    if not is_admin and not is_owner:
        return fail("You are not allowed to update this report.", 403)

    # Admin quick status update (JSON or form with just id/status).
    if "status" in src and len(src) <= 3:
        status = sanitize_string(src.get("status"), 20)
        if status not in VALID_STATUSES:
            return fail("Invalid status.", 422)
        now = now_sql()
        db.execute(
            "UPDATE reports SET status = ?, status_updated_at = ?, updated_at = ?"
            " WHERE id = ?",
            (status, now, now, report_id),
        )
        if status != existing["status"]:
            _notify_report_status_change(
                db, report_id, int(existing["user_id"]), existing["item_name"], status, int(user["id"])
            )
    else:
        merged = dict(existing)
        merged.update(src)
        merged["kind"] = existing["kind"]  # kind is immutable
        data, errors = validate_report_payload(merged)
        if errors:
            return fail("Please fix the highlighted fields.", 422, {"fields": errors})

        remove_photo = sanitize_string(src.get("remove_photo", "0"), 5) == "1"
        new_photo = save_uploaded_photo(request.files.get("photo"))
        photo_path = existing["photo_path"]

        if new_photo:
            if photo_path:
                delete_photo_file(photo_path)
            photo_path = new_photo
        elif remove_photo:
            if photo_path:
                delete_photo_file(photo_path)
            photo_path = None

        if existing["kind"] == "found" and not photo_path:
            return fail(
                "A photo is required for found item reports.",
                422,
                {"fields": {"photo": "Please upload a photo."}},
            )

        status = sanitize_string(src.get("status", existing["status"]), 20)
        if status not in VALID_STATUSES:
            return fail("Invalid status.", 422)
        status_changed = status != existing["status"]
        now = now_sql()

        common = (
            data["item_name"],
            data["category"],
            data["brand"],
            data["color"],
            data["location_area"],
            data["location_detail"],
            data["event_date"],
            data["description"],
            data["unique_mark"],
            data["contact_info"],
            photo_path,
            status,
        )
        if status_changed:
            db.execute(
                "UPDATE reports SET item_name = ?, category = ?, brand = ?, color = ?,"
                " location_area = ?, location_detail = ?, event_date = ?, description = ?,"
                " unique_mark = ?, contact_info = ?, photo_path = ?, status = ?,"
                " status_updated_at = ?, updated_at = ? WHERE id = ?",
                common + (now, now, report_id),
            )
        else:
            db.execute(
                "UPDATE reports SET item_name = ?, category = ?, brand = ?, color = ?,"
                " location_area = ?, location_detail = ?, event_date = ?, description = ?,"
                " unique_mark = ?, contact_info = ?, photo_path = ?, status = ?,"
                " updated_at = ? WHERE id = ?",
                common + (now, report_id),
            )
        if status_changed:
            _notify_report_status_change(
                db, report_id, int(existing["user_id"]), data["item_name"], status, int(user["id"])
            )

    db.commit()
    row = db.execute(REPORT_SELECT_ONE, (report_id,)).fetchone()
    if row is None:
        return fail("Report not found after update.", 404)
    try:
        _recompute_matches_for_report(db, row)
        db.commit()
    except Exception:
        db.rollback()
    row = db.execute(REPORT_SELECT_ONE, (report_id,)).fetchone()
    if row is None:
        return fail("Report not found after update.", 404)
    return ok({"report": report_row_to_api(row, True)})


def _invalidate_matches_for_report(db, report_id: int) -> None:
    """Invalidate all pending matches that involve this report and notify involved users."""
    rows = db.execute(
        "SELECT mr.id, mr.lost_report_id, mr.found_report_id FROM match_records mr"
        " WHERE mr.status = 'pending' AND (mr.lost_report_id = ? OR mr.found_report_id = ?)",
        (report_id, report_id),
    ).fetchall()
    for mr in rows:
        mid = int(mr["id"])
        db.execute("UPDATE match_records SET status = 'invalidated', updated_at = ? WHERE id = ?", (now_sql(), mid))
        # mark related unread notifications as read (stale match)
        db.execute(
            "UPDATE notifications SET is_read = 1, read_at = ? WHERE match_id = ? AND is_read = 0",
            (now_sql(), mid),
        )


def _notify_match_owners(db, match_id: int, lost_d: dict, found_d: dict) -> None:
    """Create notifications for a match only if none exist yet for that match."""
    existing = db.execute("SELECT 1 FROM notifications WHERE match_id = ? LIMIT 1", (match_id,)).fetchone()
    if existing:
        return
    lost_owner_id = int(lost_d["user_id"])
    found_owner_id = int(found_d["user_id"])
    notify_title_lost = "Potential match found for your lost item"
    notify_msg_lost = f"Someone reported a found item that may match: {found_d.get('item_name') or 'an item'}."
    notify_title_found = "Potential match found for your found item"
    notify_msg_found = f"Someone reported a lost item that may match: {lost_d.get('item_name') or 'an item'}."

    def _wants_match_alerts(uid: int) -> bool:
        row = db.execute(
            "SELECT notify_matches FROM users WHERE id = ? LIMIT 1", (uid,)
        ).fetchone()
        return bool(row["notify_matches"]) if row is not None else True

    if _wants_match_alerts(lost_owner_id):
        db.execute(
            "INSERT INTO notifications (user_id, type, match_id, report_id, other_report_id, title, message, is_read, created_at)"
            " VALUES (?, 'match', ?, ?, ?, ?, ?, 0, ?)",
            (lost_owner_id, match_id, int(lost_d["id"]), int(found_d["id"]), notify_title_lost, notify_msg_lost, now_sql()),
        )
    if _wants_match_alerts(found_owner_id):
        db.execute(
            "INSERT INTO notifications (user_id, type, match_id, report_id, other_report_id, title, message, is_read, created_at)"
            " VALUES (?, 'match', ?, ?, ?, ?, ?, 0, ?)",
            (found_owner_id, match_id, int(found_d["id"]), int(lost_d["id"]), notify_title_found, notify_msg_found, now_sql()),
        )


def _save_match(db, lost_d: dict, found_d: dict, result: dict) -> int:
    """Insert or reactivate a match record for a pair. Returns the match id."""
    lost_id = int(lost_d["id"])
    found_id = int(found_d["id"])
    conf = float(result["confidence"])
    reasons = str(result["reasons"])
    existing = db.execute(
        "SELECT id, status FROM match_records WHERE lost_report_id = ? AND found_report_id = ? LIMIT 1",
        (lost_id, found_id),
    ).fetchone()
    if existing is not None:
        match_id = int(existing["id"])
        if existing["status"] == "rejected":
            return match_id
        db.execute(
            "UPDATE match_records SET confidence_score = ?, match_reasons = ?, status = 'pending', updated_at = ? WHERE id = ?",
            (conf, reasons, now_sql(), match_id),
        )
    else:
        cur = db.execute(
            "INSERT INTO match_records (lost_report_id, found_report_id, confidence_score, match_reasons, status, created_at, updated_at)"
            " VALUES (?, ?, ?, ?, 'pending', ?, ?)",
            (lost_id, found_id, conf, reasons, now_sql(), now_sql()),
        )
        match_id = int(cur.lastrowid)
    _notify_match_owners(db, match_id, lost_d, found_d)
    return match_id


def _run_matching_for_new_report(db, new_report_row) -> set[int]:
    """Find potential matches for a report. Returns ids of matches still valid."""
    new_data = dict(new_report_row)
    new_id = int(new_data["id"])
    new_kind = new_data["kind"]
    valid_ids: set[int] = set()

    if new_kind not in ("lost", "found"):
        return valid_ids
    if new_data.get("moderation_status") != "approved":
        return valid_ids
    if new_data.get("status") not in ("open", "matched"):
        return valid_ids

    opposite = "found" if new_kind == "lost" else "lost"
    candidates = db.execute(
        REPORT_SELECT + " WHERE r.kind = ? AND r.status IN ('open','matched')"
        " AND r.moderation_status = 'approved' ORDER BY r.created_at DESC",
        (opposite,),
    ).fetchall()

    for cand in candidates:
        cand_data = dict(cand)
        if cand_data.get("moderation_status") != "approved":
            continue
        if int(cand_data["id"]) == new_id:
            continue
        if new_kind == "lost":
            lost_d, found_d = new_data, cand_data
        else:
            lost_d, found_d = cand_data, new_data
        if int(lost_d["user_id"]) == int(found_d["user_id"]):
            continue

        result = compute_match(lost_d, found_d)
        if not result:
            continue
        try:
            match_id = _save_match(db, lost_d, found_d, result)
            valid_ids.add(match_id)
        except Exception:
            continue

    return valid_ids


def _recompute_matches_for_report(db, report_row) -> None:
    """Re-run matching after an edit and invalidate matches that no longer hold."""
    report_id = int(report_row["id"])
    valid_ids = _run_matching_for_new_report(db, report_row)
    rows = db.execute(
        "SELECT id FROM match_records WHERE status = 'pending' AND (lost_report_id = ? OR found_report_id = ?)",
        (report_id, report_id),
    ).fetchall()
    for mr in rows:
        mid = int(mr["id"])
        if mid in valid_ids:
            continue
        db.execute("UPDATE match_records SET status = 'invalidated', updated_at = ? WHERE id = ?", (now_sql(), mid))
        db.execute(
            "UPDATE notifications SET is_read = 1, read_at = ? WHERE match_id = ? AND is_read = 0",
            (now_sql(), mid),
        )


@app.post("/api/reports/delete")
def reports_delete():
    user = current_user()
    if not user:
        return fail("Authentication required.", 401)

    src = src_input()
    try:
        report_id = int(src.get("id") or 0)
    except (TypeError, ValueError):
        report_id = 0
    if report_id <= 0:
        return fail("Report ID is required.", 422)

    db = get_db()
    row = db.execute(
        "SELECT id, user_id, photo_path FROM reports WHERE id = ? LIMIT 1",
        (report_id,),
    ).fetchone()
    if row is None:
        return fail("Report not found.", 404)

    is_admin = user.get("role") == "admin"
    is_owner = int(row["user_id"]) == int(user["id"])
    if not is_admin and not is_owner:
        return fail("You are not allowed to delete this report.", 403)

    _invalidate_matches_for_report(db, report_id)
    db.execute("DELETE FROM reports WHERE id = ?", (report_id,))
    db.commit()
    delete_photo_file(row["photo_path"])
    return ok({"deleted": True, "id": report_id})


# ---------------------------------------------------------------------------
# Notifications
# ---------------------------------------------------------------------------
@app.get("/api/notifications")
def list_notifications():
    user = current_user()
    if not user:
        return fail("Authentication required.", 401)
    db = get_db()
    rows = db.execute(
        "SELECT n.*, mr.status AS match_status,"
        " ro.item_name AS other_item_name, ro.description AS other_item_description,"
        " ro.kind AS other_kind, ro.photo_path AS other_photo_path,"
        " ro.category AS other_category, ro.location_area AS other_location_area,"
        " ro.location_detail AS other_location_detail, ro.event_date AS other_event_date,"
        " ro.ref AS other_ref"
        " FROM notifications n"
        " LEFT JOIN match_records mr ON mr.id = n.match_id"
        " LEFT JOIN reports ro ON ro.id = n.other_report_id"
        " WHERE n.user_id = ? ORDER BY n.created_at DESC, n.id DESC LIMIT 100",
        (int(user["id"]),),
    ).fetchall()
    out = []
    for r in rows:
        d = dict(r)
        other_photo = d.get("other_photo_path")
        out.append({
            "id": int(d["id"]),
            "type": d["type"],
            "match_id": d["match_id"],
            "match_status": d.get("match_status") or "",
            "report_id": d["report_id"],
            "other_report_id": d["other_report_id"],
            "other_item_name": d.get("other_item_name") or "",
            "other_item_description": d.get("other_item_description") or "",
            "other_kind": d.get("other_kind") or "",
            "other_item_photo": ("uploads/" + str(other_photo).lstrip("/")) if other_photo else "",
            "other_category": d.get("other_category") or "",
            "other_location_area": d.get("other_location_area") or "",
            "other_location_detail": d.get("other_location_detail") or "",
            "other_event_date": d.get("other_event_date") or "",
            "other_ref": d.get("other_ref") or "",
            "title": d["title"],
            "message": d["message"],
            "is_read": bool(int(d["is_read"])),
            "created_at": d["created_at"],
        })
    unread = db.execute("SELECT COUNT(*) FROM notifications WHERE user_id = ? AND is_read = 0", (int(user["id"]),)).fetchone()[0]
    return ok({"notifications": out, "unread_count": int(unread)})


@app.post("/api/notifications/read")
def mark_notification_read():
    user = current_user()
    if not user:
        return fail("Authentication required.", 401)
    src = src_input()
    try:
        nid = int(src.get("id") or 0)
    except (TypeError, ValueError):
        nid = 0
    if nid <= 0:
        return fail("Notification ID is required.", 422)
    db = get_db()
    db.execute(
        "UPDATE notifications SET is_read = 1, read_at = ? WHERE id = ? AND user_id = ?",
        (now_sql(), nid, int(user["id"])),
    )
    db.commit()
    return ok({"updated": True})


@app.post("/api/notifications/read-all")
def mark_all_notifications_read():
    user = current_user()
    if not user:
        return fail("Authentication required.", 401)
    db = get_db()
    db.execute(
        "UPDATE notifications SET is_read = 1, read_at = ? WHERE user_id = ? AND is_read = 0",
        (now_sql(), int(user["id"])),
    )
    db.commit()
    return ok({"updated": True})


# ---------------------------------------------------------------------------
# Matches
# ---------------------------------------------------------------------------
@app.get("/api/matches/<int:match_id>")
def get_match(match_id: int):
    user = current_user()
    if not user:
        return fail("Authentication required.", 401)
    db = get_db()
    mr = db.execute(
        "SELECT mr.* FROM match_records mr WHERE mr.id = ? LIMIT 1",
        (match_id,),
    ).fetchone()
    if mr is None:
        return fail("Match not found.", 404)
    mr_d = dict(mr)
    lost = db.execute(REPORT_SELECT_ONE, (mr_d["lost_report_id"],)).fetchone()
    found = db.execute(REPORT_SELECT_ONE, (mr_d["found_report_id"],)).fetchone()
    if lost is None or found is None:
        return fail("Match references missing reports.", 404)
    # Only involved users (owners) or admin can view
    uid = int(user["id"])
    if user.get("role") != "admin" and uid not in (int(lost["user_id"]), int(found["user_id"])):
        return fail("You are not allowed to view this match.", 403)
    return ok({
        "match": {
            "id": int(mr_d["id"]),
            "confidence_score": float(mr_d["confidence_score"]),
            "match_reasons": mr_d.get("match_reasons") or "",
            "status": mr_d["status"],
            "created_at": mr_d["created_at"],
        },
        "lost_report": report_row_to_api(lost, False),
        "found_report": report_row_to_api(found, False),
    })


# ---------------------------------------------------------------------------
# Admin dashboard + reporting
# ---------------------------------------------------------------------------

@app.get("/api/admin/dashboard")
@admin_required
def admin_dashboard():
    db = get_db()

    def count(sql: str, params: tuple = ()) -> int:
        return int(db.execute(sql, params).fetchone()[0])

    stats = {
        "total_lost": count("SELECT COUNT(*) FROM reports WHERE kind = 'lost'"),
        "total_found": count("SELECT COUNT(*) FROM reports WHERE kind = 'found'"),
        "pending_claims": count(
            "SELECT COUNT(*) FROM claims WHERE status IN ('pending','verification','info_required')"
        ),
        "returned_items": count(
            "SELECT COUNT(*) FROM reports WHERE kind = 'found' AND (status = 'returned' OR claim_state = 'returned')"
        ),
        "pending_reports": count("SELECT COUNT(*) FROM reports WHERE moderation_status = 'pending'"),
        "active_students": count("SELECT COUNT(*) FROM users WHERE role = 'student' AND is_active = 1"),
        "potential_matches": count("SELECT COUNT(*) FROM match_records WHERE status = 'pending'"),
        "open_claims": count("SELECT COUNT(*) FROM claims WHERE status IN ('pending','verification','info_required')"),
    }

    activities: list[dict] = []

    def add_activity(kind: str, description: str, created_at: str, status: str, entity_id=None, link=None):
        if not created_at:
            return
        activities.append(
            {
                "type": kind,
                "description": description,
                "created_at": created_at,
                "status": status,
                "status_label": status.replace("_", " ").title(),
                "entity_id": entity_id,
                "link": link,
            }
        )

    for row in db.execute(
        "SELECT r.id, r.kind, r.item_name, r.ref, r.created_at, r.moderation_status"
        " FROM reports r ORDER BY r.created_at DESC, r.id DESC LIMIT 12"
    ).fetchall():
        label = "Lost" if row["kind"] == "lost" else "Found"
        status = "pending_review" if row["moderation_status"] == "pending" else (
            "rejected" if row["moderation_status"] == "rejected" else "approved"
        )
        add_activity(
            "lost_report" if row["kind"] == "lost" else "found_report",
            f'New {label.lower()}-item report: "{row["item_name"]}" ({row["ref"]})',
            row["created_at"],
            status,
            row["id"],
            "lost-found",
        )
    for row in db.execute(
        "SELECT c.id, c.status, c.created_at, r.item_name, u.full_name"
        " FROM claims c JOIN reports r ON r.id = c.found_report_id"
        " JOIN users u ON u.id = c.claimant_user_id"
        " ORDER BY c.created_at DESC, c.id DESC LIMIT 10"
    ).fetchall():
        add_activity(
            "claim",
            f'{row["full_name"]} submitted a claim for "{row["item_name"]}"',
            row["created_at"],
            row["status"],
            row["id"],
            "claims",
        )
    for row in db.execute(
        "SELECT h.id, h.new_status, h.created_at, h.note, r.item_name"
        " FROM claim_history h JOIN claims c ON c.id = h.claim_id"
        " JOIN reports r ON r.id = c.found_report_id"
        " WHERE h.action IN ('status_changed','released','note_added')"
        " ORDER BY h.created_at DESC, h.id DESC LIMIT 10"
    ).fetchall():
        if row["new_status"]:
            add_activity(
                "claim_review",
                f'Claim for "{row["item_name"]}" moved to {CLAIM_STATUS_LABELS.get(row["new_status"], row["new_status"])}',
                row["created_at"],
                row["new_status"],
                None,
                "claims",
            )
    for row in db.execute(
        "SELECT id, item_name, status, status_updated_at FROM reports"
        " WHERE status IN ('returned','recovered') ORDER BY status_updated_at DESC, id DESC LIMIT 10"
    ).fetchall():
        add_activity(
            "returned",
            f'"{row["item_name"]}" was marked as {"returned" if row["status"] == "returned" else "recovered"}',
            row["status_updated_at"],
            "resolved",
            row["id"],
            "lost-found",
        )
    for row in db.execute(
        "SELECT mr.id, mr.status, mr.updated_at, lr.item_name AS lost_name, fr.item_name AS found_name"
        " FROM match_records mr JOIN reports lr ON lr.id = mr.lost_report_id"
        " JOIN reports fr ON fr.id = mr.found_report_id"
        " WHERE mr.status IN ('confirmed','rejected') AND mr.updated_at IS NOT NULL"
        " ORDER BY mr.updated_at DESC, mr.id DESC LIMIT 10"
    ).fetchall():
        add_activity(
            "match",
            f'Match review: "{row["lost_name"]}" and "{row["found_name"]}" marked {MATCH_STATUS_LABELS.get(row["status"], row["status"])}',
            row["updated_at"],
            row["status"],
            row["id"],
            "matches",
        )

    activities.sort(key=lambda item: str(item.get("created_at") or ""), reverse=True)

    monthly = db.execute(
        "SELECT substr(created_at, 1, 7) AS month,"
        " SUM(CASE WHEN kind = 'lost' THEN 1 ELSE 0 END) AS lost,"
        " SUM(CASE WHEN kind = 'found' THEN 1 ELSE 0 END) AS found"
        " FROM reports GROUP BY substr(created_at, 1, 7)"
        " ORDER BY month DESC LIMIT 6"
    ).fetchall()

    return ok(
        {
            "stats": stats,
            "recent_activities": activities[:15],
            "monthly_activity": [dict(row) for row in reversed(monthly)],
            "claim_approval_rate": _claim_approval_rate(db),
            "recovery_rate": _recovery_rate(db),
        }
    )


def _claim_approval_rate(db) -> float:
    row = db.execute(
        "SELECT SUM(CASE WHEN status IN ('approved','returned') THEN 1 ELSE 0 END) AS approved,"
        " SUM(CASE WHEN status IN ('approved','returned','rejected') THEN 1 ELSE 0 END) AS decided"
        " FROM claims"
    ).fetchone()
    decided = int(row["decided"] or 0)
    return round((int(row["approved"] or 0) / decided) * 100, 1) if decided else 0.0


def _recovery_rate(db) -> float:
    row = db.execute(
        "SELECT COUNT(*) AS total,"
        " SUM(CASE WHEN status = 'returned' OR claim_state = 'returned' THEN 1 ELSE 0 END) AS returned"
        " FROM reports WHERE kind = 'found'"
    ).fetchone()
    total = int(row["total"] or 0)
    return round((int(row["returned"] or 0) / total) * 100, 1) if total else 0.0


def _report_detail_row(db, report_id: int):
    active_match = (
        "EXISTS (SELECT 1 FROM match_records mr WHERE"
        " (mr.lost_report_id = r.id OR mr.found_report_id = r.id)"
        " AND mr.status IN ('pending','confirmed'))"
    )
    row = db.execute(
        "SELECT r.*, u.full_name AS owner_name, u.student_no AS owner_student_no,"
        f" {active_match} AS has_match"
        " FROM reports r JOIN users u ON u.id = r.user_id"
        " WHERE r.id = ? LIMIT 1",
        (report_id,),
    ).fetchone()
    if row is None:
        return None
    payload = report_row_to_api(row, True)
    claims = db.execute(
        "SELECT c.*, u.full_name AS claimant_name, u.student_no AS claimant_student_no,"
        " v.full_name AS verifier_name"
        " FROM claims c JOIN users u ON u.id = c.claimant_user_id"
        " LEFT JOIN users v ON v.id = c.verified_by"
        " WHERE c.found_report_id = ? ORDER BY c.created_at DESC, c.id DESC",
        (report_id,),
    ).fetchall()
    payload["claims"] = [dict(claim) for claim in claims]
    payload["matches"] = [
        dict(match)
        for match in db.execute(
            "SELECT mr.*, lr.item_name AS lost_item_name, fr.item_name AS found_item_name"
            " FROM match_records mr JOIN reports lr ON lr.id = mr.lost_report_id"
            " JOIN reports fr ON fr.id = mr.found_report_id"
            " WHERE mr.lost_report_id = ? OR mr.found_report_id = ?"
            " ORDER BY mr.updated_at DESC",
            (report_id, report_id),
        ).fetchall()
    ]
    payload["history"] = [
        dict(item)
        for item in db.execute(
            "SELECT * FROM audit_logs WHERE entity_type = 'report' AND entity_id = ?"
            " ORDER BY created_at DESC, id DESC LIMIT 30",
            (str(report_id),),
        ).fetchall()
    ]
    return payload


@app.get("/api/admin/reports/<int:report_id>")
@admin_required
def admin_report_detail(report_id: int):
    payload = _report_detail_row(get_db(), report_id)
    if payload is None:
        return fail("Report not found.", 404)
    return ok({"report": payload})


@app.post("/api/admin/reports/<int:report_id>/moderate")
@admin_required
def admin_report_moderate(report_id: int):
    admin = current_user()
    src = json_input()
    action = sanitize_string(src.get("action"), 20)
    note = sanitize_string(src.get("note"), 500).strip()
    if action not in ("approve", "reject", "archive", "return"):
        return fail("Invalid moderation action.", 422)

    db = get_db()
    row = db.execute("SELECT * FROM reports WHERE id = ? LIMIT 1", (report_id,)).fetchone()
    if row is None:
        return fail("Report not found.", 404)
    existing = dict(row)
    now = now_sql()
    previous_status = report_display_status(existing)[0]
    try:
        if action == "approve":
            db.execute(
                "UPDATE reports SET moderation_status = 'approved', updated_at = ?, status_updated_at = ?"
                " WHERE id = ?",
                (now, now, report_id),
            )
            notify_user(
                db,
                int(existing["user_id"]),
                "Report approved",
                f'Your report for "{existing["item_name"]}" has been approved and is now visible to the campus community.',
                notif_type="report",
                report_id=report_id,
            )
            updated = db.execute("SELECT * FROM reports WHERE id = ?", (report_id,)).fetchone()
            _run_matching_for_new_report(db, updated)
        elif action == "reject":
            db.execute(
                "UPDATE reports SET moderation_status = 'rejected', updated_at = ?, status_updated_at = ?"
                " WHERE id = ?",
                (now, now, report_id),
            )
            _invalidate_matches_for_report(db, report_id)
            reason = f" Reason: {note}" if note else ""
            notify_user(
                db,
                int(existing["user_id"]),
                "Report rejected",
                f'Your report for "{existing["item_name"]}" was not approved.{reason}',
                notif_type="report",
                report_id=report_id,
            )
        elif action == "archive":
            db.execute(
                "UPDATE reports SET status = 'closed', updated_at = ?, status_updated_at = ? WHERE id = ?",
                (now, now, report_id),
            )
            _invalidate_matches_for_report(db, report_id)
            notify_user(
                db,
                int(existing["user_id"]),
                "Report archived",
                f'Your report for "{existing["item_name"]}" was archived by the Lost & Found office.',
                notif_type="report",
                report_id=report_id,
            )
        else:  # return
            if existing["kind"] == "found":
                db.execute(
                    "UPDATE claims SET status = 'returned', released_at = ?, updated_at = ?"
                    " WHERE found_report_id = ? AND status = 'approved'",
                    (now, now, report_id),
                )
                db.execute(
                    "UPDATE claims SET status = 'rejected', updated_at = ?"
                    " WHERE found_report_id = ? AND status IN ('pending','verification','info_required')",
                    (now, report_id),
                )
                db.execute(
                    "UPDATE reports SET status = 'returned', claim_state = 'returned',"
                    " updated_at = ?, status_updated_at = ? WHERE id = ?",
                    (now, now, report_id),
                )
                claim_rows = db.execute(
                    "SELECT id, claimant_user_id, status FROM claims WHERE found_report_id = ?",
                    (report_id,),
                ).fetchall()
                for claim in claim_rows:
                    db.execute(
                        "INSERT INTO claim_history (claim_id, actor_id, action, previous_status, new_status, note, created_at)"
                        " VALUES (?, ?, 'released', NULL, ?, ?, ?)",
                        (
                            int(claim["id"]),
                            int(admin["id"]),
                            claim["status"],
                            "Item released by administrator.",
                            now,
                        ),
                    )
                    notify_user(
                        db,
                        int(claim["claimant_user_id"]),
                        "Item released",
                        f'The found item you claimed has been officially released / returned.',
                        notif_type="claim",
                        report_id=report_id,
                    )
            else:
                db.execute(
                    "UPDATE reports SET status = 'recovered', updated_at = ?, status_updated_at = ?"
                    " WHERE id = ?",
                    (now, now, report_id),
                )
                notify_user(
                    db,
                    int(existing["user_id"]),
                    "Item recovered",
                    f'Your lost-item report for "{existing["item_name"]}" has been marked as recovered.',
                    notif_type="report",
                    report_id=report_id,
                )
            for match in db.execute(
                "SELECT id FROM match_records WHERE lost_report_id = ? OR found_report_id = ?",
                (report_id, report_id),
            ).fetchall():
                db.execute(
                    "INSERT INTO match_reviews (match_id, admin_id, action, previous_status, new_status, note, created_at)"
                    " VALUES (?, ?, 'resolved', NULL, 'resolved', ?, ?)",
                    (int(match["id"]), int(admin["id"]), note or "Item resolved.", now),
                )
        new_status = report_display_status(
            db.execute("SELECT * FROM reports WHERE id = ?", (report_id,)).fetchone()
        )[0]
        audit_log(
            db,
            admin,
            action,
            "report",
            report_id,
            f"{action.title()} report {existing['ref']} ({existing['item_name']})",
            previous_status,
            new_status,
        )
        db.commit()
    except Exception:
        db.rollback()
        raise
    payload = _report_detail_row(db, report_id)
    return ok({"report": payload, "action": action})


@app.post("/api/admin/reports/<int:report_id>/update")
@admin_required
def admin_report_update(report_id: int):
    admin = current_user()
    src = src_input()
    db = get_db()
    existing = db.execute(
        "SELECT r.*, u.full_name AS owner_name, u.student_no AS owner_student_no, 0 AS has_match"
        " FROM reports r JOIN users u ON u.id = r.user_id WHERE r.id = ? LIMIT 1",
        (report_id,),
    ).fetchone()
    if existing is None:
        return fail("Report not found.", 404)
    existing_d = dict(existing)
    merged = dict(existing_d)
    merged.update(src)
    merged["kind"] = existing_d["kind"]
    data, errors = validate_report_payload(merged)
    if errors:
        return fail("Please fix the highlighted fields.", 422, {"fields": errors})

    remove_photo = sanitize_string(src.get("remove_photo", "0"), 5) == "1"
    new_photo = save_uploaded_photo(request.files.get("photo"))
    photo_path = existing_d["photo_path"]
    if new_photo:
        if photo_path:
            delete_photo_file(photo_path)
        photo_path = new_photo
    elif remove_photo:
        if photo_path:
            delete_photo_file(photo_path)
        photo_path = None
    if existing_d["kind"] == "found" and not photo_path:
        return fail(
            "A photo is required for found item reports.",
            422,
            {"fields": {"photo": "Please upload a photo."}},
        )

    custody = sanitize_string(src.get("custody_location", existing_d.get("custody_location") or ""), 160).strip()
    now = now_sql()
    try:
        db.execute(
            "UPDATE reports SET item_name = ?, category = ?, brand = ?, color = ?,"
            " location_area = ?, location_detail = ?, event_date = ?, description = ?,"
            " unique_mark = ?, contact_info = ?, photo_path = ?, custody_location = ?,"
            " updated_at = ? WHERE id = ?",
            (
                data["item_name"],
                data["category"],
                data["brand"],
                data["color"],
                data["location_area"],
                data["location_detail"],
                data["event_date"],
                data["description"],
                data["unique_mark"],
                data["contact_info"],
                photo_path,
                custody or None,
                now,
                report_id,
            ),
        )
        audit_log(
            db,
            admin,
            "update",
            "report",
            report_id,
            f"Edited report {existing_d['ref']} ({existing_d['item_name']})",
            existing_d["item_name"],
            data["item_name"],
        )
        db.commit()
        updated = db.execute(
            "SELECT r.*, u.full_name AS owner_name, u.student_no AS owner_student_no, 0 AS has_match"
            " FROM reports r JOIN users u ON u.id = r.user_id WHERE r.id = ?",
            (report_id,),
        ).fetchone()
        _recompute_matches_for_report(db, updated)
        db.commit()
    except Exception:
        db.rollback()
        raise
    return ok({"report": _report_detail_row(db, report_id)})


# ---------------------------------------------------------------------------
# Admin analytics
# ---------------------------------------------------------------------------

def _analytics_range(args):
    period = sanitize_string(args.get("period", "month"), 20)
    today = dt.date.today()
    if period == "today":
        start = end = today
    elif period == "week":
        start = today - dt.timedelta(days=6)
        end = today
    elif period == "year":
        start = dt.date(today.year, 1, 1)
        end = today
    elif period == "custom":
        start_raw = sanitize_string(args.get("from", ""), 20)
        end_raw = sanitize_string(args.get("to", ""), 20)
        if not is_valid_date_ymd(start_raw) or not is_valid_date_ymd(end_raw):
            raise ApiFail("Choose a valid custom date range.", 422)
        start = dt.date.fromisoformat(start_raw)
        end = dt.date.fromisoformat(end_raw)
        if start > end:
            raise ApiFail("The start date must be before the end date.", 422)
    else:
        period = "month"
        start = today.replace(day=1)
        end = today
    return period, start.isoformat(), end.isoformat()


@app.get("/api/admin/analytics")
@admin_required
def admin_analytics():
    period, start, end = _analytics_range(request.args)
    db = get_db()
    date_clause = "date(created_at) BETWEEN ? AND ?"
    params = (start, end)

    def count(sql: str, extra: tuple = ()) -> int:
        return int(db.execute(sql, extra).fetchone()[0])

    total_lost = count(f"SELECT COUNT(*) FROM reports WHERE kind = 'lost' AND {date_clause}", params)
    total_found = count(f"SELECT COUNT(*) FROM reports WHERE kind = 'found' AND {date_clause}", params)
    returned_found = count(
        f"SELECT COUNT(*) FROM reports WHERE kind = 'found' AND (status = 'returned' OR claim_state = 'returned') AND {date_clause}",
        params,
    )
    recovered_lost = count(
        f"SELECT COUNT(*) FROM reports WHERE kind = 'lost' AND status = 'recovered' AND {date_clause}",
        params,
    )
    unclaimed = count(
        f"SELECT COUNT(*) FROM reports WHERE kind = 'found' AND moderation_status = 'approved'"
        f" AND claim_state = 'available' AND status NOT IN ('returned') AND {date_clause}",
        params,
    )
    claim_row = db.execute(
        f"SELECT COUNT(*) AS total,"
        " SUM(CASE WHEN status IN ('approved','returned') THEN 1 ELSE 0 END) AS approved,"
        " SUM(CASE WHEN status IN ('approved','returned','rejected') THEN 1 ELSE 0 END) AS decided"
        f" FROM claims WHERE {date_clause}",
        params,
    ).fetchone()
    total_claims = int(claim_row["total"] or 0)
    approved_claims = int(claim_row["approved"] or 0)
    decided_claims = int(claim_row["decided"] or 0)
    approval_rate = round((approved_claims / decided_claims) * 100, 1) if decided_claims else 0.0
    recovery_rate = round((returned_found / total_found) * 100, 1) if total_found else 0.0

    monthly = db.execute(
        "SELECT substr(created_at, 1, 7) AS month,"
        " SUM(CASE WHEN kind = 'lost' THEN 1 ELSE 0 END) AS lost,"
        " SUM(CASE WHEN kind = 'found' THEN 1 ELSE 0 END) AS found"
        " FROM reports WHERE date(created_at) BETWEEN ? AND ?"
        " GROUP BY substr(created_at, 1, 7) ORDER BY month ASC",
        params,
    ).fetchall()

    lost_categories = db.execute(
        "SELECT category, COUNT(*) AS total FROM reports WHERE kind = 'lost'"
        " AND date(created_at) BETWEEN ? AND ? GROUP BY category ORDER BY total DESC LIMIT 8",
        params,
    ).fetchall()
    found_categories = db.execute(
        "SELECT category, COUNT(*) AS total FROM reports WHERE kind = 'found'"
        " AND date(created_at) BETWEEN ? AND ? GROUP BY category ORDER BY total DESC LIMIT 8",
        params,
    ).fetchall()
    claim_statuses = db.execute(
        "SELECT status, COUNT(*) AS total FROM claims WHERE date(created_at) BETWEEN ? AND ?"
        " GROUP BY status ORDER BY total DESC",
        params,
    ).fetchall()

    return ok(
        {
            "period": period,
            "from": start,
            "to": end,
            "stats": {
                "total_lost": total_lost,
                "total_found": total_found,
                "returned_items": returned_found,
                "recovered_lost": recovered_lost,
                "unclaimed_items": unclaimed,
                "total_claims": total_claims,
                "approved_claims": approved_claims,
                "claim_approval_rate": approval_rate,
                "recovery_rate": recovery_rate,
            },
            "monthly_activity": [dict(row) for row in monthly],
            "lost_categories": [dict(row) for row in lost_categories],
            "found_categories": [dict(row) for row in found_categories],
            "claim_statuses": [dict(row) for row in claim_statuses],
        }
    )


# ---------------------------------------------------------------------------
# Admin potential matches
# ---------------------------------------------------------------------------

def _match_report_payload(prefix: str, row: dict, kind: str) -> dict:
    photo = row.get(f"{prefix}_photo_path")
    return {
        "id": int(row[f"{prefix}_id"]),
        "ref": row.get(f"{prefix}_ref") or "",
        "kind": kind,
        "status": row.get(f"{prefix}_status") or "open",
        "moderation_status": row.get(f"{prefix}_moderation") or "approved",
        "claim_state": row.get(f"{prefix}_claim_state") or "available",
        "item_name": row.get(f"{prefix}_item_name") or "",
        "category": row.get(f"{prefix}_category") or "",
        "brand": row.get(f"{prefix}_brand") or "",
        "color": row.get(f"{prefix}_color") or "",
        "location_area": row.get(f"{prefix}_location_area") or "",
        "location_detail": row.get(f"{prefix}_location_detail") or "",
        "event_date": row.get(f"{prefix}_event_date") or "",
        "description": row.get(f"{prefix}_description") or "",
        "unique_mark": row.get(f"{prefix}_unique_mark") or "",
        "photo_path": photo,
        "photo_url": ("uploads/" + str(photo).lstrip("/")) if photo else "",
        "owner_name": row.get(f"{prefix}_owner_name") or "",
        "owner_student_no": row.get(f"{prefix}_owner_student_no") or "",
    }


def _match_rows(db, q: str = ""):
    sql = (
        "SELECT mr.id, mr.lost_report_id, mr.found_report_id, mr.confidence_score,"
        " mr.match_reasons, mr.status, mr.created_at, mr.updated_at,"
        " lr.id AS lr_id, lr.ref AS lr_ref, lr.status AS lr_status,"
        " lr.moderation_status AS lr_moderation, lr.claim_state AS lr_claim_state,"
        " lr.item_name AS lr_item_name, lr.category AS lr_category, lr.brand AS lr_brand,"
        " lr.color AS lr_color, lr.location_area AS lr_location_area,"
        " lr.location_detail AS lr_location_detail, lr.event_date AS lr_event_date,"
        " lr.description AS lr_description, lr.unique_mark AS lr_unique_mark,"
        " lr.photo_path AS lr_photo_path, lu.full_name AS lr_owner_name,"
        " lu.student_no AS lr_owner_student_no,"
        " fr.id AS fr_id, fr.ref AS fr_ref, fr.status AS fr_status,"
        " fr.moderation_status AS fr_moderation, fr.claim_state AS fr_claim_state,"
        " fr.item_name AS fr_item_name, fr.category AS fr_category, fr.brand AS fr_brand,"
        " fr.color AS fr_color, fr.location_area AS fr_location_area,"
        " fr.location_detail AS fr_location_detail, fr.event_date AS fr_event_date,"
        " fr.description AS fr_description, fr.unique_mark AS fr_unique_mark,"
        " fr.photo_path AS fr_photo_path, fu.full_name AS fr_owner_name,"
        " fu.student_no AS fr_owner_student_no,"
        " (SELECT c.id FROM claims c WHERE c.found_report_id = fr.id"
        "  ORDER BY c.created_at DESC, c.id DESC LIMIT 1) AS claim_id,"
        " (SELECT c.status FROM claims c WHERE c.found_report_id = fr.id"
        "  ORDER BY c.created_at DESC, c.id DESC LIMIT 1) AS claim_status"
        " FROM match_records mr"
        " JOIN reports lr ON lr.id = mr.lost_report_id"
        " JOIN reports fr ON fr.id = mr.found_report_id"
        " JOIN users lu ON lu.id = lr.user_id"
        " JOIN users fu ON fu.id = fr.user_id"
    )
    params: list = []
    if q:
        like = f"%{q}%"
        sql += (
            " WHERE lr.item_name LIKE ? OR fr.item_name LIKE ? OR lr.ref LIKE ?"
            " OR fr.ref LIKE ? OR lu.full_name LIKE ? OR fu.full_name LIKE ?"
        )
        params = [like] * 6
    sql += " ORDER BY mr.created_at DESC, mr.id DESC"
    return db.execute(sql, params).fetchall()


def _match_display(row: dict) -> tuple[str, str]:
    found_status = row.get("fr_status") or ""
    lost_status = row.get("lr_status") or ""
    claim_status = row.get("claim_status") or ""
    if found_status in ("returned", "recovered", "closed") or lost_status in ("returned", "recovered", "closed"):
        return "resolved", "Resolved"
    if claim_status in ("pending", "verification", "info_required", "approved"):
        return "claim_submitted", "Claim Submitted"
    if row.get("status") == "confirmed":
        return "confirmed", "Confirmed Match"
    if row.get("status") == "pending":
        return "pending", "Pending Review"
    return "dismissed", "Dismissed"


def _match_payload(row) -> dict:
    data = dict(row)
    display_status, display_label = _match_display(data)
    return {
        "id": int(data["id"]),
        "confidence_score": float(data["confidence_score"] or 0),
        "match_reasons": data.get("match_reasons") or "",
        "status": data["status"],
        "display_status": display_status,
        "display_status_label": display_label,
        "claim_id": data.get("claim_id"),
        "claim_status": data.get("claim_status") or "",
        "claim_status_label": CLAIM_STATUS_LABELS.get(data.get("claim_status") or "", ""),
        "created_at": data["created_at"],
        "updated_at": data["updated_at"],
        "lost_report": _match_report_payload("lr", data, "lost"),
        "found_report": _match_report_payload("fr", data, "found"),
    }


@app.get("/api/admin/matches")
@admin_required
def admin_matches():
    db = get_db()
    q = normalize_spaces(sanitize_string(request.args.get("q", ""), 120))
    status = sanitize_string(request.args.get("status", "all"), 30)
    page = int_arg(request.args.get("page"), 1, 1, 100000)
    per_page = int_arg(request.args.get("per_page"), 10, 5, 100)

    rows = [_match_payload(row) for row in _match_rows(db, q)]
    counts: dict[str, int] = {}
    for match in rows:
        counts[match["display_status"]] = counts.get(match["display_status"], 0) + 1
    if status and status != "all":
        if status not in ("pending", "confirmed", "dismissed", "claim_submitted", "resolved"):
            return fail("Invalid match status filter.", 422)
        rows = [match for match in rows if match["display_status"] == status]
    total = len(rows)
    start = (page - 1) * per_page
    return ok(
        {
            "matches": rows[start : start + per_page],
            "counts": counts,
            **paged(total, page, per_page),
        }
    )


@app.get("/api/admin/matches/<int:match_id>")
@admin_required
def admin_match_detail(match_id: int):
    db = get_db()
    rows = _match_rows(db)
    for row in rows:
        if int(row["id"]) == match_id:
            payload = _match_payload(row)
            payload["reviews"] = [
                dict(review)
                for review in db.execute(
                    "SELECT r.*, u.full_name AS admin_name FROM match_reviews r"
                    " LEFT JOIN users u ON u.id = r.admin_id"
                    " WHERE r.match_id = ? ORDER BY r.created_at DESC, r.id DESC",
                    (match_id,),
                ).fetchall()
            ]
            return ok({"match": payload})
    return fail("Match not found.", 404)


@app.post("/api/admin/matches/<int:match_id>/decision")
@admin_required
def admin_match_decision(match_id: int):
    admin = current_user()
    src = json_input()
    decision = sanitize_string(src.get("decision"), 20)
    note = sanitize_string(src.get("note"), 500).strip()
    if decision not in ("confirm", "dismiss", "reopen"):
        return fail("Invalid match decision.", 422)
    db = get_db()
    row = db.execute("SELECT * FROM match_records WHERE id = ? LIMIT 1", (match_id,)).fetchone()
    if row is None:
        return fail("Match not found.", 404)
    previous = row["status"]
    now = now_sql()
    new_status = {"confirm": "confirmed", "dismiss": "rejected", "reopen": "pending"}[decision]
    try:
        db.execute(
            "UPDATE match_records SET status = ?, updated_at = ? WHERE id = ?",
            (new_status, now, match_id),
        )
        db.execute(
            "INSERT INTO match_reviews (match_id, admin_id, action, previous_status, new_status, note, created_at)"
            " VALUES (?,?,?,?,?,?,?)",
            (match_id, int(admin["id"]), decision, previous, new_status, note or None, now),
        )
        lost = db.execute("SELECT * FROM reports WHERE id = ? LIMIT 1", (int(row["lost_report_id"]),)).fetchone()
        found = db.execute("SELECT * FROM reports WHERE id = ? LIMIT 1", (int(row["found_report_id"]),)).fetchone()
        if lost is None or found is None:
            return fail("This match references reports that no longer exist.", 404)

        if decision == "confirm":
            db.execute(
                "UPDATE reports SET status = CASE WHEN status = 'open' THEN 'matched' ELSE status END,"
                " updated_at = ?, status_updated_at = ? WHERE id IN (?, ?)",
                (now, now, int(lost["id"]), int(found["id"])),
            )
            existing = db.execute(
                "SELECT 1 FROM notifications WHERE match_id = ? AND title LIKE '%confirmed%' LIMIT 1",
                (match_id,),
            ).fetchone()
            if not existing:
                notify_user(
                    db,
                    int(lost["user_id"]),
                    "Match confirmed by the Lost & Found office",
                    f'A potential match between your lost item "{lost["item_name"]}" and a found item was confirmed. Please coordinate with the office for verification.',
                    notif_type="match",
                    report_id=int(lost["id"]),
                    other_report_id=int(found["id"]),
                    match_id=match_id,
                )
                notify_user(
                    db,
                    int(found["user_id"]),
                    "Match confirmed by the Lost & Found office",
                    f'A potential match involving the found item "{found["item_name"]}" was confirmed. The office will coordinate the claim process.',
                    notif_type="match",
                    report_id=int(found["id"]),
                    other_report_id=int(lost["id"]),
                    match_id=match_id,
                )
        elif decision == "dismiss":
            for report in (lost, found):
                other = db.execute(
                    "SELECT 1 FROM match_records WHERE status IN ('pending','confirmed')"
                    " AND id != ? AND (lost_report_id = ? OR found_report_id = ?) LIMIT 1",
                    (match_id, int(report["id"]), int(report["id"])),
                ).fetchone()
                if other is None and report["status"] == "matched":
                    db.execute(
                        "UPDATE reports SET status = 'open', updated_at = ?, status_updated_at = ? WHERE id = ?",
                        (now, now, int(report["id"])),
                    )
        audit_log(
            db,
            admin,
            decision,
            "match",
            match_id,
            f"{decision.title()} match #{match_id} ({lost['item_name']} / {found['item_name']})",
            previous,
            new_status,
        )
        db.commit()
    except Exception:
        db.rollback()
        raise
    return ok({"match_id": match_id, "status": new_status})


# ---------------------------------------------------------------------------
# Admin claims
# ---------------------------------------------------------------------------

def _claim_rows(db, where: str = "", params: tuple = ()):
    return db.execute(
        "SELECT c.*, u.full_name AS claimant_name, u.student_no AS claimant_student_no,"
        " u.program AS claimant_program, u.contact_info AS claimant_contact,"
        " v.full_name AS verifier_name,"
        " fr.item_name AS found_item_name, fr.ref AS found_ref, fr.photo_path AS found_photo,"
        " fr.category AS found_category, fr.location_area AS found_location_area,"
        " fr.location_detail AS found_location_detail, fr.event_date AS found_event_date,"
        " fr.status AS found_status, fr.claim_state AS found_claim_state,"
        " fr.custody_location AS found_custody,"
        " lr.item_name AS lost_item_name, lr.ref AS lost_ref, lr.event_date AS lost_event_date,"
        " lr.description AS lost_description"
        " FROM claims c JOIN users u ON u.id = c.claimant_user_id"
        " JOIN reports fr ON fr.id = c.found_report_id"
        " LEFT JOIN reports lr ON lr.id = c.lost_report_id"
        " LEFT JOIN users v ON v.id = c.verified_by"
        + where
        + " ORDER BY CASE c.status WHEN 'pending' THEN 0 WHEN 'verification' THEN 1"
        " WHEN 'info_required' THEN 2 WHEN 'approved' THEN 3 ELSE 4 END,"
        " c.created_at DESC, c.id DESC",
        params,
    ).fetchall()


def _claim_payload(row) -> dict:
    data = dict(row)
    photo = data.get("found_photo")
    return {
        "id": int(data["id"]),
        "status": data["status"],
        "status_label": CLAIM_STATUS_LABELS.get(data["status"], data["status"]),
        "explanation": data.get("explanation") or "",
        "identifying_details": data.get("identifying_details") or "",
        "internal_notes": data.get("internal_notes") or "",
        "created_at": data["created_at"],
        "updated_at": data["updated_at"],
        "verified_at": data.get("verified_at"),
        "released_at": data.get("released_at"),
        "verifier_name": data.get("verifier_name") or "",
        "claimant": {
            "id": int(data["claimant_user_id"]),
            "full_name": data.get("claimant_name") or "",
            "student_no": data.get("claimant_student_no") or "",
            "program": data.get("claimant_program") or "",
            "contact_info": data.get("claimant_contact") or "",
        },
        "found_report": {
            "id": int(data["found_report_id"]),
            "item_name": data.get("found_item_name") or "",
            "ref": data.get("found_ref") or "",
            "photo_path": photo,
            "photo_url": ("uploads/" + str(photo).lstrip("/")) if photo else "",
            "category": data.get("found_category") or "",
            "location_area": data.get("found_location_area") or "",
            "location_detail": data.get("found_location_detail") or "",
            "event_date": data.get("found_event_date") or "",
            "status": data.get("found_status") or "",
            "claim_state": data.get("found_claim_state") or "",
            "custody_location": data.get("found_custody") or "",
        },
        "lost_report": {
            "id": int(data["lost_report_id"]) if data.get("lost_report_id") else None,
            "item_name": data.get("lost_item_name") or "",
            "ref": data.get("lost_ref") or "",
            "event_date": data.get("lost_event_date") or "",
            "description": data.get("lost_description") or "",
        }
        if data.get("lost_report_id")
        else None,
    }


@app.get("/api/admin/claims")
@admin_required
def admin_claims():
    db = get_db()
    status = sanitize_string(request.args.get("status", "all"), 30)
    q = normalize_spaces(sanitize_string(request.args.get("q", ""), 120))
    page = int_arg(request.args.get("page"), 1, 1, 100000)
    per_page = int_arg(request.args.get("per_page"), 10, 5, 100)

    where: list[str] = []
    params: list = []
    if status and status != "all":
        if status not in VALID_CLAIM_STATUSES:
            return fail("Invalid claim status filter.", 422)
        where.append("c.status = ?")
        params.append(status)
    if q:
        like = f"%{q}%"
        where.append(
            "(u.full_name LIKE ? OR u.student_no LIKE ? OR fr.item_name LIKE ?"
            " OR fr.ref LIKE ? OR c.explanation LIKE ?)"
        )
        params.extend([like] * 5)
    where_sql = (" WHERE " + " AND ".join(where)) if where else ""

    all_claims = [_claim_payload(row) for row in _claim_rows(db, where_sql, tuple(params))]
    counts = {key: 0 for key in VALID_CLAIM_STATUSES}
    for claim in all_claims:
        counts[claim["status"]] = counts.get(claim["status"], 0) + 1
    total = len(all_claims)
    start = (page - 1) * per_page
    return ok(
        {
            "claims": all_claims[start : start + per_page],
            "counts": counts,
            "summary": {
                "pending": counts.get("pending", 0)
                + counts.get("verification", 0)
                + counts.get("info_required", 0),
                "approved": counts.get("approved", 0),
                "rejected": counts.get("rejected", 0),
                "returned": counts.get("returned", 0),
            },
            **paged(total, page, per_page),
        }
    )


@app.get("/api/admin/claims/<int:claim_id>")
@admin_required
def admin_claim_detail(claim_id: int):
    db = get_db()
    rows = _claim_rows(db, " WHERE c.id = ?", (claim_id,))
    if not rows:
        return fail("Claim not found.", 404)
    payload = _claim_payload(rows[0])
    payload["history"] = [
        dict(item)
        for item in db.execute(
            "SELECT h.*, u.full_name AS actor_name FROM claim_history h"
            " LEFT JOIN users u ON u.id = h.actor_id"
            " WHERE h.claim_id = ? ORDER BY h.created_at DESC, h.id DESC",
            (claim_id,),
        ).fetchall()
    ]
    payload["report"] = _report_detail_row(db, int(payload["found_report"]["id"]))
    return ok({"claim": payload})


@app.post("/api/admin/claims/<int:claim_id>/status")
@admin_required
def admin_claim_status(claim_id: int):
    admin = current_user()
    src = json_input()
    new_status = sanitize_string(src.get("status", ""), 30)
    note = sanitize_string(src.get("note"), 1000).strip()
    internal_notes = sanitize_string(src.get("internal_notes"), 2000).strip()
    if new_status and new_status not in VALID_CLAIM_STATUSES:
        return fail("Invalid claim status.", 422)

    db = get_db()
    claim = db.execute("SELECT * FROM claims WHERE id = ? LIMIT 1", (claim_id,)).fetchone()
    if claim is None:
        return fail("Claim not found.", 404)
    existing = dict(claim)
    now = now_sql()
    target = new_status or existing["status"]

    if target in ("approved", "returned"):
        conflict = db.execute(
            "SELECT id FROM claims WHERE found_report_id = ? AND status IN ('approved','returned')"
            " AND id != ? LIMIT 1",
            (int(existing["found_report_id"]), claim_id),
        ).fetchone()
        if conflict is not None:
            return fail("Another claim for this item has already been approved or released.", 409)
        found_row = db.execute(
            "SELECT status, claim_state FROM reports WHERE id = ? LIMIT 1",
            (int(existing["found_report_id"]),),
        ).fetchone()
        if found_row is None:
            return fail("The claimed item no longer exists.", 404)
        if found_row["status"] in ("returned", "recovered", "closed") or found_row["claim_state"] == "returned":
            return fail("This item has already been released or is no longer claimable.", 409)
    if target == "returned" and existing["status"] != "approved":
        return fail("Approve the claim before marking the item as released.", 422)

    try:
        updates = ["status = ?", "updated_at = ?"]
        params: list = [target, now]
        if internal_notes:
            updates.append("internal_notes = ?")
            params.append(internal_notes)
        if target in ("verification", "approved", "rejected"):
            updates.extend(["verified_by = ?", "verified_at = ?"])
            params.extend([int(admin["id"]), now])
        if target == "returned":
            updates.append("released_at = ?")
            params.append(now)
        params.append(claim_id)
        db.execute("UPDATE claims SET " + ", ".join(updates) + " WHERE id = ?", tuple(params))

        if target in ("approved", "returned"):
            db.execute(
                "UPDATE reports SET claim_state = ?, updated_at = ?, status_updated_at = ? WHERE id = ?",
                ("returned" if target == "returned" else "claimed", now, now, int(existing["found_report_id"])),
            )
        elif target in ("rejected",):
            other = db.execute(
                "SELECT 1 FROM claims WHERE found_report_id = ? AND status IN ('approved','returned')"
                " AND id != ? LIMIT 1",
                (int(existing["found_report_id"]), claim_id),
            ).fetchone()
            if other is None:
                db.execute(
                    "UPDATE reports SET claim_state = 'available', updated_at = ? WHERE id = ?",
                    (now, int(existing["found_report_id"])),
                )
        elif target in ("pending", "verification", "info_required"):
            db.execute(
                "UPDATE reports SET claim_state = 'claimed', updated_at = ? WHERE id = ?"
                " AND claim_state != 'returned'",
                (now, int(existing["found_report_id"])),
            )

        if target == "returned":
            db.execute(
                "UPDATE reports SET status = 'returned', claim_state = 'returned',"
                " updated_at = ?, status_updated_at = ? WHERE id = ?",
                (now, now, int(existing["found_report_id"])),
            )
            if existing.get("lost_report_id"):
                db.execute(
                    "UPDATE reports SET status = 'recovered', updated_at = ?, status_updated_at = ?"
                    " WHERE id = ?",
                    (now, now, int(existing["lost_report_id"])),
                )

        db.execute(
            "INSERT INTO claim_history (claim_id, actor_id, action, previous_status, new_status, note, created_at)"
            " VALUES (?,?,?,?,?,?,?)",
            (
                claim_id,
                int(admin["id"]),
                "note_added" if target == existing["status"] else "status_changed",
                existing["status"],
                target,
                note or internal_notes or None,
                now,
            ),
        )
        title_map = {
            "verification": "Claim under verification",
            "info_required": "Additional information required for your claim",
            "approved": "Claim approved",
            "rejected": "Claim rejected",
            "returned": "Item released",
            "pending": "Claim updated",
        }
        status_text = CLAIM_STATUS_LABELS.get(target, target)
        item_row = db.execute(
            "SELECT item_name FROM reports WHERE id = ? LIMIT 1",
            (int(existing["found_report_id"]),),
        ).fetchone()
        item_name = item_row["item_name"] if item_row else "the item"
        message = f'Your claim for "{item_name}" is now: {status_text}.'
        if note:
            message += f" Note: {note[:300]}"
        notify_user(
            db,
            int(existing["claimant_user_id"]),
            title_map.get(target, "Claim status updated"),
            message,
            notif_type="claim",
            report_id=int(existing["found_report_id"]),
        )
        audit_log(
            db,
            admin,
            "claim_status",
            "claim",
            claim_id,
            f"Claim #{claim_id} for item #{existing['found_report_id']} updated to {status_text}",
            existing["status"],
            target,
        )
        db.commit()
    except Exception:
        db.rollback()
        raise
    rows = _claim_rows(db, " WHERE c.id = ?", (claim_id,))
    payload = _claim_payload(rows[0]) if rows else None
    return ok({"claim": payload, "status": target})


# ---------------------------------------------------------------------------
# Student claims (used by the student-side claim form)
# ---------------------------------------------------------------------------

@app.post("/api/claims/create")
def create_claim():
    user = current_user()
    if not user:
        return fail("Authentication required.", 401)
    if user.get("role") == "admin":
        return fail("Administrator accounts cannot submit item claims.", 403)
    src = json_input() or request.form.to_dict()
    found_report_id = int_arg(src.get("found_report_id"), 0)
    lost_report_id = int_arg(src.get("lost_report_id"), 0)
    explanation = sanitize_string(src.get("explanation"), 2000).strip()
    identifying = sanitize_string(src.get("identifying_details"), 2000).strip()
    if found_report_id <= 0:
        return fail("Choose the found item you are claiming.", 422)
    if len(explanation) < 10:
        return fail("Please explain why the item belongs to you (at least 10 characters).", 422)

    db = get_db()
    found = db.execute("SELECT * FROM reports WHERE id = ? AND kind = 'found' LIMIT 1", (found_report_id,)).fetchone()
    if found is None:
        return fail("Found item report not found.", 404)
    if found["moderation_status"] != "approved":
        return fail("This item is not yet available for claims.", 409)
    if int(found["user_id"]) == int(user["id"]):
        return fail("You cannot claim an item you reported as found.", 409)
    if found["status"] in ("returned", "recovered", "closed") or found["claim_state"] == "returned":
        return fail("This item has already been released or is no longer claimable.", 409)
    existing_success = db.execute(
        "SELECT id FROM claims WHERE found_report_id = ? AND status IN ('approved','returned') LIMIT 1",
        (found_report_id,),
    ).fetchone()
    if existing_success is not None:
        return fail("This item already has an approved claim.", 409)
    duplicate = db.execute(
        "SELECT id FROM claims WHERE found_report_id = ? AND claimant_user_id = ?"
        " AND status IN ('pending','verification','info_required','approved') LIMIT 1",
        (found_report_id, int(user["id"])),
    ).fetchone()
    if duplicate is not None:
        return fail("You already have an active claim for this item.", 409)
    if lost_report_id:
        lost = db.execute(
            "SELECT id FROM reports WHERE id = ? AND kind = 'lost' AND user_id = ? LIMIT 1",
            (lost_report_id, int(user["id"])),
        ).fetchone()
        if lost is None:
            lost_report_id = 0

    now = now_sql()
    try:
        cur = db.execute(
            "INSERT INTO claims (found_report_id, lost_report_id, claimant_user_id,"
            " explanation, identifying_details, status, created_at, updated_at)"
            " VALUES (?,?,?,?,?, 'pending', ?, ?)",
            (
                found_report_id,
                lost_report_id or None,
                int(user["id"]),
                explanation,
                identifying or None,
                now,
                now,
            ),
        )
        claim_id = int(cur.lastrowid)
        db.execute(
            "UPDATE reports SET claim_state = 'claimed', updated_at = ? WHERE id = ?",
            (now, found_report_id),
        )
        db.execute(
            "INSERT INTO claim_history (claim_id, actor_id, action, previous_status, new_status, note, created_at)"
            " VALUES (?,?, 'submitted', NULL, 'pending', ?, ?)",
            (claim_id, int(user["id"]), "Claim submitted by student.", now),
        )
        notify_user(
            db,
            int(user["id"]),
            "Claim submitted",
            f'Your claim for "{found["item_name"]}" was submitted and is awaiting verification by the Lost & Found office.',
            notif_type="claim",
            report_id=found_report_id,
        )
        for admin in db.execute("SELECT id FROM users WHERE role = 'admin' AND is_active = 1").fetchall():
            notify_user(
                db,
                int(admin["id"]),
                "New claim request",
                f'{user["full_name"]} submitted a claim for "{found["item_name"]}".',
                notif_type="admin",
                report_id=found_report_id,
            )
        db.commit()
    except Exception:
        db.rollback()
        raise
    return ok({"claim_id": claim_id, "status": "pending"})


@app.get("/api/claims/mine")
def my_claims():
    user = current_user()
    if not user:
        return fail("Authentication required.", 401)
    db = get_db()
    rows = _claim_rows(db, " WHERE c.claimant_user_id = ?", (int(user["id"]),))
    return ok({"claims": [_claim_payload(row) for row in rows]})


# ---------------------------------------------------------------------------
# Admin student accounts
# ---------------------------------------------------------------------------

STUDENT_SELECT = (
    "SELECT u.*,"
    " (SELECT COUNT(*) FROM reports r WHERE r.user_id = u.id) AS report_count,"
    " (SELECT COUNT(*) FROM reports r WHERE r.user_id = u.id"
    "   AND r.status IN ('open','matched')) AS open_report_count,"
    " (SELECT COUNT(*) FROM claims c WHERE c.claimant_user_id = u.id) AS claim_count,"
    " (SELECT COUNT(*) FROM claims c WHERE c.claimant_user_id = u.id"
    "   AND c.status IN ('pending','verification','info_required')) AS active_claim_count,"
    " (SELECT MAX(r.created_at) FROM reports r WHERE r.user_id = u.id) AS last_report,"
    " (SELECT MAX(c.created_at) FROM claims c WHERE c.claimant_user_id = u.id) AS last_claim"
    " FROM users u"
)


def _student_payload(row) -> dict:
    data = dict(row)
    last_activity = max(
        str(data.get("last_report") or ""),
        str(data.get("last_claim") or ""),
        str(data.get("created_at") or ""),
    )
    return {
        "id": int(data["id"]),
        "student_no": data["student_no"],
        "full_name": data["full_name"],
        "program": data.get("program") or "",
        "contact_info": data.get("contact_info") or "",
        "avatar_path": data.get("avatar_path") or "",
        "avatar_url": (
            "uploads/" + str(data.get("avatar_path")).lstrip("/")
            if data.get("avatar_path")
            else ""
        ),
        "is_active": bool(data.get("is_active", 1)),
        "notify_matches": bool(data.get("notify_matches", 1)),
        "notify_updates": bool(data.get("notify_updates", 1)),
        "created_at": data.get("created_at") or "",
        "report_count": int(data.get("report_count") or 0),
        "open_report_count": int(data.get("open_report_count") or 0),
        "claim_count": int(data.get("claim_count") or 0),
        "active_claim_count": int(data.get("active_claim_count") or 0),
        "last_activity": last_activity,
    }


@app.get("/api/admin/students")
@admin_required
def admin_students():
    db = get_db()
    q = normalize_spaces(sanitize_string(request.args.get("q", ""), 120))
    status = sanitize_string(request.args.get("status", "all"), 20)
    sort = sanitize_string(request.args.get("sort", "newest"), 20)
    page = int_arg(request.args.get("page"), 1, 1, 100000)
    per_page = int_arg(request.args.get("per_page"), 10, 5, 100)

    where = ["u.role = 'student'"]
    params: list = []
    if status == "active":
        where.append("u.is_active = 1")
    elif status == "inactive":
        where.append("u.is_active = 0")
    elif status != "all":
        return fail("Invalid account status filter.", 422)
    if q:
        like = f"%{q}%"
        where.append(
            "(u.full_name LIKE ? OR u.student_no LIKE ? OR u.program LIKE ? OR u.contact_info LIKE ?)"
        )
        params.extend([like] * 4)

    rows = db.execute(
        STUDENT_SELECT + " WHERE " + " AND ".join(where), tuple(params)
    ).fetchall()
    students = [_student_payload(row) for row in rows]

    if sort == "name":
        students.sort(key=lambda s: s["full_name"].lower())
    elif sort == "activity":
        students.sort(key=lambda s: s["last_activity"], reverse=True)
    elif sort == "oldest":
        students.sort(key=lambda s: s["created_at"])
    elif sort == "newest":
        students.sort(key=lambda s: s["created_at"], reverse=True)
    else:
        return fail("Invalid sort option.", 422)

    counts = {
        "total": int(db.execute("SELECT COUNT(*) FROM users WHERE role = 'student'").fetchone()[0]),
        "active": int(
            db.execute("SELECT COUNT(*) FROM users WHERE role = 'student' AND is_active = 1").fetchone()[0]
        ),
        "inactive": int(
            db.execute("SELECT COUNT(*) FROM users WHERE role = 'student' AND is_active = 0").fetchone()[0]
        ),
    }
    total = len(students)
    start = (page - 1) * per_page
    return ok(
        {
            "students": students[start : start + per_page],
            "counts": counts,
            **paged(total, page, per_page),
        }
    )


@app.get("/api/admin/students/<int:user_id>")
@admin_required
def admin_student_detail(user_id: int):
    db = get_db()
    row = db.execute(STUDENT_SELECT + " WHERE u.id = ? AND u.role = 'student' LIMIT 1", (user_id,)).fetchone()
    if row is None:
        return fail("Student account not found.", 404)
    payload = _student_payload(row)
    payload["reports"] = [
        report_row_to_api(report, True)
        for report in db.execute(
            REPORT_SELECT + " WHERE r.user_id = ? ORDER BY r.created_at DESC, r.id DESC",
            (user_id,),
        ).fetchall()
    ]
    payload["claims"] = [
        _claim_payload(claim)
        for claim in _claim_rows(db, " WHERE c.claimant_user_id = ?", (user_id,))
    ]
    payload["recent_notifications"] = [
        dict(item)
        for item in db.execute(
            "SELECT id, type, title, message, is_read, created_at FROM notifications"
            " WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT 10",
            (user_id,),
        ).fetchall()
    ]
    return ok({"student": payload})


@app.post("/api/admin/students")
@admin_required
def admin_student_create():
    admin = current_user()
    src = json_input()
    student_no = sanitize_string(src.get("student_no"), 30)
    full_name = normalize_spaces(sanitize_string(src.get("full_name"), 80))
    program = normalize_spaces(sanitize_string(src.get("program"), 80))
    contact_info = sanitize_string(src.get("contact_info"), 160).strip()
    password = str(src.get("password") or "")

    errors: dict[str, str] = {}
    if not re.fullmatch(r"\d{4}-\d{5}", student_no):
        errors["student_no"] = "Student number must look like 2024-00123."
    if len(full_name) < 2:
        errors["full_name"] = "Please enter the student's full name."
    if len(password) < 6:
        errors["password"] = "Password must be at least 6 characters."
    if errors:
        return fail("Please fix the highlighted fields.", 422, {"fields": errors})

    db = get_db()
    if db.execute("SELECT 1 FROM users WHERE student_no = ? LIMIT 1", (student_no,)).fetchone():
        return fail("An account with that student number already exists.", 409)
    try:
        cur = db.execute(
            "INSERT INTO users (student_no, full_name, role, password_hash, program,"
            " contact_info, is_active, created_at) VALUES (?, ?, 'student', ?, ?, ?, 1, ?)",
            (
                student_no,
                full_name,
                generate_password_hash(password),
                program or None,
                contact_info or None,
                now_sql(),
            ),
        )
        new_id = int(cur.lastrowid)
        audit_log(db, admin, "create", "student", new_id, f"Created student account {student_no} ({full_name})")
        db.commit()
    except Exception:
        db.rollback()
        raise
    row = db.execute(STUDENT_SELECT + " WHERE u.id = ?", (new_id,)).fetchone()
    return ok({"student": _student_payload(row)})


@app.post("/api/admin/students/<int:user_id>/update")
@admin_required
def admin_student_update(user_id: int):
    admin = current_user()
    src = json_input()
    db = get_db()
    row = db.execute(STUDENT_SELECT + " WHERE u.id = ? AND u.role = 'student' LIMIT 1", (user_id,)).fetchone()
    if row is None:
        return fail("Student account not found.", 404)
    existing = _student_payload(row)

    full_name = normalize_spaces(sanitize_string(src.get("full_name", existing["full_name"]), 80))
    program = normalize_spaces(sanitize_string(src.get("program", existing["program"]), 80))
    contact_info = sanitize_string(src.get("contact_info", existing["contact_info"]), 160).strip()
    if "is_active" in src:
        is_active = 1 if str(src.get("is_active")).lower() in ("1", "true", "on", "yes") else 0
    else:
        is_active = 1 if existing["is_active"] else 0

    if len(full_name) < 2:
        return fail("Please enter the student's full name.", 422, {"fields": {"full_name": "Name is required."}})

    try:
        db.execute(
            "UPDATE users SET full_name = ?, program = ?, contact_info = ?, is_active = ? WHERE id = ?",
            (full_name, program or None, contact_info or None, is_active, user_id),
        )
        if is_active != (1 if existing["is_active"] else 0):
            if is_active:
                notify_user(
                    db,
                    user_id,
                    "Account reactivated",
                    "Your Lost & Found account has been reactivated. You can sign in again.",
                    notif_type="account",
                )
            else:
                notify_user(
                    db,
                    user_id,
                    "Account deactivated",
                    "Your Lost & Found account has been deactivated by the office. Please contact them for assistance.",
                    notif_type="account",
                )
        audit_log(
            db,
            admin,
            "update",
            "student",
            user_id,
            f"Updated student account {existing['student_no']} ({full_name})",
            f"active={existing['is_active']}",
            f"active={bool(is_active)}",
        )
        db.commit()
    except Exception:
        db.rollback()
        raise
    updated = db.execute(STUDENT_SELECT + " WHERE u.id = ?", (user_id,)).fetchone()
    return ok({"student": _student_payload(updated)})


@app.post("/api/admin/students/<int:user_id>/reset-password")
@admin_required
def admin_student_reset_password(user_id: int):
    admin = current_user()
    src = json_input()
    password = str(src.get("new_password") or src.get("password") or "")
    if len(password) < 6:
        return fail("Password must be at least 6 characters.", 422)
    db = get_db()
    row = db.execute(
        "SELECT id, student_no, full_name FROM users WHERE id = ? AND role = 'student' LIMIT 1",
        (user_id,),
    ).fetchone()
    if row is None:
        return fail("Student account not found.", 404)
    try:
        db.execute(
            "UPDATE users SET password_hash = ? WHERE id = ?",
            (generate_password_hash(password), user_id),
        )
        notify_user(
            db,
            user_id,
            "Password reset",
            "Your password was reset by the Lost & Found office. Please sign in and change it if needed.",
            notif_type="account",
        )
        audit_log(db, admin, "reset_password", "student", user_id, f"Reset password for {row['student_no']}")
        db.commit()
    except Exception:
        db.rollback()
        raise
    return ok({"message": "Password updated."})


# ---------------------------------------------------------------------------
# Admin notifications + announcements
# ---------------------------------------------------------------------------

@app.get("/api/admin/notifications")
@admin_required
def admin_notifications():
    admin = current_user()
    db = get_db()
    page = int_arg(request.args.get("page"), 1, 1, 100000)
    per_page = int_arg(request.args.get("per_page"), 20, 5, 100)
    total = int(
        db.execute("SELECT COUNT(*) FROM notifications WHERE user_id = ?", (int(admin["id"]),)).fetchone()[0]
    )
    rows = db.execute(
        "SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC, id DESC"
        " LIMIT ? OFFSET ?",
        (int(admin["id"]), per_page, (page - 1) * per_page),
    ).fetchall()
    unread = int(
        db.execute(
            "SELECT COUNT(*) FROM notifications WHERE user_id = ? AND is_read = 0",
            (int(admin["id"]),),
        ).fetchone()[0]
    )
    announcements = [
        dict(item)
        for item in db.execute(
            "SELECT a.*, u.full_name AS admin_name FROM admin_announcements a"
            " LEFT JOIN users u ON u.id = a.admin_id"
            " ORDER BY a.created_at DESC, a.id DESC LIMIT 40"
        ).fetchall()
    ]
    return ok(
        {
            "notifications": [dict(row) for row in rows],
            "announcements": announcements,
            "unread": unread,
            **paged(total, page, per_page),
        }
    )


@app.post("/api/admin/notifications/announce")
@admin_required
def admin_announce():
    admin = current_user()
    src = json_input()
    title = normalize_spaces(sanitize_string(src.get("title"), 160))
    message = sanitize_string(src.get("message"), 2000).strip()
    audience = sanitize_string(src.get("audience", "all"), 20)
    user_id = int_arg(src.get("user_id"), 0)
    if len(title) < 3:
        return fail("Please enter an announcement title.", 422, {"fields": {"title": "Title is required."}})
    if len(message) < 5:
        return fail("Please enter an announcement message.", 422, {"fields": {"message": "Message is required."}})
    if audience not in ("all", "student"):
        return fail("Invalid announcement audience.", 422)

    db = get_db()
    if audience == "student":
        if user_id <= 0:
            return fail("Choose a student to notify.", 422)
        target = db.execute(
            "SELECT id FROM users WHERE id = ? AND role = 'student' LIMIT 1", (user_id,)
        ).fetchone()
        if target is None:
            return fail("Student account not found.", 404)
        recipients = [int(target["id"])]
    else:
        recipients = [
            int(row["id"])
            for row in db.execute(
                "SELECT id FROM users WHERE role = 'student' AND is_active = 1"
            ).fetchall()
        ]
    if not recipients:
        return fail("There are no active student accounts to notify.", 409)

    now = now_sql()
    try:
        cur = db.execute(
            "INSERT INTO admin_announcements (admin_id, title, message, recipient_count, created_at)"
            " VALUES (?, ?, ?, ?, ?)",
            (int(admin["id"]), title, message, len(recipients), now),
        )
        announcement_id = int(cur.lastrowid)
        for recipient in recipients:
            notify_user(
                db,
                recipient,
                title,
                message,
                notif_type="announcement",
            )
        audit_log(
            db,
            admin,
            "announce",
            "announcement",
            announcement_id,
            f"Sent announcement \"{title}\" to {len(recipients)} student(s)",
        )
        db.commit()
    except Exception:
        db.rollback()
        raise
    return ok({"announcement_id": announcement_id, "recipient_count": len(recipients)})


# ---------------------------------------------------------------------------
# Admin settings, categories, and locations
# ---------------------------------------------------------------------------

SETTINGS_DEFAULTS = {
    "website_name": "Lost and Found Management System",
    "website_logo": "",
    "contact_information": "",
    "report_guidelines": "",
    "max_upload_mb": "3",
    "retention_days": "180",
    "notify_matches": "1",
    "notify_updates": "1",
}


def _settings_map(db) -> dict:
    values = dict(SETTINGS_DEFAULTS)
    for row in db.execute("SELECT key, value FROM app_settings").fetchall():
        values[row["key"]] = row["value"]
    return values


def _lookup_rows(db, table: str) -> list[dict]:
    usage_column = "category" if table == "categories" else "location_area"
    rows = db.execute(
        f"SELECT t.*, (SELECT COUNT(*) FROM reports r WHERE r.{usage_column} = t.name) AS usage_count"
        f" FROM {table} t ORDER BY t.name COLLATE NOCASE ASC"
    ).fetchall()
    return [dict(row) for row in rows]


@app.get("/api/admin/settings")
@admin_required
def admin_settings_get():
    admin = current_user()
    db = get_db()
    return ok(
        {
            "settings": _settings_map(db),
            "categories": _lookup_rows(db, "categories"),
            "locations": _lookup_rows(db, "locations"),
            "profile": admin,
            "audit_logs": [
                dict(row)
                for row in db.execute(
                    "SELECT * FROM audit_logs ORDER BY created_at DESC, id DESC LIMIT 15"
                ).fetchall()
            ],
        }
    )


@app.post("/api/admin/settings")
@admin_required
def admin_settings_update():
    admin = current_user()
    src = json_input()
    db = get_db()
    current = _settings_map(db)
    updates: dict[str, str] = {}
    errors: dict[str, str] = {}

    def text_value(key: str, minimum: int, maximum: int, label: str) -> None:
        if key not in src:
            return
        value = normalize_spaces(sanitize_string(src.get(key), maximum))
        if len(value) < minimum:
            errors[key] = f"{label} is required."
        else:
            updates[key] = value

    text_value("website_name", 2, 120, "Website name")
    text_value("contact_information", 0, 500, "Contact information")
    text_value("report_guidelines", 0, 5000, "Report guidelines")
    if "website_logo" in src:
        updates["website_logo"] = sanitize_string(src.get("website_logo"), 500).strip()
    if "max_upload_mb" in src:
        try:
            upload_mb = int(src.get("max_upload_mb"))
        except (TypeError, ValueError):
            upload_mb = 0
        if upload_mb < 1 or upload_mb > 10:
            errors["max_upload_mb"] = "Upload limit must be between 1 and 10 MB."
        else:
            updates["max_upload_mb"] = str(upload_mb)
    if "retention_days" in src:
        try:
            retention = int(src.get("retention_days"))
        except (TypeError, ValueError):
            retention = 0
        if retention < 1 or retention > 3650:
            errors["retention_days"] = "Retention must be between 1 and 3650 days."
        else:
            updates["retention_days"] = str(retention)
    for flag in ("notify_matches", "notify_updates"):
        if flag in src:
            updates[flag] = "1" if str(src.get(flag)).lower() in ("1", "true", "on", "yes") else "0"
    if errors:
        return fail("Please fix the highlighted fields.", 422, {"fields": errors})
    if not updates:
        return fail("No settings were provided.", 422)

    try:
        for key, value in updates.items():
            db.execute(
                "INSERT INTO app_settings (key, value, updated_by, updated_at) VALUES (?, ?, ?, ?)"
                " ON CONFLICT(key) DO UPDATE SET value = excluded.value,"
                " updated_by = excluded.updated_by, updated_at = excluded.updated_at",
                (key, value, int(admin["id"]), now_sql()),
            )
        changed = ", ".join(sorted(updates))
        audit_log(
            db,
            admin,
            "update",
            "settings",
            None,
            f"Updated system settings: {changed}",
            json.dumps({key: current.get(key, "") for key in updates}, ensure_ascii=False),
            json.dumps(updates, ensure_ascii=False),
        )
        db.commit()
    except Exception:
        db.rollback()
        raise
    return ok({"settings": _settings_map(db)})


@app.get("/api/admin/lookups")
@admin_required
def admin_lookups_get():
    db = get_db()
    return ok(
        {
            "categories": _lookup_rows(db, "categories"),
            "locations": _lookup_rows(db, "locations"),
        }
    )


@app.post("/api/admin/lookups")
@admin_required
def admin_lookups_update():
    admin = current_user()
    src = json_input()
    lookup_type = sanitize_string(src.get("type"), 20)
    action = sanitize_string(src.get("action"), 20)
    if lookup_type not in ("categories", "locations"):
        return fail("Invalid lookup type.", 422)
    if action not in ("add", "rename", "toggle", "delete"):
        return fail("Invalid lookup action.", 422)
    table = lookup_type
    usage_column = "category" if table == "categories" else "location_area"
    label = "category" if table == "categories" else "location"
    db = get_db()
    lookup_id = int_arg(src.get("id"), 0)

    if action == "add":
        name = normalize_spaces(sanitize_string(src.get("name"), 100))
        if len(name) < 2:
            return fail(f"Please enter a {label} name.", 422, {"fields": {"name": "Name is required."}})
        if db.execute(f"SELECT 1 FROM {table} WHERE name = ? COLLATE NOCASE LIMIT 1", (name,)).fetchone():
            return fail(f"That {label} already exists.", 409)
        cur = db.execute(f"INSERT INTO {table} (name, created_at) VALUES (?, ?)", (name, now_sql()))
        new_id = int(cur.lastrowid)
        audit_log(db, admin, "create", label, new_id, f"Added {label} \"{name}\"")
        db.commit()
    else:
        row = db.execute(f"SELECT * FROM {table} WHERE id = ? LIMIT 1", (lookup_id,)).fetchone()
        if row is None:
            return fail(f"{label.title()} not found.", 404)
        existing = dict(row)
        if action == "rename":
            name = normalize_spaces(sanitize_string(src.get("name"), 100))
            if len(name) < 2:
                return fail(f"Please enter a {label} name.", 422, {"fields": {"name": "Name is required."}})
            duplicate = db.execute(
                f"SELECT 1 FROM {table} WHERE name = ? COLLATE NOCASE AND id != ? LIMIT 1",
                (name, lookup_id),
            ).fetchone()
            if duplicate:
                return fail(f"That {label} already exists.", 409)
            try:
                db.execute(f"UPDATE {table} SET name = ? WHERE id = ?", (name, lookup_id))
                db.execute(
                    f"UPDATE reports SET {usage_column} = ?, updated_at = ? WHERE {usage_column} = ?",
                    (name, now_sql(), existing["name"]),
                )
                audit_log(
                    db,
                    admin,
                    "update",
                    label,
                    lookup_id,
                    f"Renamed {label} \"{existing['name']}\" to \"{name}\"",
                    existing["name"],
                    name,
                )
                db.commit()
            except Exception:
                db.rollback()
                raise
        elif action == "toggle":
            new_value = 0 if existing["is_active"] else 1
            db.execute(f"UPDATE {table} SET is_active = ? WHERE id = ?", (new_value, lookup_id))
            audit_log(
                db,
                admin,
                "toggle",
                label,
                lookup_id,
                f"{'Activated' if new_value else 'Deactivated'} {label} \"{existing['name']}\"",
                f"active={bool(existing['is_active'])}",
                f"active={bool(new_value)}",
            )
            db.commit()
        else:
            usage = int(
                db.execute(
                    f"SELECT COUNT(*) FROM reports WHERE {usage_column} = ?", (existing["name"],)
                ).fetchone()[0]
            )
            if usage:
                return fail(
                    f"This {label} is used by {usage} report(s). Deactivate it instead of deleting.",
                    409,
                )
            db.execute(f"DELETE FROM {table} WHERE id = ?", (lookup_id,))
            audit_log(db, admin, "delete", label, lookup_id, f"Deleted {label} \"{existing['name']}\"")
            db.commit()
        new_id = lookup_id

    return ok(
        {
            "id": new_id,
            "categories": _lookup_rows(db, "categories"),
            "locations": _lookup_rows(db, "locations"),
        }
    )


@app.get("/api/admin/audit-logs")
@admin_required
def admin_audit_logs():
    db = get_db()
    q = normalize_spaces(sanitize_string(request.args.get("q", ""), 120))
    page = int_arg(request.args.get("page"), 1, 1, 100000)
    per_page = int_arg(request.args.get("per_page"), 20, 5, 100)
    where = ""
    params: list = []
    if q:
        like = f"%{q}%"
        where = " WHERE admin_name LIKE ? OR action LIKE ? OR entity_type LIKE ? OR description LIKE ?"
        params = [like] * 4
    total = int(db.execute("SELECT COUNT(*) FROM audit_logs" + where, tuple(params)).fetchone()[0])
    rows = db.execute(
        "SELECT * FROM audit_logs" + where + " ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?",
        tuple(params) + (per_page, (page - 1) * per_page),
    ).fetchall()
    return ok({"logs": [dict(row) for row in rows], **paged(total, page, per_page)})


# ---------------------------------------------------------------------------
# Admin CSV exports
# ---------------------------------------------------------------------------

@app.get("/api/admin/export")
@admin_required
def admin_export():
    dataset = sanitize_string(request.args.get("dataset", "reports"), 20)
    db = get_db()
    buffer = io.StringIO()
    writer = csv.writer(buffer)

    if dataset == "reports":
        writer.writerow(
            [
                "Reference", "Type", "Item", "Category", "Brand", "Color", "Location area",
                "Location detail", "Event date", "Status", "Admin status", "Claim state",
                "Reported by", "Student number", "Created at", "Updated at",
            ]
        )
        rows = db.execute(
            "SELECT r.*, u.full_name AS owner_name, u.student_no AS owner_student_no"
            " FROM reports r JOIN users u ON u.id = r.user_id"
            " ORDER BY r.created_at DESC, r.id DESC"
        ).fetchall()
        for row in rows:
            data = dict(row)
            status_key, status_label = report_display_status(data)
            writer.writerow(
                [
                    data["ref"], data["kind"].title(), data["item_name"], data["category"],
                    data.get("brand") or "", data.get("color") or "", data["location_area"],
                    data["location_detail"], data["event_date"], data["status"], status_label,
                    data.get("claim_state") or "", data.get("owner_name") or "",
                    data.get("owner_student_no") or "", data["created_at"], data["updated_at"],
                ]
            )
    elif dataset == "claims":
        writer.writerow(
            [
                "Claim ID", "Status", "Found item", "Found reference", "Claimant",
                "Student number", "Program", "Contact", "Explanation", "Identifying details",
                "Internal notes", "Submitted at", "Verified by", "Verified at", "Released at",
            ]
        )
        for claim in _claim_rows(db):
            data = dict(claim)
            writer.writerow(
                [
                    data["id"], CLAIM_STATUS_LABELS.get(data["status"], data["status"]),
                    data.get("found_item_name") or "", data.get("found_ref") or "",
                    data.get("claimant_name") or "", data.get("claimant_student_no") or "",
                    data.get("claimant_program") or "", data.get("claimant_contact") or "",
                    data.get("explanation") or "", data.get("identifying_details") or "",
                    data.get("internal_notes") or "", data["created_at"],
                    data.get("verifier_name") or "", data.get("verified_at") or "",
                    data.get("released_at") or "",
                ]
            )
    elif dataset == "students":
        writer.writerow(
            [
                "Student number", "Full name", "Program", "Contact", "Active",
                "Reports", "Open reports", "Claims", "Active claims", "Joined",
            ]
        )
        for row in db.execute(STUDENT_SELECT + " WHERE u.role = 'student' ORDER BY u.full_name").fetchall():
            student = _student_payload(row)
            writer.writerow(
                [
                    student["student_no"], student["full_name"], student["program"],
                    student["contact_info"], "Yes" if student["is_active"] else "No",
                    student["report_count"], student["open_report_count"], student["claim_count"],
                    student["active_claim_count"], student["created_at"],
                ]
            )
    elif dataset == "matches":
        writer.writerow(
            [
                "Match ID", "Lost reference", "Lost item", "Lost owner", "Found reference",
                "Found item", "Found owner", "Confidence", "Status", "Reasons", "Created at",
                "Updated at",
            ]
        )
        for row in db.execute(
            "SELECT mr.*, lr.ref AS lr_ref, lr.item_name AS lr_item, lu.full_name AS lr_owner,"
            " fr.ref AS fr_ref, fr.item_name AS fr_item, fu.full_name AS fr_owner"
            " FROM match_records mr JOIN reports lr ON lr.id = mr.lost_report_id"
            " JOIN reports fr ON fr.id = mr.found_report_id"
            " JOIN users lu ON lu.id = lr.user_id JOIN users fu ON fu.id = fr.user_id"
            " ORDER BY mr.created_at DESC, mr.id DESC"
        ).fetchall():
            writer.writerow(
                [
                    row["id"], row["lr_ref"], row["lr_item"], row["lr_owner"], row["fr_ref"],
                    row["fr_item"], row["fr_owner"], f"{float(row['confidence_score'] or 0):.1f}",
                    MATCH_STATUS_LABELS.get(row["status"], row["status"]),
                    row["match_reasons"] or "",
                    row["created_at"], row["updated_at"],
                ]
            )
    elif dataset == "audit":
        writer.writerow(
            ["Time", "Administrator", "Action", "Entity type", "Entity ID", "Description", "Previous value", "Updated value"]
        )
        for row in db.execute("SELECT * FROM audit_logs ORDER BY created_at DESC, id DESC").fetchall():
            writer.writerow(
                [
                    row["created_at"], row["admin_name"], row["action"], row["entity_type"],
                    row["entity_id"] or "", row["description"], row["previous_value"] or "",
                    row["updated_value"] or "",
                ]
            )
    else:
        return fail("Unknown export dataset.", 422)

    body = "\ufeff" + buffer.getvalue()
    filename = f"lost-found-{dataset}-{today_ymd()}.csv"
    return Response(
        body,
        content_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


if __name__ == "__main__":
    init_db()
    print(f"SQLite database: {DB_PATH}")
    print("Lost and Found Portal running at http://127.0.0.1:8000/")
    app.run(host="127.0.0.1", port=8000, debug=False)
