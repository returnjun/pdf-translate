"""Owner permissions and selection validation against real HTTP and PostgreSQL."""
import tempfile
import threading
import unittest
import uuid

import requests
from werkzeug.serving import make_server

from postgres_test import isolated_postgres, owner_test_app
from test_reading_library import SAMPLE


class PaperAnalyses(unittest.TestCase):
    def setUp(self):
        root = self.enterContext(tempfile.TemporaryDirectory())
        app, credentials = owner_test_app(root, self.enterContext(isolated_postgres()))
        self.library = app.extensions['pdf_library']
        self.addCleanup(self.library.close)
        # The environment may provide a default key. Never call a gateway in these tests.
        with self.library.connect() as db:
            db.execute("UPDATE settings SET api_key=''")
        server = make_server('127.0.0.1', 0, app, threaded=True)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)
        self.api = f'http://127.0.0.1:{server.server_port}/api'
        self.url = self.api + '/paper-analyses'
        self.owner = self.enterContext(requests.Session())
        self.owner.trust_env = False
        self.owner.post(self.api + '/login', json=credentials, timeout=10).raise_for_status()
        self.pdf = (SAMPLE / 'original.pdf').read_bytes()
        self.first = self.upload()

    def upload(self):
        # Separate documents can legitimately share a filename.
        result = self.owner.post(self.api + '/documents', files={'file': ('Solar.pdf', self.pdf)}, timeout=10)
        self.assertEqual(result.status_code, 201, result.text)
        return result.json()['document']['id']

    def check_selection(self, ids, get_status, post_status=None, client=None):
        client = client or self.owner
        read = client.get(self.url, params={'document_id': ids}, timeout=10)
        self.assertEqual(read.status_code, get_status, read.text)
        self.assertIn('no-store', read.headers['Cache-Control'])
        if get_status == 200:
            self.assertEqual(read.json(), {'analysis': None})
        else:
            self.assertTrue(read.json()['error'])
        start = client.post(self.url, json={'document_ids': ids}, timeout=10)
        self.assertEqual(start.status_code, post_status or get_status, start.text)
        self.assertTrue(start.json()['error'])
        return start.json()['error']

    def assert_no_jobs(self):
        with self.library.connect() as db:
            self.assertEqual(db.execute('SELECT count(*) AS n FROM paper_analyses').fetchone()['n'], 0)

    def test_no_configuration_keeps_read_and_compare_idle(self):
        self.assertFalse(self.library.settings()['has_api_key'])
        ids = []
        for count in range(1, 5):
            ids.append(self.first if count == 1 else self.upload())
            with self.subTest(count=count):
                self.check_selection(ids, 200, 400)
                self.check_selection(ids[::-1], 200, 400)
        self.assert_no_jobs()

    def test_invalid_selections_fail_before_checking_model_settings(self):
        unconfigured = self.check_selection([self.first], 200, 400)
        five = [self.first, *(self.upload() for _ in range(4))]
        for ids in ([], [self.first, self.first], five, [''], [self.first, ' '],
                    ['abc\x00'], ['a' * 256], ['a b']):
            with self.subTest(ids=ids):
                self.assertNotEqual(self.check_selection(ids, 400), unconfigured)
        for payload in ([], {}, {'document_ids': self.first}, {'document_ids': None},
                        {'document_ids': [self.first, {}]}, {'document_ids': [[]]},
                        {'document_ids': [1]}, {'document_ids': [self.first], 'model': 'other'}):
            with self.subTest(payload=payload):
                response = self.owner.post(self.url, json=payload, timeout=10)
                self.assertEqual(response.status_code, 400, response.text)
                self.assertNotEqual(response.json()['error'], unconfigured)
        self.assert_no_jobs()

    def test_missing_or_deleted_paper_rejects_entire_selection(self):
        second = self.upload()
        self.check_selection([self.first, second], 200, 400)
        self.owner.delete(self.api + '/documents/' + second, timeout=10).raise_for_status()
        for missing in (second, uuid.uuid4().hex):
            self.check_selection([missing], 404)
            self.check_selection([self.first, missing], 404)
        self.check_selection([self.first], 200, 400)
        self.assert_no_jobs()

    def test_permission_checks_precede_document_lookup_and_generation(self):
        visitor = self.enterContext(requests.Session())
        visitor.trust_env = False
        second = self.upload()
        for status in (401, 403):
            if status == 403:
                visitor.post(self.api + '/guest', timeout=10).raise_for_status()
            for ids in ([self.first], [self.first, second], [uuid.uuid4().hex]):
                self.check_selection(ids, status, client=visitor)
        response = self.owner.post(self.url, json={'document_ids': [self.first]},
                                   headers={'Origin': 'http://localhost:9999'}, timeout=10)
        self.assertEqual(response.status_code, 403)
        self.assert_no_jobs()
