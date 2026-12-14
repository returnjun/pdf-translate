"""Real folder context menu, translation queue, persisted progress and PDF output."""
import json
import os
import shutil
import subprocess
import tempfile
import threading
import unittest
from pathlib import Path

import pymupdf
import requests
from werkzeug.serving import make_server

from postgres_test import isolated_postgres, owner_test_app


@unittest.skipUnless(os.environ.get("PDF2ZH_LIVE_PROTOCOL") and os.environ.get("PDF2ZH_ANNOTATION_BROWSER"),
                     "requires PostgreSQL, a real configured translator, and Chrome")
class TranslationQueueBrowserTest(unittest.TestCase):
    def test_context_menu_tracks_two_translations(self):
        self.exercise_queue(batch=False)

    def test_folder_button_translates_only_eligible_pdfs(self):
        self.exercise_queue(batch=True)

    def exercise_queue(self, *, batch):
        root = self.enterContext(tempfile.TemporaryDirectory())
        old_dir = os.environ.get("PDF2ZH_LIBRARY_DIR")
        os.environ["PDF2ZH_LIBRARY_DIR"] = root
        if old_dir is None:
            self.addCleanup(os.environ.pop, "PDF2ZH_LIBRARY_DIR", None)
        else:
            self.addCleanup(os.environ.__setitem__, "PDF2ZH_LIBRARY_DIR", old_dir)
        app, credentials = owner_test_app(root, self.enterContext(isolated_postgres()))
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
        http.post(base + "/api/login", json=credentials, timeout=10).raise_for_status()
        settings = {k: os.environ["PDF2ZH_LIVE_" + k.upper()] for k in ("protocol", "base_url", "model", "api_key")}
        folder = http.post(base + "/api/folders", json={"name": "光伏研究"}, timeout=10)
        self.assertEqual(folder.status_code, 201)
        folder_id = folder.json()["folder"]["id"]
        samples = Path(__file__).resolve().parents[2] / "docs/examples/solar-study"
        source = samples / "original.pdf"

        def upload(name, contents, destination):
            response = http.post(base + "/api/documents", data={"folder_id": destination},
                                 files={"file": (name, contents, "application/pdf")}, timeout=15)
            self.assertEqual(response.status_code, 201)
            return response.json()["document"]["id"]

        ids = []
        with pymupdf.open(source) as original:
            for name in ("光伏发电与储能.pdf", "电池储能摘录.pdf"):
                if ids:
                    original.select([1])
                ids.append(upload(name, original.tobytes(), folder_id))

        untouched = {}
        if batch:
            nested = http.post(base + "/api/folders", json={"name": "子文件夹", "parent_id": folder_id}, timeout=10)
            self.assertEqual(nested.status_code, 201)
            source_bytes = source.read_bytes()
            nested_id = upload("子文件夹中的论文.pdf", source_bytes, nested.json()["folder"]["id"])
            outside_id = upload("文库根目录中的论文.pdf", source_bytes, "")
            completed_id = upload("已有译本.pdf", source_bytes, folder_id)
            revision = "result-existing"
            results = library.files / completed_id / revision
            results.mkdir()
            shutil.copyfile(samples / "zh-CN.pdf", results / "mono.pdf")
            shutil.copyfile(samples / "bilingual.pdf", results / "dual.pdf")
            with library.connect() as db:
                db.execute("""UPDATE documents SET status='completed',progress=100,result_dir=%s,
                            result_source_lang='en',result_target_lang='zh-CN' WHERE id=%s""", (revision, completed_id))
                db.execute("UPDATE documents SET status='failed',error='翻译已中断',progress=17 WHERE id=%s", (ids[1],))
                db.execute("UPDATE settings SET api_key=''")
                untouched = {row["id"]: row for row in db.execute(
                    "SELECT * FROM documents WHERE id=ANY(%s)", ([nested_id, outside_id, completed_id],))}
            no_key = http.post(base + f"/api/folders/{folder_id}/translate", json={}, timeout=10)
            self.assertEqual(no_key.status_code, 400)
            with library.connect() as db:
                self.assertEqual([row["status"] for row in db.execute("SELECT status FROM documents WHERE id=ANY(%s) ORDER BY status",
                                                                      (ids,))], ["failed", "original"])
        http.put(base + "/api/settings", json=settings, timeout=10).raise_for_status()

        # Record committed progress changes in this test schema, including fast stages
        # that a separate polling client might miss between UI frames.
        with library.connect() as db:
            db.execute("""CREATE TABLE seen_progress (document_id text, status text, progress integer);
                CREATE FUNCTION record_progress() RETURNS trigger LANGUAGE plpgsql AS $$
                BEGIN INSERT INTO seen_progress VALUES (NEW.id, NEW.status, NEW.progress); RETURN NEW; END $$;
                CREATE TRIGGER collect_progress AFTER UPDATE OF status, progress ON documents
                FOR EACH ROW EXECUTE FUNCTION record_progress();""")
        env = {**os.environ, "PDF2ZH_TEST_OWNER": credentials["username"],
               "PDF2ZH_TEST_OWNER_PASSWORD": credentials["password"]}
        args = ["node", str(Path(__file__).with_name("translation_queue_browser.cjs")), base, folder_id, *ids]
        if batch:
            args.append("--batch")
        result = subprocess.run(args, env=env, check=True, stdout=subprocess.PIPE,
                                encoding="utf-8", timeout=360)
        observed = json.loads(result.stdout)
        with library.connect() as db:
            persisted = {(row["document_id"], row["progress"]) for row in db.execute(
                "SELECT DISTINCT document_id,progress FROM seen_progress WHERE status='running'")}
            self.assertTrue(all(tuple(observation) in persisted for observation in observed))
            for row in db.execute("SELECT status,progress FROM documents WHERE id=ANY(%s)", (ids,)):
                self.assertEqual((row["status"], row["progress"]), ("completed", 100))
            if untouched:
                after = {row["id"]: row for row in db.execute("SELECT * FROM documents WHERE id=ANY(%s)", (list(untouched),))}
                self.assertEqual(after, untouched)
        for doc_id, pages in zip(ids, (2, 1)):
            for kind in ("mono", "dual"):
                response = http.get(f"{base}/api/documents/{doc_id}/files/{kind}", timeout=10)
                self.assertEqual(response.status_code, 200)
                with pymupdf.open(stream=response.content, filetype="pdf") as pdf:
                    self.assertEqual(len(pdf), pages)
                    self.assertRegex(pdf[0].get_text(), r"[\u3400-\u9fff]")
        print(("Folder batch returned HTTP 202 with two IDs; repeated submit accepted zero. " if batch else
               "Right-click translation returned HTTP 202 twice. ") + "Intermediate percentages observed in "
              f"Chrome, the document-list API and PostgreSQL: {sorted({n for _, n in observed})}. "
              "Both jobs completed at 100%, with original page counts and Chinese text in both editions.")
