"""Opt-in HTTP integration test using a real model, PDF worker, and temporary library."""

import os
import tempfile
import threading
import time
import unittest

import pymupdf
import requests
from flask import Flask
from werkzeug.serving import make_server

from postgres_test import isolated_postgres
from utils.web_library import register_library


@unittest.skipUnless(os.environ.get("PDF2ZH_LIVE_PROTOCOL"), "requires a configured live translation provider")
class LiveTranslationTest(unittest.TestCase):
    def test_upload_translate_and_read_both_pdfs(self):
        settings = {
            "protocol": os.environ["PDF2ZH_LIVE_PROTOCOL"],
            "base_url": os.environ["PDF2ZH_LIVE_BASE_URL"],
            "model": os.environ["PDF2ZH_LIVE_MODEL"],
            "api_key": os.environ["PDF2ZH_LIVE_API_KEY"],
        }
        with tempfile.TemporaryDirectory() as directory, isolated_postgres() as dsn:
            app = Flask(__name__)
            library = register_library(app, directory, dsn=dsn)
            server = make_server("127.0.0.1", 0, app)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            base = f"http://127.0.0.1:{server.server_port}/api"
            try:
                saved = requests.put(base + "/settings", json=settings, timeout=10)
                self.assertEqual(saved.status_code, 200)
                verify = requests.post(base + "/settings/verify", timeout=40)
                report = verify.json()
                self.assertTrue(report["accessible"], report["message"])
                self.assertEqual(report["upstream_status"], 200)
                self.assertGreaterEqual(report["elapsed_ms"], 0)
                with pymupdf.open() as paper:
                    page = paper.new_page()
                    page.insert_text((72, 100), "A solar panel converts sunlight into electricity.", fontsize=14)
                    pdf_bytes = paper.tobytes()
                upload = requests.post(base + "/documents", files={"file": ("energy.pdf", pdf_bytes)}, timeout=15)
                self.assertEqual(upload.status_code, 201)
                doc_id = upload.json()["document"]["id"]
                doc_url = f"{base}/documents/{doc_id}"
                request = {"source_lang": "en", "target_lang": "zh-CN", "only_untranslated": True}
                queued = requests.post(doc_url + "/translate", json=request, timeout=10)
                self.assertEqual(queued.status_code, 202)
                self.assertEqual((queued.json()["document"]["status"], queued.json()["document"]["progress"]), ("queued", 0))
                self.assertEqual(requests.post(doc_url + "/translate", json=request, timeout=10).status_code, 409)
                deadline = time.monotonic() + 240
                progress = [0]
                while time.monotonic() < deadline:
                    state = requests.get(doc_url, timeout=10).json()["document"]
                    self.assertGreaterEqual(state["progress"], progress[-1])
                    progress.append(state["progress"])
                    if state["status"] == "running":
                        self.assertLess(state["progress"], 100)
                    if state["status"] in ("failed", "completed"):
                        break
                    time.sleep(0.5)
                self.assertEqual(state["status"], "completed", state.get("error"))
                self.assertEqual(state["progress"], 100)
                self.assertEqual(requests.post(doc_url + "/translate", json=request, timeout=10).status_code, 409)
                with library.connect() as db:
                    row = db.execute("SELECT status,progress,result_target_lang FROM documents WHERE id=%s", (doc_id,)).fetchone()
                    self.assertEqual(tuple(row.values()), ("completed", 100, "zh-CN"))
                lengths = {}
                for kind in ("mono", "dual"):
                    response = requests.get(doc_url + "/files/" + kind, timeout=10)
                    self.assertEqual(response.status_code, 200)
                    with pymupdf.open(stream=response.content, filetype="pdf") as result:
                        self.assertEqual(len(result), 1)
                        text = result[0].get_text()
                        self.assertRegex(text, r"[\u3400-\u9fff]")
                        if kind == "dual":
                            self.assertIn("sunlight", text)
                    lengths[kind] = len(response.content)
                print(f"{settings['protocol']} {settings['model']} verify={report['elapsed_ms']}ms "
                      f"upload={upload.status_code} queue={queued.status_code} db={tuple(row.values())} "
                      f"observed_progress={sorted(set(progress))} bytes={lengths}", flush=True)
            finally:
                server.shutdown()
                thread.join()
                server.server_close()
                library.close()

