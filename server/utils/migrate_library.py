"""Import a legacy SQLite snapshot once, inside the PostgreSQL schema transaction."""
import hashlib
import json
import os
import sqlite3
from contextlib import closing, contextmanager, nullcontext
from pathlib import Path

import psycopg


# Explicit columns keep old on-disk field order independent from PostgreSQL.
TABLES = {
    "settings": "singleton base_url model api_key protocol",
    "folders": "id name parent_id",
    "documents": ("id name size_bytes page_count created_at updated_at status progress message error "
                  "source_lang target_lang result_dir result_source_lang result_target_lang deleted folder_id"),
    "annotations": ("id document_id kind revision page quote rects saved created_at updated_at "
                    "expires_at summary summary_through lease lease_until"),
    "annotation_turns": "annotation_id number request_id question answer",
}
ORDER = {"settings": "singleton", "annotation_turns": "annotation_id, number"}
LEGACY_DEFAULTS = {("settings", "protocol"): "'openai_chat'", ("documents", "folder_id"): "NULL"}


def source_rows(source, tables, name, columns):
    if name not in tables:
        if name in ("settings", "documents"):
            raise RuntimeError(f"旧文库缺少必要表 {name}。")
        return ()
    existing = {row[1] for row in source.execute(f'PRAGMA table_info("{name}")')}
    if existing - set(columns):
        raise RuntimeError(f"旧文库的 {name} 表含有当前版本不识别的列，请使用匹配的迁移版本。")
    fields = []
    for column in columns:
        if column in existing:
            fields.append(column)
        elif (name, column) in LEGACY_DEFAULTS:
            fields.append(LEGACY_DEFAULTS[name, column])
        else:
            raise RuntimeError(f"旧文库的 {name} 表缺少 {column} 列。")
    return source.execute(f"SELECT {','.join(fields)} FROM {name} ORDER BY {ORDER.get(name, 'id')}")


def digest_row(digest, row):
    # JSON escapes embedded line breaks, so each line represents exactly one row.
    digest.update(json.dumps(row, ensure_ascii=True, separators=(",", ":"), allow_nan=False).encode("ascii"))
    digest.update(b"\n")


def check_files(root, row):
    if row["deleted"]:
        return
    doc_id, result = row["id"], row["result_dir"]
    for part in (doc_id, result):
        if part is not None and (part in ("", ".", "..") or "/" in part or "\\" in part):
            raise RuntimeError("旧文库中存在无效的 PDF 存储路径。")
    folder = root / "files" / doc_id
    paths = [folder / "original.pdf"]
    if result:
        paths.extend((folder / result / "mono.pdf", folder / result / "dual.pdf"))
    if any(not path.is_file() for path in paths):
        raise RuntimeError(f"文档 {doc_id} 缺少原件或已登记的译本，请核对旧数据卷。")


@contextmanager
def stopped_worker(root):
    # Previous releases hold this OS lock throughout the lifetime of their worker.
    path = root / "worker.lock"
    if not path.is_file():
        yield
        return
    with path.open("rb") as handle:
        try:
            if os.name == "nt":
                import msvcrt
                msvcrt.locking(handle.fileno(), msvcrt.LK_NBRLCK, 1)
            else:
                import fcntl
                fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            raise RuntimeError("旧文库服务正在使用此数据目录，请先停止旧服务再导入。") from exc
        yield


def inspect_source(source):
    tables = {r[0] for r in source.execute("SELECT name FROM sqlite_master WHERE type='table'")
              if not r[0].startswith("sqlite_")}
    if tables - TABLES.keys():
        raise RuntimeError("旧文库有当前迁移版本不认识的表，请检查数据来源。")
    return tables


def snapshot(source, tables, root, destination=None):
    manifest = {}
    for name, names in TABLES.items():
        columns = names.split()
        rows = source_rows(source, tables, name, columns)
        digest = hashlib.sha256()
        count = 0
        if destination is None:
            for row in rows:
                digest_row(digest, row)
                count += 1
        else:
            with destination.cursor() as cursor, cursor.copy(f"COPY {name} ({','.join(columns)}) FROM STDIN") as copy:
                for row in rows:
                    if name == "documents":
                        check_files(root, dict(zip(columns, row)))
                    copy.write_row(row)
                    digest_row(digest, row)
                    count += 1
        manifest[name] = (count, digest.hexdigest())
    return manifest


