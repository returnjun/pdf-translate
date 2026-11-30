"""Text-only native model requests shared by the library probe and PDF worker."""

import http.client
import json
import os
import re
import ssl
from time import perf_counter
from urllib.parse import urlsplit, urlunsplit


OPENAI_CHAT = "openai_chat"
OPENAI_RESPONSES = "openai_responses"
ANTHROPIC_MESSAGES = "anthropic_messages"
PROTOCOLS = {
    OPENAI_CHAT: ("OpenAI Chat Completions", "/chat/completions"),
    OPENAI_RESPONSES: ("OpenAI Responses", "/responses"),
    ANTHROPIC_MESSAGES: ("Anthropic Messages", "/messages"),
}
MAX_BODY = 8 * 1024 * 1024


class ProviderError(Exception):
    """Safe to display. Never attach response bodies, input text or credentials."""

    def __init__(self, message, *, code=502, upstream_status=None):
        super().__init__(message)
        self.code = code
        self.upstream_status = upstream_status


class OutputLimitError(ProviderError):
    """The upstream protocol explicitly reported exhausting its output budget."""


def gateway_base_url(value, protocol=OPENAI_CHAT):
    if not isinstance(protocol, str) or protocol not in PROTOCOLS:
        raise ProviderError("请选择支持的接口协议。", code=400)
    url = value.strip() if isinstance(value, str) else ""
    invalid = "请输入完整的 http(s) 网关地址，不要包含查询参数、片段或凭据。"
    if not url or len(url) > 2048 or re.search(r"[\s\x00-\x1f\x7f?#\\]", url):
        raise ProviderError(invalid, code=400)
    try:
        address = urlsplit(url)
        valid = (address.scheme in ("http", "https") and address.hostname and
                 address.username is None and address.password is None and address.port != 0)
    except ValueError:
        valid = False
    if not valid:
        raise ProviderError(invalid, code=400)
    path = address.path.rstrip("/")
    label, suffix = PROTOCOLS[protocol]
    for _, endpoint in PROTOCOLS.values():
        if path.endswith(endpoint):
            if endpoint != suffix:
                raise ProviderError(f"完整请求地址与所选 {label} 协议不匹配。", code=400)
            path = path.removesuffix(endpoint).rstrip("/")
            break
    return urlunsplit(address._replace(path=path))


def engine_settings(settings):
    protocol = settings.get("protocol", OPENAI_CHAT)
    url = urlsplit(gateway_base_url(settings.get("base_url"), protocol))
    host = os.environ.get("PDF2ZH_DOCKER_HOST")
    if host and url.hostname in {"localhost", "127.0.0.1", "::1"}:
        url = url._replace(netloc=f"{host}:{url.port}" if url.port else host)
    return {**settings, "base_url": urlunsplit(url), "protocol": protocol}


def _request_parts(settings, messages, max_tokens, json_mode):
    protocol = settings["protocol"]
    key = settings.get("api_key")
    if not key:
        raise ProviderError("请先保存网关密钥。", code=400)
    if not settings.get("model"):
        raise ProviderError("请先保存模型名称。", code=400)
    if json_mode:
        messages = [*messages, {"role": "user", "content":
                    "Return only valid JSON, preserving the required array or object format."}]
    body = {"model": settings["model"], "stream": False}
    headers = {"Content-Type": "application/json", "Accept": "application/json"}
    if protocol == ANTHROPIC_MESSAGES:
        headers.update({"x-api-key": key, "anthropic-version": "2023-06-01"})
        body["max_tokens"] = max_tokens or 4096
        system = "\n\n".join(m["content"] for m in messages if m["role"] in ("system", "developer"))
        if system:
            body["system"] = system
        body["messages"] = [m for m in messages if m["role"] not in ("system", "developer")]
    else:
        headers["Authorization"] = "Bearer " + key
        if protocol == OPENAI_RESPONSES:
            body.update(input=messages, store=False)
            if max_tokens is not None:
                body["max_output_tokens"] = max_tokens
        else:
            body["messages"] = messages
            if max_tokens is not None:
                body["max_completion_tokens"] = max_tokens
    return body, headers


def _text_blocks(blocks, kind):
    if not isinstance(blocks, list):
        return ""
    return "".join(block["text"] for block in blocks if isinstance(block, dict) and
                   block.get("type") == kind and isinstance(block.get("text"), str))


