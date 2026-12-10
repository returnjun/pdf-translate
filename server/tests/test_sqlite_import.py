"""Migration/rollback regressions using real SQLite files, PDFs and PostgreSQL."""
import secrets
import sqlite3
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path

import pymupdf

from postgres_test import isolated_postgres
from utils.web_database import connect
from utils.web_library import Library


SCHEMA = """
    CREATE TABLE settings(singleton INTEGER PRIMARY KEY, base_url TEXT, model TEXT, api_key TEXT, protocol TEXT);
    CREATE TABLE folders(id TEXT PRIMARY KEY, name TEXT, parent_id TEXT);
    CREATE TABLE documents(id TEXT PRIMARY KEY, name TEXT, size_bytes INTEGER, page_count INTEGER,
        created_at TEXT, updated_at TEXT, status TEXT, progress INTEGER, message TEXT, error TEXT,
        source_lang TEXT, target_lang TEXT, result_dir TEXT, result_source_lang TEXT, result_target_lang TEXT,
        deleted INTEGER, folder_id TEXT);
    CREATE TABLE annotations(id TEXT PRIMARY KEY, document_id TEXT, kind TEXT, revision TEXT, page INTEGER,
        quote TEXT, rects TEXT, saved INTEGER, created_at TEXT, updated_at TEXT, expires_at REAL,
        summary TEXT, summary_through INTEGER, lease TEXT, lease_until REAL);
    CREATE TABLE annotation_turns(annotation_id TEXT, number INTEGER, request_id TEXT, question TEXT, answer TEXT,
        PRIMARY KEY(annotation_id,number));
"""


