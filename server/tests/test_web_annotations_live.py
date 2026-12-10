"""Opt-in test of selection chat using a real gateway, PDFs, HTTP and PostgreSQL."""
import os
import subprocess
import tempfile
import threading
import time
import unittest
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pymupdf
import requests
from werkzeug.serving import make_server

from postgres_test import isolated_postgres, owner_test_app
from utils.web_annotations import _next_prompt, _summary_messages


QUOTE = "Solar cells convert sunlight into electricity."


def solar_pdf():
    with pymupdf.open() as pdf:
        for number, line in enumerate((QUOTE, "Storage helps supply power after sunset."), 1):
            page = pdf.new_page()
            page.insert_text((72, 80), line, fontsize=15)
            paragraphs = (
                "This reading note describes a small photovoltaic installation. The panel produces "
                "electricity during daylight hours. A meter records both incoming light and power "
                "at the terminals, which allows the reader to compare the two measurements.",
                "To compare observations, the team records temperature and panel orientation. "
                "The same panel can produce different readings on two clear days. Temperature "
                "affects conversion efficiency, while shading changes the available light.",
                "Storage shifts the time at which electricity can be used. The battery charges "
                "when supply exceeds demand and discharges when the building needs additional "
                "power. Each observation includes the charge level and the local time.",
                "The resulting report separates energy production from energy consumption. "
                "This distinction makes it possible to explain evening demand even when there "
                "is no direct sunlight. All measurements are reported in the same units.",
            )
            for i, paragraph in enumerate(paragraphs):
                top = 128 + i * 112
                remaining = page.insert_textbox((72, top, 515, top + 95), paragraph, fontsize=13)
                assert remaining >= 0
            page.insert_text((72, 710), str(number), fontsize=10)
        return pdf.tobytes()


def text_anchor(pdf_bytes, kind, revision):
    with pymupdf.open(stream=pdf_bytes, filetype="pdf") as pdf:
        page = pdf[0]
        line = page.get_text("blocks", sort=True)[0]
        left, top, right, bottom = line[:4]
        return dict(kind=kind, revision=revision, page=1, quote=line[4].strip(),
                    rects=[[left / page.rect.width, top / page.rect.height,
                            right / page.rect.width, bottom / page.rect.height]])


