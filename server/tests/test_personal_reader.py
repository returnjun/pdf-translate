"""Exercise typed notes through the normal authenticated Flask and Chrome entry points."""
import os
import secrets
import subprocess
import tempfile
import threading
import unittest
from pathlib import Path

import requests
from werkzeug.serving import make_server

from postgres_test import isolated_postgres
from server import create_app
from test_web_annotations_live import solar_pdf
from utils.web_auth import write_login


@unittest.skipUnless(os.environ.get("PDF2ZH_ANNOTATION_BROWSER"), "requires Chrome and Playwright")
class PersonalReaderTest(unittest.TestCase):
    def test_write_reopen_edit_and_logout_without_model(self):
        with tempfile.TemporaryDirectory() as root, isolated_postgres() as dsn:
            password = secrets.token_urlsafe(24)
            path = Path(root) / "login.json"
            write_login(path, "reader-test", password)
            app = create_app(root, dsn, path)
            library = app.extensions["pdf_library"]
            server = make_server("127.0.0.1", 0, app, threaded=True)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                url = f"http://127.0.0.1:{server.server_port}"
                with requests.Session() as http:
                    http.trust_env = False
                    http.post(url + "/api/login", json={"username": "reader-test", "password": password}, timeout=5).raise_for_status()
                    upload = http.post(url + "/api/documents", files={"file": ("Reading.pdf", solar_pdf(), "application/pdf")}, timeout=10)
                    self.assertEqual(upload.status_code, 201)
                    doc_id = upload.json()["document"]["id"]
                subprocess.run(["node", str(Path(__file__).with_name("annotation_browser.cjs")),
                                url + "/#doc/" + doc_id, "--personal"], check=True, timeout=150,
                               env={**os.environ, "PDF2ZH_PERSONAL_TEST_USER": "reader-test", "PDF2ZH_PERSONAL_TEST_PASSWORD": password})
                with library.connect() as db:
                    note = db.execute("SELECT personal_note,saved FROM annotations WHERE document_id=%s", (doc_id,)).fetchone()
                    self.assertEqual(note["personal_note"], "我的理解：光伏电池把光能转成电能。\n想核对不同光照下的电表读数。\n补充：区分功率与电量。")
                    self.assertEqual(note["saved"], 1)
                    self.assertEqual(db.execute("SELECT count(*) FROM annotation_turns").fetchone()["count"], 0)
            finally:
                server.shutdown()
                thread.join()
                server.server_close()
                library.close()
