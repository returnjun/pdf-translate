"""Run pdf2zh_next in its own Python environment, with per-job settings."""

from __future__ import annotations

import asyncio
import importlib.util
import json
import logging
import os
import shutil
import subprocess
import sys
import tempfile
from collections import Counter
from collections.abc import Callable
from pathlib import Path

from .web_provider import ANTHROPIC_MESSAGES, OPENAI_CHAT, OPENAI_RESPONSES, ProviderError


class _DocumentError(Exception):
    """An actionable, already sanitized message for the reader."""


def _engine_python() -> Path:
    server_dir = Path(__file__).resolve().parents[1]
    python_bin = Path("Scripts/python.exe" if os.name == "nt" else "bin/python")
    override = os.environ.get("PDF2ZH_ENGINE")
    if override:
        path = Path(override).expanduser()
        if path.is_dir():
            path = path / python_bin
        elif path.name.lower().startswith("pdf2zh"):
            # A console entry point and its Python live in the same venv.
            path = path.with_name(python_bin.name)
        if not path.is_file():
            raise RuntimeError("PDF2ZH_ENGINE 指定的引擎解释器不存在。")
        return path.absolute()
    if importlib.util.find_spec("pdf2zh_next") is not None:
        return Path(sys.executable)
    bundled = server_dir.parent / ".web-runtime" / python_bin
    if bundled.is_file():
        return bundled
    entry_point = shutil.which("pdf2zh_next")
    if entry_point:
        interpreter = Path(entry_point).with_name(python_bin.name)
        if interpreter.is_file():
            return interpreter
    raise RuntimeError("未找到 pdf2zh_next。请安装翻译环境，或设置 PDF2ZH_ENGINE 指向该环境的 Python。")


def _pdf_text_signature(path: Path) -> tuple[int, Counter]:
    # Typesetting can change line wraps and the order of PDF text objects.
    # Ignore those changes when checking for untranslated, re-rendered copies.
    import pymupdf

    characters = Counter()
    with pymupdf.open(path) as document:
        if not document.is_pdf or document.needs_pass or not len(document):
            raise _DocumentError("PDF 无法读取或需要密码。")
        for page in document:
            characters.update(ch for ch in page.get_text().casefold() if not ch.isspace())
        return len(document), characters


def _worker_environment() -> dict:
    # pdf2zh_next and BabelDOC place SQLite caches in the OS user's home.
    # Give the web service its own profile and reuse only static model assets.
    library = Path(os.environ.get("PDF2ZH_LIBRARY_DIR") or Path(__file__).resolve().parents[1] / "library-data")
    profile = (library / "engine-profile").resolve()
    profile.mkdir(parents=True, exist_ok=True)
    asset_cache = Path.home() / ".cache" / "babeldoc"
    service_cache = profile / ".cache" / "babeldoc"
    for category in ("fonts", "models", "tiktoken"):
        for asset in (asset_cache / category).glob("*"):
            if not asset.is_file():
                continue
            dest = service_cache / category / asset.name
            if dest.exists():
                continue
            dest.parent.mkdir(parents=True, exist_ok=True)
            # Publish complete copies so upgrades cannot rewrite user assets.
            with tempfile.NamedTemporaryFile(dir=dest.parent, delete=False) as fresh:
                temporary = Path(fresh.name)
            try:
                shutil.copyfile(asset, temporary)
                os.replace(temporary, dest)
            finally:
                temporary.unlink(missing_ok=True)
    server_dir = str(Path(__file__).resolve().parents[1])
    inherited_path = os.environ.get("PYTHONPATH")
    return {
        **os.environ, "USERPROFILE" if os.name == "nt" else "HOME": str(profile),
        "PYTHONPATH": os.pathsep.join([server_dir, inherited_path]) if inherited_path else server_dir,
        "PYTHONIOENCODING": "utf-8", "PYTHONUNBUFFERED": "1",
    }


class _ParagraphErrors(logging.Handler):
    """BabelDOC can retain a source paragraph and still emit a finish event."""

    def __init__(self):
        super().__init__(level=logging.ERROR)
        self.failure = None

    def emit(self, record):
        message = record.getMessage()
        if message.startswith("Error translating paragraph"):
            self.failure = _public_error(RuntimeError(message))


def _chat_events(job):
    from pdf2zh_next.config.model import SettingsModel
    from pdf2zh_next.high_level import do_translate_async_stream

    settings = job["settings"]
    # Construct the upstream API model directly. The CLI ConfigManager merges
    # user-wide TOML and environment defaults, which is inappropriate for jobs.
    model = SettingsModel(
        translate_engine_settings={
            "translate_engine_type": "OpenAICompatible",
            "openai_compatible_base_url": settings["base_url"],
            "openai_compatible_model": settings["model"],
            "openai_compatible_api_key": settings["api_key"],
            "openai_compatible_timeout": "90",
        },
        translation={
            "lang_in": job["source_lang"], "lang_out": job["target_lang"],
            "output": job["output"], "no_auto_extract_glossary": True,
            # Upstream keys its sentence cache by model without the gateway.
            # Keep library document text and results in the owning document.
            "ignore_cache": True,
        },
        pdf={"watermark_output_mode": "no_watermark", "use_alternating_pages_dual": False},
        report_interval=0.5,
    )
    return do_translate_async_stream(model, Path(job["source"]))


