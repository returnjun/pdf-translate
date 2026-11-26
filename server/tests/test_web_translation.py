import asyncio
import tempfile
import unittest
from pathlib import Path

import pymupdf

from utils.web_translation import _DocumentError, _engine_job, _pdf_text_signature, _public_error


class TranslationDocumentTests(unittest.TestCase):
    def test_a_blank_page_does_not_erase_other_pages_or_numeric_text(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "pages.pdf"
            with pymupdf.open() as pdf:
                pdf.new_page()
                pdf.new_page().insert_text((70, 70), "2026")
                pdf.save(path)
            count, characters = _pdf_text_signature(path)
            self.assertEqual(count, 2)
            self.assertEqual(characters["2"], 2)

    def test_image_only_document_stops_before_any_translation_service_is_needed(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            path = root / "scanned.pdf"
            with pymupdf.open() as pdf:
                page = pdf.new_page()
                image = pymupdf.Pixmap(pymupdf.csGRAY, (0, 0, 64, 64), False)
                image.clear_with(110)
                page.insert_image(page.rect, pixmap=image)
                pdf.save(path)
            job = {"source": str(path), "output": str(root)}
            with self.assertRaisesRegex(_DocumentError, "OCR"):
                asyncio.run(_engine_job(job, print))

    def test_provider_error_never_returns_the_provider_payload(self):
        message = _public_error(RuntimeError("Error code: 401; confidential upstream response"))
        self.assertIn("凭据", message)
        self.assertNotIn("confidential", message)


if __name__ == "__main__":
    unittest.main()
