const assets = "/webui/pdfjs/";
const previewLimit = 24;
const frameLimit = 64;
export const fullPage = [0, 0, 1, 1];

let engine;
export function pdfEngine() {
  engine ??= import("/webui/pdfjs/pdf.mjs").then(pdfjs => {
    pdfjs.GlobalWorkerOptions.workerSrc = assets + "pdf.worker.mjs";
    return pdfjs;
  }).catch(error => {
    engine = null;
    throw error;
  });
  return engine;
}

function recent(cache, key) {
  const entry = cache.get(key);
  if (entry) {
    cache.delete(key);
    cache.set(key, entry);
  }
  return entry;
}

function remember(cache, key, entry, limit) {
  cache.set(key, entry);
  if (cache.size > limit) cache.delete(cache.keys().next().value);
}

function previewUrl(source, page) {
  const url = new URL(source.url, location.origin);
  url.pathname += "/pages/" + page;
  url.searchParams.set("preview", "1");
  return url.href;
}

// One document and its current translation, scoped to this reading tab.
// The HTTP endpoints still authenticate each request and return no-store.
export class PdfResources {
  constructor() {
    this.clear();
  }

  use(doc) {
    const identity = doc.id + "/" + (doc.mono_revision || "");
    if (identity === this.identity) return;
    this.clear();
    this.identity = identity;
  }

  clear() {
    this.controller?.abort();
    for (const entry of this.documents?.values() || []) entry.task?.destroy().catch(() => {});
    this.identity = null;
    this.controller = new AbortController();
    this.documents = new Map();
    this.frames = new Map();
    this.previews = new Map();
    this.pendingPreviews = new Map();
  }

  pdf(url) {
    const existing = this.documents.get(url);
    if (existing) return existing.promise;
    const {signal} = this.controller;
    const entry = {};
    entry.promise = pdfEngine().then(pdfjs => {
      signal.throwIfAborted();
      if (this.documents.get(url) !== entry) throw new Error("PDF loading cancelled");
      entry.task = pdfjs.getDocument({
        url, cMapUrl: assets + "cmaps/", cMapPacked: true,
        standardFontDataUrl: assets + "standard_fonts/", wasmUrl: assets + "wasm/",
        iccUrl: assets + "iccs/", isEvalSupported: false,
        rangeChunkSize: 256 * 1024,
      });
      return entry.task.promise;
    }).catch(error => {
      if (this.documents.get(url) === entry) this.documents.delete(url);
      entry.task?.destroy().catch(() => {});
      throw error;
    });
    this.documents.set(url, entry);
    return entry.promise;
  }

  forgetPdf(url) {
    const entry = this.documents.get(url);
    this.documents.delete(url);
    entry?.task?.destroy().catch(() => {});
  }

  frame(url) {
    const existing = recent(this.frames, url);
    if (existing) return existing;
    const pending = fetch(url, {signal: this.controller.signal}).then(async response => {
      if (!response.ok) throw new Error("Paper layout unavailable");
      const {frame: bounds} = await response.json();
      return Array.isArray(bounds) && bounds.length === 4 &&
        bounds.every(n => Number.isFinite(n) && n >= 0 && n <= 1) &&
        bounds[0] < bounds[2] && bounds[1] < bounds[3] ? bounds : fullPage;
    }).catch(() => {
      if (this.frames.get(url) === pending) this.frames.delete(url);
      return fullPage;
    });
    remember(this.frames, url, pending, frameLimit);
    return pending;
  }

  cachedPreview(source, page) {
    return recent(this.previews, previewUrl(source, page));
  }

  preview(source, page) {
    const url = previewUrl(source, page);
    const blob = recent(this.previews, url);
    if (blob) return Promise.resolve(blob);
    const pending = this.pendingPreviews;
    if (pending.has(url)) return pending.get(url);
    if (pending.size >= 2) return null;
    const {signal} = this.controller;
    const request = fetch(url, {signal}).then(async response => {
      if (!response.ok) return null;
      const image = await response.blob();
      if (!signal.aborted) remember(this.previews, url, image, previewLimit);
      return image;
    }).catch(() => null).finally(() => pending.delete(url));
    pending.set(url, request);
    return request;
  }
}