async def _engine_job(job: dict, emit: Callable[[dict], None]) -> None:
    source = Path(job["source"])
    output = Path(job["output"])
    pages, original_text = _pdf_text_signature(source)
    if not original_text:
        raise _DocumentError("未检测到可翻译的文字层，请先对扫描件进行 OCR。")

    emit({"progress": 1, "stage": "加载翻译引擎与版面模型"})
    protocol = job["settings"].get("protocol", OPENAI_CHAT)
    if protocol == OPENAI_CHAT:
        events = _chat_events(job)
    elif protocol in (OPENAI_RESPONSES, ANTHROPIC_MESSAGES):
        from .web_native_translation import native_events

        events = native_events(job)
    else:
        raise _DocumentError("不支持的翻译接口协议，请检查接口设置。")

    paragraph_errors = _ParagraphErrors()
    logging.getLogger().addHandler(paragraph_errors)
    async for event in events:
        kind = event["type"]
        if kind in ("progress_start", "progress_update", "progress_end"):
            emit({"progress": min(98, int(event["overall_progress"])), "stage": event["stage"]})
        elif kind == "error":
            raise RuntimeError(event.get("error") or "PDF 翻译引擎执行失败。")
        elif kind == "finish":
            if paragraph_errors.failure:
                raise _DocumentError("有段落翻译失败。" + paragraph_errors.failure)
            result = event["translate_result"]
            files = {}
            for key, value in (("mono", result.mono_pdf_path), ("dual", result.dual_pdf_path)):
                if not value:
                    raise _DocumentError("引擎未生成完整的单语和双语 PDF。")
                path = Path(value).resolve()
                if path.parent != output or not path.is_file():
                    raise _DocumentError("引擎未生成完整的单语和双语 PDF。")
                count, text = _pdf_text_signature(path)
                if count != pages or not text:
                    raise _DocumentError("生成的 PDF 页数或文字层校验失败。")
                if key == "mono" and original_text == text:
                    # Names, citations and formulas may legitimately remain
                    # unchanged. A text match alone cannot prove gateway failure.
                    emit({"progress": 99, "stage": "原文与译文文字相同，请核对正文内容"})
                files[key] = str(path)
            emit({"files": files})
            return
    raise _DocumentError("引擎结束时未返回翻译结果。")


def _public_error(exc: Exception) -> str:
    # Validation errors and provider responses can include API keys, input
    # values or document content. Send only known, user-actionable messages.
    message = str(exc)
    if isinstance(exc, (_DocumentError, ProviderError)):
        return message
    if isinstance(exc, ModuleNotFoundError) and exc.name and all(part.isidentifier() for part in exc.name.split(".")):
        return f"翻译环境缺少 {exc.name}，请检查 PDF2ZH_ENGINE。"
    if isinstance(exc, ImportError):
        return "翻译环境缺少引擎或依赖，请检查 PDF2ZH_ENGINE。"
    lowered = message.lower()
    for markers, reason in (
        (("scanned", "no text"), "文档缺少可翻译的文字层，请先进行 OCR。"),
        (("401", "403", "unauthorized"), "翻译服务拒绝了凭据，请检查 API 密钥和访问权限。"),
        (("404", "model_not_found"), "翻译接口或模型不存在，请检查 API 地址和模型名称。"),
        (("429", "rate limit"), "翻译服务限流或配额不足，请稍后重试。"),
        (("asset", "download", "onnx"), "引擎资源加载失败，请检查版面模型、字体和网络。"),
        (("connect", "timed out", "timeout"), "连接翻译服务超时或失败，请检查服务地址和网络。"),
    ):
        if any(marker in lowered for marker in markers):
            return reason
    return f"翻译引擎执行失败（{type(exc).__name__}），请检查 PDF 及模型配置。"


def translate_document(
    input_path: Path,
    work_dir: Path,
    settings: dict,
    source_lang: str,
    target_lang: str,
    on_progress: Callable[[int, str], None],
) -> dict[str, Path]:
    """Return verified mono and side-by-side PDFs from this invocation only."""
    interpreter = _engine_python()
    source = Path(input_path).resolve(strict=True)
    root = Path(work_dir).resolve()
    root.mkdir(parents=True, exist_ok=True)
    # A fresh attempt directory also keeps retries from accepting stale files.
    output = Path(tempfile.mkdtemp(dir=root, prefix="translation-"))
    try:
        with tempfile.TemporaryDirectory(dir=output) as scratch:
            local_pdf = Path(scratch) / "document.pdf"
            shutil.copyfile(source, local_pdf)
            job = {
                "settings": {"protocol": settings.get("protocol", OPENAI_CHAT),
                             **{key: settings[key] for key in ("base_url", "model", "api_key")}},
                "source": str(local_pdf), "output": str(output),
                "source_lang": source_lang, "target_lang": target_lang,
            }
            with subprocess.Popen(
                [str(interpreter), "-m", "utils.web_translation"],
                cwd=scratch, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL, encoding="utf-8", errors="replace", env=_worker_environment(),
            ) as process:
                files = None
                error = None
                try:
                    process.stdin.write(json.dumps(job) + "\n")
                    process.stdin.close()
                    for line in process.stdout:
                        if not line.startswith("PDF2ZH_EVENT "):
                            continue
                        event = json.loads(line.removeprefix("PDF2ZH_EVENT "))
                        if "progress" in event:
                            on_progress(event["progress"], event["stage"])
                        elif "files" in event:
                            files = {key: Path(path) for key, path in event["files"].items()}
                        elif "error" in event:
                            error = event["error"]
                except BaseException:
                    process.kill()
                    raise
                if process.wait() or error or files is None:
                    raise RuntimeError(error or "引擎进程未完成翻译，请检查引擎的 Python 环境。")
        return files
    except BaseException:
        shutil.rmtree(output)
        raise


if __name__ == "__main__":
    def send(event):
        print("PDF2ZH_EVENT " + json.dumps(event), flush=True)

    try:
        asyncio.run(_engine_job(json.loads(sys.stdin.readline()), send))
    except Exception as failure:
        send({"error": _public_error(failure)})
        sys.exit(1)
