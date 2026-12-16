"""Tag editing, saved filters and Markdown downloads through the authenticated app."""
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor

import pymupdf
import requests
from werkzeug.serving import make_server

from postgres_test import isolated_postgres, owner_test_app
from test_reading_library import SAMPLE
from utils.web_annotations import _next_prompt
from utils.web_database import initialize


class AnnotationTags(unittest.TestCase):
    def setUp(self):
        root = self.enterContext(tempfile.TemporaryDirectory())
        app, credentials = owner_test_app(root, self.enterContext(isolated_postgres()))
        self.library = app.extensions['pdf_library']
        self.addCleanup(self.library.close)
        server = make_server('127.0.0.1', 0, app, threaded=True)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)
        self.api = f'http://127.0.0.1:{server.server_port}/api'
        self.center = self.api + '/annotations'
        self.export = self.center + '/export'
        self.http = self.enterContext(requests.Session())
        self.http.trust_env = False
        self.http.post(self.api + '/login', json=credentials, timeout=10).raise_for_status()
        self.pdf = (SAMPLE / 'original.pdf').read_bytes()
        self.anchors = {}
        with pymupdf.open(stream=self.pdf, filetype='pdf') as pdf:
            for page in pdf:
                l, t, r, b, quote = page.get_text('blocks', sort=True)[0][:5]
                w, h = page.rect.width, page.rect.height
                self.anchors[page.number + 1] = dict(kind='original', revision='original', page=page.number + 1,
                                                    quote=quote.strip(), rects=[[l/w, t/h, r/w, b/h]])
        self.doc = self.upload('Solar.pdf')
        self.note = self.create(self.doc, '比较光照与发电量')
        self.item = self.doc + '/annotations/' + self.note['id']

    def upload(self, name):
        url = self.api + '/documents'
        reply = self.http.post(url, files={'file': (name, self.pdf)}, timeout=10)
        reply.raise_for_status()
        return url + '/' + reply.json()['document']['id']

    def create(self, url, text=None, page=1):
        data = dict(self.anchors[page])
        if text is not None:
            data['personal_note'] = text
        result = self.http.post(url + '/annotations', json=data, timeout=10)
        result.raise_for_status()
        return result.json()['annotation']

    def tags(self, labels, expected=(), status=200):
        reply = self.http.put(self.item + '/tags', json=dict(tags=labels, expected_tags=list(expected)), timeout=10)
        self.assertEqual(reply.status_code, status, reply.text)
        return reply.json()

    def search(self, **filters):
        reply = self.http.get(self.center, params=filters, timeout=10)
        reply.raise_for_status()
        return reply.json()

    def download(self, **data):
        reply = self.http.post(self.export, json=data, timeout=15)
        self.assertEqual(reply.status_code, 200, reply.text[:250])
        self.assertIn('text/markdown', reply.headers['Content-Type'])
        self.assertIn('attachment; filename=annotations.md', reply.headers['Content-Disposition'])
        return reply.content.decode('utf-8')

    def test_upgrade_normalization_detail_and_prompt_privacy(self):
        # Reopen the isolated database with a saved note from the pre-tags schema.
        with self.library.connect() as db:
            db.execute('ALTER TABLE annotations DROP COLUMN tags')
            initialize(db)
        self.assertEqual(self.http.get(self.item, timeout=10).json()['annotation'], self.note)
        tags = ['Multi Hop', '创新点']
        tagged = self.tags([' Multi Hop ', '创新点', 'multi hop', '创新点'])['annotation']
        self.assertEqual(tagged['tags'], tags)
        self.assertEqual(tagged['note_version'], self.note['note_version'])
        self.assertEqual(self.http.get(self.item, timeout=10).json()['annotation'], tagged)
        listing = self.http.get(self.doc + '/annotations', timeout=10).json()['annotations']
        self.assertEqual(listing[0]['tags'], tags)
        self.assertEqual(self.search(q='hOP')['annotations'][0]['tags'], tags)
        self.assertEqual(self.search(tag='hop')['total'], 0)
        self.assertEqual(self.search(tag='multi hop', q='光照', type='note')['total'], 1)
        self.assertEqual(self.search(tag='multi hop', type='chat')['total'], 0)
        with self.library.connect() as db:
            initialize(db)
            row = db.execute('SELECT * FROM annotations WHERE id=%s', (self.note['id'],)).fetchone()
            self.assertEqual(row['tags'], tags)
            messages, _ = _next_prompt(db, row, '请解释', 1, [])
            self.assertIn(row['quote'], str(messages))
            for private in [*tags, row['personal_note']]:
                self.assertNotIn(private, str(messages))
        self.assertEqual(self.tags([], expected=tags)['annotation']['tags'], [])
        self.assertEqual(self.search(untagged='1')['total'], 1)

    def test_racing_updates_return_current_tags_on_conflict(self):
        gate = threading.Barrier(2)

        def submit(label):
            with requests.Session() as client:
                client.trust_env = False
                client.cookies.update(self.http.cookies)
                gate.wait(timeout=5)
                return client.put(self.item + '/tags', json=dict(tags=[label], expected_tags=[]), timeout=10)

        with ThreadPoolExecutor(2) as pool:
            replies = sorted(pool.map(submit, ['方法', '结果']), key=lambda r: r.status_code)
        self.assertEqual([r.status_code for r in replies], [200, 409])
        winner = replies[0].json()['annotation']
        self.assertEqual(replies[1].json()['annotation'], winner)
        self.assertEqual(self.http.get(self.item, timeout=10).json()['annotation'], winner)
        self.assertEqual(self.tags(winner['tags'])['annotation'], winner)  # Lost response replay.

    def test_invalid_filters_tags_drafts_and_permissions(self):
        for invalid in (None, 'A', [None], [''], ['   '], ['a,b'], ['a，b'], ['\nA'], ['\x00'], ['a' * 33],
                        [str(i) for i in range(13)]):
            with self.subTest(tags=invalid):
                self.tags(invalid, status=400)
        self.assertEqual(self.http.put(self.item + '/tags', json=dict(tags=[]), timeout=10).status_code, 400)
        for filters in ({'tag': 'a,b'}, {'tag': 'a', 'untagged': '1'}, {'untagged': '0'}):
            self.assertEqual(self.http.get(self.center, params=filters, timeout=10).status_code, 400)
            self.assertEqual(self.http.post(self.export, json=dict(filters=filters), timeout=10).status_code, 400)
        for data in ({}, {'ids': []}, {'ids': [1]}, {'filters': {'limit': 10}}, {'filters': {'q': None}},
                     {'filters': {'document_id': []}}, {'ids': [self.note['id']], 'filters': {}}):
            self.assertEqual(self.http.post(self.export, json=data, timeout=10).status_code, 400)
        draft = self.create(self.doc)
        edit = dict(tags=['重点'], expected_tags=[])
        draft_url = self.doc + '/annotations/' + draft['id']
        self.assertEqual(self.http.put(draft_url + '/tags', json=edit, timeout=10).status_code, 409)
        for data in ({'ids': [self.note['id'], draft['id']]}, {'filters': {'tag': '不存在'}}):
            self.assertEqual(self.http.post(self.export, json=data, timeout=10).status_code, 409)
        with requests.Session() as visitor:
            visitor.trust_env = False
            for expected in (401, 403):
                if expected == 403:
                    visitor.post(self.api + '/guest', timeout=10).raise_for_status()
                self.assertEqual(visitor.get(self.center + '/filters', timeout=10).status_code, expected)
                self.assertEqual(visitor.put(self.item + '/tags', json=edit, timeout=10).status_code, expected)
                self.assertEqual(visitor.post(self.export, json={'filters': {}}, timeout=10).status_code, expected)
        self.assertEqual(self.http.get(self.item, timeout=10).json()['annotation'], self.note)

    def test_document_filters_explicit_selection_and_deleted_entries(self):
        self.tags(['RAG', '研究方法'])
        other = self.upload('Battery.pdf')
        later_page = self.create(other, '储能调峰', page=2)
        first_page = self.create(other, '比较日照曲线')
        self.create(self.upload('Draft.pdf'))
        choices = self.http.get(self.center + '/filters', timeout=10).json()
        self.assertEqual([d['name'] for d in choices['documents']], ['Battery.pdf', 'Solar.pdf'])
        self.assertCountEqual(choices['tags'], ['RAG', '研究方法'])
        folder_id = None
        for name in ('实验', '电池'):
            result = self.http.post(self.api + '/folders', json=dict(name=name, parent_id=folder_id), timeout=10)
            folder_id = result.json()['folder']['id']
        self.http.patch(other, json=dict(folder_id=folder_id), timeout=10).raise_for_status()
        same_name = self.upload('Battery.pdf')
        twin = self.create(same_name, '同名论文')
        choices = self.http.get(self.center + '/filters', timeout=10).json()
        paths = {d['id']: d['folder_path'] for d in choices['documents'] if d['name'] == 'Battery.pdf'}
        self.assertEqual(paths, {first_page['document_id']: '我的文库 / 实验 / 电池', twin['document_id']: '我的文库'})
        params = dict(document_id=first_page['document_id'], untagged='1', type='note', q='比较')
        self.assertEqual([n['id'] for n in self.search(**params)['annotations']], [first_page['id']])
        markdown = self.download(filters=params)
        self.assertIn('比较日照曲线', markdown)
        self.assertNotIn('储能调峰', markdown)
        self.assertNotIn('Solar.pdf', markdown)
        ids = [self.note['id'], later_page['id'], first_page['id'], first_page['id']]
        markdown = self.download(ids=ids)
        self.assertEqual(markdown.count('比较日照曲线'), 1)
        self.assertNotIn('同名论文', markdown)
        self.assertLess(markdown.index('比较日照曲线'), markdown.index('储能调峰'))
        self.assertLess(markdown.index('储能调峰'), markdown.index('比较光照与发电量'))
        self.assertIn('原文 · 第 2 页', markdown)
        self.assertIn('研究方法', markdown)
        self.assertIn(self.note['quote'], markdown)
        self.assertIn('#doc/' + self.note['document_id'] + '?annotation=' + self.note['id'], markdown)
        self.http.delete(self.doc, timeout=10).raise_for_status()
        self.assertEqual(self.http.post(self.export, json=dict(ids=ids), timeout=10).status_code, 409)
        self.assertEqual(self.http.get(self.center + '/filters', timeout=10).json()['tags'], [])

    def test_export_all_matches_beyond_first_page(self):
        for i in range(31):
            self.create(self.doc, f'光伏笔记第{i:02d}条')
        filters = dict(type='note', q='光伏笔记', untagged='1')
        page = self.search(**filters)
        self.assertEqual((page['total'], len(page['annotations'])), (31, 30))
        markdown = self.download(filters=filters)
        self.assertEqual(markdown.count('光伏笔记'), 31)
        self.assertNotIn(self.note['personal_note'], markdown)
