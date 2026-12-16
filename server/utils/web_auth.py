"""Owner authentication and read-only guest sessions for the local library."""
import hashlib
import hmac
import json
import os
import re
import secrets
import tempfile
import threading
import time
from collections import deque
from pathlib import Path

from flask import g, jsonify, redirect, request, send_from_directory
from werkzeug.security import check_password_hash, generate_password_hash

from .web_library import SERVER


COOKIE = "pdf_translate_session"
SESSION_SECONDS = 7 * 24 * 3600
LOGIN_ATTEMPTS = 8
RETRY_SECONDS = 60
PUBLIC_FILES = {"/favicon.svg", "/webui/login.css", "/webui/login.js"}
GUEST_READ_ENDPOINTS = {
    "session_info", "library.index", "library.folders", "library.documents",
    "library.document", "library.page_image", "library.bilingual_layout", "library.reading_layout",
}
GUEST_READER_ASSETS = {
    "favicon.svg", "app.css", "library.css", "annotations.css", "annotation-layer.css",
    "app.js", "file-manager.js", "pdf-reader.js", "pdf-resources.js",
    "reading-store.js", "annotation-center.css", "paper-analysis.css",
}


def credential_file(root):
    return Path(os.environ.get("PDF2ZH_AUTH_FILE") or Path(root) / "login.json")


def write_login(path, username, password):
    username = username.strip()
    if not username or len(username) > 128 or not password or len(password) > 1024:
        raise ValueError("请输入 1 至 128 字的账号和 1 至 1024 字的密码。")
    record = {"username": username, "password_hash": generate_password_hash(password, method="scrypt")}
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    # The temporary file is private and lives on the same volume as its destination.
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False, encoding="utf-8") as temp:
        temp_path = Path(temp.name)
        try:
            json.dump(record, temp, ensure_ascii=False)
            temp.flush()
            os.fsync(temp.fileno())
        except BaseException:
            temp.close()
            temp_path.unlink(missing_ok=True)
            raise
    try:
        temp_path.replace(path)
    finally:
        temp_path.unlink(missing_ok=True)


def load_login(path):
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8-sig"))
        name, verifier = data["username"], data["password_hash"]
        if (not isinstance(name, str) or not 1 <= len(name) <= 128 or not isinstance(verifier, str)
                or not re.fullmatch(r"scrypt:[0-9]+:[0-9]+:[0-9]+\$[A-Za-z0-9]+\$[a-f0-9]{128}", verifier)):
            raise ValueError
        tag = hashlib.sha256((name + "\0" + verifier).encode("utf-8")).hexdigest()
        return name, verifier, tag
    except (OSError, UnicodeError, KeyError, TypeError, ValueError):
        raise RuntimeError("登录配置缺失或无效。请先运行 python server/server.py --set-login 账号。") from None


def token_digest():
    value = request.cookies.get(COOKIE, "")
    if re.fullmatch(r"[A-Za-z0-9_-]{43}", value):
        return hashlib.sha256(value.encode("ascii")).hexdigest()
    return None


def guest_can_access():
    if request.endpoint == "sign_out":
        return request.method == "POST"
    if request.method not in {"GET", "HEAD"}:
        return False
    if request.endpoint == "library.file":
        return request.args.get("download") != "1"
    if request.endpoint == "library.assets":
        name = request.view_args["filename"]
        return name in GUEST_READER_ASSETS or (
            name.startswith("pdfjs/") and "\\" not in name and ".." not in name.split("/")
        )
    return request.endpoint in GUEST_READ_ENDPOINTS


