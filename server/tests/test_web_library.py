import sqlite3
import tempfile
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path

import pymupdf
import requests
from flask import Flask, request
from werkzeug.datastructures import Headers
from werkzeug.serving import make_server

from postgres_test import isolated_postgres
from utils.web_library import Library, register_library
from utils.web_provider import (ANTHROPIC_MESSAGES, OPENAI_CHAT, OPENAI_RESPONSES,
                                ProviderError, engine_settings, response_text)


class WebLibraryTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with pymupdf.open() as document:
            document.new_page(width=612, height=792).insert_text((72, 90), "Reader integration test")
            cls.pdf = document.tobytes()

    def setUp(self):
        self.dsn = self.enterContext(isolated_postgres())
        self.storage = tempfile.TemporaryDirectory()
        self.addCleanup(self.storage.cleanup)
        self.app = app = Flask(__name__)
        self.library = register_library(app, self.storage.name, dsn=self.dsn)
        self.addCleanup(self.library.close)
        server = make_server("127.0.0.1", 0, app, threaded=True)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)
        self.url = f"http://127.0.0.1:{server.server_port}"
        self.http = requests.Session()
        self.http.trust_env = False
        self.addCleanup(self.http.close)

    def upload(self):
        response = self.http.post(self.url + "/api/documents",
                                  files={"file": ("论文.pdf", self.pdf, "application/pdf")}, timeout=10)
        self.assertEqual(response.status_code, 201, response.text)
        return response.json()["document"]

    def test_reader_modules_and_pdf_resources_are_served_locally(self):
        paths = {
            "pdf.mjs": "text/javascript", "pdf.worker.mjs": "text/javascript",
            "wasm/openjpeg.wasm": "application/wasm", "cmaps/UniGB-UCS2-H.bcmap": None,
            "standard_fonts/LiberationSans-Regular.ttf": None, "iccs/CGATS001Compat-v2-micro.icc": None,
        }
        for name, mime in paths.items():
            with self.subTest(name=name):
                response = self.http.get(self.url + "/webui/pdfjs/" + name, timeout=10)
                self.assertEqual(response.status_code, 200)
                self.assertGreater(len(response.content), 100)
                if mime:
                    self.assertEqual(response.headers["Content-Type"].split(";")[0], mime)
                if name.endswith(".wasm"):
                    self.assertTrue(response.content.startswith(b"\0asm"))

    def test_same_name_files_search_rename_read_delete_and_reopen(self):
        first, second = self.upload(), self.upload()
        self.assertNotEqual(first["id"], second["id"])
        self.assertEqual(first["page_count"], 1)
        doc = f"{self.url}/api/documents/{first['id']}"
        response = self.http.get(doc + "/files/original", timeout=10)
        self.assertEqual(response.content, self.pdf)
        self.assertTrue(response.headers["Content-Disposition"].startswith("inline"))
        self.assertEqual(self.http.get(doc + "/files/mono", timeout=10).status_code, 404)
        partial = self.http.get(doc + "/files/original", headers={"Range": "bytes=0-4"}, timeout=10)
        self.assertEqual((partial.status_code, partial.content), (206, b"%PDF-"))
        page = self.http.get(doc + "/files/original/pages/1", timeout=10)
        self.assertEqual((page.status_code, page.headers["Content-Type"]), (200, "image/png"))
        self.assertTrue(page.content.startswith(b"\x89PNG\r\n\x1a\n"))
        self.assertEqual(self.http.get(doc + "/files/original/pages/2", timeout=10).status_code, 404)
        download = self.http.get(doc + "/files/original?download=1", timeout=10)
        self.assertTrue(download.headers["Content-Disposition"].startswith("attachment"))
        renamed = self.http.patch(doc, json={"name": "文献 100%_A.pdf"}, timeout=10)
        self.assertEqual(renamed.status_code, 200)
        search = self.http.get(self.url + "/api/documents", params={"q": "100%_a"}, timeout=10)
        self.assertEqual([r["id"] for r in search.json()["documents"]], [first["id"]])
        reopened = Library(self.storage.name, dsn=self.dsn)
        self.assertEqual(reopened.get(first["id"])["name"], "文献 100%_A.pdf")
        self.assertEqual(self.http.delete(doc, timeout=10).status_code, 200)
        self.assertEqual(self.http.get(doc, timeout=10).status_code, 404)
        self.assertFalse((reopened.files / first["id"]).exists())
        self.assertTrue((reopened.files / second["id"] / "original.pdf").is_file())
        with reopened.connect() as db:
            self.assertEqual([r['id'] for r in db.execute("SELECT id FROM documents")], [second["id"]])

    def test_invalid_upload_foreign_origin_and_settings(self):
        response = self.http.post(self.url + "/api/documents",
                                  files={"file": ("bad.pdf", b"Invalid PDF")}, timeout=10)
        self.assertEqual(response.status_code, 400)
        self.assertEqual(self.http.get(self.url + "/api/documents", timeout=10).json()["documents"], [])
        url = self.url + "/api/settings"
        settings = self.http.get(url, timeout=10).json()["settings"]
        self.assertEqual(settings["model"], "deepseek-flash")
        self.assertNotIn("api_key", settings)
        self.assertEqual(self.http.put(url, json=settings, headers={"Origin": "http://elsewhere.invalid"},
                                       timeout=10).status_code, 403)
        self.assertEqual(self.http.put(url, json={**settings, "base_url": "invalid"}, timeout=10).status_code, 400)
        self.assertEqual(self.http.put(url, json=settings, timeout=10).status_code, 200)

    def test_folder_api_nested_move_rename_and_pdf_identity(self):
        folders = self.url + "/api/folders"
        def create(name, parent=None):
            res = self.http.post(folders, json={"name": name, "parent_id": parent}, timeout=5)
            self.assertEqual(res.status_code, 201, res.text)
            return res.json()["folder"]["id"]

        parent = create("Research")
        dest = create("期刊", parent)
        self.assertEqual(self.http.post(folders, json={"name": "research"}, timeout=5).status_code, 409)
        self.assertEqual(self.http.patch(folders + "/" + parent,
                                        json={"parent_id": dest}, timeout=5).status_code, 409)
        self.assertEqual(self.http.delete(folders + "/" + parent, timeout=5).status_code, 409)
        invalid = self.http.patch(folders + "/" + dest, json={"name": "新", "parent_id": []}, timeout=5)
        self.assertEqual(invalid.status_code, 400)
        listing = self.http.get(folders, timeout=5).json()["folders"]
        self.assertIn({"id": dest, "name": "期刊", "parent_id": parent}, listing)

        uploaded = self.http.post(self.url + "/api/documents", data={"folder_id": parent},
                                  files={"file": ("论文.pdf", self.pdf, "application/pdf")}, timeout=5)
        self.assertEqual(uploaded.status_code, 201, uploaded.text)
        document = uploaded.json()["document"]
        self.assertEqual(document["folder_id"], parent)
        url = self.url + "/api/documents/" + document["id"]
        changes = {"name": "综述.pdf", "folder_id": dest}
        result = self.http.patch(url, json=changes, timeout=5)
        self.assertEqual(result.status_code, 200)
        self.assertEqual(result.json()["document"]["name"], changes["name"])
        self.assertEqual(result.json()["document"]["folder_id"], dest)
        self.assertEqual(self.http.get(url + "/files/original", timeout=5).content, self.pdf)
        download = self.http.get(url + "/files/original?download=1", timeout=5)
        self.assertIn("filename*=UTF-8''%E7%BB%BC%E8%BF%B0.pdf", download.headers["Content-Disposition"])

        nonexistent = "0" * 32
        self.assertEqual(self.http.patch(url, json={"name": "不应生效", "folder_id": nonexistent},
                                         timeout=5).status_code, 404)
        self.assertEqual(self.http.get(url, timeout=5).json()["document"]["name"], "综述.pdf")
        self.assertEqual(self.http.post(self.url + "/api/documents", data={"folder_id": nonexistent},
                                        files={"file": ("other.pdf", self.pdf)}, timeout=5).status_code, 404)
        self.assertEqual([path.name for path in self.library.files.iterdir()], [document["id"]])

        changed = self.http.patch(folders + "/" + dest, json={"name": "归档", "parent_id": None}, timeout=5)
        self.assertEqual(changed.json()["folder"], {"id": dest, "name": "归档", "parent_id": None})
        self.assertEqual(self.http.delete(folders + "/" + parent, timeout=5).status_code, 200)
        self.assertEqual(self.http.delete(folders + "/" + dest, timeout=5).status_code, 409)
        reopened = Library(self.storage.name, dsn=self.dsn)
        self.assertEqual(reopened.get(document["id"])["folder_id"], dest)
        self.assertEqual(reopened.list("综述")[0]["id"], document["id"])
        self.assertEqual(self.http.patch(url, json={"folder_id": None}, timeout=5).status_code, 200)
        self.assertEqual(self.http.delete(folders + "/" + dest, timeout=5).status_code, 200)
        self.assertIsNone(self.http.get(url, timeout=5).json()["document"]["folder_id"])

    def test_existing_library_migrates_to_root_and_reopens(self):
        doc = self.upload()
        self.library.close()
        # Read an actual pre-folders, pre-protocol SQLite file with an existing PDF.
        with closing(sqlite3.connect(Path(self.storage.name) / "library.sqlite3")) as source, source:
            source.executescript("""
                CREATE TABLE settings (singleton INTEGER PRIMARY KEY,base_url TEXT,model TEXT,api_key TEXT);
                INSERT INTO settings VALUES(1,'http://localhost:8899/v1','legacy-model','');
                CREATE TABLE documents(id TEXT PRIMARY KEY,name TEXT,size_bytes INTEGER,page_count INTEGER,
                    created_at TEXT,updated_at TEXT,status TEXT,progress INTEGER,message TEXT,error TEXT,
                    source_lang TEXT,target_lang TEXT,result_dir TEXT,result_source_lang TEXT,
                    result_target_lang TEXT,deleted INTEGER);
            """)
            source.execute("""INSERT INTO documents VALUES(:id,:name,:size_bytes,:page_count,:created_at,:updated_at,
                :status,:progress,:message,:error,:source_lang,:target_lang,NULL,NULL,NULL,0)""", doc)
        dsn = self.enterContext(isolated_postgres())
        for _ in range(2):
            upgraded = Library(self.storage.name, dsn=dsn)
            self.assertIsNone(upgraded.get(doc["id"])["folder_id"])
            self.assertEqual(upgraded.settings()["protocol"], OPENAI_CHAT)
            self.assertEqual(upgraded.settings()["model"], "legacy-model")
            self.assertEqual(upgraded.file(doc["id"], "original")[0].read_bytes(), self.pdf)
            with upgraded.connect() as db:
                self.assertEqual(db.execute("SELECT count(*) FROM documents").fetchone()["count"], 1)

    def test_concurrent_folder_moves_cannot_form_a_cycle(self):
        left = self.library.save_folder(None, {"name": "A"})["id"]
        right = self.library.save_folder(None, {"name": "B"})["id"]
        start = threading.Barrier(2)
        def move(source, dest):
            with requests.Session() as http:
                http.trust_env = False
                start.wait(timeout=5)
                url = self.url + "/api/folders/" + source
                return http.patch(url, json={"parent_id": dest}, timeout=10).status_code
        with ThreadPoolExecutor(2) as executor:
            responses = [executor.submit(move, left, right), executor.submit(move, right, left)]
            self.assertEqual(sorted(r.result() for r in responses), [200, 409])
        folders = self.http.get(self.url + "/api/folders", timeout=5).json()["folders"]
        self.assertEqual(sum(row["parent_id"] is None for row in folders), 1)

    def test_interrupted_job_is_retryable_after_restart(self):
        doc = self.upload()
        self.library.close()
        with self.library.connect() as db:
            db.execute("UPDATE documents SET status='running',progress=37 WHERE id=%s", (doc["id"],))
        # A new process must recover the durable state left by a stopped worker.
        recovered = Library(self.storage.name, dsn=self.dsn)
        self.addCleanup(recovered.close)
        recovered.start()
        deadline = time.monotonic() + 5
        while recovered.get(doc["id"])["status"] == "running" and time.monotonic() < deadline:
            time.sleep(0.05)
        record = recovered.get(doc["id"])
        self.assertEqual(record["status"], "failed")
        self.assertIn("重新翻译", record["error"])
        self.assertEqual(record["progress"], 37)

    def test_gateway_base_and_chat_endpoint_reach_same_http_path(self):
        received = []

        @self.app.before_request
        def record_gateway_path():
            if request.path.startswith("/tenant/"):
                received.append((request.path, request.get_json()))

        api = self.url + "/api/settings"
        base = self.url + "/tenant/a/v1"
        endpoint = base + "/chat/completions"
        for supplied in (base + "/", endpoint + "/"):
            with self.subTest(supplied=supplied):
                response = self.http.put(api, json={
                    "base_url": supplied, "model": "regression-model", "api_key": "local-test-key",
                }, timeout=10)
                self.assertEqual(response.status_code, 200, response.text)
                self.assertEqual(response.json()["settings"]["base_url"], base)
                with self.library.connect() as db:
                    self.assertEqual(db.execute("SELECT base_url FROM settings").fetchone()['base_url'], base)
                # The real local Flask service has no model route; observe its actual 404.
                response = self.http.post(api + "/verify", timeout=10)
                self.assertEqual(response.status_code, 502)
                self.assertIn("HTTP 404", response.json()["error"])
        self.assertEqual(len(received), 2)
        for path, body in received:
            self.assertEqual(path, "/tenant/a/v1/chat/completions")
            self.assertIs(body["stream"], False)
            self.assertEqual(body["model"], "regression-model")
            self.assertEqual(body["messages"][0]["role"], "user")

        with self.library.connect() as db:
            db.execute("UPDATE settings SET base_url=%s", (endpoint + "/",))
        self.assertEqual(self.http.get(api, timeout=10).json()["settings"]["base_url"], base)
        saved = self.library.settings(private=True)
        self.assertEqual(engine_settings(saved)["base_url"], engine_settings({"base_url": base})["base_url"])
        self.assertEqual(self.http.post(api + "/verify", timeout=10).status_code, 502)
        self.assertEqual(received[-1][0], "/tenant/a/v1/chat/completions")

    def test_gateway_url_rejections_and_key_retention(self):
        api = self.url + "/api/settings"
        initial = {"base_url": self.url + "/v1", "model": "local-test", "api_key": "local-test-key",
                   "protocol": OPENAI_CHAT}
        self.assertEqual(self.http.put(api, json=initial, timeout=10).status_code, 200)
        for value in (self.url + "/v1?token=value", self.url + "/v1#x",
                      "http://user:pass@localhost/v1", "http://@localhost/v1", "http://localhost:invalid/v1"):
            with self.subTest(url=value):
                reply = self.http.put(api, json={**initial, "base_url": value}, timeout=10)
                self.assertEqual(reply.status_code, 400)
        changed = {"base_url": "https://example.invalid/v1", "model": "local-test"}
        for key in ({}, {"api_key": ""}, {"api_key": "   "}):
            reply = self.http.put(api, json={**changed, **key}, timeout=10)
            self.assertEqual(reply.status_code, 400)
            self.assertEqual(self.library.settings(private=True), initial)
        self.assertEqual(self.http.put(api, json={**initial, "api_key": " "}, timeout=10).status_code, 200)
        self.assertEqual(self.library.settings(private=True), initial)

    def test_gateway_success_requires_usable_message_text(self):
        self.assertEqual(response_text(OPENAI_CHAT, {"choices": [{"message": {"content": " OK "}}]}), " OK ")
        for data in ({}, {"choices": True}, {"choices": []}, {"choices": [None]},
                     {"choices": [{}]}, {"choices": [{"message": None}]},
                     {"choices": [{"message": {"content": []}}]},
                     {"choices": [{"message": {"content": "  "}}]}):
            with self.assertRaises(ProviderError):
                response_text(OPENAI_CHAT, data)

    def test_legacy_settings_update_preserves_protocol(self):
        saved = {"base_url": self.url + "/v1", "model": "private-test", "api_key": "local-test-key"}
        self.library.save_settings(saved)
        for _ in range(2):
            upgraded = Library(self.storage.name, dsn=self.dsn)
            self.assertEqual(upgraded.settings(private=True), {**saved, "protocol": OPENAI_CHAT})
        api = self.url + "/api/settings"
        prior = {**saved, "protocol": ANTHROPIC_MESSAGES}
        self.assertEqual(self.http.put(api, json=prior, timeout=5).status_code, 200)
        self.assertEqual(self.http.put(api, json=saved, timeout=5).json()["settings"]["protocol"], ANTHROPIC_MESSAGES)
        for bad in ({"protocol": []}, {"protocol": "unknown"},
                    {"protocol": ANTHROPIC_MESSAGES, "base_url": self.url + "/v1/responses"}):
            self.assertEqual(self.http.put(api, json={**saved, **bad}, timeout=5).status_code, 400)
            self.assertEqual(self.library.settings(private=True), prior)
        self.assertNotIn("api_key", self.http.get(api, timeout=5).json()["settings"])

    def test_native_gateway_requests_and_timed_result(self):
        seen = []

        @self.app.before_request
        def record_requests():
            if request.path.startswith("/route/"):
                seen.append((request.path, request.get_json(), Headers(request.headers)))

        api = self.url + "/api/settings"
        probe = self.http.post(api + "/verify", timeout=5)
        self.assertEqual(probe.status_code, 400)
        self.assertIsNone(probe.json()["upstream_status"])
        self.assertIsInstance(probe.json()["elapsed_ms"], int)
        for proto, endpoint in ((OPENAI_CHAT, "/chat/completions"), (OPENAI_RESPONSES, "/responses"),
                                (ANTHROPIC_MESSAGES, "/messages")):
            base = self.url + "/route/v1"
            key = "test-credential"
            params = {"base_url": base + endpoint, "model": "test-model", "api_key": key, "protocol": proto}
            setting = self.http.put(api, json=params, timeout=5).json()["settings"]
            self.assertEqual((setting["base_url"], setting["protocol"]), (base, proto))
            probe = self.http.post(api + "/verify", timeout=5)
            report = probe.json()
            self.assertEqual((probe.status_code, report["upstream_status"]), (502, 404))
            self.assertEqual((report["protocol"], report["model"]), (proto, params["model"]))
            self.assertEqual(report["message"], report["error"])
            self.assertIs(report["accessible"], False)
            self.assertIsInstance(report["elapsed_ms"], int)
            self.assertGreaterEqual(report["elapsed_ms"], 0)
            self.assertNotIn(key, probe.text)
            path, body, headers = seen[-1]
            self.assertEqual(path, "/route/v1" + endpoint)
            self.assertIs(body["stream"], False)
            self.assertIn("input" if proto == OPENAI_RESPONSES else "messages", body)
            if proto == ANTHROPIC_MESSAGES:
                self.assertNotIn("Authorization", headers)
                self.assertEqual(headers["x-api-key"], key)
                self.assertEqual(headers["anthropic-version"], "2023-06-01")
                self.assertGreater(body["max_tokens"], 0)
            else:
                self.assertNotIn("x-api-key", headers)
                self.assertEqual(headers["Authorization"], "Bearer " + key)
        self.assertEqual(len(seen), 3)

    def test_native_parsers_require_matching_complete_assistant_text(self):
        msg = {"type": "message", "role": "assistant", "content": [{"type": "thinking", "thinking": "private"},
                                                                    {"type": "text", "text": "answer"}]}
        resp = {"object": "response", "status": "completed", "output": [
            {"type": "reasoning"}, {"type": "message", "role": "assistant",
                                    "content": [{"type": "output_text", "text": "answer"}]}]}
        self.assertEqual(response_text(ANTHROPIC_MESSAGES, msg), "answer")
        self.assertEqual(response_text(OPENAI_RESPONSES, resp), "answer")
        for protocol, body in ((ANTHROPIC_MESSAGES, resp), (OPENAI_RESPONSES, msg),
                               (ANTHROPIC_MESSAGES, {"choices": [{"message": {"content": "wrong protocol"}}]}),
                               (ANTHROPIC_MESSAGES, {**msg, "stop_reason": "max_tokens"}),
                               (OPENAI_RESPONSES, {**resp, "status": "incomplete"})):
            with self.assertRaises(ProviderError) as error:
                response_text(protocol, body)
            self.assertEqual(error.exception.upstream_status, 200)