def response_text(protocol, result, status=200):
    """Only accept completed assistant text from the selected wire format."""
    text = ""
    incomplete = limited = refused = False
    if not isinstance(result, dict) or result.get("error"):
        result = {}
    if protocol == OPENAI_CHAT:
        choices = result.get("choices")
        if isinstance(choices, list) and choices and isinstance(choices[0], dict):
            choice = choices[0]
            message = choice.get("message")
            if isinstance(message, dict):
                text = message.get("content")
                refused = bool(message.get("refusal"))
            refused = refused or choice.get("finish_reason") == "content_filter"
            limited = choice.get("finish_reason") == "length"
    elif protocol == ANTHROPIC_MESSAGES:
        if result.get("type") == "message" and result.get("role") == "assistant":
            text = _text_blocks(result.get("content"), "text")
            reason = result.get("stop_reason")
            refused, limited = reason == "refusal", reason == "max_tokens"
            incomplete = reason == "model_context_window_exceeded"
    elif protocol == OPENAI_RESPONSES:
        output = result.get("output")
        if result.get("object") == "response":
            incomplete = result.get("status") != "completed"
            details = result.get("incomplete_details")
            reason = details.get("reason") if isinstance(details, dict) else None
            limited = result.get("status") == "incomplete" and reason == "max_output_tokens"
            refused = reason == "content_filter"
            if isinstance(output, list):
                assistant = [item['content'] for item in output if isinstance(item, dict) and
                             item.get('type') == 'message' and item.get('role') == 'assistant' and
                             isinstance(item.get('content'), list)]
                refused = refused or any(isinstance(block, dict) and block.get('type') == 'refusal'
                                         for blocks in assistant for block in blocks)
                text = ''.join(_text_blocks(blocks, 'output_text') for blocks in assistant)
    if refused:
        raise ProviderError("模型拒绝回答或网关过滤了回复。", upstream_status=status)
    if limited:
        raise OutputLimitError("模型已用尽本次请求的输出额度。", upstream_status=status)
    if incomplete:
        raise ProviderError("模型没有完成文本回复，请检查输出限制和模型策略。", upstream_status=status)
    if not isinstance(text, str) or not text.strip():
        raise ProviderError(f"网关未返回符合 {PROTOCOLS[protocol][0]} 协议的有效文本回复，请检查所选协议和模型。",
                            upstream_status=status)
    return text


def _request(settings, messages, timeout, max_tokens, json_mode):
    settings = engine_settings(settings)
    protocol = settings["protocol"]
    url = urlsplit(settings["base_url"])
    body, headers = _request_parts(settings, messages, max_tokens, json_mode)
    cls = http.client.HTTPSConnection if url.scheme == "https" else http.client.HTTPConnection
    connection = cls(url.hostname, url.port, timeout=timeout)
    status = None
    try:
        connection.request("POST", url.path + PROTOCOLS[protocol][1], json.dumps(body).encode("utf-8"), headers)
        response = connection.getresponse()
        status = response.status
        if not 200 <= status < 300:
            reasons = {400: "网关拒绝请求，请检查协议、模型和参数", 401: "身份验证未通过，请检查密钥和认证方式",
                       403: "网关拒绝访问，请检查密钥权限", 404: "地址或模型不存在",
                       405: "此端点不支持该请求方式", 429: "请求限流或额度不足"}
            raise ProviderError(f"网关返回 HTTP {status}，{reasons.get(status, '网关请求失败')}。",
                                upstream_status=status)
        raw = response.read(MAX_BODY + 1)
        if len(raw) > MAX_BODY:
            raise ProviderError("网关回复超过可处理的大小。", upstream_status=status)
        return response_text(protocol, json.loads(raw), status), status
    except TimeoutError:
        raise ProviderError(f"请求网关超时（{timeout} 秒）。", upstream_status=status) from None
    except ssl.SSLError:
        raise ProviderError("网关 TLS 连接或证书验证失败。", upstream_status=status) from None
    except (OSError, http.client.HTTPException):
        raise ProviderError("无法连接网关或连接已中断，请检查地址和网络。", upstream_status=status) from None
    except (ValueError, RecursionError):
        message = "网关未返回有效的 JSON 响应。" if status is not None else "请求地址或认证信息格式无效。"
        raise ProviderError(message, code=502 if status else 400, upstream_status=status) from None
    finally:
        connection.close()


def request_text(settings, messages, *, timeout=90, max_tokens=None, json_mode=False):
    text, _ = _request(settings, messages, timeout, max_tokens, json_mode)
    return text


def verify_gateway(settings):
    start = perf_counter()
    report = {"protocol": settings.get("protocol", OPENAI_CHAT), "model": settings.get("model", "")}
    try:
        _, status = _request(settings, [{"role": "user", "content": "Reply OK."}], 30, None, False)
        report.update(ok=True, accessible=True, upstream_status=status, message="模型已返回有效文本，接口可访问。")
        code = 200
    except ProviderError as exc:
        report.update(ok=False, accessible=False, upstream_status=exc.upstream_status, message=str(exc), error=str(exc))
        code = exc.code
    report["elapsed_ms"] = round((perf_counter() - start) * 1000)
    return report, code
