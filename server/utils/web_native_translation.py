"""Translate through BabelDOC's public translator interface using a native API."""

from babeldoc.format.pdf.high_level import async_translate
from babeldoc.format.pdf.translation_config import TranslationConfig, WatermarkOutputMode
from pdf2zh_next.config.model import SettingsModel
from pdf2zh_next.translator.base_translator import BaseTranslator
from pdf2zh_next.translator.rate_limiter.qps_rate_limiter import QPSRateLimiter

from .web_provider import ProviderError, request_text


class NativeTranslator(BaseTranslator):
    """Keep pdf2zh's prompts, placeholders and rate limiting for both wire protocols."""

    name = "web-native"

    def __init__(self, model, provider):
        super().__init__(model, QPSRateLimiter(model.translation.qps))
        self.provider = provider
        self.model = provider["model"]
        self.provider_error = None

    def _request(self, messages, rate_limit_params):
        try:
            text = request_text(
                self.provider, messages, timeout=90,
                json_mode=bool((rate_limit_params or {}).get("request_json_mode")),
            )
            translation = self._remove_cot_content(text.strip()).strip()
            if not translation:
                raise ProviderError("模型未返回可用于翻译的正文。")
            return translation
        except ProviderError as exc:
            # The PDF engine can catch a callback error and retain source text.
            # Carry the sanitized reason out of the worker, including on finish.
            self.provider_error = exc
            raise

    def do_translate(self, text, rate_limit_params=None):
        return self._request(self.prompt(text), rate_limit_params)

    def do_llm_translate(self, text, rate_limit_params=None):
        if text is None:  # BabelDOC probes LLM capability before starting work.
            return None
        return self._request([{"role": "user", "content": text}], rate_limit_params)


async def native_events(job):
    model = SettingsModel(
        translate_engine_settings=None,  # The native translator is supplied directly to BabelDOC.
        translation={"lang_in": job["source_lang"], "lang_out": job["target_lang"], "ignore_cache": True},
    )
    translator = NativeTranslator(model, job["settings"])
    # Match the existing engine's short, uncached preflight before layout work.
    translator.translate("Hello", ignore_cache=True)
    config = TranslationConfig(
        translator=translator, lang_in=translator.lang_in, lang_out=translator.lang_out,
        input_file=job["source"], output_dir=job["output"], doc_layout_model=None,
        qps=model.translation.qps, auto_extract_glossary=False,
        remove_non_formula_lines=not model.pdf.no_remove_non_formula_lines,
        watermark_output_mode=WatermarkOutputMode.NoWatermark, report_interval=0.5,
    )
    async for event in async_translate(config):
        if event["type"] in ("finish", "error") and translator.provider_error:
            raise translator.provider_error
        yield event