def register_auth(app, library, path):
    with library.connect() as db:
        db.execute("SELECT pg_advisory_xact_lock(hashtext(current_schema()), hashtext('pdf-translate sessions'))")
        db.execute("""CREATE TABLE IF NOT EXISTS web_sessions (
            token_digest text PRIMARY KEY, credential_tag text NOT NULL, expires_at timestamptz NOT NULL)""")
        db.execute("""ALTER TABLE web_sessions ADD COLUMN IF NOT EXISTS role text NOT NULL
            DEFAULT 'owner' CHECK (role IN ('owner', 'guest'))""")
    # All clients reach the single local account through loopback or the Docker bridge.
    failures = deque()
    login_lock = threading.Lock()

    def session_role():
        digest = token_digest()
        if not digest:
            return None
        _, _, tag = load_login(path)
        with library.connect() as db:
            row = db.execute("""SELECT role FROM web_sessions WHERE token_digest=%s
                AND expires_at>CURRENT_TIMESTAMP AND ((role='owner' AND credential_tag=%s)
                OR (role='guest' AND credential_tag=%s))""", (digest, tag, "guest:" + tag)).fetchone()
        return row["role"] if row else None

    @app.before_request
    def require_login():
        if request.endpoint in ("library.health", "login_page", "sign_in", "enter_guest") or request.path in PUBLIC_FILES:
            return None
        g.library_role = session_role()
        if g.library_role == "owner":
            return None
        if g.library_role == "guest":
            if guest_can_access():
                return None
            return jsonify(error="访客仅可阅读文档，此操作需要文库账号登录。", code="guest_read_only"), 403
        if request.path.startswith("/api/"):
            return jsonify(error="请先登录文库。", code="login_required"), 401
        return redirect("/login")

    @app.after_request
    def protect_private_responses(response):
        if request.path not in PUBLIC_FILES:
            response.headers["Cache-Control"] = "private, no-store"
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["X-Frame-Options"] = "SAMEORIGIN"
        return response

    @app.get("/login")
    def login_page():
        if session_role() == "owner":
            return redirect("/")
        return send_from_directory(SERVER / "webui", "login.html")

    @app.get("/api/session")
    def session_info():
        return jsonify(role=g.library_role)

    def issue_session(result, role, tag):
        token = secrets.token_urlsafe(32)
        digest = hashlib.sha256(token.encode("ascii")).hexdigest()
        with library.connect() as db:
            db.execute("DELETE FROM web_sessions WHERE expires_at<=CURRENT_TIMESTAMP OR token_digest=%s", (token_digest(),))
            db.execute("""INSERT INTO web_sessions(token_digest,credential_tag,role,expires_at)
                VALUES (%s,%s,%s,CURRENT_TIMESTAMP+(%s * INTERVAL '1 second'))""", (digest, tag, role, SESSION_SECONDS))
        result.set_cookie(COOKIE, token, max_age=SESSION_SECONDS, httponly=True,
                          secure=request.is_secure, samesite="Strict", path="/")
        return result

    @app.post("/api/guest")
    def enter_guest():
        result = jsonify(role="guest")
        if session_role() == "guest":
            return result
        _, _, tag = load_login(path)
        # Older readers recognize owner tags only. They must never accept a
        # guest token as an owner if an installation rolls back the application.
        return issue_session(result, "guest", "guest:" + tag)

    @app.post("/api/login")
    def sign_in():
        request.max_content_length = 16 * 1024
        data = request.get_json(silent=True)
        if not isinstance(data, dict):
            return jsonify(error="请使用 JSON 提交账号和密码。"), 400
        name, password = data.get("username"), data.get("password")
        if (not isinstance(name, str) or not isinstance(password, str) or len(name) > 128 or len(password) > 1024
                or re.search(r"[\ud800-\udfff]", name + password)):
            return jsonify(error="账号或密码不正确。"), 401
        with login_lock:
            now = time.monotonic()
            while failures and failures[0] <= now - RETRY_SECONDS:
                failures.popleft()
            if len(failures) >= LOGIN_ATTEMPTS:
                wait = max(1, int(failures[0] + RETRY_SECONDS - now) + 1)
                return jsonify(error="尝试次数过多，请稍后再试。"), 429, {"Retry-After": str(wait)}
            expected, verifier, tag = load_login(path)
            correct = check_password_hash(verifier, password)
            if not correct or not hmac.compare_digest(expected.encode(), name.encode()):
                failures.append(time.monotonic())
                return jsonify(error="账号或密码不正确。"), 401
            failures.clear()
        return issue_session(jsonify(username=expected), "owner", tag)

    @app.post("/api/logout")
    def sign_out():
        with library.connect() as db:
            db.execute("DELETE FROM web_sessions WHERE token_digest=%s", (token_digest(),))
        result = jsonify(logged_out=True)
        result.delete_cookie(COOKIE, httponly=True, secure=request.is_secure, samesite="Strict", path="/")
        return result
