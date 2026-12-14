"""Manual PDF annotations with a real HTTP server and an independent PostgreSQL schema."""
import tempfile
import threading
import unittest
import uuid
from concurrent.futures import ThreadPoolExecutor

import pymupdf
import requests
from flask import Flask
from werkzeug.serving import make_server

from postgres_test import isolated_postgres
from utils.web_library import register_library


class PersonalAnnotations(unittest.TestCase):
    def setUp(self):
        app = Flask(__name__)
        root = self.enterContext(tempfile.TemporaryDirectory())
        self.library = register_library(app, root, dsn=self.enterContext(isolated_postgres()))
        self.addCleanup(self.library.close)
        server = make_server('127.0.0.1', 0, app, threaded=True)
        thread = threading.Thread(target=server.serve_forever)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)
        base = f'http://127.0.0.1:{server.server_port}/api/documents'
        with pymupdf.open() as pdf:
            page = pdf.new_page()
            quote = 'Solar panels convert sunlight.'
            page.insert_text((72, 72), quote)
            rect = page.search_for(quote)[0]
            bounds = [rect.x0/page.rect.width, rect.y0/page.rect.height,
                      rect.x1/page.rect.width, rect.y1/page.rect.height]
            upload = requests.post(base, files={'file': ('solar.pdf', pdf.tobytes())}, timeout=5)
        self.assertEqual(upload.status_code, 201)
        self.collection = base + '/' + upload.json()['document']['id'] + '/annotations'
        self.anchor = dict(page=1, quote=quote, revision='original', kind='original', rects=[bounds])

    def test_create_replay_edit_delete_without_model(self):
        request_id = uuid.uuid4().hex
        text = '我的理解\n\n  1. 保留自己的记录。'
        fields = dict(self.anchor, personal_note=text, request_id=request_id)
        created = requests.post(self.collection, json=fields, timeout=5)
        self.assertEqual(created.status_code, 201)
        note = created.json()['annotation']
        self.assertEqual((note['saved'], note['personal_note'], note['note_version'], note['turns']),
                         (True, text, 1, []))
        self.assertEqual(requests.post(self.collection, json=fields, timeout=5).status_code, 200)
        self.assertEqual(requests.post(self.collection, json={**fields, 'personal_note': '另一段内容'},
                                       timeout=5).status_code, 409)
        item = self.collection + '/' + note['id']
        edit = dict(personal_note='补充：要考虑阴影面积。', expected_note_version=1)
        for _ in range(2):
            response = requests.post(item + '/save', json=edit, timeout=5)
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.json()['annotation']['note_version'], 2)
        self.assertEqual(requests.post(item + '/save', json=dict(personal_note='', expected_note_version=2),
                                       timeout=5).status_code, 409)
        self.assertEqual(requests.get(item, timeout=5).json()['annotation']['personal_note'], edit['personal_note'])
        self.assertEqual([n['id'] for n in requests.get(self.collection, timeout=5).json()['annotations']], [note['id']])
        with self.library.connect() as db:
            row = db.execute('SELECT saved,expires_at,personal_note,note_version FROM annotations').fetchone()
            self.assertEqual(tuple(row.values()), (1, None, edit['personal_note'], 2))
            self.assertEqual(db.execute('SELECT count(*) FROM annotation_turns').fetchone()['count'], 0)
        self.assertEqual(requests.delete(item, timeout=5).status_code, 200)
        self.assertEqual(requests.get(item, timeout=5).status_code, 404)

    def test_draft_save_validation_and_simultaneous_edits(self):
        for value in (None, '', ' \t ', 8, 'a\x00b', '字' * 10001):
            with self.subTest(value=type(value)):
                self.assertEqual(requests.post(self.collection, json={**self.anchor, 'personal_note': value},
                                               timeout=5).status_code, 400)
        created = requests.post(self.collection, json=self.anchor, timeout=5)
        draft = created.json()['annotation']
        self.assertEqual((draft['saved'], draft['note_version'], draft['personal_note']), (False, 0, ''))
        item = self.collection + '/' + draft['id']
        self.assertEqual(requests.post(item + '/save', json={}, timeout=5).status_code, 409)
        self.assertEqual(requests.post(item + '/save', json={'personal_note': '正文'}, timeout=5).status_code, 400)
        gate = threading.Barrier(2)

        def save(text):
            gate.wait(timeout=5)
            data = dict(personal_note=text, expected_note_version=0)
            return requests.post(item + '/save', json=data, timeout=5)

        with ThreadPoolExecutor(2) as pool:
            responses = list(pool.map(save, ('独立的第一份解释', '独立的第二份解释')))
        self.assertEqual(sorted(r.status_code for r in responses), [200, 409])
        winner = next(r.json()['annotation'] for r in responses if r.status_code == 200)
        self.assertEqual((winner['note_version'], winner['turns']), (1, []))
        self.assertEqual(requests.get(item, timeout=5).json()['annotation'], winner)

