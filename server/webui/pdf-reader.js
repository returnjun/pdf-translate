// PDF pages share one scroll surface. Only nearby pages own drawing buffers.
const assets = "/webui/pdfjs/";
const tileSize = 2048;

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

const fullPage = [0, 0, 1, 1];

function frame(viewport, bounds = fullPage) {
  const [left, top, right, bottom] = bounds;
  return {
    x: left * viewport.width, y: top * viewport.height,
    width: (right - left) * viewport.width, height: (bottom - top) * viewport.height,
  };
}

export class PdfReader {
  constructor(viewer, sources, zoom, position, onPage) {
    this.viewer = viewer;
    this.sources = sources;
    this.layoutUrl = sources[0].layoutUrl;
    this.layouts = new Map();
    this.controller = new AbortController();
    this.zoom = zoom;
    this.bookmark = position;
    this.onPage = onPage;
    this.tasks = [];
    this.rows = [];
    this.nearby = new Map();
    this.busy = 0;
    this.viewer.classList.toggle("split", sources.length > 1);
    this.onScroll = () => this.schedule();
    this.viewer.addEventListener("scroll", this.onScroll, { passive: true });
    this.resize = new ResizeObserver(() => {
      if (this.rows.length) this.goTo(this.bookmark.page, this.bookmark.fraction);
    });
    this.resize.observe(viewer);
    this.watchDensity();
  }

  watchDensity() {
    this.density = matchMedia("(resolution: " + (window.devicePixelRatio || 1) + "dppx)");
    this.onDensity = () => { this.watchDensity(); this.schedule(); };
    this.density.addEventListener("change", this.onDensity, {once: true});
  }

  columns(number) {
    if (!this.layouts.has(number)) {
      const request = fetch(this.layoutUrl + number, {signal: this.controller.signal}).then(async response => {
        if (!response.ok) return [];
        const {columns} = await response.json();
        const valid = box => Array.isArray(box) && box.length === 4 &&
          box.every(n => Number.isFinite(n) && n >= 0 && n <= 1) && box[0] < box[2] && box[1] < box[3];
        return Array.isArray(columns) && columns.length === 2 && columns.every(valid) ? columns : [];
      }).catch(() => []);
      this.layouts.set(number, request);
    }
    return this.layouts.get(number);
  }

  setPaperFrame(cell, viewport, columns) {
    const cropped = Boolean(columns?.length);
    if (cell.side !== undefined) {
      cell.row.classList.toggle("focused-pair", cropped);
      cell.figure.hidden = !cropped && cell.side === 1;
      cell.caption.hidden = !cropped;
    }
    const visible = frame(viewport, cropped ? columns[cell.side] : fullPage);
    cell.paper.style.aspectRatio = visible.width + "/" + visible.height;
    cell.paper.dataset.visibleWidth = visible.width.toFixed(2);
    return visible;
  }

