"""Extract real PDFs in the same isolated worker used by paper analysis."""

import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pymupdf

from utils.paper_analysis import TEXT_BYTES, _messages, _sources
from utils.web_library import LibraryError, pages


SAMPLE = Path(__file__).resolve().parents[2] / "docs" / "examples" / "solar-study" / "original.pdf"


def paper(path):
    return {"path": path, "name": path.name, "page_count": pages(path)}


def byte_count(source):
    return sum(len(item["text"].encode("utf-8")) for item in source["pages"])


class PaperExtraction(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        folder = Path(cls.enterClassContext(tempfile.TemporaryDirectory()))
        book = folder / "长文.pdf"
        scan = folder / "扫描件.pdf"
        skipped = folder / "夹有空白页.pdf"
        with pymupdf.open(SAMPLE) as pdf:
            with pymupdf.open() as combined:
                for _ in range(58):
                    combined.insert_pdf(pdf)
                combined.save(book, garbage=4, deflate=True)
            with pymupdf.open() as raster:
                page = raster.new_page()
                page.insert_image(page.rect, pixmap=pdf[0].get_pixmap())
                # An embedded page number does not make the scanned body readable.
                page.insert_text((10, 20), "1")
                raster.save(scan)
            with pymupdf.open() as mixed:
                for index in range(len(pdf)):
                    mixed.new_page()
                    mixed.insert_pdf(pdf, from_page=index, to_page=index)
                mixed.save(skipped)
        cls.short, cls.long = paper(SAMPLE), paper(book)
        cls.scan, cls.skipped = paper(scan), paper(skipped)

    def check_long_document(self, source):
        numbers = [item["page"] for item in source["pages"]]
        self.assertTrue(source["truncated"])
        self.assertGreater(len(numbers), 2)
        self.assertLess(len(numbers), self.long["page_count"])
        self.assertEqual(numbers, sorted(set(numbers)))
        self.assertEqual((numbers[0], numbers[-1]), (1, self.long["page_count"]))
        self.assertTrue(all(item["text"].strip() for item in source["pages"]))

    def test_long_papers_share_the_same_total_budget(self):
        # Run the two modes concurrently, keeping PDF handles in their own processes.
        with ThreadPoolExecutor(max_workers=2) as pool:
            single, comparison = pool.map(_sources, ([self.long], [self.long] * 4))
        self.assertEqual(list(single), ["A"])
        self.assertEqual(list(comparison), list("ABCD"))
        for group in (single, comparison):
            self.assertLessEqual(sum(map(byte_count, group.values())), TEXT_BYTES)
            for source in group.values():
                self.check_long_document(source)
                self.assertGreater(byte_count(source), TEXT_BYTES / len(group) * 0.9)

    def test_short_paper_keeps_all_its_text_and_releases_unused_budget(self):
        mixed = _sources([self.long, self.short])
        self.assertEqual(mixed["B"], _sources([self.short])["A"])
        self.assertFalse(mixed["B"]["truncated"])
        self.assertEqual([item["page"] for item in mixed["B"]["pages"]], [1, 2])
        self.check_long_document(mixed["A"])
        self.assertGreater(byte_count(mixed["A"]), TEXT_BYTES / 2)
        self.assertLessEqual(sum(map(byte_count, mixed.values())), TEXT_BYTES)

    def test_blank_pages_do_not_renumber_evidence(self):
        sources = _sources([self.skipped])
        self.assertEqual([item["page"] for item in sources["A"]["pages"]], [2, 4])
        self.assertTrue(sources["A"]["truncated"])
        for message in _messages(sources):
            self.assertNotIn(self.skipped["name"], message["content"])

    def test_scanned_paper_prevents_a_partial_comparison(self):
        with self.assertRaises(LibraryError) as error:
            _sources([self.short, self.scan])
        self.assertEqual(error.exception.code, 422)
        self.assertIn("论文 B", str(error.exception))
        self.assertIn("OCR", str(error.exception))
        self.assertNotIn(str(self.scan["path"]), str(error.exception))
