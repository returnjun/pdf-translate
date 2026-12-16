"""Local, persistent PDF library. PostgreSQL indexes immutable per-document files."""

import ipaddress
import math
import os
import re
import shutil
import socket
import tempfile
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit

from flask import Blueprint, Response, g, jsonify, request, send_file, send_from_directory
from psycopg.errors import UniqueViolation
from pypdf import PdfReader
from werkzeug.exceptions import HTTPException

from . import web_database
from .migrate_library import migrate_legacy
from .web_provider import ProviderError, engine_settings, gateway_base_url, verify_gateway


SERVER = Path(__file__).resolve().parents[1]
DEFAULT_URL = "http://127.0.0.1:8899/v1"
DEFAULT_MODEL = "deepseek-flash"
MAX_UPLOAD = 128 * 1024 * 1024
DOCUMENTS_WITH_READING = """
    SELECT d.*, to_jsonb(r) - 'document_id' AS reading
    FROM documents d LEFT JOIN document_reading r ON r.document_id=d.id
    WHERE d.deleted=0"""


def docker_peers(host):
    """Exact desktop/bridge gateway IPs that can forward the loopback-only port."""
    addresses = set()
    if not host:
        return addresses
    for name in (host, "gateway.docker.internal"):
        try:
            addresses.update(ipaddress.ip_address(item[4][0]) for item in socket.getaddrinfo(name, None))
        except socket.gaierror:
            continue
    route = Path("/proc/net/route")
    if route.is_file():
        for line in route.read_text().splitlines()[1:]:
            fields = line.split()
            if len(fields) > 2 and fields[1] == "00000000":
                addresses.add(ipaddress.IPv4Address(bytes.fromhex(fields[2])[::-1]))
    return addresses


def now():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


class LibraryError(Exception):
    def __init__(self, message, code=400):
        super().__init__(message)
        self.code = code


def clean_name(value, label="文档"):
    if not isinstance(value, str) or not value.strip() or len(value.strip()) > 255:
        raise LibraryError(f"请输入 1 至 255 个字符的{label}名称。")
    if any(ord(c) < 32 or c in '/\\' for c in value):
        raise LibraryError(f"{label}名称不能包含路径分隔符或控制字符。")
    return value.strip()


def options():
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        raise LibraryError("请提供有效的 JSON 对象。")
    return data


def reading_position(position, document):
    fields = {"page", "fraction", "zoom", "mode", "layout"}
    if (not isinstance(position, dict) or not fields <= position.keys() <= fields | {"horizontal"}):
        raise LibraryError("请提供完整的阅读位置。")
    page = position["page"]
    if type(page) is not int or not 1 <= page <= document["page_count"]:
        raise LibraryError("页码超出文档范围。")
    fraction, horizontal, zoom = position["fraction"], position.get("horizontal", 0), position["zoom"]
    if (any(type(n) not in (int, float) for n in (fraction, horizontal, zoom))
            or not 0 <= fraction <= 1 or not 0 <= horizontal <= 1 or not 0.25 <= zoom <= 8):
        raise LibraryError("页内位置或缩放比例无效。")
    mode, layout = position["mode"], position["layout"]
    if mode not in ("original", "mono", "dual") or layout not in ("focus", "full"):
        raise LibraryError("阅读方式或版面无效。")
    if mode != "original" and not document["result_dir"]:
        raise LibraryError("该文档尚无译本。", 409)
    return page, fraction, horizontal, zoom, mode, layout


def translation_languages(data):
    source = data.get("source_lang", "en")
    target = data.get("target_lang", "zh-CN")
    if any(not isinstance(value, str) or not re.fullmatch(r"[A-Za-z]{2,8}(?:-[A-Za-z0-9]{2,8})*", value)
           for value in (source, target)):
        raise LibraryError("请选择有效的源语言和目标语言。")
    if source.lower() == target.lower():
        raise LibraryError("源语言和目标语言应当不同。")
    return source, target


