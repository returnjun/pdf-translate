"""Compute an optional, display-only crop for paired PDF pages."""

from functools import lru_cache
from math import isclose

import pymupdf


def _content_boxes(page):
    # The text dictionary supplies orientation and combines individual glyphs.
    # Read image/path extents separately to avoid decoding embedded image data.
    flags = pymupdf.TEXTFLAGS_DICT & ~pymupdf.TEXT_PRESERVE_IMAGES
    for block in page.get_text("dict", flags=flags)["blocks"]:
        for line in block.get("lines", []):
            spans = line["spans"]
            label = "".join(span["text"] for span in spans).lstrip().lower()
            rect = pymupdf.Rect(line["bbox"])
            local_x = rect.x0 % (page.rect.width / 2)
            if (abs(line["dir"][0]) < 0.1 and label.startswith("arxiv:")
                    and local_x < page.rect.width / 16):
                continue  # This repeated margin stamp remains available in full-page mode.
            if label:
                yield rect
    for kind, coords in page.get_bboxlog():
        if kind in {"fill-image", "fill-shade", "fill-path", "stroke-path"}:
            yield pymupdf.Rect(coords)
    for annotation in page.annots() or ():
        yield annotation.rect


@lru_cache(maxsize=512)
def dual_columns(dual_path, original_path, number):
    """Return two equal normalized rectangles in display coordinates, or no crop.

    Source files are immutable in the library. Each translation gets a new
    result directory, which also gives its layouts distinct cache keys.
    """
    with pymupdf.open(dual_path) as dual, pymupdf.open(original_path) as original:
        if not 1 <= number <= len(dual):
            raise IndexError("page outside document")
        if len(dual) != len(original):
            return ()
        page = dual[number - 1]
        source = original[number - 1].rect
        width, height = page.rect.width, page.rect.height
        if (page.rotation or not isclose(width / 2, source.width, abs_tol=1)
                or not isclose(height, source.height, abs_tol=1)):
            return ()
        halves = (pymupdf.Rect(0, 0, width / 2, height),
                  pymupdf.Rect(width / 2, 0, width, height))
        bounds = [pymupdf.Rect(), pymupdf.Rect()]
        for box in _content_boxes(page):
            for index, half in enumerate(halves):
                visible = box & half
                if not visible.is_empty:
                    bounds[index] |= visible
        if any(rect.is_empty for rect in bounds):
            return ()
        half_width = width / 2
        # Use identical horizontal/vertical extents on both sides to preserve
        # the relative size and alignment of equations, figures and captions.
        # Limit magnification for pages containing only a small mark or heading.
        left = max(0.0, min(half_width * .25, bounds[0].x0 - 9, bounds[1].x0 - half_width - 9))
        right = min(half_width, max(half_width * .75, bounds[0].x1 + 9, bounds[1].x1 - half_width + 9))
        top = max(0.0, min(height * .1, bounds[0].y0 - 9, bounds[1].y0 - 9))
        bottom = min(height, max(height * .9, bounds[0].y1 + 9, bounds[1].y1 + 9))
        return tuple(((left + offset) / width, top / height, (right + offset) / width, bottom / height)
                     for offset in (0, half_width))
