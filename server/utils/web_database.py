"""PostgreSQL connections and the schema for the local PDF library."""
import os

import psycopg
from psycopg.rows import dict_row


def connect(dsn=None):
    # libpq also accepts PGHOST, PGPORT, PGUSER, PGDATABASE and PGPASSFILE.
    conninfo = dsn or os.environ.get("PDF2ZH_DATABASE_URL") or ""
    defaults = {} if conninfo or os.environ.get("PGDATABASE") else {"dbname": "pdf_translate"}
    return psycopg.connect(conninfo, row_factory=dict_row, connect_timeout=10, **defaults)


def initialize(db):
    # Serialize schema creation and legacy import in the caller's transaction.
    # Using the current schema allows isolated libraries in one PostgreSQL instance.
    db.execute("SELECT pg_advisory_xact_lock(hashtext(current_schema()), hashtext('pdf-translate schema'))")
    db.execute("""
        CREATE TABLE IF NOT EXISTS settings (
            singleton integer PRIMARY KEY CHECK (singleton=1), base_url text NOT NULL,
            model text NOT NULL, api_key text NOT NULL, protocol text NOT NULL DEFAULT 'openai_chat'
        );
        CREATE TABLE IF NOT EXISTS folders (
            id text PRIMARY KEY, name text NOT NULL,
            parent_id text REFERENCES folders(id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED
        );
        CREATE UNIQUE INDEX IF NOT EXISTS folder_siblings
            ON folders (coalesce(parent_id,''), lower(name COLLATE "C"));
        CREATE INDEX IF NOT EXISTS folder_parent ON folders(parent_id);
        CREATE TABLE IF NOT EXISTS documents (
            id text PRIMARY KEY, name text NOT NULL, size_bytes bigint NOT NULL,
            page_count integer NOT NULL, created_at text NOT NULL, updated_at text NOT NULL,
            status text NOT NULL DEFAULT 'original', progress integer NOT NULL DEFAULT 0,
            message text NOT NULL DEFAULT '', error text NOT NULL DEFAULT '',
            source_lang text NOT NULL DEFAULT 'en', target_lang text NOT NULL DEFAULT 'zh-CN',
            result_dir text, result_source_lang text, result_target_lang text,
            deleted integer NOT NULL DEFAULT 0 CHECK (deleted IN (0,1)),
            folder_id text REFERENCES folders(id) ON DELETE RESTRICT
        );
        CREATE INDEX IF NOT EXISTS document_queue ON documents(deleted,status,updated_at);
        CREATE INDEX IF NOT EXISTS document_folder ON documents(folder_id,deleted);
        -- A comparison has one identity regardless of selection order. Preserve
        -- the report's original column order so its A/B references stay valid.
        CREATE TABLE IF NOT EXISTS paper_analyses (
            selection text[] PRIMARY KEY CHECK (cardinality(selection) BETWEEN 1 AND 4),
            document_ids text[] NOT NULL,
            model text NOT NULL, updated_at text NOT NULL, report jsonb,
            run_id uuid, expires_at timestamptz, message text NOT NULL DEFAULT '',
            CHECK ((run_id IS NULL) = (expires_at IS NULL))
        );
        CREATE TABLE IF NOT EXISTS document_reading (
            document_id text PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
            favorite boolean NOT NULL DEFAULT false,
            status text NOT NULL DEFAULT 'unread' CHECK (status IN ('unread','reading','read')),
            page integer NOT NULL DEFAULT 1 CHECK (page > 0),
            fraction double precision NOT NULL DEFAULT 0 CHECK (fraction BETWEEN 0 AND 1),
            horizontal double precision NOT NULL DEFAULT 0 CHECK (horizontal BETWEEN 0 AND 1),
            zoom double precision NOT NULL DEFAULT 1 CHECK (zoom BETWEEN 0.25 AND 8),
            mode text NOT NULL DEFAULT 'original' CHECK (mode IN ('original','mono','dual')),
            layout text NOT NULL DEFAULT 'focus' CHECK (layout IN ('focus','full')),
            last_read_at timestamptz
        );
        CREATE TABLE IF NOT EXISTS annotations (
            id text PRIMARY KEY, document_id text NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
            kind text NOT NULL, revision text NOT NULL, page integer NOT NULL,
            quote text NOT NULL, rects text NOT NULL, saved integer NOT NULL DEFAULT 0 CHECK (saved IN (0,1)),
            created_at text NOT NULL, updated_at text NOT NULL, expires_at double precision,
            summary text NOT NULL DEFAULT '', summary_through integer NOT NULL DEFAULT 0,
            lease text, lease_until double precision
        );
        ALTER TABLE annotations
            ADD COLUMN IF NOT EXISTS personal_note text NOT NULL DEFAULT '',
            ADD COLUMN IF NOT EXISTS note_version bigint NOT NULL DEFAULT 0,
            ADD COLUMN IF NOT EXISTS tags text[] NOT NULL DEFAULT '{}';
        CREATE INDEX IF NOT EXISTS annotation_document ON annotations(document_id,saved,page);
        CREATE INDEX IF NOT EXISTS annotation_expiry ON annotations(expires_at) WHERE saved=0;
        CREATE TABLE IF NOT EXISTS annotation_turns (
            annotation_id text NOT NULL REFERENCES annotations(id) ON DELETE CASCADE,
            number integer NOT NULL, request_id text NOT NULL, question text NOT NULL, answer text NOT NULL,
            PRIMARY KEY(annotation_id,number), UNIQUE(annotation_id,request_id)
        );
    """)