def verify_destination(db, manifest):
    for name, names in TABLES.items():
        # SQLite text PKs use binary order. The explicit collation also works
        # for administrators running PostgreSQL under a different locale.
        order = {"settings": "singleton", "annotation_turns": 'annotation_id COLLATE "C", number'}.get(name, 'id COLLATE "C"')
        digest = hashlib.sha256()
        count = 0
        with db.cursor(name="verify_sqlite_import") as cursor:
            cursor.execute(f"SELECT {','.join(names.split())} FROM {name} ORDER BY {order}")
            for row in cursor:
                digest_row(digest, tuple(row.values()))
                count += 1
        if (count, digest.hexdigest()) != manifest[name]:
            raise RuntimeError(f"{name} 逐字段核验不一致，本次导入已取消。")


def _migrate(db, source, root, prior):
    before = source.execute("PRAGMA data_version").fetchone()[0]
    source.execute("BEGIN")
    tables = inspect_source(source)
    if prior:
        manifest = snapshot(source, tables, root)
    else:
        if source.execute("PRAGMA quick_check").fetchone() != ("ok",) or source.execute("PRAGMA foreign_key_check").fetchone():
            raise RuntimeError("旧文库的 SQLite 完整性或外键检查失败。")
        db.execute("LOCK TABLE " + ",".join(TABLES) + " IN ACCESS EXCLUSIVE MODE")
        for name in TABLES:
            if db.execute(f"SELECT 1 FROM {name} LIMIT 1").fetchone():
                raise RuntimeError("PostgreSQL 文库已有数据且缺少本次导入记录，请使用独立的空数据库进行迁移。")
        manifest = snapshot(source, tables, root, db)
        db.execute("SET CONSTRAINTS ALL IMMEDIATE")
        verify_destination(db, manifest)
    source.rollback()
    if source.execute("PRAGMA data_version").fetchone()[0] != before:
        raise RuntimeError("迁移期间旧 SQLite 被修改，请停止旧服务后重试。")
    signature = hashlib.sha256(json.dumps(manifest, sort_keys=True).encode("ascii")).hexdigest()
    if prior:
        if signature != prior["source_digest"]:
            raise RuntimeError("旧 SQLite 内容与上次导入记录不同。请核对数据卷和停机备份，再决定使用哪份文库。")
        return
    counts = {name: entry[0] for name, entry in manifest.items()}
    db.execute("INSERT INTO sqlite_import(singleton,source_digest,row_counts) VALUES (1,%s,%s::jsonb)",
               (signature, json.dumps(counts)))
    return counts


def migrate_legacy(db, root):
    """Caller holds the PostgreSQL schema lock and commits only after all checks."""
    root = Path(root).resolve()
    path = root / "library.sqlite3"
    if not path.exists():
        return
    try:
        db.execute("""CREATE TABLE IF NOT EXISTS sqlite_import (
            singleton integer PRIMARY KEY CHECK(singleton=1), source_digest text NOT NULL,
            row_counts jsonb NOT NULL, imported_at timestamptz NOT NULL DEFAULT now())""")
        prior = db.execute("SELECT source_digest FROM sqlite_import WHERE singleton=1").fetchone()
        guard = nullcontext() if prior else stopped_worker(root)
        with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=10)) as source:
            # Another PG process may be serving this same, already migrated
            # library. Only the initial copy requires the old worker to be down.
            with guard:
                return _migrate(db, source, root, prior)
    except (psycopg.Error, sqlite3.Error, TypeError, ValueError) as exc:
        # Driver exceptions can print a complete failing row including a gateway key.
        raise RuntimeError(f"旧文库导入失败（{type(exc).__name__}），请核对备份、连接和数据库权限。") from None
