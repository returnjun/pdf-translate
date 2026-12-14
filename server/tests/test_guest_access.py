"""Guest permissions through the real web application, PDFs, and PostgreSQL."""
import hashlib
import secrets
import tempfile
import threading
import unittest
from pathlib import Path

import requests
from werkzeug.serving import make_server

from postgres_test import isolated_postgres
from server import create_app
from utils.web_auth import COOKIE, load_login, write_login
from utils.web_database import connect


class GuestAccessTests(unittest.TestCase):
    def setUp(self):
        folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.credentials = {"username": "reader", "password": secrets.token_urlsafe(20)}
        path = folder / "login.json"
        write_login(path, **self.credentials)
        dsn = self.enterContext(isolated_postgres())
        # Start with a logged-in owner using the session schema from before guest mode.
        self.old_token = secrets.token_urlsafe(32)
        with connect(dsn) as db:
            db.execute("""CREATE TABLE web_sessions (token_digest text PRIMARY KEY,
                credential_tag text NOT NULL, expires_at timestamptz NOT NULL)""")
            db.execute("""INSERT INTO web_sessions VALUES (%s,%s,CURRENT_TIMESTAMP+INTERVAL '1 hour')""",
                       (hashlib.sha256(self.old_token.encode()).hexdigest(), load_login(path)[2]))
        app = create_app(folder, dsn, path)
        self.library = app.extensions["pdf_library"]
        self.addCleanup(self.library.close)
        server = make_server("127.0.0.1", 0, app, threaded=True)
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        self.addCleanup(server.server_close)
        self.addCleanup(worker.join)
        self.addCleanup(server.shutdown)
        self.base = f"http://127.0.0.1:{server.server_port}"
        self.owner = self.enterContext(requests.Session())
        self.guest = self.enterContext(requests.Session())
        self.owner.trust_env = self.guest.trust_env = False
        self.owner.cookies.set(COOKIE, self.old_token, domain="127.0.0.1", path="/")

    def request(self, client, method, path, **kwargs):
        return client.request(method, self.base + path, timeout=10, allow_redirects=False, **kwargs)

    def test_roles_are_server_assigned_and_revoked_on_switch(self):
        self.assertEqual(self.request(self.owner, "GET", "/api/session").json(), {"role": "owner"})
        self.assertEqual(self.request(self.guest, "GET", "/api/session").status_code, 401)
        foreign = {"Origin": "http://localhost:9999"}
        self.assertEqual(self.request(self.guest, "POST", "/api/guest", headers=foreign).status_code, 403)
        self.assertNotIn(COOKIE, self.guest.cookies)
        entered = self.request(self.guest, "POST", "/api/guest", json={"role": "owner"})
        self.assertEqual((entered.status_code, entered.json()), (200, {"role": "guest"}))
        self.assertIn("HttpOnly", entered.headers["Set-Cookie"])
        guest_token = self.guest.cookies[COOKIE]
        # Previously shipped servers check only the owner tag. A mixed-version
        # deployment or rollback must still reject a guest cookie.
        with self.library.connect() as db:
            old_owner_tag = db.execute("SELECT credential_tag FROM web_sessions WHERE role='owner'").fetchone()["credential_tag"]
            legacy_session = db.execute("""SELECT 1 FROM web_sessions WHERE token_digest=%s
                AND credential_tag=%s AND expires_at>CURRENT_TIMESTAMP""",
                (hashlib.sha256(guest_token.encode()).hexdigest(), old_owner_tag)).fetchone()
            self.assertIsNone(legacy_session)
        self.assertEqual(self.request(self.guest, "POST", "/api/guest").status_code, 200)
        self.assertEqual(self.guest.cookies[COOKIE], guest_token)
        self.assertEqual(self.request(self.guest, "GET", "/api/session").json(), {"role": "guest"})
        self.assertEqual(self.request(self.guest, "GET", "/login").status_code, 200)
        self.assertEqual(self.request(self.guest, "POST", "/api/login", json={**self.credentials, "password": "wrong"}).status_code, 401)
        self.assertEqual(self.request(self.guest, "GET", "/api/settings").status_code, 403)
        self.assertEqual(self.request(self.guest, "POST", "/api/login", json=self.credentials).status_code, 200)
        owner_token = self.guest.cookies[COOKIE]
        self.assertNotEqual(guest_token, owner_token)
        self.assertEqual(self.request(self.guest, "GET", "/api/settings").status_code, 200)
        self.assertEqual(self.request(self.guest, "POST", "/api/guest").json(), {"role": "guest"})
        self.assertEqual(self.request(self.guest, "GET", "/api/settings").status_code, 403)
        last_token = self.guest.cookies[COOKIE]
        self.assertEqual(self.request(self.guest, "POST", "/api/logout").status_code, 200)
        for token in (guest_token, owner_token, last_token):
            r = self.request(self.guest, "GET", "/api/session", cookies={COOKIE: token})
            self.assertEqual((r.status_code, r.json()["code"]), (401, "login_required"))
        self.assertEqual(self.request(self.owner, "GET", "/api/settings").status_code, 200)

    def snapshot(self):
        with self.library.connect() as db:
            return [db.execute("SELECT * FROM " + table + " ORDER BY 1").fetchall()
                    for table in ("folders", "documents", "annotations", "annotation_turns", "settings")]

    def test_guest_can_only_read_papers_and_cannot_change_library(self):
        pdf = (Path(__file__).resolve().parents[2] / "docs/examples/solar-study/original.pdf").read_bytes()
        folder = self.request(self.owner, "POST", "/api/folders", json={"name": "Reading"})
        self.assertEqual(folder.status_code, 201)
        folder_id = folder.json()["folder"]["id"]
        upload_args = {"files": {"file": ("Solar.pdf", pdf, "application/pdf")}, "data": {"folder_id": folder_id}}
        uploaded = self.request(self.owner, "POST", "/api/documents", **upload_args)
        self.assertEqual(uploaded.status_code, 201)
        doc = "/api/documents/" + uploaded.json()["document"]["id"]
        anchor = {"page": 1, "quote": "Solar cells", "revision": "original", "kind": "original",
                  "rects": [[0.1, 0.1, 0.2, 0.2]], "personal_note": "Owner's private note"}
        created = self.request(self.owner, "POST", doc + "/annotations", json=anchor)
        self.assertEqual(created.status_code, 201)
        annotation = doc + "/annotations/" + created.json()["annotation"]["id"]
        before = self.snapshot()
        self.assertEqual(self.request(self.guest, "POST", "/api/guest").status_code, 200)
        for path in ("/", "/webui/app.js", "/webui/pdfjs/pdf.mjs", "/api/folders",
                     "/webui/pdf-resources.js", "/api/documents?q=Solar", doc, doc + "/files/original/pages/1"):
            self.assertEqual(self.request(self.guest, "GET", path).status_code, 200, path)
        preview = doc + "/files/original/pages/1?preview=1"
        image = self.request(self.guest, "GET", preview)
        self.assertEqual((image.status_code, image.headers["Content-Type"]), (200, "image/jpeg"))
        self.assertEqual(image.headers["Cache-Control"], "private, no-store")
        self.assertTrue(image.content.startswith(b"\xff\xd8"))
        with requests.Session() as signed_out:
            signed_out.trust_env = False
            self.assertEqual(self.request(signed_out, "GET", preview).status_code, 401)
        self.assertEqual(self.request(self.guest, "GET", doc + "/files/original/pages/3?preview=1").status_code, 404)
        for path in ("/api/folders", "/api/documents", doc, doc + "/files/original"):
            self.assertEqual(self.request(self.guest, "HEAD", path).status_code, 200, path)
        self.assertEqual(self.request(self.guest, "GET", doc + "/files/original").content, pdf)
        ranged = self.request(self.guest, "GET", doc + "/files/original", headers={"Range": "bytes=0-15"})
        self.assertEqual((ranged.status_code, ranged.content), (206, pdf[:16]))
        self.assertEqual(self.request(self.guest, "GET", "/api/folders").json()["folders"], [folder.json()["folder"]])
        detail = self.request(self.guest, "GET", doc).json()["document"]
        self.assertEqual(detail["name"], "Solar.pdf")
        self.assertEqual(detail["progress"], uploaded.json()["document"]["progress"])
        listed = self.request(self.guest, "GET", "/api/documents").json()["documents"]
        self.assertEqual(listed, [detail])
        self.assertTrue({"message", "error"}.isdisjoint(detail))
        denied = [
            ("POST", "/api/documents", upload_args),
            ("POST", "/api/folders", {"json": {"name": "Visitor"}}),
            ("PATCH", "/api/folders/" + folder_id, {"json": {"name": "Renamed"}}),
            ("DELETE", "/api/folders/" + folder_id, {}),
            ("PATCH", doc, {"json": {"name": "Renamed.pdf", "folder_id": None}}),
            ("DELETE", doc, {}),
            ("POST", doc + "/translate", {"json": {"source_lang": "en", "target_lang": "zh-CN"}}),
            ("GET", "/api/settings", {}), ("HEAD", "/api/settings", {}),
            ("PUT", "/api/settings", {"json": {"model": "change-the-settings"}}),
            ("POST", "/api/settings/verify", {}),
            ("GET", doc + "/annotations", {}), ("POST", doc + "/annotations", {"json": anchor}),
            ("GET", annotation, {}), ("DELETE", annotation, {}),
            ("POST", annotation + "/save", {"json": {"personal_note": "change", "expected_note_version": 1}}),
            ("POST", annotation + "/turns", {"json": {"question": "explain"}}),
            ("GET", doc + "/files/original?download=1", {}), ("GET", "/api/unregistered", {}),
        ]
        for method, path, kwargs in denied:
            with self.subTest(method=method, path=path):
                r = self.request(self.guest, method, path, **kwargs)
                self.assertEqual(r.status_code, 403)
                if method != "HEAD":
                    self.assertEqual(r.json()["code"], "guest_read_only")
        self.assertEqual(self.snapshot(), before)
        self.assertEqual(self.request(self.owner, "GET", annotation).json()["annotation"]["personal_note"], anchor["personal_note"])
        self.assertEqual(self.request(self.owner, "PATCH", doc, json={"folder_id": None}).status_code, 200)
