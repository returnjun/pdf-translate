"""Download saved library annotations, grouped by document and page."""
import html
import re
from itertools import groupby
from operator import itemgetter
from urllib.parse import quote

from flask import Response, request


def _inline(text):
    """Keep user-provided names and tags literal, including Markdown punctuation."""
    text = html.escape(text, quote=False)
    return re.sub(r'([\\`*~\[\]|])', r'\\\1', text)


def _block(text):
    # Give every excerpt its own block. Keep lists, emphasis and paragraphs, but
    # prevent raw HTML, remote images and arbitrary link targets in imported text.
    text = html.escape(text, quote=False).replace('[', '&#91;')
    return '\n'.join('> ' + line for line in text.splitlines())


def _sections(items, base_url):
    yield '# 我的标注\n\n'
    for doc_id, group in groupby(items, key=itemgetter('document_id')):
        for index, note in enumerate(group):
            if index == 0:
                yield f"## {_inline(note['document_name'])}\n\n"
            source = '旧译本' if note['stale'] else '原文' if note['kind'] == 'original' else '译文'
            link = base_url + '#doc/' + quote(doc_id, safe='') + '?annotation=' + quote(note['id'], safe='')
            tags = '、'.join(_inline(tag) for tag in note['tags']) or '未分类'
            yield f"### {source} · 第 {note['page']} 页\n\n"
            yield f"[在文库中查看标注]({link})\n\n**标签**　{tags}\n\n"
            yield f"**摘录**\n\n{_block(note['quote'])}\n\n"
            if note['personal_note']:
                yield f"**个人想法**\n\n{_block(note['personal_note'])}\n\n"
            for turn in note['turns']:
                yield f"#### AI 问答 · 第 {turn['number']} 轮\n\n"
                yield f"**提问**\n\n{_block(turn['question'])}\n\n"
                yield f"**回答**\n\n{_block(turn['answer'])}\n\n"


def markdown_response(items):
    return Response(_sections(items, request.url_root), mimetype='text/markdown',
                    headers={'Content-Disposition': 'attachment; filename=annotations.md'})