def pages(path):
    with path.open("rb") as stream:
        if b"%PDF-" not in stream.read(1024):
            raise LibraryError("文件内容不是有效的 PDF。")
        try:
            reader = PdfReader(stream, strict=False)
            if reader.is_encrypted and not reader.decrypt(""):
                raise LibraryError("文档有打开密码，请先解除密码保护后上传。")
            count = len(reader.pages)
        except LibraryError:
            raise
        except Exception as exc:
            raise LibraryError("无法读取 PDF 页面，请检查文件是否完整。") from exc
    if not count:
        raise LibraryError("PDF 没有可读取的页面。")
    return count


class Library:
    def __init__(self, root, dsn=None):
        self.root = Path(root).resolve()
        self.files = self.root / "files"
        self.files.mkdir(parents=True, exist_ok=True)
        self.dsn = dsn
        self.wakeup = threading.Event()
        self.stopped = threading.Event()
        self.worker_lock = threading.Lock()
        self.worker = None
        with self.connect() as db:
            web_database.initialize(db)
            migrate_legacy(db, self.root)
            db.execute("""INSERT INTO settings(singleton,base_url,model,api_key) VALUES(1,%s,%s,%s)
                ON CONFLICT (singleton) DO NOTHING""",
                       (DEFAULT_URL, DEFAULT_MODEL, os.environ.get("PDF2ZH_WEB_API_KEY", "")))
            from .web_annotations import prune_drafts
            prune_drafts(db)

    def connect(self):
        return web_database.connect(self.dsn)

    def settings(self, private=False):
        with self.connect() as db:
            data = dict(db.execute("SELECT base_url,model,api_key,protocol FROM settings").fetchone())
        if not private:
            try:
                data["base_url"] = gateway_base_url(data["base_url"], data["protocol"])
            except ProviderError:
                # Keep the settings form usable when an older saved URL is invalid.
                data["base_url"] = ""
            data["has_api_key"] = bool(data.pop("api_key"))
        return data

    def save_settings(self, data):
        model = data.get("model")
        model = model.strip() if isinstance(model, str) else ""
        if not model or len(model) > 200 or any(ord(c) < 32 for c in model):
            raise LibraryError("请输入有效的模型名称。")
        key = data.get("api_key")
        if key is not None and (not isinstance(key, str) or len(key) > 4096 or any(ord(c) < 32 for c in key)):
            raise LibraryError("密钥格式无效。")
        key = (key or "").strip()
        with self.connect() as db:
            old = db.execute("SELECT base_url,api_key,protocol FROM settings FOR UPDATE").fetchone()
            protocol = data.get("protocol", old["protocol"])
            url = gateway_base_url(data.get("base_url"), protocol)
            if old["api_key"] and not key and urlsplit(old["base_url"])[:2] != urlsplit(url)[:2]:
                raise LibraryError("更换网关服务器时，请重新输入该服务器的密钥。")
            db.execute("UPDATE settings SET base_url=%s,model=%s,api_key=%s,protocol=%s",
                       (url, model, key or old["api_key"], protocol))
        return self.settings()

    @staticmethod
    def annotation_version(row, kind):
        return "original" if kind == "original" else row["result_dir"]

    @staticmethod
    def public(row):
        data = dict(row)
        revision = data.pop("result_dir")
        available = bool(revision)
        data.pop("deleted")
        return dict(data, has_mono=available, has_dual=available, mono_revision=revision)

    @staticmethod
    def row(db, doc_id, *, lock=None, include_reading=False):
        query = DOCUMENTS_WITH_READING if include_reading else "SELECT d.* FROM documents d WHERE d.deleted=0"
        clause = {None: "", "share": " FOR SHARE OF d", "update": " FOR UPDATE OF d"}[lock]
        record = db.execute(query + " AND d.id=%s" + clause, (doc_id,)).fetchone()
        if record is None:
            raise LibraryError("文档不存在或已删除。", 404)
        return record

    def get(self, doc_id):
        with self.connect() as db:
            return self.public(self.row(db, doc_id, include_reading=True))

    def list(self, query):
        with self.connect() as db:
            rows = db.execute(DOCUMENTS_WITH_READING + """
                AND strpos(lower(d.name COLLATE "C"),lower(%s COLLATE "C")) > 0 ORDER BY d.created_at DESC,d.id""", (query,))
            return [self.public(row) for row in rows]

    def update_reading(self, doc_id, data):
        # Position autosaves may race an explicit star or status change. Each
        # operation only writes its own fields, never the translation queue.
        with self.connect() as db:
            document = self.row(db, doc_id, lock="share")
            if data.keys() == {"favorite"} and type(data["favorite"]) is bool:
                update, values = "favorite=%s", (data["favorite"],)
            elif data.keys() == {"status"} and data["status"] in ("unread", "reading", "read"):
                update, values = "status=%s", (data["status"],)
            elif data.keys() == {"position"}:
                values = reading_position(data["position"], document)
                update = """page=%s,fraction=%s,horizontal=%s,zoom=%s,mode=%s,layout=%s,
                    last_read_at=clock_timestamp(),status=CASE WHEN status='unread' THEN 'reading' ELSE status END"""
            else:
                raise LibraryError("请单独提交有效的收藏、阅读状态或阅读位置。")
            db.execute("INSERT INTO document_reading(document_id) VALUES(%s) ON CONFLICT DO NOTHING", (doc_id,))
            return db.execute(f"""UPDATE document_reading r SET {update} WHERE document_id=%s
                RETURNING to_jsonb(r) - 'document_id' AS reading""", (*values, doc_id)).fetchone()["reading"]

    @staticmethod
    def folder_row(db, folder_id, *, lock=None):
        if not isinstance(folder_id, str):
            raise LibraryError("文件夹标识无效。")
        clause = {None: "", "key_share": " FOR KEY SHARE", "update": " FOR UPDATE"}[lock]
        row = db.execute("SELECT id,name,parent_id FROM folders WHERE id=%s" + clause, (folder_id,)).fetchone()
        if row is None:
            raise LibraryError("文件夹不存在或已删除。", 404)
        return row

    def folders(self):
        with self.connect() as db:
            return [dict(row) for row in db.execute('SELECT id,name,parent_id FROM folders ORDER BY lower(name COLLATE "C"),id')]

    def save_folder(self, folder_id, data):
        if not {"name", "parent_id"}.intersection(data):
            raise LibraryError("请提供文件夹名称或目标位置。")
        with self.connect() as db:
            # Concurrent ancestor checks must observe a single sequence of tree moves.
            db.execute("LOCK TABLE folders IN SHARE ROW EXCLUSIVE MODE")
            current = self.folder_row(db, folder_id) if folder_id is not None else {"name": None, "parent_id": None}
            name = clean_name(data.get("name", current["name"]), "文件夹")
            if name in (".", ".."):
                raise LibraryError("文件夹名称不能是 . 或 ..。")
            parent = data.get("parent_id", current["parent_id"])
            if parent is not None:
                self.folder_row(db, parent)
                if folder_id is not None and db.execute("""
                    WITH RECURSIVE ancestors(id,parent_id) AS (
                        SELECT id,parent_id FROM folders WHERE id=%s
                        UNION
                        SELECT f.id,f.parent_id FROM folders f JOIN ancestors a ON a.parent_id=f.id
                    ) SELECT 1 FROM ancestors WHERE id=%s
                """, (parent, folder_id)).fetchone():
                    raise LibraryError("不能将文件夹移入自身或其子文件夹。", 409)
            try:
                if folder_id is None:
                    folder_id = uuid.uuid4().hex
                    db.execute("INSERT INTO folders(id,name,parent_id) VALUES(%s,%s,%s)", (folder_id, name, parent))
                else:
                    db.execute("UPDATE folders SET name=%s,parent_id=%s WHERE id=%s", (name, parent, folder_id))
            except UniqueViolation as exc:
                if exc.diag.constraint_name == "folder_siblings":
                    raise LibraryError("目标位置已存在同名文件夹。", 409) from exc
                raise
            return dict(self.folder_row(db, folder_id))

    def delete_folder(self, folder_id):
        with self.connect() as db:
            db.execute("LOCK TABLE folders IN SHARE ROW EXCLUSIVE MODE")
            self.folder_row(db, folder_id, lock="update")
            if db.execute("""SELECT 1 FROM folders WHERE parent_id=%s
                    UNION ALL SELECT 1 FROM documents WHERE folder_id=%s AND deleted=0 LIMIT 1""",
                          (folder_id, folder_id)).fetchone():
                raise LibraryError("文件夹中还有文档或子文件夹，请先移出或删除其中的内容。", 409)
            db.execute("DELETE FROM folders WHERE id=%s", (folder_id,))

    def upload(self, file, folder_id=None):
        name = clean_name((file.filename or "").replace("\\", "/").rsplit("/", 1)[-1])
        doc_id = uuid.uuid4().hex
        directory = self.files / doc_id
        directory.mkdir()
        path = directory / "original.pdf"
        try:
            file.save(path)
            size = path.stat().st_size
            if size > MAX_UPLOAD:
                raise LibraryError("单个 PDF 最大为 128 MiB。", 413)
            count = pages(path)
            timestamp = now()
            with self.connect() as db:
                if folder_id is not None:
                    self.folder_row(db, folder_id, lock="key_share")
                db.execute("""INSERT INTO documents(id,name,size_bytes,page_count,created_at,updated_at,folder_id)
                    VALUES(%s,%s,%s,%s,%s,%s,%s)""", (doc_id, name, size, count, timestamp, timestamp, folder_id))
                document = self.public(self.row(db, doc_id, include_reading=True))
        except Exception:
            shutil.rmtree(directory, ignore_errors=True)
            raise
        return document

    def update_document(self, doc_id, data):
        if not {"name", "folder_id"}.intersection(data):
            raise LibraryError("请提供文档名称或目标文件夹。")
        with self.connect() as db:
            row = self.row(db, doc_id, lock="update")
            name = clean_name(data["name"]) if "name" in data else row["name"]
            folder = data.get("folder_id", row["folder_id"])
            if folder is not None:
                self.folder_row(db, folder, lock="key_share")
            db.execute("UPDATE documents SET name=%s,folder_id=%s,updated_at=%s WHERE id=%s",
                       (name, folder, now(), doc_id))
            return self.public(self.row(db, doc_id, include_reading=True))

    def delete(self, doc_id):
        with self.connect() as db:
            if self.row(db, doc_id, lock="update")["status"] == "running":
                raise LibraryError("文档正在翻译，请等待任务结束后删除。", 409)
            db.execute("UPDATE documents SET deleted=1,folder_id=NULL WHERE id=%s", (doc_id,))
            db.execute("DELETE FROM paper_analyses WHERE %s=ANY(selection)", (doc_id,))
        self.clean_deleted()

    def clean_deleted(self):
        with self.connect() as db:
            ids = [r["id"] for r in db.execute("SELECT id FROM documents WHERE deleted=1")]
        for doc_id in ids:
            try:
                path = self.files / doc_id
                if path.exists():
                    shutil.rmtree(path)
            except OSError:
                continue  # A browser may still hold the PDF open on Windows.
            with self.connect() as db:
                db.execute("DELETE FROM documents WHERE id=%s AND deleted=1", (doc_id,))

    def queue(self, doc_id, data):
        only_untranslated = data.get("only_untranslated", False)
        if not isinstance(only_untranslated, bool):
            raise LibraryError("仅翻译未译文档的参数应为布尔值。")
        languages = translation_languages(data)
        with self.connect() as db:
            document = self.row(db, doc_id, lock="update")
            if document["status"] in ("queued", "running"):
                raise LibraryError("该文档已有翻译任务。", 409)
            if only_untranslated and document["result_dir"]:
                raise LibraryError("该文档已有译本。如需重新翻译，请在阅读器中操作。", 409)
            queued = self.public(self._queue_documents(db, [doc_id], languages)[0])
        self.wakeup.set()
        return queued

    @staticmethod
    def _queue_documents(db, document_ids, languages):
        if not db.execute("SELECT api_key FROM settings").fetchone()["api_key"]:
            raise LibraryError("请先在翻译设置中保存网关密钥。")
        return db.execute("""UPDATE documents SET status='queued',message='等待翻译',error='',progress=0,
            updated_at=%s,source_lang=%s,target_lang=%s WHERE id=ANY(%s) RETURNING *""",
            (now(), *languages, document_ids)).fetchall()

    def queue_folder(self, folder_id, data):
        languages = translation_languages(data)
        with self.connect() as db:
            self.folder_row(db, folder_id, lock="key_share")
            # Lock candidates in the same order for concurrent submissions.
            documents = db.execute("""SELECT id FROM documents
                WHERE folder_id=%s AND deleted=0 AND status IN ('original','failed')
                AND coalesce(result_dir,'')='' ORDER BY id FOR UPDATE""", (folder_id,)).fetchall()
            ids = [document["id"] for document in documents]
            if ids:
                self._queue_documents(db, ids, languages)
        if ids:
            self.wakeup.set()
        return ids

    def file(self, doc_id, kind, revision=None):
        if kind not in ("original", "mono", "dual"):
            raise LibraryError("未知的文档版本。", 404)
        with self.connect() as db:
            row = self.row(db, doc_id)
            directory = self.files / doc_id
            if kind != "original":
                if not row["result_dir"]:
                    raise LibraryError("该译文尚未生成。", 404)
                if revision is not None and revision != row["result_dir"]:
                    raise LibraryError("译本已更新，请重新打开文档。", 409)
                directory /= row["result_dir"]
            path = directory / (kind + ".pdf")
            if not path.is_file():
                raise LibraryError("找不到文档文件。", 404)
            suffix = {"original": "", "mono": "-译文", "dual": "-双语"}[kind]
            return path, re.sub(r"(?i)\.pdf$", "", row["name"]) + suffix + ".pdf"

    def start(self):
        with self.worker_lock:
            if not self.stopped.is_set() and (not self.worker or not self.worker.is_alive()):
                self.worker = threading.Thread(target=self.run, name="pdf-library", daemon=True)
                self.worker.start()

    def close(self):
        self.stopped.set()
        self.wakeup.set()
        if self.worker:
            self.worker.join()

    def run(self):
        # Only the process holding this lock can run jobs or recover an interrupted job.
        # The OS releases the lock when its owner exits, including abrupt shutdowns.
        with (self.root / "worker.lock").open("a+b") as lock:
            if not lock.tell():
                lock.write(b"0")
                lock.flush()
            lock.seek(0)
            try:
                if os.name == "nt":
                    import msvcrt
                    msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
                else:
                    import fcntl
                    fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError:
                return
            with self.connect() as db:
                db.execute("""UPDATE documents SET status='failed',message='翻译已中断',
                    error='上次服务退出时翻译尚未完成，可以重新翻译。',updated_at=%s WHERE status='running'""", (now(),))
            while not self.stopped.is_set():
                self.wakeup.clear()
                self.clean_deleted()
                with self.connect() as db:
                    row = db.execute("""SELECT * FROM documents WHERE status='queued' AND deleted=0
                        ORDER BY updated_at,id LIMIT 1 FOR UPDATE""").fetchone()
                    if row:
                        db.execute("UPDATE documents SET status='running',message='正在启动翻译引擎',updated_at=%s WHERE id=%s",
                                   (now(), row["id"]))
                if row:
                    self.translate(row)
                elif not self.stopped.is_set():
                    self.wakeup.wait(3)

    def translate(self, row):
        doc_id = row["id"]
        folder = self.files / doc_id
        result = None
        key = ""

        def progress(percent, message):
            with self.connect() as db:
                db.execute("""UPDATE documents SET progress=greatest(progress,%s),message=%s,updated_at=%s
                    WHERE id=%s AND status='running'""",
                           (min(99, max(1, int(percent))), message, now(), doc_id))
        try:
            settings = engine_settings(self.settings(private=True))
            key = settings["api_key"]
            from .web_translation import translate_document
            with tempfile.TemporaryDirectory(dir=folder, prefix="job-") as work:
                paths = translate_document(folder / "original.pdf", Path(work), settings,
                                           row["source_lang"], row["target_lang"], progress)
                for kind in ("mono", "dual"):
                    pages(Path(paths[kind]))
                result = folder / ("result-" + uuid.uuid4().hex)
                result.mkdir()
                for kind in ("mono", "dual"):
                    shutil.move(str(paths[kind]), result / (kind + ".pdf"))
            with self.connect() as db:
                db.execute("""UPDATE documents SET status='completed',progress=100,message='翻译完成',error='',
                    updated_at=%s,result_dir=%s,result_source_lang=source_lang,result_target_lang=target_lang WHERE id=%s""",
                           (now(), result.name, doc_id))
        except Exception as exc:
            if result:
                shutil.rmtree(result, ignore_errors=True)
            error = str(exc).strip() or "翻译引擎未返回详细信息。"
            if key:
                error = error.replace(key, "[已隐藏]")
            with self.connect() as db:
                db.execute("UPDATE documents SET status='failed',message='翻译失败',error=%s,updated_at=%s WHERE id=%s",
                           (error[:1200], now(), doc_id))
            return
        if row["result_dir"]:
            shutil.rmtree(folder / row["result_dir"], ignore_errors=True)


