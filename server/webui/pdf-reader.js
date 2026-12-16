// PDF pages share one scroll surface. Only nearby pages own drawing buffers.
import {fullPage, pdfEngine} from "./pdf-resources.js";

const tileSize = 2048;
const previewDelay = 120;
export const minZoom = 0.25;
export const maxZoom = 8;

function node(tag, className, text) {
  const item = document.createElement(tag);
  item.className = className;
  if (text) item.textContent = text;
  return item;
}

function retryMessage(text, retry) {
  const box = node("div", "page-state");
  const button = node("button", "button small", "重新加载");
  button.type = "button";
  button.onclick = retry;
  box.append(node("span", "", text), button);
  return box;
}

function externalLink(source, label) {
  const link = node("a", "", label);
  link.href = source.url;
  link.target = "_blank";
  link.rel = "noopener";
  return link;
}

function discard(tile) {
  tile.task?.cancel();
  if (tile.canvas) {
    tile.canvas.remove();
    tile.canvas.width = tile.canvas.height = 0;
  }
}

function clearDrawingBuffers(state) {
  for (const tile of state.tiles.values()) discard(tile);
  state.tiles.clear();
  for (const tile of state.preview) discard(tile);
  state.preview.length = 0;
}

function frame(viewport, bounds = fullPage) {
  const [left, top, right, bottom] = bounds;
  return {
    x: left * viewport.width, y: top * viewport.height,
    width: (right - left) * viewport.width, height: (bottom - top) * viewport.height,
  };
}

function enclosingElement(node) {
  return node?.nodeType === Node.ELEMENT_NODE ? node : node?.parentElement;
}

function clippedRect(rect, bounds) {
  const left = Math.max(rect.left, bounds.left), top = Math.max(rect.top, bounds.top);
  const right = Math.min(rect.right, bounds.right), bottom = Math.min(rect.bottom, bounds.bottom);
  return left < right && top < bottom ? {left, top, right, bottom} : null;
}

// A DOM range across multiple PDF.js spans may also return rectangles for whole
// container elements. Measure the selected text nodes so only glyph runs are saved.
function selectionRects(range) {
  const root = enclosingElement(range.commonAncestorContainer);
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const fragment = document.createRange(), rects = [];
  for (let text = walker.nextNode(); text; text = walker.nextNode()) {
    if (!range.intersectsNode(text)) continue;
    const start = text === range.startContainer ? range.startOffset : 0;
    const end = text === range.endContainer ? range.endOffset : text.length;
    if (start >= end || !text.textContent.slice(start, end).trim()) continue;
    fragment.setStart(text, start);
    fragment.setEnd(text, end);
    for (const rect of fragment.getClientRects()) {
      if (!rect.width || !rect.height) continue;
      // A single line can be split into one PDF text item per glyph. Join
      // contiguous runs on that line, leaving column and line gaps intact.
      const last = rects.at(-1), tolerance = rect.height * .12;
      if (last && Math.abs(rect.top - last.top) <= tolerance && Math.abs(rect.bottom - last.bottom) <= tolerance &&
          Math.max(last.left - rect.right, rect.left - last.right) <= rect.height * .25) {
        rects[rects.length - 1] = {left: Math.min(last.left, rect.left), top: Math.min(last.top, rect.top),
          right: Math.max(last.right, rect.right), bottom: Math.max(last.bottom, rect.bottom)};
      } else {
        rects.push(rect);
      }
    }
  }
  return rects;
}

