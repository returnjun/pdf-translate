"""PostgreSQL and context-boundary regressions independent of a configured model."""

import tempfile
import time
import unittest
from io import BytesIO

import pymupdf
from werkzeug.datastructures import FileStorage

from utils.web_annotations import (_anchor, _ask, _cost, _lookup, _next_prompt, _references,
                                   _require_lease, CONTEXT_CHARS, prune_drafts)
from postgres_test import isolated_postgres
from utils.web_library import Library, LibraryError, now
from utils.web_provider import (ANTHROPIC_MESSAGES, OPENAI_CHAT, OPENAI_RESPONSES, OutputLimitError,
                                ProviderError, response_text)


class CompletionReasons(unittest.TestCase):
    def test_only_explicit_output_exhaustion_is_eligible_for_retry(self):
        chat = {'choices': [{'message': {'content': 'partial'}, 'finish_reason': 'length'}]}
        responses = {'object': 'response', 'status': 'incomplete', 'output': [],
                     'incomplete_details': {'reason': 'max_output_tokens'}}
        anthropic = {'type': 'message', 'role': 'assistant', 'content': [], 'stop_reason': 'max_tokens'}
        for protocol, frame in ((OPENAI_CHAT, chat), (OPENAI_RESPONSES, responses), (ANTHROPIC_MESSAGES, anthropic)):
            with self.subTest(protocol=protocol), self.assertRaises(OutputLimitError):
                response_text(protocol, frame)
        non_retryable = (
            (OPENAI_CHAT, {'choices': [{'message': {'refusal': 'declined'}, 'finish_reason': 'length'}]}),
            (OPENAI_CHAT, {'choices': [{'message': {'content': 'partial'}, 'finish_reason': 'content_filter'}]}),
            (OPENAI_RESPONSES, {**responses, 'incomplete_details': {'reason': 'content_filter'}}),
            (OPENAI_RESPONSES, {**responses, 'incomplete_details': None}),
            (OPENAI_RESPONSES, {**responses, 'status': 'failed'}),
            (OPENAI_RESPONSES, {**responses, 'output': [{'type': 'message', 'role': 'assistant',
                                'content': [{'type': 'refusal', 'refusal': 'declined'}]}]}),
            (ANTHROPIC_MESSAGES, {**anthropic, 'stop_reason': 'refusal'}),
            (ANTHROPIC_MESSAGES, {**anthropic, 'stop_reason': 'model_context_window_exceeded'}),
        )
        for protocol, frame in non_retryable:
            with self.subTest(protocol=protocol, frame=frame), self.assertRaises(ProviderError) as error:
                response_text(protocol, frame)
            self.assertNotIsInstance(error.exception, OutputLimitError)


class AnnotationBoundaries(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.library = Library(directory.name, dsn=self.enterContext(isolated_postgres()))
        with pymupdf.open() as pdf:
            pdf.new_page().insert_text((72, 72), 'A selected sentence.')
            self.doc = self.library.upload(FileStorage(BytesIO(pdf.tobytes()), filename='paper.pdf'))['id']
        with self.library.connect() as db:
            db.execute('''INSERT INTO annotations(id,document_id,kind,revision,page,quote,rects,created_at,updated_at,expires_at)
                VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)''', ('note', self.doc, 'original', 'original', 1, 'A selected sentence.',
                                                '[[0.1,0.1,0.2,0.2]]', now(), now(), time.time() + 3600))

    def history(self, count, answer_length=0):
        with self.library.connect() as db:
            db.cursor().executemany('INSERT INTO annotation_turns(annotation_id,number,request_id,question,answer) VALUES(%s,%s,%s,%s,%s)',
                           [('note', n, str(n), f'Question {n}', f'Answer {n}' + '文' * answer_length)
                            for n in range(1, count + 1)])

    def test_compaction_preserves_explicit_old_turns_and_recent_roles(self):
        self.history(9)
        with self.library.connect() as db:
            row = _lookup(db, self.doc, 'note')
            messages, through = _next_prompt(db, row, 'Continue', 10, [])
            self.assertEqual(through, 3)
            self.assertLessEqual(_cost(messages), CONTEXT_CHARS)
            db.execute("UPDATE annotations SET summary='Earlier facts',summary_through=3 WHERE id='note'")
            question = '比较第一轮与第 3 轮的回答。'
            turns = _references(question)
            self.assertEqual(turns, [1, 3])
            messages, through = _next_prompt(db, _lookup(db, self.doc, 'note'), question, 10, turns)
            self.assertIsNone(through)
            self.assertEqual([m['content'] for m in messages if m['role'] == 'assistant'],
                             [f'Answer {n}' for n in (1, 3, 4, 5, 6, 7, 8, 9)])
            self.assertIn('Earlier facts', messages[1]['content'])
            self.assertIn(question, messages[-1]['content'])

    def test_long_turns_trigger_compaction_before_threshold_and_bound_references(self):
        self.history(3, answer_length=7800)
        with self.library.connect() as db:
            row = _lookup(db, self.doc, 'note')
            messages, through = _next_prompt(db, row, 'Continue', 4, [])
            self.assertEqual(through, 1)
            self.assertLessEqual(_cost(messages), CONTEXT_CHARS)
            with self.assertRaisesRegex(LibraryError, '减少一次引用'):
                _next_prompt(db, row, '第1轮、第2轮、第3轮', 4, [1, 2, 3])

    def test_replay_stale_revision_and_expired_draft(self):
        self.history(1)
        replay = dict(question='Question 1', request_id='1', expected_turn_count=0)
        self.assertEqual(len(_ask(self.library, self.doc, 'note', replay)['turns']), 1)
        with self.assertRaisesRegex(LibraryError, '标识已用'):
            _ask(self.library, self.doc, 'note', {**replay, 'question': 'Changed'})
        with self.assertRaisesRegex(LibraryError, '会话已更新'):
            _ask(self.library, self.doc, 'note', {**replay, 'request_id': '2'})
        with self.library.connect() as db:
            anchor = {'kind': 'mono', 'page': 1, 'revision': 'older-result'}
            with self.assertRaisesRegex(LibraryError, '版本已变更'):
                _anchor(anchor, self.library.row(db, self.doc), self.library)
            db.execute("UPDATE annotations SET lease='current',lease_until=%s", (time.time()+60,))
            with self.assertRaises(LibraryError) as stale:
                _require_lease(db, self.library, self.doc, 'note', 'superseded')
            self.assertEqual(stale.exception.code, 409)
            db.execute('UPDATE annotations SET expires_at=0')
            prune_drafts(db)
            self.assertEqual(db.execute('SELECT count(*) FROM annotation_turns').fetchone()['count'], 0)
            with self.assertRaises(LibraryError) as absent:
                _require_lease(db, self.library, self.doc, 'note', 'current')
            self.assertEqual(absent.exception.code, 404)
