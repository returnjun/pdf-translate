import tempfile
import unittest
from pathlib import Path

import pymupdf

from utils.reading_layout import dual_columns, paired_page_frame


class BilingualLayoutTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.original = Path(directory.name) / "original.pdf"
        self.dual = Path(directory.name) / "dual.pdf"
        with pymupdf.open() as pdf:
            pdf.new_page(width=600, height=800)
            pdf.save(self.original)

    def test_both_columns_align_and_retain_figures_and_footnotes(self):
        with pymupdf.open() as pdf:
            page = pdf.new_page(width=1200, height=800)
            for x in (0, 600):
                page.insert_text((x + 140, 100), "A legible line of body text")
                page.insert_text((x + 290, 780), "footnote", fontsize=7)
            page.draw_rect(pymupdf.Rect(645, 140, 1100, 260), color=(0, 0, 0))
            page.insert_text((18, 480), "arXiv: edition", rotate=90)
            pdf.save(self.dual)
        left, right = dual_columns(self.dual, self.original, 1)
        self.assertGreater(left[0] * 1200, 20)
        self.assertLessEqual(right[0] * 1200, 645)
        self.assertGreaterEqual(right[2] * 1200, 1100)
        self.assertGreaterEqual(right[3] * 800, 780)
        for x in (0, 2):
            self.assertAlmostEqual(right[x] - left[x], .5)
        self.assertEqual((left[1], left[3]), (right[1], right[3]))
        with self.assertRaises(IndexError):
            dual_columns(self.dual, self.original, 2)

    def test_photo_filling_the_page_retains_full_width(self):
        with pymupdf.open() as pdf:
            page = pdf.new_page(width=1200, height=800)
            image = pymupdf.Pixmap(pymupdf.csGRAY, (0, 0, 12, 8), False)
            image.clear_with(127)
            page.insert_image(page.rect, pixmap=image)
            pdf.save(self.dual)
        self.assertEqual(dual_columns(self.dual, self.original, 1),
                         ((0., 0., .5, 1.), (.5, 0., 1., 1.)))

    def test_unpaired_page_uses_original_layout(self):
        with pymupdf.open() as pdf:
            page = pdf.new_page(width=600, height=800)
            page.insert_text((100, 220), "Single page")
            pdf.save(self.dual)
        self.assertEqual(dual_columns(self.dual, self.original, 1), ())

    def test_individual_pdfs_share_a_frame_that_contains_both_sets_of_marks(self):
        mono = self.original.with_name("mono.pdf")
        for path, box in ((self.original, (94, 125, 455, 720)), (mono, (115, 98, 565, 760))):
            path.unlink(missing_ok=True)
            with pymupdf.open() as pdf:
                page = pdf.new_page(width=600, height=800)
                page.draw_rect(pymupdf.Rect(box))
                page.insert_text((18, 480), "arXiv: edition", rotate=90)
                pdf.save(path)
        left, top, right, bottom = paired_page_frame(self.original, mono, 1)
        self.assertGreater(left * 600, 20)
        self.assertLess(left * 600, 94)
        self.assertLess(top * 800, 98)
        self.assertGreater(right * 600, 565)
        self.assertGreater(bottom * 800, 760)

    def test_a_different_page_size_or_missing_partner_uses_the_full_page(self):
        mono = self.original.with_name("mono.pdf")
        with pymupdf.open() as pdf:
            pdf.new_page(width=800, height=600)
            pdf.new_page()
            pdf.save(mono)
        self.assertEqual(paired_page_frame(self.original, mono, 1), ())
        self.assertEqual(paired_page_frame(self.original, mono, 2), ())
        with self.assertRaises(IndexError):
            paired_page_frame(self.original, mono, 3)
