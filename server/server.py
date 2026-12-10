"""Start the local PDF library and its background translation worker."""

import argparse
import getpass
import os

from flask import Flask

from utils.web_auth import credential_file, load_login, register_auth, write_login
from utils.web_library import SERVER, register_library


def create_app(root=None, dsn=None, auth_file=None):
    root = root or os.environ.get("PDF2ZH_LIBRARY_DIR") or SERVER / "library-data"
    path = auth_file or credential_file(root)
    load_login(path)
    app = Flask(__name__, static_folder=None)
    library = register_library(app, root=root, dsn=dsn)
    try:
        register_auth(app, library, path)
    except Exception:
        library.close()
        raise
    app.extensions["pdf_library"] = library
    return app


def main():
    parser = argparse.ArgumentParser(description="pdf-translate · 本地 PDF 翻译文库")
    parser.add_argument("--host", default="127.0.0.1", help="服务监听地址")
    parser.add_argument("--port", type=int, default=8890, help="服务端口")
    parser.add_argument("--web", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--set-login", metavar="账号", help="设置文库的登录账号和密码并退出")
    args = parser.parse_args()

    if args.set_login:
        password = getpass.getpass("密码：")
        if getpass.getpass("再次输入密码：") != password:
            parser.error("两次输入的密码不同。")
        path = credential_file(os.environ.get("PDF2ZH_LIBRARY_DIR") or SERVER / "library-data")
        try:
            write_login(path, args.set_login, password)
        except ValueError as exc:
            parser.error(str(exc))
        print("文库账号已设置。")
        return
    app = create_app()
    try:
        app.run(host=args.host, port=args.port, threaded=True, use_reloader=False)
    finally:
        app.extensions["pdf_library"].close()


if __name__ == "__main__":
    main()
