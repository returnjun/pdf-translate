"""Owner-only close reading and comparison of immutable original PDFs."""
import logging
import re
import threading
import uuid

from flask import jsonify, request
from psycopg.types.json import Jsonb

from .web_library import LibraryError, now, options
from .web_provider import ProviderError


def _selection(start):
    if start:
        request.max_content_length = 16 * 1024
        data = options()
        ids = data.get("document_ids") if data.keys() == {"document_ids"} else None
    else:
        ids = request.args.getlist("document_id") if request.args.keys() == {"document_id"} else None
    if (not isinstance(ids, list) or not 1 <= len(ids) <= 4 or
            any(not isinstance(i, str) or not 1 <= len(i) <= 255 or
                re.search(r"[\s\x00-\x1f\x7f/\\\ud800-\udfff]", i) or i in (".", "..") for i in ids)
            or len(set(ids)) != len(ids)):
        raise LibraryError("精读请选择 1 篇论文，对比请选择 2 至 4 篇不同的论文。")
    return ids


def _public(row, documents):
    if not row:
        return None
    message = row["message"]
    if row["run_id"] and not row["running"]:
        message = "分析已中断或超时，请重新生成。"
    status = "running" if row["running"] else "failed" if message else "completed"
    return dict(status=status, message=message, documents=[documents[i] for i in row["document_ids"]],
                model=row["model"], updated_at=row["updated_at"], report=row["report"])


def _generate(library, selection, token, papers, settings):
    # Do not hold a database transaction or a document lock during inference.
    try:
        from .paper_analysis import analyze_papers
        report = analyze_papers(papers, settings)
        failure = ""
    except (LibraryError, ProviderError) as exc:
        failure = str(exc)
    except Exception as exc:
        # Provider exceptions can contain the input or credentials.
        logging.error("Paper analysis failed (%s)", type(exc).__name__)
        failure = "论文分析未完成，请稍后重试。"
    with library.connect() as db:
        # Deletion or a newer run invalidates this result. A failed refresh
        # must never erase a report the owner could already read.
        if failure:
            db.execute("""UPDATE paper_analyses SET run_id=NULL, expires_at=NULL, message=%s
                          WHERE selection=%s AND run_id=%s""", (failure, selection, token))
        else:
            db.execute("""UPDATE paper_analyses SET run_id=NULL, expires_at=NULL, report=%s,
                          model=%s, updated_at=%s WHERE selection=%s AND run_id=%s""",
                       (Jsonb(report), settings["model"], now(), selection, token))


def _claim(db, selection, ids, settings):
    if not settings["api_key"]:
        raise LibraryError("请在接口设置中保存模型和密钥后再生成。")
    busy = db.execute("SELECT count(*) AS n FROM paper_analyses WHERE expires_at>now()").fetchone()["n"]
    if busy >= 2:
        raise LibraryError("已有两项论文分析正在进行，请等其中一项完成后再试。", 409)
    token = uuid.uuid4()
    row = db.execute("""
        INSERT INTO paper_analyses AS p (selection,document_ids,model,updated_at,run_id,expires_at)
        VALUES (%s,%s,%s,%s,%s,now()+interval '6 minutes')
        ON CONFLICT (selection) DO UPDATE SET run_id=excluded.run_id, expires_at=excluded.expires_at,
            message='', model=CASE WHEN p.report IS NULL THEN excluded.model ELSE p.model END,
            updated_at=CASE WHEN p.report IS NULL THEN excluded.updated_at ELSE p.updated_at END
        RETURNING *, true AS running
    """, (selection, ids, settings["model"], now(), token)).fetchone()
    return row


def register_paper_analyses(web, library):
    @web.route("/api/paper-analyses", methods=["GET", "POST"])
    def paper_analyses():
        start = request.method == "POST"
        ids = _selection(start)
        selection = sorted(ids)
        with library.connect() as db:
            if start:
                # Serialize only admission, including simultaneous double-clicks.
                db.execute("SELECT pg_advisory_xact_lock(hashtext(current_schema()), hashtext('paper analyses'))")
            rows = db.execute("""SELECT id,name,page_count FROM documents
                                 WHERE id=ANY(%s) AND deleted=0 ORDER BY id FOR SHARE""", (selection,))
            documents = {r["id"]: r for r in rows}
            if len(documents) != len(ids):
                raise LibraryError("论文不存在或已删除，请重新选择。", 404)
            row = db.execute("""SELECT *, expires_at>now() AS running FROM paper_analyses
                                WHERE selection=%s""", (selection,)).fetchone()
            if not start or (row and row["running"]):
                return jsonify(analysis=_public(row, documents)), 202 if start else 200
            settings = db.execute("SELECT base_url,protocol,model,api_key FROM settings").fetchone()
            row = _claim(db, selection, ids, settings)
            papers = [dict(documents[i], path=library.files / i / "original.pdf") for i in row["document_ids"]]
        threading.Thread(target=_generate, args=(library, selection, row["run_id"], papers, settings),
                         name="paper-analysis", daemon=True).start()
        return jsonify(analysis=_public(row, documents)), 202