class SQLiteImportTests(unittest.TestCase):
    def setUp(self):
        self.dsn = self.enterContext(isolated_postgres())
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.legacy = self.root / "library.sqlite3"
        self.folder = self.root / "files" / "doc"
        self.folder.mkdir(parents=True)
        with pymupdf.open() as paper:
            paper.new_page().insert_text((70, 70), "Sunlight powers a solar cell.")
            self.pdf = paper.tobytes()
        self.original = self.folder / "original.pdf"
        self.original.write_bytes(self.pdf)
        self.key = secrets.token_hex(24)
        with closing(sqlite3.connect(self.legacy)) as db:
            db.executescript(SCHEMA)
            db.execute("INSERT INTO settings VALUES(1, 'http://localhost/v1', 'legacy-reader', ?, 'openai_chat')", (self.key,))
            # The child sorts before its parent in primary-key order.
            db.executemany("INSERT INTO folders VALUES(?,?,?)", [('a', '研究', 'z'), ('z', '父目录', None)])
            db.execute("INSERT INTO documents VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                       ('doc', 'Solar.pdf', len(self.pdf), 1, '2026-01-01', '2026-01-02', 'original', 0,
                        '', '', 'en', 'zh-CN', None, None, None, 0, 'a'))
            db.execute("INSERT INTO annotations VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                       ('note', 'doc', 'original', 'original', 1, 'Sunlight powers a solar cell.',
                        '[[0.1,0.1,0.5,0.2]]', 1, '2026-01-01', '2026-01-02', None, '第一轮术语约定', 1, None, None))
            self.turns = [('note', 1, 'first', '缩写是什么？', '**PV** 表示光伏。'),
                          ('note', 2, 'second', '列举特点。', '- 清洁\n- 可再生\n')]
            db.executemany("INSERT INTO annotation_turns VALUES(?,?,?,?,?)", self.turns)
            db.commit()

    def test_preserves_history_and_reopen_does_not_overwrite_postgres(self):
        first = Library(self.root, self.dsn)
        self.assertTrue(first.settings(private=True)['api_key'] == self.key)
        self.assertEqual(first.file('doc', 'original')[0].read_bytes(), self.pdf)
        with first.connect() as db:
            self.assertEqual(db.execute("SELECT parent_id FROM folders WHERE id='a'").fetchone()['parent_id'], 'z')
            row = db.execute("SELECT quote,summary,summary_through,personal_note,note_version FROM annotations WHERE id='note'").fetchone()
            self.assertEqual(tuple(row.values()), ('Sunlight powers a solar cell.', '第一轮术语约定', 1, '', 0))
            rows = db.execute("SELECT annotation_id,number,request_id,question,answer FROM annotation_turns ORDER BY number")
            self.assertEqual([tuple(r.values()) for r in rows], self.turns)
            self.assertEqual(db.execute("SELECT row_counts FROM sqlite_import").fetchone()['row_counts'],
                             dict(settings=1, documents=1, folders=2, annotations=1, annotation_turns=2))
            db.execute("UPDATE settings SET model='new-model'")
            db.execute("UPDATE annotations SET summary='新版摘要',personal_note='我的理解',note_version=1")
        reopened = Library(self.root, self.dsn)
        self.assertEqual(reopened.settings()['model'], 'new-model')
        with reopened.connect() as db:
            self.assertEqual(tuple(db.execute("SELECT summary,personal_note,note_version FROM annotations").fetchone().values()),
                             ('新版摘要', '我的理解', 1))
        with closing(sqlite3.connect(self.legacy)) as source:
            self.assertEqual(source.execute("SELECT model FROM settings").fetchone()[0], 'legacy-reader')
            source.execute("UPDATE settings SET model='changed-after-cutover'")
            source.commit()
        with self.assertRaisesRegex(RuntimeError, '上次导入记录不同'):
            Library(self.root, self.dsn)
        self.assertEqual(reopened.settings()['model'], 'new-model')

    def test_partial_import_rolls_back_and_can_retry(self):
        self.original.unlink()
        with self.assertRaisesRegex(RuntimeError, '缺少原件'):
            Library(self.root, self.dsn)
        with connect(self.dsn) as db:
            self.assertIsNone(db.execute("SELECT to_regclass('settings') AS relation").fetchone()['relation'])
            self.assertIsNone(db.execute("SELECT to_regclass('sqlite_import') AS relation").fetchone()['relation'])
        self.original.write_bytes(self.pdf)
        recovered = Library(self.root, self.dsn)
        self.assertEqual(recovered.get('doc')['name'], 'Solar.pdf')
        with recovered.connect() as db:
            self.assertEqual(db.execute("SELECT count(*) AS n FROM annotation_turns").fetchone()['n'], 2)

    def test_existing_postgres_gains_personal_notes_without_reimport(self):
        first = Library(self.root, self.dsn)
        with first.connect() as db:
            # Reproduce an installed PostgreSQL schema from before user-authored notes.
            db.execute("ALTER TABLE annotations DROP COLUMN personal_note, DROP COLUMN note_version")
            fingerprint = db.execute("SELECT source_digest FROM sqlite_import").fetchone()['source_digest']
        upgraded = Library(self.root, self.dsn)
        with upgraded.connect() as db:
            self.assertEqual(db.execute("SELECT personal_note,note_version FROM annotations").fetchone(),
                             {'personal_note': '', 'note_version': 0})
            self.assertEqual(db.execute("SELECT source_digest FROM sqlite_import").fetchone()['source_digest'], fingerprint)
            turns = db.execute("SELECT annotation_id,number,request_id,question,answer FROM annotation_turns ORDER BY number")
            self.assertEqual([tuple(r.values()) for r in turns], self.turns)

    def test_concurrent_start_imports_once(self):
        ready = threading.Barrier(2)

        def start():
            ready.wait(timeout=10)
            library = Library(self.root, self.dsn)
            return library.get('doc')['id']

        with ThreadPoolExecutor(max_workers=2) as pool:
            starts = [pool.submit(start) for _ in range(2)]
            self.assertEqual([result.result(timeout=20) for result in starts], ['doc', 'doc'])
        with connect(self.dsn) as db:
            self.assertEqual(db.execute("SELECT count(*) AS n FROM sqlite_import").fetchone()['n'], 1)
            self.assertEqual(db.execute("SELECT count(*) AS n FROM annotation_turns").fetchone()['n'], 2)
