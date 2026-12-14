"""Read previously translated PDFs through the real guest login and PDF.js viewer."""
import os
import secrets
import shutil
import subprocess
import tempfile
import threading
import unittest
import uuid
from pathlib import Path

import pymupdf
import requests
from werkzeug.serving import make_server

from postgres_test import isolated_postgres
from server import create_app
from utils.web_auth import write_login


SAMPLE = Path(__file__).resolve().parents[2] / "docs" / "examples" / "solar-study"


@unittest.skipUnless(os.environ.get("PDF2ZH_ANNOTATION_BROWSER"), "requires Chrome and Playwright")
class GuestReaderTest(unittest.TestCase):
    def test_read_saved_versions_then_reopen_private_note_as_owner(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        dsn = self.enterContext(isolated_postgres())
        password = secrets.token_urlsafe(24)
        write_login(root / "login.json", "library-owner", password)
        app = create_app(root, dsn, root / "login.json")
        library = app.extensions["pdf_library"]
        self.addCleanup(library.close)
        server = make_server("127.0.0.1", 0, app, threaded=True)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)
        base = f"http://127.0.0.1:{server.server_port}"
        http = self.enterContext(requests.Session())
        http.trust_env = False

        def post(route, expected, **kwargs):
            response = http.post(base + route, timeout=10, **kwargs)
            self.assertEqual(response.status_code, expected)
            return response.json()

        post("/api/login", 200, json={"username": "library-owner", "password": password})
        folder = post("/api/folders", 201, json={"name": "光伏论文"})["folder"]
        with (SAMPLE / "original.pdf").open("rb") as source:
            doc = post("/api/documents", 201, files={"file": ("Solar paper.pdf", source, "application/pdf")},
                       data={"folder_id": folder["id"]})["document"]
        # Install the published translation from the repository as an existing library result.
        result = library.files / doc["id"] / ("result-" + uuid.uuid4().hex)
        result.mkdir()
        shutil.copyfile(SAMPLE / "zh-CN.pdf", result / "mono.pdf")
        shutil.copyfile(SAMPLE / "bilingual.pdf", result / "dual.pdf")
        with library.connect() as db:
            db.execute("""UPDATE documents SET status='completed', progress=100, result_dir=%s,
                       result_source_lang=source_lang,result_target_lang=target_lang WHERE id=%s""",
                       (result.name, doc["id"]))
        paths = ["/files/mono/pages/1?preview=1&revision=", "/reading-layout/1?revision="]
        for path in paths:
            url = base + "/api/documents/" + doc["id"] + path
            self.assertEqual(http.get(url + result.name, timeout=10).status_code, 200)
            self.assertEqual(http.get(url + "old-revision", timeout=10).status_code, 409)
        with pymupdf.open(SAMPLE / "original.pdf") as pdf:
            page = pdf[0]
            quote = "Solar cells convert sunlight into electricity."
            rect = page.search_for(quote)[0]
            bounds = [rect.x0/page.rect.width, rect.y0/page.rect.height,
                      rect.x1/page.rect.width, rect.y1/page.rect.height]
        post("/api/documents/" + doc["id"] + "/annotations", 201, json={
            "kind": "original", "revision": "original", "page": 1, "rects": [bounds], "quote": quote,
            "personal_note": "测试用私人阅读笔记", "request_id": uuid.uuid4().hex})

        def snapshot():
            with library.connect() as db:
                return [db.execute(query).fetchall() for query in (
                    "SELECT * FROM folders ORDER BY id", "SELECT * FROM documents ORDER BY id",
                    "SELECT * FROM settings", "SELECT * FROM annotations ORDER BY id",
                    "SELECT * FROM annotation_turns ORDER BY annotation_id, number")]

        before = snapshot()
        env = {**os.environ, "PDF2ZH_GUEST_TEST_OWNER_PASSWORD": password, "PDF2ZH_GUEST_DOCUMENT": doc["id"]}
        subprocess.run(["node", str(Path(__file__).with_name("guest_browser.cjs")), base, "--check-owner"],
                       env=env, check=True, timeout=160)
        self.assertEqual(snapshot(), before)
