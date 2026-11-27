"""Start the local PDF library and its background translation worker."""

import argparse

from flask import Flask

from utils.web_library import register_library


def main():
    parser = argparse.ArgumentParser(description="pdf-translate · 本地 PDF 翻译文库")
    parser.add_argument("--host", default="127.0.0.1", help="服务监听地址")
    parser.add_argument("--port", type=int, default=8890, help="服务端口")
    parser.add_argument("--web", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()

    app = Flask(__name__, static_folder=None)
    library = register_library(app)
    try:
        app.run(host=args.host, port=args.port, threaded=True, use_reloader=False)
    finally:
        library.close()


if __name__ == "__main__":
    main()
