"""Exercise the shipped application over HTTP, with a separate PostgreSQL schema."""
import hashlib
import secrets
import tempfile
import threading
import unittest
from pathlib import Path

import pymupdf
import requests
from werkzeug.serving import make_server

from postgres_test import isolated_postgres
from server import create_app
from utils.web_auth import COOKIE, LOGIN_ATTEMPTS, write_login


class LoginConfigurationTests(unittest.TestCase):
    def test_missing_credentials_stop_startup(self):
        with tempfile.TemporaryDirectory() as root:
            with self.assertRaisesRegex(RuntimeError, "登录配置"):
                create_app(root=root, auth_file=Path(root) / "absent.json")


class AuthenticatedLibraryTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.name, self.password = "reader", secrets.token_hex(12)
        self.auth = self.root / "login.json"
        write_login(self.auth, self.name, self.password)
        self.assertNotIn(self.password, self.auth.read_text(encoding="utf-8"))
        app = create_app(root=self.root, dsn=self.enterContext(isolated_postgres()), auth_file=self.auth)
        self.library = app.extensions["pdf_library"]
        self.addCleanup(self.library.close)
        server = make_server("127.0.0.1", 0, app, threaded=True)
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        self.addCleanup(server.server_close)
        self.addCleanup(worker.join)
        self.addCleanup(server.shutdown)
        self.base = f"http://127.0.0.1:{server.server_port}"
        self.http = self.enterContext(requests.Session())
        self.http.trust_env = False

    def sign_in(self, client=None):
        return (client or self.http).post(self.base + "/api/login",
            json={"username": self.name, "password": self.password}, timeout=5)

    def test_private_files_metadata_and_pages(self):
        response = self.http.get(self.base + "/", allow_redirects=False, timeout=5)
        self.assertEqual((response.status_code, response.headers["Location"]), (302, "/login"))
        for path in ("/login", "/webui/login.css", "/webui/login.js", "/health"):
            self.assertEqual(self.http.get(self.base + path, timeout=5).status_code, 200, path)
        response = self.sign_in()
        self.assertEqual((response.status_code, response.json()), (200, {"username": self.name}))
        self.assertIn("HttpOnly", response.headers["Set-Cookie"])
        self.assertIn("SameSite=Strict", response.headers["Set-Cookie"])
        with pymupdf.open() as pdf:
            pdf.new_page().insert_text((40,60), "A reading available after login")
            data = pdf.tobytes()
        r = self.http.post(self.base + "/api/documents", files={"file": ("sample.pdf",data,"application/pdf")}, timeout=10)
        self.assertEqual(r.status_code, 201)
        doc = "/api/documents/" + r.json()["document"]["id"]
        self.assertEqual(self.http.get(self.base + doc + "/files/original", timeout=5).content, data)

        anonymous = self.enterContext(requests.Session())
        anonymous.trust_env = False
        for path in ("/api/settings", "/api/documents", "/api/folders", doc, doc + "/files/original",
                     doc + "/files/original?download=1", doc + "/files/original/pages/1", doc + "/annotations"):
            r = anonymous.get(self.base + path, timeout=5)
            self.assertEqual((r.status_code, r.json()["code"]), (401, "login_required"), path)
        r = anonymous.delete(self.base + doc, timeout=5)
        self.assertEqual(r.status_code, 401)
        self.assertEqual(self.http.get(self.base + doc, timeout=5).status_code, 200)
        self.assertEqual(anonymous.get(self.base + "/webui/index.html", allow_redirects=False, timeout=5).status_code, 302)

    def test_sessions_are_independent_revocable_and_expire(self):
        self.assertEqual(self.sign_in().status_code, 200)
        first_token = self.http.cookies[COOKIE]
        other = self.enterContext(requests.Session())
        other.trust_env = False
        self.assertEqual(self.sign_in(other).status_code, 200)
        self.assertNotEqual(first_token, other.cookies[COOKIE])
        with self.library.connect() as db:
            digests = {r["token_digest"] for r in db.execute("SELECT token_digest FROM web_sessions")}
        self.assertEqual(digests, {hashlib.sha256(t.encode()).hexdigest() for t in (first_token, other.cookies[COOKIE])})
        self.assertEqual(self.http.post(self.base + "/api/logout", timeout=5).status_code, 200)
        self.assertNotIn(COOKIE, self.http.cookies)
        r = self.http.get(self.base + "/api/documents", cookies={COOKIE: first_token}, timeout=5)
        self.assertEqual(r.status_code, 401)
        self.assertEqual(other.get(self.base + "/api/documents", timeout=5).status_code, 200)
        with self.library.connect() as db:
            db.execute("UPDATE web_sessions SET expires_at=CURRENT_TIMESTAMP - INTERVAL '1 minute'")
        self.assertEqual(other.get(self.base + "/api/documents", timeout=5).status_code, 401)

    def test_origin_and_credential_rotation(self):
        foreign = {"Origin": "http://localhost:9999"}
        payload = {"username": self.name, "password": self.password}
        self.assertEqual(self.http.post(self.base + "/api/login", headers=foreign, json=payload, timeout=5).status_code, 403)
        self.assertEqual(self.http.post(self.base + "/api/login", data=payload, timeout=5).status_code, 400)
        self.assertEqual(self.sign_in().status_code, 200)
        r = self.http.post(self.base + "/api/logout", headers=foreign, timeout=5)
        self.assertEqual(r.status_code, 403)
        self.assertEqual(self.http.get(self.base + "/api/documents", timeout=5).status_code, 200)
        write_login(self.auth, self.name, secrets.token_urlsafe(12))
        self.assertEqual(self.http.get(self.base + "/api/documents", timeout=5).status_code, 401)
        self.assertEqual(self.sign_in().status_code, 401)

    def test_login_throttles_failed_guesses(self):
        for _ in range(LOGIN_ATTEMPTS):
            r = self.http.post(self.base + "/api/login", json={"username": self.name, "password": "wrong"}, timeout=5)
            self.assertEqual(r.status_code, 401)
            self.assertNotIn(COOKIE, self.http.cookies)
        r = self.sign_in()
        self.assertEqual(r.status_code, 429)
        self.assertGreater(int(r.headers["Retry-After"]), 0)
