import {minZoom, maxZoom} from "./pdf-reader.js";

export const readingLabels = {unread: "待读", reading: "在读", read: "已读"};
const defaults = Object.freeze({
  favorite: false, status: "unread", last_read_at: null, mode: "original", layout: "focus",
  page: 1, fraction: 0, horizontal: 0, zoom: 1,
});
const guestKey = id => "pdf-translate.guest.reading." + id;
const unit = n => Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0;

export function createReadingStore({api, canManage, toast}) {
  const memory = new Map();
  const writes = new Map();
  let timer, deadline, lastPosition, pending;

  function get(doc) {
    if (canManage) return doc.reading || defaults;
    if (memory.has(doc.id)) return memory.get(doc.id);
    try {
      const saved = JSON.parse(localStorage.getItem(guestKey(doc.id)));
      if (!saved || !Number.isFinite(Date.parse(saved.last_read_at))) return defaults;
      return {
        ...defaults, status: "reading", last_read_at: saved.last_read_at,
        page: Number.isInteger(saved.page) && saved.page >= 1 && saved.page <= doc.page_count ? saved.page : 1,
        fraction: unit(saved.fraction), horizontal: unit(saved.horizontal),
        zoom: Number.isFinite(saved.zoom) && saved.zoom >= minZoom && saved.zoom <= maxZoom ? saved.zoom : 1,
        mode: ["mono", "dual"].includes(saved.mode) ? saved.mode : "original",
        layout: saved.layout === "full" ? "full" : "focus",
      };
    } catch { return defaults; }
  }

  async function update(doc, change) {
    if (!canManage) {
      if (!change.position) throw new Error("访客模式仅支持阅读。");
      const saved = {...defaults, ...change.position, status: "reading", last_read_at: new Date().toISOString()};
      try { localStorage.setItem(guestKey(doc.id), JSON.stringify(saved)); }
      catch { memory.set(doc.id, saved); }
      return saved;
    }
    // Keep writes for each paper in order, including a final scroll just before leaving.
    const save = async () => {
      const {reading} = await api("/api/documents/" + encodeURIComponent(doc.id) + "/reading",
        "PATCH", change, {keepalive: true});
      doc.reading = reading;
      return reading;
    };
    const previous = writes.get(doc.id);
    const job = previous ? previous.then(save, save) : save();
    writes.set(doc.id, job);
    try { return await job; }
    finally { if (writes.get(doc.id) === job) writes.delete(doc.id); }
  }

  function flush() {
    clearTimeout(timer);
    clearTimeout(deadline);
    deadline = null;
    if (!pending) return;
    const {doc, position} = pending;
    pending = null;
    update(doc, {position}).catch(error => {
      if (lastPosition === position) {
        lastPosition = null;
        pending = {doc, position};
      }
      toast("阅读位置保存失败。" + error.message);
    });
  }

  function track(doc, position) {
    if (lastPosition && Object.keys(position).every(key => lastPosition[key] === position[key])) return;
    lastPosition = position;
    pending = {doc, position};
    clearTimeout(timer);
    timer = setTimeout(flush, 400);
    deadline ??= setTimeout(flush, 3000);
  }

  function leave() {
    flush();
    lastPosition = null;
  }

  return {get, update, track, flush, leave, settled: () => Promise.allSettled(writes.values())};
}
