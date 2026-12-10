"""Give each HTTP/browser test an independent schema in its designated test database."""
import os
import secrets
import uuid
from contextlib import contextmanager
from pathlib import Path
from unittest import SkipTest

import psycopg
from psycopg import sql
from psycopg.conninfo import make_conninfo


def owner_test_app(root, dsn):
    """Run the same login and permission checks as the installed reader."""
    from server import create_app
    from utils.web_auth import write_login

    credentials = {"username": "test-owner", "password": secrets.token_urlsafe(24)}
    path = Path(root) / "login.json"
    write_login(path, **credentials)
    return create_app(root, dsn, path), credentials


@contextmanager
def isolated_postgres():
    base = os.environ.get("PDF2ZH_TEST_DATABASE_URL")
    if not base:
        raise SkipTest("Set PDF2ZH_TEST_DATABASE_URL to a PostgreSQL database for tests")
    name = "pdf_test_" + uuid.uuid4().hex
    schema = sql.Identifier(name)
    with psycopg.connect(base, autocommit=True) as admin:
        admin.execute(sql.SQL("CREATE SCHEMA {}").format(schema))
        try:
            yield make_conninfo(base, options="-c search_path=" + name)
        finally:
            admin.execute(sql.SQL("DROP SCHEMA {} CASCADE").format(schema))
