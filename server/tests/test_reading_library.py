"""End-to-end HTTP checks against a separate PostgreSQL schema and real PDFs."""
import os
import shutil
import subprocess
import tempfile
import threading
import unittest
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path

import pymupdf
import requests
from werkzeug.serving import make_server

from postgres_test import isolated_postgres, owner_test_app
from test_web_annotations_live import text_anchor
from utils.web_library import Library


SAMPLE = Path(__file__).resolve().parents[2] / "docs" / "examples" / "solar-study"


class ReadingLibrary(unittest.TestCase):
    def setUp(self):
        self.root = self.enterContext(tempfile.TemporaryDirectory())
        self.dsn = self.enterContext(isolated_postgres())
        app, credentials = owner_test_app(self.root, self.dsn)
        self.credentials = credentials
        self.library = app.extensions['pdf_library']
        self.addCleanup(self.library.close)
        server = make_server('127.0.0.1', 0, app, threaded=True)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)
        self.base = f'http://127.0.0.1:{server.server_port}/api'
        self.owner = self.enterContext(requests.Session())
        self.owner.trust_env = False
        self.owner.post(self.base + '/login', json=credentials, timeout=10).raise_for_status()
        self.pdf = (SAMPLE / 'original.pdf').read_bytes()
        self.anchor = text_anchor(self.pdf, 'original', 'original')
        self.docs = self.base + '/documents'
        self.center = self.base + '/annotations'
        self.first = self.upload('Photovoltaic.pdf')
        self.doc = self.docs + '/' + self.first['id']
        self.url = self.doc + '/reading'
        self.position = dict(page=2, fraction=0.43, horizontal=0.2, zoom=1.75, mode='original', layout='full')

    def upload(self, name):
        result = self.owner.post(self.docs, files={'file': (name, self.pdf)}, timeout=10)
        self.assertEqual(result.status_code, 201, result.text)
        return result.json()['document']

    def save(self, **data):
        response = self.owner.patch(self.url, json=data, timeout=10)
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()['reading']

    @unittest.skipUnless(os.environ.get("PDF2ZH_ANNOTATION_BROWSER"), "requires Chrome and Playwright")
    def test_browser_tags_and_markdown(self):
        other = self.upload("Storage.pdf")
        with pymupdf.open(stream=self.pdf, filetype="pdf") as pdf:
            excerpts = []
            for page in pdf:
                for block in page.get_text("dict")["blocks"]:
                    for line in block.get("lines", []):
                        quote = "".join(span["text"] for span in line["spans"]).strip()
                        if len(quote) < 8:
                            continue
                        rect = [n / (page.rect.width if i % 2 == 0 else page.rect.height)
                                for i, n in enumerate(line["bbox"])]
                        excerpts.append(dict(self.anchor, page=page.number + 1, quote=quote, rects=[rect]))
        for index in range(15):
            doc = self.first if index < 13 else other
            url = self.docs + '/' + doc['id'] + '/annotations'
            text = f"光伏观测 {index + 1:02d} · 记录光照、温度和电池输出。"
            if index == 14:
                text = "电池在晚间放电，比较供电和用电曲线。"
            created = self.owner.post(url, json=dict(excerpts[index], personal_note=text), timeout=10)
            self.assertEqual(created.status_code, 201)
            note = created.json()['annotation']
            if index < 14:
                saved = self.owner.put(url + '/' + note['id'] + '/tags',
                                       json=dict(expected_tags=[], tags=['实验方法']), timeout=10)
                self.assertEqual(saved.status_code, 200)
        subprocess.run(["node", str(Path(__file__).with_name("tags_browser.cjs")),
                        self.base.removesuffix("/api"), self.first["id"], other["id"], note['id']],
                       check=True, timeout=120, env={**os.environ, "PDF2ZH_TEST_USER": self.credentials['username'],
                                                   "PDF2ZH_TEST_PASSWORD": self.credentials['password']})
        with self.library.connect() as db:
            saved = db.execute("SELECT tags,personal_note FROM annotations WHERE id=%s", (note['id'],)).fetchone()
            self.assertEqual(saved['tags'], ['储能', '复习'])
            self.assertEqual(saved['personal_note'], text + ' 补充电量。')
            print('Saved tag and note fields:', saved)

    @unittest.skipUnless(os.environ.get("PDF2ZH_ANNOTATION_BROWSER"), "requires Chrome and Playwright")
    def test_browser_resume_collections_and_go_to_annotation(self):
        # Use the two existing published PDF editions, without running a model.
        doc_id = self.first["id"]
        result = self.library.files / doc_id / ("result-" + uuid.uuid4().hex)
        result.mkdir()
        shutil.copyfile(SAMPLE / "zh-CN.pdf", result / "mono.pdf")
        shutil.copyfile(SAMPLE / "bilingual.pdf", result / "dual.pdf")
        with self.library.connect() as db:
            db.execute("""UPDATE documents SET status='completed',progress=100,result_dir=%s,
                          result_source_lang=source_lang,result_target_lang=target_lang WHERE id=%s""",
                       (result.name, doc_id))
        other = self.upload("Storage.pdf")
        for doc, text in ((other, "电池在晚间放电，比较供电和用电曲线。"),
                          (self.first, "对比光照强度与输出功率，记录光伏电池的转换效率。")):
            url = self.docs + '/' + doc['id'] + '/annotations'
            self.owner.post(url, json=dict(self.anchor, personal_note=text), timeout=10).raise_for_status()
        subprocess.run(["node", str(Path(__file__).with_name("reading_browser.cjs")),
                        self.base.removesuffix("/api"), doc_id, other["id"]], check=True, timeout=120,
                       env={**os.environ, "PDF2ZH_TEST_USER": self.credentials['username'],
                            "PDF2ZH_TEST_PASSWORD": self.credentials['password']})
        with self.library.connect() as db:
            row = db.execute("SELECT * FROM document_reading WHERE document_id=%s", (doc_id,)).fetchone()
            self.assertEqual((row['status'], row['favorite'], row['mode'], row['layout'], row['zoom']),
                             ('read', True, 'dual', 'full', 1.5))
            self.assertEqual(row['page'], 1)
            self.assertIsNotNone(row['last_read_at'])
            self.assertEqual(self.owner.get(self.doc, timeout=10).json()['document']['reading']['page'], row['page'])
            print("Persisted reading:", {k: row[k] for k in ("page", "zoom", "mode", "layout", "favorite", "status")})

    def test_position_status_and_favorite_survive_reopen_and_cascade_on_delete(self):
        second = self.upload('Photovoltaic.pdf')
        self.assertIsNone(self.first['reading'])
        before = self.save(favorite=True)
        self.assertIsNone(before['last_read_at'])
        self.assertEqual(before['status'], 'unread')
        state = self.save(position=self.position)
        self.assertTrue(datetime.fromisoformat(state['last_read_at']).tzinfo)
        self.assertEqual(state, dict(self.position, favorite=True, status='reading', last_read_at=state['last_read_at']))
        self.assertEqual(self.save(status='read'), dict(state, status='read'))
        self.assertEqual(self.save(favorite=False), dict(state, favorite=False, status='read'))
        state = self.save(position=dict(self.position, page=1))
        self.assertEqual((state['status'], state['favorite']), ('read', False))
        detail = self.owner.get(self.doc, timeout=10).json()['document']
        self.assertEqual(detail, dict(self.first, reading=state))  # Including original updated_at and translation status.
        listed = self.owner.get(self.docs, timeout=10).json()['documents']
        self.assertEqual({d['id']: d['reading'] for d in listed}, {self.first['id']: state, second['id']: None})
        self.assertEqual(self.save(status='unread'), dict(state, status='unread'))
        renamed = self.owner.patch(self.doc, json={'name': 'Renamed.pdf'}, timeout=10)
        reopened = Library(self.root, dsn=self.dsn)
        self.addCleanup(reopened.close)
        self.assertEqual(reopened.get(self.first['id']), renamed.json()['document'])
        with self.library.connect() as db:
            self.assertEqual(db.execute('SELECT document_id,status,zoom FROM document_reading').fetchall(),
                             [dict(document_id=self.first['id'], status='unread', zoom=1.75)])
        self.owner.delete(self.doc, timeout=10).raise_for_status()
        self.assertEqual(self.owner.patch(self.url, json={'favorite': True}, timeout=10).status_code, 404)
        with self.library.connect() as db:
            self.assertIsNone(db.execute('SELECT * FROM document_reading').fetchone())

    def test_racing_initial_updates_preserve_independent_fields(self):
        gate = threading.Barrier(3)

        def save(data):
            with requests.Session() as http:
                http.trust_env = False
                http.cookies.update(self.owner.cookies)
                gate.wait(timeout=5)
                http.patch(self.url, json=data, timeout=10).raise_for_status()

        with ThreadPoolExecutor(3) as pool:
            list(pool.map(save, ({'status': 'read'}, {'favorite': True}, {'position': self.position})))
        state = self.owner.get(self.doc, timeout=10).json()['document']['reading']
        self.assertIsNotNone(state.pop('last_read_at'))
        self.assertEqual(state, dict(self.position, status='read', favorite=True))

    def test_reject_invalid_position_and_private_data_in_guest_sessions(self):
        state = self.save(position=self.position)
        invalid = [{}, {'favorite': 1}, {'status': 'completed'}, {'status': 'read', 'favorite': True},
                   {'last_read_at': '2020'}, {'position': []}, {'position': {'page': 1}}]
        for field, value in (('page', True), ('page', 3), ('zoom', 8.1), ('zoom', '2'),
                             ('fraction', -0.1), ('horizontal', 1.01), ('mode', 'other'), ('layout', None)):
            invalid.append({'position': {**self.position, field: value}})
        for data in invalid:
            with self.subTest(data=data):
                self.assertEqual(self.owner.patch(self.url, json=data, timeout=10).status_code, 400)
        dual = {'position': dict(self.position, mode='dual')}
        self.assertEqual(self.owner.patch(self.url, json=dual, timeout=10).status_code, 409)
        with requests.Session() as http:
            http.trust_env = False
            self.assertEqual(http.get(self.center, timeout=10).status_code, 401)
            http.post(self.base + '/guest', timeout=10).raise_for_status()
            self.assertNotIn('reading', http.get(self.docs, timeout=10).json()['documents'][0])
            self.assertNotIn('reading', http.get(self.doc, timeout=10).json()['document'])
            self.assertEqual(http.patch(self.url, json={'status': 'read'}, timeout=10).status_code, 403)
            self.assertEqual(http.get(self.center, timeout=10).status_code, 403)
        self.assertEqual(self.owner.get(self.doc, timeout=10).json()['document']['reading'], state)

    def test_saved_annotations_search_across_documents_and_pagination(self):
        def search(**params):
            result = self.owner.get(self.center, params=params, timeout=10)
            self.assertEqual(result.status_code, 200, result.text)
            return result.json()

        second = self.upload('Solar.pdf')
        other = self.docs + '/' + second['id']
        for url, text in ((self.doc, '光照 100%_A'), (other, '太阳能')):
            self.owner.post(url + '/annotations', json=dict(self.anchor, personal_note=text), timeout=10).raise_for_status()
        draft = self.owner.post(self.doc + '/annotations', json=self.anchor, timeout=10).json()['annotation']
        self.assertFalse(draft['saved'])
        results = search(type='note')
        self.assertEqual(results['total'], 2)
        self.assertEqual(search(q='SUNLIGHT'), results)
        self.assertEqual(search(limit=1)['annotations'], results['annotations'][:1])
        self.assertEqual(search(offset=1)['annotations'], results['annotations'][1:])
        self.assertEqual(search(offset=2), dict(annotations=[], total=2))
        self.assertEqual(search(type='chat'), dict(annotations=[], total=0))
        self.assertEqual(search(q='100%_a'), search(q='photovoltaic'))
        self.assertEqual(search(q='100%_a')['total'], 1)
        entry = search(q='太阳能')['annotations'][0]
        self.assertEqual((entry['document_name'], entry['document_id']), ('Solar.pdf', second['id']))
        self.assertEqual((entry['stale'], entry['turn_count'], entry['match_text']), (False, 0, ''))
        self.assertTrue({'turns', 'summary', 'lease'}.isdisjoint(entry))
        for invalid in ({'type': 'bad'}, {'q': '\x00'}, {'limit': 101}, {'offset': -1}, {'limit': 'n'}):
            self.assertEqual(self.owner.get(self.center, params=invalid, timeout=10).status_code, 400)
        self.owner.delete(other, timeout=10).raise_for_status()
        self.assertEqual(search()['total'], 1)
        self.assertEqual(search(q='太阳能'), dict(annotations=[], total=0))