def register_library(app, root=None, dsn=None):
    library = Library(root or os.environ.get("PDF2ZH_LIBRARY_DIR") or SERVER / "library-data", dsn=dsn)
    forwarded = docker_peers(os.environ.get("PDF2ZH_DOCKER_HOST"))
    web = Blueprint("library", __name__)

    @app.before_request
    def local_only():
        try:
            host = urlsplit(request.host_url).hostname
            local = host == "localhost" or ipaddress.ip_address(host).is_loopback
            address = ipaddress.ip_address(request.remote_addr or "127.0.0.1")
            peer = address.is_loopback or address in forwarded
        except ValueError:
            local = peer = False
        if not local or not peer:
            return jsonify(error="当前文库仅限本机访问。"), 403
        if request.method not in ("GET", "HEAD", "OPTIONS"):
            origin = request.headers.get("Origin")
            if (origin and origin.rstrip("/") != request.host_url.rstrip("/")) or request.headers.get("Sec-Fetch-Site") in ("same-site", "cross-site"):
                return jsonify(error="请从本机文库页面执行此操作。"), 403

    @web.before_request
    def prepare_library():
        if request.endpoint == "library.documents" and request.method == "POST":
            request.max_content_length = MAX_UPLOAD + 1024 * 1024
            if request.content_length and request.content_length > request.max_content_length:
                raise LibraryError("单个 PDF 最大为 128 MiB。", 413)
        library.start()

    @web.errorhandler(ProviderError)
    @web.errorhandler(LibraryError)
    def expected(error):
        return jsonify(error=str(error)), error.code

    @web.errorhandler(HTTPException)
    def http_error(error):
        return jsonify(error="上传文件过大。" if error.code == 413 else "请求格式无效。"), error.code

    @web.after_request
    def headers(response):
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["X-Frame-Options"] = "SAMEORIGIN"
        if request.path.startswith("/api/"):
            response.headers["Cache-Control"] = "private, no-store"
        return response

    @web.get("/")
    def index():
        return send_from_directory(SERVER / "webui", "index.html")

    @web.get("/favicon.svg")
    def favicon():
        return send_from_directory(SERVER / "webui", "favicon.svg", mimetype="image/svg+xml")

    @web.get("/health")
    def health():
        with library.connect() as db:
            db.execute("SELECT 1")
        return jsonify(status="ok")

    @web.get("/webui/<path:filename>")
    def assets(filename):
        # Module workers require a JavaScript MIME type, including on Windows
        # installations with no system file association for .mjs.
        types = {".mjs": "text/javascript", ".wasm": "application/wasm"}
        return send_from_directory(SERVER / "webui", filename,
                                   mimetype=types.get(Path(filename).suffix))

    @web.route("/api/settings", methods=["GET", "PUT"])
    def settings():
        data = library.save_settings(options()) if request.method == "PUT" else library.settings()
        return jsonify(settings=data)

    @web.post("/api/settings/verify")
    def verify():
        result, status = verify_gateway(library.settings(private=True))
        return jsonify(result), status

    @web.route("/api/folders", methods=["GET", "POST"])
    def folders():
        if request.method in ("GET", "HEAD"):
            return jsonify(folders=library.folders())
        return jsonify(folder=library.save_folder(None, options())), 201

    @web.route("/api/folders/<folder_id>", methods=["PATCH", "DELETE"])
    def folder(folder_id):
        if request.method == "PATCH":
            return jsonify(folder=library.save_folder(folder_id, options()))
        library.delete_folder(folder_id)
        return jsonify(deleted=True)

    @web.post("/api/folders/<folder_id>/translate")
    def translate_folder(folder_id):
        ids = library.queue_folder(folder_id, options())
        return jsonify(document_ids=ids, queued_count=len(ids)), (202 if ids else 200)

    def readable_document(document):
        if getattr(g, "library_role", None) != "guest":
            return document
        # A reader needs the available editions, not translation logs or future
        # owner-only fields added to the database.
        fields = ("id", "name", "folder_id", "page_count", "size_bytes", "created_at", "updated_at",
                  "status", "progress", "has_mono", "has_dual", "mono_revision", "result_source_lang", "result_target_lang")
        return {field: document[field] for field in fields}

    @web.route("/api/documents", methods=["GET", "POST"])
    def documents():
        if request.method in ("GET", "HEAD"):
            return jsonify(documents=[readable_document(doc) for doc in library.list(request.args.get("q", ""))])
        file = request.files.get("file")
        if not file:
            raise LibraryError("请选择一个 PDF 文件。")
        return jsonify(document=library.upload(file, request.form.get("folder_id") or None)), 201

    @web.route("/api/documents/<doc_id>", methods=["GET", "PATCH", "DELETE"])
    def document(doc_id):
        if request.method == "PATCH":
            return jsonify(document=library.update_document(doc_id, options()))
        if request.method == "DELETE":
            library.delete(doc_id)
            return jsonify(deleted=True)
        return jsonify(document=readable_document(library.get(doc_id)))

    @web.post("/api/documents/<doc_id>/translate")
    def translate(doc_id):
        return jsonify(document=library.queue(doc_id, options())), 202

    @web.patch("/api/documents/<doc_id>/reading")
    def reading(doc_id):
        request.max_content_length = 4096
        return jsonify(reading=library.update_reading(doc_id, options()))

    @web.get("/api/documents/<doc_id>/files/<kind>")
    def file(doc_id, kind):
        path, name = library.file(doc_id, kind, request.args.get("revision"))
        return send_file(path, mimetype="application/pdf", download_name=name,
                         as_attachment=request.args.get("download") == "1", conditional=True)

    @web.get("/api/documents/<doc_id>/files/<kind>/pages/<int:number>")
    def page_image(doc_id, kind, number):
        path, _ = library.file(doc_id, kind, request.args.get("revision"))
        if request.args.get("preview") == "1":
            from .reading_layout import page_preview

            try:
                return Response(page_preview(path, number), mimetype="image/jpeg")
            except IndexError:
                raise LibraryError("页码超出文档范围。", 404) from None
        import pymupdf

        scale = request.args.get("scale", default=1.6, type=float)
        if not math.isfinite(scale) or not 1 <= scale <= 2.5:
            raise LibraryError("页面缩放比例应在 1 到 2.5 之间。")
        with pymupdf.open(path) as pdf:
            if not 1 <= number <= len(pdf):
                raise LibraryError("页码超出文档范围。", 404)
            page = pdf[number - 1]
            # Posters and fold-outs may have much larger dimensions than a paper.
            scale = min(scale, 2800 / max(1, page.rect.width, page.rect.height))
            pix = page.get_pixmap(matrix=pymupdf.Matrix(scale, scale), colorspace=pymupdf.csRGB, alpha=False)
            return Response(pix.tobytes("png"), mimetype="image/png", headers={"X-PDF-Pages": str(len(pdf))})

    @web.get("/api/documents/<doc_id>/files/dual/layout/<int:number>")
    def bilingual_layout(doc_id, number):
        from .reading_layout import dual_columns

        translated, _ = library.file(doc_id, "dual")
        original, _ = library.file(doc_id, "original")
        try:
            columns = dual_columns(translated, original, number)
        except IndexError:
            raise LibraryError("页码超出文档范围。", 404)
        return jsonify(columns=columns)

    @web.get("/api/documents/<doc_id>/reading-layout/<int:number>")
    def reading_layout(doc_id, number):
        from .reading_layout import paired_page_frame

        original, _ = library.file(doc_id, "original")
        translated, _ = library.file(doc_id, "mono", request.args.get("revision"))
        try:
            frame = paired_page_frame(original, translated, number)
        except IndexError:
            raise LibraryError("页码超出文档范围。", 404)
        return jsonify(frame=frame)

    from .web_annotations import register_annotations
    from .web_paper_analyses import register_paper_analyses
    register_annotations(web, library)
    register_paper_analyses(web, library)
    app.register_blueprint(web)
    library.start()
    return library
