"""Opt-in real gateway, Chrome, HTTP and PostgreSQL analysis workflow."""
import os
from pathlib import Path
import subprocess
import tempfile
import threading
import unittest

import pymupdf
from pypdf import PdfReader
import requests
from werkzeug.serving import make_server

from postgres_test import isolated_postgres, owner_test_app
from test_reading_library import SAMPLE


def measurement_paper(engine):
    """Report real measurements of the bundled PDFs without sending a user's library."""
    metrics = []
    for name in ("original.pdf", "zh-CN.pdf"):
        if engine == "PyMuPDF":
            with pymupdf.open(SAMPLE / name) as doc:
                texts = [page.get_text() for page in doc]
        else:
            texts = [page.extract_text() for page in PdfReader(SAMPLE / name).pages]
        counts = [sum(not ch.isspace() for ch in text) for text in texts]
        metrics.append(f"{name}: page counts {counts}, total {sum(counts)} non-whitespace characters.")
    with pymupdf.open() as report:
        for heading, paragraph in [
            ("Method", f"How much text can {engine} extract from original and translated solar study PDFs? "
             f"We used {engine} with its default text extraction on each page. We counted all Unicode "
             "characters except whitespace. No OCR was performed. Both documents contain the same study."),
            ("Results", " ".join(metrics) + " The two languages have different writing systems. "
             "Character count alone cannot establish translation quality, reading order or extraction accuracy. "
             "We evaluated one study only."),
        ]:
            page = report.new_page()
            page.insert_text((54, 74), engine + " text extraction study", fontsize=20)
            page.insert_text((54, 116), heading, fontsize=16)
            assert page.insert_textbox((54, 142, 532, 710), paragraph, fontsize=14) >= 0
        return report.tobytes()


@unittest.skipUnless(os.environ.get("PDF2ZH_PAPER_LIVE"), "requires real model and Chrome")
class LivePaperAnalyses(unittest.TestCase):
    def test_generate_read_compare_and_follow_sources(self):
        root = self.enterContext(tempfile.TemporaryDirectory())
        app, login = owner_test_app(root, self.enterContext(isolated_postgres()))
        library = app.extensions["pdf_library"]
        self.addCleanup(library.close)
        library.save_settings({k: os.environ["PDF2ZH_LIVE_" + k.upper()]
                               for k in ("protocol", "base_url", "model", "api_key")})
        server = make_server("127.0.0.1", 0, app, threaded=True)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)
        base = f"http://127.0.0.1:{server.server_port}"
        owner = self.enterContext(requests.Session())
        owner.trust_env = False
        owner.post(base + "/api/login", json=login, timeout=10).raise_for_status()
        folder = owner.post(base + "/api/folders", json={"name": "提取实验"}, timeout=10).json()["folder"]
        ids = []
        for engine in ("PyMuPDF", "pypdf"):
            result = owner.post(base + "/api/documents", timeout=10,
                                data={"folder_id": folder["id"]} if ids else {},
                                files={"file": (engine + ".pdf", measurement_paper(engine))})
            self.assertEqual(result.status_code, 201)
            ids.append(result.json()["document"]["id"])
        env = {k: v for k, v in os.environ.items() if not k.startswith(("PDF2ZH_LIVE_", "PDF2ZH_TEST_"))}
        env.update(PDF2ZH_TEST_USER=login["username"], PDF2ZH_TEST_PASSWORD=login["password"])
        subprocess.run(["node", str(Path(__file__).with_name("paper_browser.cjs")), base, *ids],
                       env=env, check=True, timeout=490)
        url = base + "/api/paper-analyses"
        for n in (1, 2):
            response = owner.get(url, params={"document_id": ids[:n][::-1]}, timeout=10)
            self.assertEqual(response.status_code, 200)
            analysis = response.json()["analysis"]
            self.assertEqual(analysis["status"], "completed")
            self.assertEqual([doc["id"] for doc in analysis["documents"]], ids[:n])
            report = analysis["report"]
            with library.connect() as db:
                row = db.execute("SELECT * FROM paper_analyses WHERE selection=%s",
                                 (sorted(ids[:n]),)).fetchone()
                self.assertIsNone(row["run_id"])
                self.assertEqual(row["report"], report)
            self.assertEqual(len(report["rows"]), 6)
            self.assertEqual(len(report["insights"]), 3)
            for column in range(n):
                refs = {p for r in report["rows"] for p in r["cells"][column]["pages"]}
                self.assertTrue(refs and refs <= {1, 2})
                self.assertEqual(report["coverage"][column], {"pages": [1, 2], "truncated": False})
            print(f"GET 200 and stored report match for {n} document(s), 6 dimensions, 3 insights.")
        owner.delete(base + "/api/documents/" + ids[1], timeout=10).raise_for_status()
        with library.connect() as db:
            remaining = db.execute("SELECT document_ids FROM paper_analyses").fetchall()
            self.assertEqual(remaining, [{"document_ids": ids[:1]}])