export class PdfReader {
  constructor(viewer, {sources, resources, layoutUrl, zoom, position, onPage, onZoom, allowExternalOpen = true}) {
    this.viewer = viewer;
    this.allowExternalOpen = allowExternalOpen;
    this.sources = sources;
    this.resources = resources;
    this.paired = sources.length > 1;
    this.layoutUrl = layoutUrl;
    this.controller = new AbortController();
    this.zoom = zoom;
    this.bookmark = position;
    this.onPage = onPage;
    this.onZoom = onZoom;
    this.rows = [];
    this.nearby = new Map();
    this.annotations = new Map();
    this.busy = 0;
    const {signal} = this.controller;
    const onScroll = () => this.schedule();
    this.viewer.classList.toggle("paired", this.paired);
    this.viewer.addEventListener("scroll", () => { this.clearSelectionAction(); onScroll(); }, {passive: true, signal});
    this.viewer.addEventListener("wheel", event => this.wheel(event), {passive: false, signal});
    this.viewer.addEventListener("pointerdown", event => {
      if (event.button === 0) {
        this.selectingPointer = event.pointerId;
        this.clearSelectionAction();
      }
      this.startPan(event);
    }, {signal});
    const endSelection = event => {
      if (this.selectingPointer !== event.pointerId) return;
      this.selectingPointer = null;
      this.scheduleSelectionAction();
    };
    document.addEventListener("pointerup", endSelection, {signal});
    document.addEventListener("pointercancel", endSelection, {signal});
    this.viewer.addEventListener("click", event => this.openAnnotation(event), {signal});
    this.viewer.addEventListener("pointermove", event => this.movePan(event), {signal});
    this.viewer.addEventListener("lostpointercapture", event => {
      if (this.pan?.id === event.pointerId) this.stopPan();
    }, {signal});
    document.addEventListener("selectionchange", () => { onScroll(); this.scheduleSelectionAction(); }, {signal});
    document.addEventListener("copy", event => this.copyText(event), {signal});
    window.visualViewport?.addEventListener("resize", onScroll, {signal});
    window.visualViewport?.addEventListener("scroll", onScroll, {signal});
    this.resize = new ResizeObserver(() => {
      if (this.stack && this.sizeStack()) this.restorePosition(this.bookmark);
      this.schedule();
    });
    this.resize.observe(viewer);
    this.watchDensity();
  }

  watchDensity() {
    this.density = matchMedia("(resolution: " + (window.devicePixelRatio || 1) + "dppx)");
    this.onDensity = () => { this.watchDensity(); this.schedule(); };
    this.density.addEventListener("change", this.onDensity, {once: true});
  }

  crop(number) {
    return this.resources.frame(this.layoutUrl(number));
  }

  setPaperFrame(cell, viewport, bounds) {
    const visible = frame(viewport, bounds);
    cell.paper.style.aspectRatio = visible.width + "/" + visible.height;
    cell.paper.dataset.visibleWidth = visible.width.toFixed(2);
    return visible;
  }

  async open() {
    this.viewer.replaceChildren(node("div", "page-state", "正在打开 PDF…"));
    const pageNumber = this.bookmark.page;
    const prefetch = setTimeout(() => {
      for (const source of this.sources) this.resources.preview(source, pageNumber);
    }, previewDelay);
    this.openingPreview = prefetch;
    try {
      const [pdfjs, documents, initialFrame] = await Promise.all([
        pdfEngine(), Promise.all(this.sources.map(source => this.resources.pdf(source.url))),
        this.layoutUrl ? this.crop(pageNumber) : fullPage,
      ]);
      if (this.closed) return;
      const referencePages = await Promise.all(documents.map(pdf => pdf.getPage(Math.min(pageNumber, pdf.numPages))));
      if (this.closed) return;
      this.TextLayer = pdfjs.TextLayer;
      this.sources.forEach((source, index) => {
        source.pdf = documents[index];
        source.referenceSize = referencePages[index].getViewport({scale: 1});
      });
      this.pageCount = Math.max(...documents.map(pdf => pdf.numPages));
      this.stack = node("div", "pdf-stack");
      for (let number = 1; number <= this.pageCount; number++) {
        const row = node("section", "pdf-spread");
        row.dataset.page = number;
        row.setAttribute("aria-label", "第 " + number + " 页");
        const cells = this.sources.filter(source => number <= source.pdf.numPages).map(source => {
          const figure = node("figure", "pdf-figure");
          figure.dataset.kind = source.kind;
          const label = source.label;
          if (this.paired) {
            const caption = node("figcaption", "pdf-caption");
            caption.append(node("span", "", label + " · 第 " + number + " 页"));
            if (this.allowExternalOpen) caption.append(externalLink(source, "单独打开"));
            figure.append(caption);
          }
          const paper = node("div", "pdf-paper");
          paper.dataset.kind = source.kind;
          paper.dataset.page = number;
          paper.dataset.label = "第 " + number + " 页";
          paper.setAttribute("role", "group");
          paper.setAttribute("aria-label", label + "，第 " + number + " 页");
          figure.append(paper);
          row.append(figure);
          const cell = {paper, source, number, row};
          this.setPaperFrame(cell, source.referenceSize, initialFrame);
          return cell;
        });
        this.rows.push({row, cells});
        this.stack.append(row);
      }
      this.sizeStack();
      this.viewer.replaceChildren(this.stack);
      this.restorePosition(this.bookmark);
    } catch {
      if (this.closed) return;
      const state = retryMessage("PDF 读取失败，请重新加载。", () => {
        for (const source of this.sources) this.resources.forgetPdf(source.url);
        this.open();
      });
      if (this.allowExternalOpen) {
        for (const source of this.sources) state.append(externalLink(source, "打开" + source.label));
      }
      this.viewer.replaceChildren(state);
    } finally {
      clearTimeout(prefetch);
    }
  }

