"""Compute display-only crops and quick previews for PDF reading."""

from functools import lru_cache
from math import isclose

import pymupdf


@lru_cache(maxsize=48)
def page_preview(path, number):
    # Library PDFs are immutable. Each translation revision has a new path.
    with pymupdf.open(path) as pdf:
        if not 1 <= number <= len(pdf):
            raise IndexError("page outside document")
        page = pdf[number - 1]
        scale = min(1.25, 900 / max(1, page.rect.width, page.rect.height))
        pixels = page.get_pixmap(matrix=pymupdf.Matrix(scale, scale), colorspace=pymupdf.csRGB, alpha=False)
        return pixels.tobytes("jpeg", jpg_quality=82)


def _content_boxes(page, columns=1):
    # The text dictionary supplies orientation and combines individual glyphs.
    # Read image/path extents separately to avoid decoding embedded image data.
    flags = pymupdf.TEXTFLAGS_DICT & ~pymupdf.TEXT_PRESERVE_IMAGES
    column_width = (page.rect * page.derotation_matrix).width / columns
    for block in page.get_text("dict", flags=flags)["blocks"]:
        for line in block.get("lines", []):
            spans = line["spans"]
            label = "".join(span["text"] for span in spans).lstrip().lower()
            rect = pymupdf.Rect(line["bbox"])
            local_x = rect.x0 % column_width
            if (abs(line["dir"][0]) < 0.1 and label.startswith("arxiv:")
                    and local_x < column_width / 8):
                continue  # This repeated margin stamp remains available in full-page mode.
            if label:
                yield rect
    for kind, coords in page.get_bboxlog():
        if kind in {"fill-image", "fill-shade", "fill-path", "stroke-path"}:
            yield pymupdf.Rect(coords)
    for annotation in page.annots() or ():
        yield annotation.rect


def _reading_frame(width, height, bounds):
    left = max(0.0, min(width * .25, min(box.x0 for box in bounds) - 9))
    right = min(width, max(width * .75, max(box.x1 for box in bounds) + 9))
    top = max(0.0, min(height * .1, min(box.y0 for box in bounds) - 9))
    bottom = min(height, max(height * .9, max(box.y1 for box in bounds) + 9))
    return (left / width, top / height, right / width, bottom / height)


@lru_cache(maxsize=512)
def paired_page_frame(original_path, mono_path, number):
    """Crop both source pages equally when their displayed dimensions match."""
    if number < 1:
        raise IndexError("page outside document")
    with pymupdf.open(original_path) as original, pymupdf.open(mono_path) as mono:
        if number > max(len(original), len(mono)):
            raise IndexError("page outside document")
        if number > min(len(original), len(mono)):
            return ()
        source, translation = original[number - 1], mono[number - 1]
        width, height = source.rect.width, source.rect.height
        if (not isclose(width, translation.rect.width, abs_tol=1)
                or not isclose(height, translation.rect.height, abs_tol=1)):
            return ()
        bounds = []
        for page in (source, translation):
            visible = pymupdf.Rect()
            for box in _content_boxes(page):
                visible |= (box * page.rotation_matrix) & page.rect
            if not visible.is_empty:
                bounds.append(visible)
        return _reading_frame(width, height, bounds) if bounds else ()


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
        for box in _content_boxes(page, columns=2):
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
        translated = bounds[1] - (half_width, 0, half_width, 0)
        left, top, right, bottom = _reading_frame(half_width, height, (bounds[0], translated))
        return tuple(((left + offset) / 2, top, (right + offset) / 2, bottom) for offset in (0, 1))