@unittest.skipUnless(os.environ.get("PDF2ZH_LIVE_PROTOCOL"), "requires a real configured model")
class LiveAnnotations(unittest.TestCase):
    def setUp(self):
        storage = tempfile.TemporaryDirectory()
        self.addCleanup(storage.cleanup)
        self.root = storage.name
        self.previous_dir = os.environ.get("PDF2ZH_LIBRARY_DIR")
        os.environ["PDF2ZH_LIBRARY_DIR"] = self.root
        self.addCleanup(self.restore_environment)
        app, credentials = owner_test_app(self.root, self.enterContext(isolated_postgres()))
        self.library = app.extensions["pdf_library"]
        self.addCleanup(self.library.close)
        server = make_server("127.0.0.1", 0, app, threaded=True)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)
        self.base = f"http://127.0.0.1:{server.server_port}"
        self.http = self.enterContext(requests.Session())
        self.http.trust_env = False
        self.http.post(self.base + "/api/login", json=credentials, timeout=5).raise_for_status()
        self.browser_env = {**os.environ, "PDF2ZH_TEST_OWNER": credentials["username"],
                            "PDF2ZH_TEST_OWNER_PASSWORD": credentials["password"]}
        settings = {key: os.environ["PDF2ZH_LIVE_" + key.upper()] for key in
                    ("protocol", "base_url", "model", "api_key")}
        self.library.save_settings(settings)
        self.pdf = solar_pdf()
        uploaded = self.http.post(self.base + "/api/documents", files={"file": ("Solar study.pdf", self.pdf)}, timeout=10)
        self.assertEqual(uploaded.status_code, 201)
        self.doc_id = uploaded.json()["document"]["id"]
        self.doc = self.base + "/api/documents/" + self.doc_id
        self.collection = self.doc + "/annotations"

    def restore_environment(self):
        if self.previous_dir is None:
            os.environ.pop("PDF2ZH_LIBRARY_DIR", None)
        else:
            os.environ["PDF2ZH_LIBRARY_DIR"] = self.previous_dir

    def post(self, url, payload, expected=200):
        result = self.http.post(url, json=payload, timeout=240)
        self.assertEqual(result.status_code, expected, result.json().get("error"))
        return result.json()

    def translate(self):
        self.post(self.doc + "/translate", {"source_lang": "en", "target_lang": "zh-CN"}, 202)
        until = time.monotonic() + 360
        while time.monotonic() < until:
            doc = self.http.get(self.doc, timeout=10).json()["document"]
            if doc["status"] in ("completed", "failed"):
                self.assertEqual(doc["status"], "completed", doc["error"])
                return doc["mono_revision"]
            time.sleep(0.5)
        self.fail("PDF translation did not finish within six minutes")

    def test_personal_note_with_a_real_answer(self):
        personal = '仅供自己复查的标识 ' + uuid.uuid4().hex
        anchor = text_anchor(self.pdf, 'original', 'original')
        note = self.post(self.collection, {**anchor, 'personal_note': personal, 'request_id': str(uuid.uuid4())},
                         201)['annotation']
        self.assertEqual(note['turns'], [])
        item = self.collection + '/' + note['id']
        question = '用一句话解释选中的太阳能材料。'
        with self.library.connect() as db:
            row = db.execute('SELECT * FROM annotations WHERE id=%s', (note['id'],)).fetchone()
            prompt, _ = _next_prompt(db, row, question, 1, [])
            self.assertTrue(all(personal not in m['content'] for m in [*prompt, *_summary_messages(row, [])]))
        answered = self.post(item + '/turns', {'question': question, 'request_id': 'first'})['annotation']
        self.assertEqual(answered['personal_note'], personal)
        self.assertTrue(answered['turns'][0]['answer'].strip())
        cleared = self.post(item + '/save', {'personal_note': '', 'expected_note_version': 1})['annotation']
        self.assertEqual((cleared['saved'], cleared['personal_note'], cleared['note_version']), (True, '', 2))
        self.assertEqual(self.http.get(item, timeout=5).json()['annotation']['turns'], answered['turns'])
        with self.library.connect() as db:
            stored = db.execute('SELECT question,answer FROM annotation_turns WHERE annotation_id=%s',
                                (note['id'],)).fetchone()
            self.assertEqual(stored, {'question': question, 'answer': answered['turns'][0]['answer']})

    def test_context_isolation_compaction_and_delete_in_flight(self):
        anchor = text_anchor(self.pdf, "original", "original")
        first, other = [self.post(self.collection, anchor, 201)["annotation"]["id"] for _ in range(2)]
        url = self.collection + "/" + first
        secret = "SOLAR-" + uuid.uuid4().hex[:10].upper()
        question = {"question": "本文实验组的固定代号是 " + secret + "。请记住该代号并只回复该代号。", "request_id": "initial"}
        detail = self.post(url + "/turns", question)["annotation"]
        self.assertIn(secret, detail["turns"][0]["answer"])
        self.assertEqual(self.http.get(self.collection, timeout=5).json()["annotations"], [])
        self.assertEqual(self.post(url + "/turns", question)["annotation"]["turns"], detail["turns"])
        self.post(url + "/turns", {**question, "question": "changed"}, 409)
        self.assertTrue(self.post(url + "/save", {})["annotation"]["saved"])
        for n in range(2, 10):
            self.post(url + "/turns", {"question": f"只回复数字 {n}。", "request_id": str(n)})
        after = self.post(url + "/turns", {"question": "我们约定的实验组代号是什么？只回答代号。", "request_id": "recall"})["annotation"]
        self.assertIn(secret, after["turns"][-1]["answer"])
        self.assertEqual(len(after["turns"]), 10)
        self.assertGreater(after["summary_through"], 0)
        exact = self.post(url + "/turns", {"question": "请逐字给出第1轮用户的原始问题。", "request_id": "verbatim"})["annotation"]
        self.assertIn(question["question"], exact["turns"][-1]["answer"])
        with self.library.connect() as db:
            summary_row = db.execute("SELECT summary_through,summary FROM annotations WHERE id=%s", (first,)).fetchone()
            covered = summary_row['summary_through']
            self.assertIn(secret, summary_row['summary'])
            self.assertEqual(db.execute("SELECT count(*) FROM annotation_turns WHERE annotation_id=%s", (first,)).fetchone()['count'], 11)
        isolated = self.post(self.collection + "/" + other + "/turns", {
            "question": "我们之前约定的实验组代号是什么？没有约定就回复未知。", "request_id": "independent",
        })["annotation"]
        self.assertNotIn(secret, isolated["turns"][-1]["answer"])
        if os.environ.get("PDF2ZH_ANNOTATION_BROWSER"):
            subprocess.run(["node", str(Path(__file__).with_name("annotation_browser.cjs")),
                            self.base + "/#doc/" + self.doc_id, "--history", first], check=True, timeout=180, env=self.browser_env)
        with ThreadPoolExecutor(max_workers=1) as pool:
            response = pool.submit(requests.post, url + "/turns", cookies=self.http.cookies.copy(), json={
                "question": "用三段话解释原文的实验背景。", "request_id": "in-flight"}, timeout=180)
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline:
                with self.library.connect() as db:
                    if db.execute("SELECT lease FROM annotations WHERE id=%s", (first,)).fetchone()['lease']:
                        break
                time.sleep(0.01)
            else:
                self.fail("Concurrent answer did not acquire its PostgreSQL lease")
            self.assertEqual(self.http.delete(url, timeout=5).status_code, 200)
            self.assertEqual(response.result().status_code, 404)
        self.assertEqual(self.http.get(url, timeout=5).status_code, 404)
        with self.library.connect() as db:
            self.assertEqual(db.execute("SELECT count(*) FROM annotation_turns WHERE annotation_id=%s", (first,)).fetchone()['count'], 0)
        print(f"live model: 11 turns, summary through {covered}, recall and exact quote verified; "
              "independent draft isolated; DELETE=200, late completion=404, remaining turn rows=0", flush=True)

    @unittest.skipUnless(os.environ.get("PDF2ZH_ANNOTATION_BROWSER"), "requires Playwright and a Chromium browser")
    def test_bilingual_browser_and_revision(self):
        revision = self.translate()
        script = Path(__file__).with_name("annotation_browser.cjs")
        args = ["node", str(script), self.base + "/#doc/" + self.doc_id]
        if path := os.environ.get("PDF2ZH_ANNOTATION_SCREENSHOT"):
            args.append(path)
        subprocess.run(args, check=True, timeout=360, env=self.browser_env)
        contents = self.http.get(self.doc + "/files/mono", timeout=10).content
        anchor = text_anchor(contents, "mono", revision)
        record = self.post(self.collection, anchor, 201)["annotation"]
        url = self.collection + "/" + record["id"]
        self.post(url + "/turns", {"question": "用一句话解释这段文字。", "request_id": "before"})
        self.post(url + "/save", {})
        self.assertNotEqual(self.translate(), revision)
        old = self.http.get(url, timeout=5).json()["annotation"]
        self.assertTrue(old["stale"])
        self.assertEqual(old["quote"], anchor["quote"])
        self.assertEqual(len(old["turns"]), 1)
        self.post(self.collection, anchor, 409)
        self.assertEqual(self.http.get(self.doc + "/files/mono", params={"revision": revision}, timeout=5).status_code, 409)
        subprocess.run(["node", str(script), self.base + "/#doc/" + self.doc_id, "--stale", record["id"]],
                       check=True, timeout=180, env=self.browser_env)
        self.assertEqual(self.http.delete(self.doc, timeout=10).status_code, 200)
        with self.library.connect() as db:
            self.assertEqual(db.execute("SELECT count(*) FROM annotations").fetchone()['count'], 0)
            self.assertEqual(db.execute("SELECT count(*) FROM annotation_turns").fetchone()['count'], 0)
        print("real retranslation: old annotation stale, old file revision=409, document deletion cascaded", flush=True)