  async open() {
    this.viewer.replaceChildren(node("div", "page-state", "正在打开 PDF…"));
    try {
      const pdfjs = await import("/webui/pdfjs/pdf.mjs");
      if (this.closed) return;
      pdfjs.GlobalWorkerOptions.workerSrc = assets + "pdf.worker.mjs";
      this.tasks = this.sources.map(source => pdfjs.getDocument({
        url: source.url, cMapUrl: assets + "cmaps/", cMapPacked: true,
        standardFontDataUrl: assets + "standard_fonts/", wasmUrl: assets + "wasm/",
        iccUrl: assets + "iccs/", isEvalSupported: false,
      }));
      const documents = await Promise.all(this.tasks.map(task => task.promise));
      const firstPages = await Promise.all(documents.map(pdf => pdf.getPage(1)));
      const firstColumns = this.layoutUrl ? await this.columns(1) : null;
      if (this.closed) return;
      this.sources.forEach((source, index) => {
        source.pdf = documents[index];
        source.firstSize = firstPages[index].getViewport({scale: 1});
      });
      this.pageCount = Math.max(...documents.map(pdf => pdf.numPages));
      this.stack = node("div", "pdf-stack");
      this.stack.style.width = this.zoom * 100 + "%";
      const slots = this.layoutUrl ? [0, 1].map(side => ({source: this.sources[0], side})) :
        this.sources.map(source => ({source}));
      for (let number = 1; number <= this.pageCount; number++) {
        const row = node("section", "pdf-spread");
        row.dataset.page = number;
        row.setAttribute("aria-label", "第 " + number + " 页");
        const cells = slots.filter(({source}) => number <= source.pdf.numPages).map(({source, side}) => {
          const figure = node("figure", "pdf-figure");
          let caption;
          const label = side === undefined ? source.label : ["原文", "译文"][side];
          if (slots.length > 1) {
            caption = node("figcaption", "pdf-caption");
            caption.append(node("span", "", label + " · 第 " + number + " 页"));
            if (side === undefined) caption.append(externalLink(source, "单独打开"));
            figure.append(caption);
          }
          const paper = node("div", "pdf-paper");
          paper.dataset.kind = source.kind;
          if (side !== undefined) paper.dataset.side = ["left", "right"][side];
          paper.dataset.page = number;
          paper.dataset.label = "第 " + number + " 页";
          paper.setAttribute("role", "group");
          paper.setAttribute("aria-label", label + "，第 " + number + " 页");
          figure.append(paper);
          row.append(figure);
          const cell = {paper, source, number, row, figure, caption, side};
          this.setPaperFrame(cell, source.firstSize, firstColumns);
          return cell;
        });
        this.rows.push({row, cells});
        this.stack.append(row);
      }
      this.viewer.replaceChildren(this.stack);
      this.goTo(this.bookmark.page, this.bookmark.fraction);
    } catch {
      if (this.closed) return;
      this.closeDocuments();
      const state = retryMessage("PDF 读取失败，可以重试或在新窗口打开。", () => this.open());
      for (const source of this.sources) state.append(externalLink(source, "打开" + source.label));
      this.viewer.replaceChildren(state);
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
    return {page: index + 1, fraction: Math.max(0, Math.min(1, (top - rect.top) / rect.height))};
  }

  goTo(page, fraction = 0) {
    this.bookmark = {page, fraction};
    if (!this.rows.length) return;
    page = Math.min(this.rows.length, Math.max(1, page));
    const rect = this.rows[page - 1].row.getBoundingClientRect();
    const top = this.viewer.getBoundingClientRect().top;
    const inset = fraction ? 0 : parseFloat(getComputedStyle(this.viewer).paddingTop);
    this.viewer.scrollTop += rect.top - top + fraction * rect.height - inset;
    this.onPage(page);
    this.schedule();
  }

  setZoom(value) {
    const position = this.position();
    this.zoom = value;
    if (this.stack) {
      this.stack.style.width = value * 100 + "%";
      this.goTo(position.page, position.fraction);
    }
  }

  schedule() {
    if (this.frame || this.closed || !this.rows.length) return;
    this.frame = requestAnimationFrame(() => { this.frame = 0; this.refresh(); });
  }

  refresh() {
    this.bookmark = this.position();
    this.onPage(this.bookmark.page);
    const box = this.viewer.getBoundingClientRect();
    const margin = Math.min(550, this.viewer.clientHeight / 2);
    const first = this.rowAt(box.top - margin), last = this.rowAt(box.bottom + margin);
    const candidates = [];
    for (const [cell, state] of this.nearby) {
      if (cell.number < first + 1 || cell.number > last + 1) this.release(cell, state);
    }
    for (let index = first; index <= last; index++) {
      for (const cell of this.rows[index].cells) {
        const state = this.nearby.get(cell);
        if (!state) this.loadPage(cell);
        else if (state.page && !state.failed) this.planTiles(cell, state, box, margin, candidates);
      }
    }
    // Draw visible content before the next page, even after a large scrollbar jump.
    candidates.sort((a, b) => a.distance - b.distance);
    for (const item of candidates) {
      if (this.busy >= 2) break;
      this.draw(item);
    }
  }

  async loadPage(cell) {
    const state = {tiles: new Map()};
    this.nearby.set(cell, state);
    try {
      const [page, columns] = await Promise.all([
        cell.source.pdf.getPage(cell.number), this.layoutUrl ? this.columns(cell.number) : null,
      ]);
      if (this.nearby.get(cell) !== state) return;
      state.page = page;
      state.size = page.getViewport({scale: 1});
      const anchor = this.position();
      const before = cell.row.getBoundingClientRect().height;
      state.visible = this.setPaperFrame(cell, state.size, columns);
      if (Math.abs(before - cell.row.getBoundingClientRect().height) > 1) this.goTo(anchor.page, anchor.fraction);
      this.schedule();
    } catch {
      this.pageError(cell, state);
    }
  }

  planTiles(cell, state, box, margin, candidates) {
    const rect = cell.paper.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const dpr = window.devicePixelRatio || 1;
    const width = Math.ceil(rect.width * dpr), height = Math.ceil(rect.height * dpr);
    const signature = width + "x" + height;
    if (state.signature !== signature) {
      for (const tile of state.tiles.values()) discard(tile);
      state.tiles.clear();
      state.signature = signature;
      state.scale = width / state.visible.width;
      state.viewport = state.page.getViewport({scale: state.scale});
    }
    // Tile oversized pages at physical screen resolution rather than stretching
    // a reduced canvas. Off-screen tiles do not own pixel buffers.
    const whole = width * height <= 4 * 1024 * 1024 && Math.max(width, height) <= 4096;
    const stepX = whole ? width : tileSize, stepY = whole ? height : tileSize;
    const keep = new Set();
    const firstX = Math.max(0, Math.floor((box.left - margin - rect.left) * dpr / stepX) * stepX);
    const firstY = Math.max(0, Math.floor((box.top - margin - rect.top) * dpr / stepY) * stepY);
    const lastX = Math.min(width, (box.right + margin - rect.left) * dpr);
    const lastY = Math.min(height, (box.bottom + margin - rect.top) * dpr);
    for (let y = firstY; y < lastY; y += stepY) {
      for (let x = firstX; x < lastX; x += stepX) {
        const key = x + "/" + y;
        keep.add(key);
        if (state.tiles.has(key)) continue;
        const w = Math.min(stepX, width - x), h = Math.min(stepY, height - y);
        const left = rect.left + x / dpr, top = rect.top + y / dpr;
        const distance = Math.max(0, left - box.right, box.left - left - w / dpr) +
          Math.max(0, top - box.bottom, box.top - top - h / dpr);
        candidates.push({cell, state, key, x, y, w, h, width, height, distance});
      }
    }
    for (const [key, tile] of state.tiles) {
      if (!keep.has(key)) { discard(tile); state.tiles.delete(key); }
    }
  }

  async draw({cell, state, key, x, y, w, h, width, height}) {
    this.busy++;
    const canvas = node("canvas", "pdf-tile");
    canvas.width = w;
    canvas.height = h;
    canvas.style.left = (100 * x / width) + "%";
    canvas.style.top = (100 * y / height) + "%";
    canvas.style.width = (100 * w / width) + "%";
    canvas.style.height = (100 * h / height) + "%";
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
    for (const tile of state.tiles.values()) discard(tile);
    state.tiles.clear();
    const retry = retryMessage("第 " + cell.number + " 页未能显示。", () => {
      this.release(cell, state);
      this.schedule();
    });
    retry.append(externalLink(cell.source, "单独打开 PDF"));
    cell.paper.replaceChildren(retry);
  }

  release(cell, state) {
    this.nearby.delete(cell);
    for (const tile of state.tiles.values()) discard(tile);
    cell.paper.replaceChildren();
    state.page?.cleanup();
  }

  closeDocuments() {
    for (const task of this.tasks) task.destroy().catch(() => {});
    this.tasks = [];
  }

  destroy() {
    this.closed = true;
    this.controller.abort();
    cancelAnimationFrame(this.frame);
    this.resize.disconnect();
    this.viewer.removeEventListener("scroll", this.onScroll);
    this.density.removeEventListener("change", this.onDensity);
    for (const [cell, state] of this.nearby) this.release(cell, state);
    this.closeDocuments();
    this.viewer.replaceChildren();
  }
}