  rowAt(y) {
    let low = 0, high = this.rows.length - 1;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (this.rows[middle].row.getBoundingClientRect().bottom < y) low = middle + 1;
      else high = middle;
    }
    return low;
  }

  position() {
    if (!this.rows.length) return this.bookmark;
    const top = this.viewer.getBoundingClientRect().top + 1;
    const atEnd = this.viewer.scrollTop > 0 && this.viewer.scrollTop + this.viewer.clientHeight >= this.viewer.scrollHeight - 1;
    const index = atEnd ? this.rows.length - 1 : this.rowAt(top);
    const rect = this.rows[index].row.getBoundingClientRect();
    return {
      page: index + 1,
      fraction: Math.max(0, Math.min(1, (top - rect.top) / rect.height)),
      horizontal: Math.max(0, Math.min(1, this.viewer.scrollLeft / (this.horizontalRange() || 1))),
    };
  }

  goTo(page, fraction = 0) {
    this.bookmark = {...this.bookmark, page, fraction};
    if (!this.rows.length) return;
    page = Math.min(this.rows.length, Math.max(1, page));
    const rect = this.rows[page - 1].row.getBoundingClientRect();
    const top = this.viewer.getBoundingClientRect().top;
    // Match the one-pixel sampling point in position() across repeated restores.
    const inset = fraction ? 1 : parseFloat(getComputedStyle(this.viewer).paddingTop);
    this.viewer.scrollTop += rect.top - top + fraction * rect.height - inset;
    this.onPage(page);
    this.schedule();
  }

  goToAnnotation(annotation, focusMark) {
    this.pendingAnnotation = {annotation, focusMark};
    this.goTo(annotation.page);
    this.revealPendingAnnotation();
  }

  revealPendingAnnotation() {
    if (!this.pendingAnnotation) return;
    const {annotation: note, focusMark} = this.pendingAnnotation;
    const cell = this.rows[note.page - 1]?.cells.find(item => item.source.kind === note.kind);
    const bounds = this.nearby.get(cell)?.bounds;
    if (!bounds || cell.source.revision !== note.revision) return;
    this.pendingAnnotation = null;
    const [left, top, right, bottom] = bounds;
    const area = note.rects.find(([l,t,r,b]) => l < right && r > left && t < bottom && b > top);
    if (!area) return;
    const paper = cell.paper.getBoundingClientRect();
    const box = this.viewportBox();
    const x = paper.left + ((Math.max(left, area[0]) + Math.min(right, area[2])) / 2 - left) * paper.width / (right - left);
    const y = paper.top + ((Math.max(top, area[1]) + Math.min(bottom, area[3])) / 2 - top) * paper.height / (bottom - top);
    this.viewer.scrollBy({
      left: x < box.left || x > box.right ? x - (box.left + box.right) / 2 : 0,
      top: y - (box.top + (box.bottom - box.top) * 0.30),
    });
    if (focusMark) {
      const selector = '.pdf-annotation-mark[data-annotation-id="' + CSS.escape(note.id) + '"]';
      cell.paper.querySelector(selector)?.focus({preventScroll: true});
    }
  }

  restorePosition({page, fraction, horizontal = 0}) {
    this.goTo(page, fraction);
    this.viewer.scrollLeft = horizontal * this.horizontalRange();
  }

  horizontalRange() {
    return this.viewer.scrollWidth - this.viewer.clientWidth;
  }

  sizeStack() {
    const style = getComputedStyle(this.viewer);
    const available = this.viewer.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    const width = Math.max(1, available) * this.zoom + "px";
    if (this.stack.style.width === width) return false;
    this.stack.style.width = width;
    return true;
  }

  viewportBox() {
    const rect = this.viewer.getBoundingClientRect();
    const left = rect.left + this.viewer.clientLeft, top = rect.top + this.viewer.clientTop;
    return {left, top, right: left + this.viewer.clientWidth, bottom: top + this.viewer.clientHeight};
  }

  setZoom(value, point) {
    const zoom = Number.isFinite(value) ? Math.max(minZoom, Math.min(maxZoom, value)) : this.zoom;
    if (zoom !== this.zoom && this.stack) {
      this.clearSelectionAction();
      const box = this.viewportBox();
      const x = point?.clientX ?? (box.left + box.right) / 2;
      const y = point?.clientY ?? (box.top + box.bottom) / 2;
      const {row, cells} = this.rows[this.rowAt(y)];
      const hit = cells.find(({paper}) => {
        const rect = paper.getBoundingClientRect();
        return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
      });
      const anchor = hit?.paper || row;
      const before = anchor.getBoundingClientRect();
      const u = Math.max(0, Math.min(1, (x - before.left) / before.width));
      const v = Math.max(0, Math.min(1, (y - before.top) / before.height));
      this.zoom = zoom;
      this.sizeStack();
      const after = anchor.getBoundingClientRect();
      this.viewer.scrollTo(this.viewer.scrollLeft + after.left + u * after.width - x,
                           this.viewer.scrollTop + after.top + v * after.height - y);
      this.schedule();
    }
    this.zoom = zoom;
    this.onZoom(zoom);
  }

  stepZoom(direction) {
    this.setZoom(this.zoom * 1.25 ** direction);
  }

  clearSelectionAction() {
    cancelAnimationFrame(this.selectionFrame);
    this.selectionFrame = 0;
    if (!this.showingSelection) return;
    this.showingSelection = false;
    this.viewer.dispatchEvent(new CustomEvent("pdf-selection", {detail: null}));
  }

  scheduleSelectionAction() {
    if (this.selectingPointer != null || this.selectionFrame) return;
    this.selectionFrame = requestAnimationFrame(() => {
      this.selectionFrame = 0;
      const detail = this.readSelection();
      if (!detail) { this.clearSelectionAction(); return; }
      this.showingSelection = true;
      this.viewer.dispatchEvent(new CustomEvent("pdf-selection", {detail}));
    });
  }

  readSelection() {
    const selection = document.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return null;
    const range = selection.getRangeAt(0);
    const layer = enclosingElement(range.startContainer)?.closest(".pdf-text-layer");
    if (!layer || !this.viewer.contains(layer) || !layer.contains(range.endContainer)) return null;
    const paper = layer.closest(".pdf-paper"), page = Number(paper.dataset.page);
    const cell = this.rows[page - 1]?.cells.find(item => item.paper === paper);
    const state = this.nearby.get(cell);
    if (!state?.bounds || state.textLayer?.element !== layer) return null;
    const quote = selection.toString().trim();
    const kind = cell.source.kind, revision = cell.source.revision ?? (kind === "original" ? "original" : null);
    if (!quote || !revision) return null;
    const box = paper.getBoundingClientRect(), [x0, y0, x1, y1] = state.bounds;
    if (!box.width || !box.height) return null;
    const x = value => Math.max(0, Math.min(1, x0 + (value - box.left) / box.width * (x1 - x0)));
    const y = value => Math.max(0, Math.min(1, y0 + (value - box.top) / box.height * (y1 - y0)));
    const screen = clippedRect(box, this.viewportBox());
    if (!screen) return null;
    const backwards = selection.focusNode === range.startContainer && selection.focusOffset === range.startOffset;
    const rects = [];
    let anchor = null;
    for (const rect of selectionRects(range)) {
      const clipped = clippedRect(rect, screen);
      if (clipped && (!anchor || !backwards)) anchor = clipped;
      const left = x(rect.left), right = x(rect.right), top = y(rect.top), bottom = y(rect.bottom);
      if (left < right && top < bottom) rects.push([left, top, right, bottom]);
    }
    return anchor && rects.length ? {kind, revision, page, quote, rects, anchor} : null;
  }

  setAnnotations(list) {
    this.annotations.clear();
    for (const item of list) {
      if (item.stale) continue;
      const key = item.kind + "/" + item.page;
      if (!this.annotations.has(key)) this.annotations.set(key, []);
      this.annotations.get(key).push(item);
    }
    for (const [cell, state] of this.nearby) this.renderAnnotations(cell, state);
  }

  renderAnnotations(cell, state) {
    state.annotationLayer?.remove();
    state.annotationLayer = null;
    if (!state.bounds || state.failed) return;
    const {kind, revision = kind === "original" ? "original" : null} = cell.source;
    const items = this.annotations.get(kind + "/" + cell.number);
    if (!items?.length) return;
    const [x0, y0, x1, y1] = state.bounds;
    const layer = node("div", "pdf-annotation-layer");
    for (const item of items) {
      if (item.revision !== revision) continue;
      let first = true;
      for (const [left, top, right, bottom] of item.rects) {
        const rect = clippedRect({left, top, right, bottom}, {left: x0, top: y0, right: x1, bottom: y1});
        if (!rect) continue;
        const mark = node("button", "pdf-annotation-mark");
        mark.type = "button";
        mark.dataset.annotationId = item.id;
        mark.setAttribute("aria-label", "查看标注：" + item.quote.slice(0, 60));
        mark.tabIndex = first ? 0 : -1;
        first = false;
        mark.style.left = (rect.left - x0) / (x1 - x0) * 100 + "%";
        mark.style.top = (rect.top - y0) / (y1 - y0) * 100 + "%";
        mark.style.width = (rect.right - rect.left) / (x1 - x0) * 100 + "%";
        mark.style.height = (rect.bottom - rect.top) / (y1 - y0) * 100 + "%";
        layer.append(mark);
      }
    }
    if (layer.childElementCount) {
      cell.paper.append(layer);
      state.annotationLayer = layer;
    }
  }

  openAnnotation(event) {
    if (event.detail > 1 || (event.detail && !document.getSelection()?.isCollapsed)) return;
    const paper = event.target.closest(".pdf-paper");
    if (!paper) return;
    // Marks let pointer events through so a second selection can start on a
    // highlight. Keyboard activation still targets its actual button.
    let mark = event.target.closest(".pdf-annotation-mark");
    if (!mark && event.detail) {
      for (const candidate of paper.querySelectorAll(".pdf-annotation-mark")) {
        const rect = candidate.getBoundingClientRect();
        if (event.clientX >= rect.left && event.clientX <= rect.right &&
            event.clientY >= rect.top && event.clientY <= rect.bottom) { mark = candidate; break; }
      }
    }
    if (!mark) return;
    const items = this.annotations.get(paper.dataset.kind + "/" + paper.dataset.page);
    const annotation = items?.find(item => item.id === mark.dataset.annotationId);
    const anchor = clippedRect(mark.getBoundingClientRect(), this.viewportBox());
    if (annotation && anchor) this.viewer.dispatchEvent(new CustomEvent("pdf-annotation", {detail: {annotation, anchor}}));
  }

  copyText(event) {
    const selection = document.getSelection();
    if (!event.clipboardData || !selection || selection.isCollapsed ||
        !this.viewer.contains(selection.anchorNode) || !this.viewer.contains(selection.focusNode) ||
        event.target.closest?.("input, textarea, [contenteditable]")) return;
    event.clipboardData.setData("text/plain", selection.toString());
    event.preventDefault();
  }

  wheel(event) {
    if (!this.stack) return;
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? this.viewer.clientHeight : 1;
    if (event.ctrlKey || event.metaKey) {
      event.preventDefault();
      this.setZoom(this.zoom * Math.exp(-event.deltaY * unit / 450), event);
    } else if (event.shiftKey && !event.deltaX && this.horizontalRange() > 0) {
      event.preventDefault();
      this.viewer.scrollLeft += event.deltaY * unit;
    }
  }

  startPan(event) {
    if (event.button !== 1 || this.zoom <= 1 || !this.stack?.contains(event.target) ||
        event.target.closest("a, button")) return;
    event.preventDefault();
    this.viewer.focus({preventScroll: true});
    this.pan = {id: event.pointerId, x: event.clientX, y: event.clientY};
    this.viewer.setPointerCapture(event.pointerId);
    this.viewer.classList.add("dragging");
  }

  movePan(event) {
    if (this.pan?.id !== event.pointerId) return;
    this.viewer.scrollLeft += this.pan.x - event.clientX;
    this.viewer.scrollTop += this.pan.y - event.clientY;
    this.pan.x = event.clientX;
    this.pan.y = event.clientY;
  }

  stopPan() {
    if (this.pan && this.viewer.hasPointerCapture(this.pan.id)) this.viewer.releasePointerCapture(this.pan.id);
    this.pan = null;
    this.viewer.classList.remove("dragging");
  }

  schedule() {
    if (this.frame || this.closed || !this.rows.length) return;
    this.frame = requestAnimationFrame(() => { this.frame = 0; this.refresh(); });
  }

  refresh() {
    this.bookmark = this.position();
    this.onPage(this.bookmark.page, this.bookmark);
    const box = this.viewportBox();
    const visual = window.visualViewport;
    const pinch = visual?.scale || 1;
    if (pinch > 1) {
      box.left = Math.max(box.left, visual.offsetLeft);
      box.top = Math.max(box.top, visual.offsetTop);
      box.right = Math.min(box.right, visual.offsetLeft + visual.width);
      box.bottom = Math.min(box.bottom, visual.offsetTop + visual.height);
      if (box.left >= box.right || box.top >= box.bottom) return;
    }
    const density = Math.max(this.paired ? 2 : 1, (window.devicePixelRatio || 1) * pinch);
    const margin = Math.min(400, (box.bottom - box.top) / 2, tileSize / (2 * density));
    const first = this.rowAt(box.top - margin), last = this.rowAt(box.bottom + margin);
    const candidates = [], previews = [];
    const selection = document.getSelection();
    for (const [cell, state] of this.nearby) {
      if (cell.number >= first + 1 && cell.number <= last + 1) continue;
      const text = state.textLayer?.element;
      // Keep a user's selection intact while the corresponding canvases are recycled.
      if (text && selection && !selection.isCollapsed && selection.containsNode(text, true)) {
        clearDrawingBuffers(state);
        state.drawn = false;
      } else {
        this.release(cell, state);
      }
    }
    for (let index = first; index <= last; index++) {
      for (const cell of this.rows[index].cells) {
        if (!this.nearby.has(cell)) this.loadPage(cell);
        const state = this.nearby.get(cell);
        if (state.failed) continue;
        if (state.page) this.planTiles(cell, state, box, margin, density, candidates);
        if (!state.drawn && !state.previewRequested) {
          const visible = clippedRect(cell.paper.getBoundingClientRect(), box);
          if (visible) previews.push({cell, state, area: (visible.right - visible.left) * (visible.bottom - visible.top)});
        }
      }
    }
    previews.sort((a, b) => b.area - a.area);
    for (const {cell, state} of previews) this.requestPreview(cell, state);
    // Draw visible content before the next page, even after a large scrollbar jump.
    candidates.sort((a, b) => a.distance - b.distance);
    for (const item of candidates) {
      if (this.busy >= 2) break;
      this.draw(item);
    }
  }

  async loadPage(cell) {
    const state = {tiles: new Map(), preview: []};
    this.nearby.set(cell, state);
    try {
      const [page, bounds] = await Promise.all([
        cell.source.pdf.getPage(cell.number), this.layoutUrl ? this.crop(cell.number) : fullPage,
      ]);
      if (this.nearby.get(cell) !== state) return;
      state.page = page;
      state.bounds = bounds;
      const anchor = this.position();
      const before = cell.row.getBoundingClientRect().height;
      state.visible = this.setPaperFrame(cell, page.getViewport({scale: 1}), bounds);
      this.renderAnnotations(cell, state);
      if (Math.abs(before - cell.row.getBoundingClientRect().height) > 1) this.goTo(anchor.page, anchor.fraction);
      this.revealPendingAnnotation();
      this.schedule();
    } catch {
      this.pageError(cell, state);
    }
  }

  requestPreview(cell, state) {
    state.previewRequested = true;
    const cached = this.resources.cachedPreview(cell.source, cell.number);
    if (cached) {
      this.showPreview(cell, state, cached);
      return;
    }
    // Give PDF.js a head start. Only request a raster for pages that are still
    // visible without pixels after a short wait.
    state.previewTimer = setTimeout(async () => {
      if (this.nearby.get(cell) !== state || state.drawn || state.failed ||
          !clippedRect(cell.paper.getBoundingClientRect(), this.viewportBox())) {
        state.previewRequested = false;
        return;
      }
      const pending = this.resources.preview(cell.source, cell.number);
      if (!pending) {
        state.previewRequested = false;
        return;
      }
      const image = await pending;
      if (image) this.showPreview(cell, state, image);
    }, previewDelay);
  }

  async showPreview(cell, state, blob) {
    if (this.nearby.get(cell) !== state || state.drawn || state.failed) return;
    const image = node("img", "pdf-preview");
    image.alt = "";
    image.draggable = false;
    const url = URL.createObjectURL(blob);
    image.src = url;
    try {
      const [bounds] = await Promise.all([this.layoutUrl ? this.crop(cell.number) : fullPage, image.decode()]);
      if (this.nearby.get(cell) !== state || state.drawn || state.failed) return;
      const [left, top, right, bottom] = bounds;
      image.style.left = -100 * left / (right - left) + "%";
      image.style.top = -100 * top / (bottom - top) + "%";
      image.style.width = 100 / (right - left) + "%";
      image.style.height = 100 / (bottom - top) + "%";
      cell.paper.prepend(image);
    } catch {
      // Rendering with PDF.js can continue when a preview is unavailable.
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  async renderTextLayer(cell, state, viewport) {
    const element = node("div", "pdf-text-layer");
    const {x, y, width, height} = state.visible;
    element.style.left = (-100 * x / width) + "%";
    element.style.top = (-100 * y / height) + "%";
    element.style.setProperty("--total-scale-factor", viewport.scale * viewport.userUnit);
    const renderer = new this.TextLayer({
      textContentSource: state.page.streamTextContent(), container: element, viewport,
    });
    state.textLayer = {element, renderer};
    await renderer.render();
    if (renderer.textDivs.length && this.nearby.get(cell) === state && !state.failed) {
      cell.paper.append(element);
    }
  }

  updateTextLayer(cell, state, width) {
    if (state.textWidth === width) return;
    state.textWidth = width;
    const viewport = state.page.getViewport({scale: width / state.visible.width});
    if (!state.textLayer) {
      this.renderTextLayer(cell, state, viewport).catch(() => {});
      return;
    }
    const {element, renderer} = state.textLayer;
    element.style.setProperty("--total-scale-factor", viewport.scale * viewport.userUnit);
    renderer.update({viewport});
  }

  planTiles(cell, state, box, margin, density, candidates) {
    const rect = cell.paper.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    if (state.drawn) this.updateTextLayer(cell, state, rect.width);
    const pixelWidth = rect.width * density, pixelHeight = rect.height * density;
    const width = Math.ceil(pixelWidth), height = Math.ceil(pixelHeight);
    const signature = pixelWidth + "x" + pixelHeight + "@" + density;
    if (state.signature !== signature) {
      const preview = [];
      for (const tile of state.tiles.values()) {
        if (tile.task) discard(tile);
        else preview.push(tile);
      }
      // Keep the last rendered pixels underneath while zooming redraws the page.
      if (preview.length) {
        for (const tile of state.preview) discard(tile);
        state.preview = preview;
      }
      state.tiles.clear();
      state.signature = signature;
      state.scale = pixelWidth / state.visible.width;
      state.viewport = state.page.getViewport({scale: state.scale});
    }
    // Tile oversized pages at physical screen resolution rather than stretching
    // a reduced canvas. Off-screen tiles do not own pixel buffers.
    const whole = width * height <= 4 * 1024 * 1024 && Math.max(width, height) <= 4096;
    const stepX = whole ? width : tileSize, stepY = whole ? height : tileSize;
    const keep = new Set();
    const firstX = Math.max(0, Math.floor((box.left - margin - rect.left) * density / stepX) * stepX);
    const firstY = Math.max(0, Math.floor((box.top - margin - rect.top) * density / stepY) * stepY);
    const lastX = Math.min(width, (box.right + margin - rect.left) * density);
    const lastY = Math.min(height, (box.bottom + margin - rect.top) * density);
    for (let y = firstY; y < lastY; y += stepY) {
      for (let x = firstX; x < lastX; x += stepX) {
        const key = x + "/" + y;
        keep.add(key);
        if (state.tiles.has(key)) continue;
        const w = Math.min(stepX, width - x), h = Math.min(stepY, height - y);
        const left = rect.left + x / density, top = rect.top + y / density;
        const distance = Math.max(0, left - box.right, box.left - left - w / density) +
          Math.max(0, top - box.bottom, box.top - top - h / density);
        candidates.push({cell, state, key, x, y, w, h, pixelWidth, pixelHeight, distance});
      }
    }
    for (const [key, tile] of state.tiles) {
      if (!keep.has(key)) { discard(tile); state.tiles.delete(key); }
    }
    if (state.preview.length && Array.from(keep).every(key => state.tiles.get(key)?.task === null)) {
      for (const tile of state.preview) discard(tile);
      state.preview = [];
    }
  }

  async draw({cell, state, key, x, y, w, h, pixelWidth, pixelHeight}) {
    this.busy++;
    const canvas = node("canvas", "pdf-tile");
    canvas.width = w;
    canvas.height = h;
    canvas.style.left = (100 * x / pixelWidth) + "%";
    canvas.style.top = (100 * y / pixelHeight) + "%";
    canvas.style.width = (100 * w / pixelWidth) + "%";
    canvas.style.height = (100 * h / pixelHeight) + "%";
    canvas.setAttribute("aria-hidden", "true");
    const tile = {canvas};
    state.tiles.set(key, tile);
    try {
      tile.task = state.page.render({
        canvas, viewport: state.viewport,
        transform: [1, 0, 0, 1, -x - state.visible.x * state.scale, -y - state.visible.y * state.scale],
        annotationMode: 1, background: "#fff",
      });
      await tile.task.promise;
      if (this.nearby.get(cell) === state && state.tiles.get(key) === tile) {
        cell.paper.append(canvas);
        tile.task = null;
        state.drawn = true;
      }
    } catch {
      if (this.nearby.get(cell) === state && state.tiles.get(key) === tile) this.pageError(cell, state);
    } finally {
      this.busy--;
      this.schedule();
    }
  }

  pageError(cell, state) {
    if (this.nearby.get(cell) !== state || state.failed) return;
    state.failed = true;
    clearDrawingBuffers(state);
    state.textLayer?.renderer.cancel();
    const retry = retryMessage("第 " + cell.number + " 页未能显示。", () => {
      this.release(cell, state);
      this.schedule();
    });
    if (this.allowExternalOpen) retry.append(externalLink(cell.source, "单独打开 PDF"));
    cell.paper.replaceChildren(retry);
  }

  release(cell, state) {
    this.nearby.delete(cell);
    clearTimeout(state.previewTimer);
    clearDrawingBuffers(state);
    state.textLayer?.renderer.cancel();
    cell.paper.replaceChildren();
    state.page?.cleanup();
  }

  destroy() {
    this.closed = true;
    this.clearSelectionAction();
    this.stopPan();
    this.controller.abort();
    clearTimeout(this.openingPreview);
    cancelAnimationFrame(this.frame);
    this.resize.disconnect();
    this.density.removeEventListener("change", this.onDensity);
    for (const [cell, state] of this.nearby) this.release(cell, state);
    this.viewer.replaceChildren();
  }
}
