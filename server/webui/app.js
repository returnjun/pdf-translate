import { PdfReader, minZoom, maxZoom } from "./pdf-reader.js";
import { PdfResources } from "./pdf-resources.js";
import { createFileManager } from "./file-manager.js";
import { createReadingStore } from "./reading-store.js";

const byId = id => document.getElementById(id);
const ns = "http://www.w3.org/2000/svg";
const labels = { original: "待翻译", queued: "排队中", running: "翻译中", completed: "已翻译", failed: "翻译失败" };
const modeLabels = { original: "原文", mono: "译文", dual: "双语 PDF" };
const languages = { en: "英语", "zh-CN": "简体中文", "zh-TW": "繁体中文", ja: "日语", ko: "韩语", de: "德语", fr: "法语", es: "西班牙语", ru: "俄语", it: "意大利语", pt: "葡萄牙语" };
const active = doc => doc.status === "queued" || doc.status === "running";
const docPath = id => "/api/documents/" + encodeURIComponent(id);
const fileUrl = (id, kind) => docPath(id) + "/files/" + kind;
const modelProtocols = {
  openai_chat: {label: "OpenAI Chat Completions", path: "/chat/completions"},
  openai_responses: {label: "OpenAI Responses", path: "/responses"},
  anthropic_messages: {label: "Anthropic Messages", path: "/messages"},
};
let library, annotations, annotationCenter, annotationTarget, paperAnalysis, readingStore, canManage = false;
const pdfResources = new PdfResources();
const reader = { doc: null, mode: "original", layout: "", request: 0, error: "", page: 1, zoom: 1, view: null };
let annotationNavigation = 0;
async function navigateToAnnotation(annotation, focusMark = false) {
  if (!reader.doc || annotation.stale) return;
  const navigation = ++annotationNavigation;
  if (reader.mode !== "dual" && reader.mode !== annotation.kind) {
    reader.mode = annotation.kind;
    renderReader();
  } else if (reader.mode === "dual" && reader.view?.layoutUrl) {
    const view = reader.view;
    const [left, top, right, bottom] = await view.crop(annotation.page);
    if (view !== reader.view || navigation !== annotationNavigation) return;
    if (!annotation.rects.some(([l, t, r, b]) => l < right && r > left && t < bottom && b > top)) {
      byId("dual-layout").value = "full";
      renderReader();
    }
  }
  reader.view?.goToAnnotation(annotation, focusMark);
}
let toastTimer, pollTimer, pendingModelProbe, dialogVersion = 0;

function element(tag, className, content) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (content !== undefined) node.textContent = content;
  return node;
}

function icon(name) {
  const svg = document.createElementNS(ns, "svg");
  const use = document.createElementNS(ns, "use");
  use.setAttribute("href", "#i-" + name);
  svg.setAttribute("aria-hidden", "true");
  svg.append(use);
  return svg;
}

function scrollToTop() { window.scrollTo(0, 0); }

function toast(message) {
  clearTimeout(toastTimer);
  byId("toast").textContent = message;
  byId("toast").hidden = false;
  toastTimer = setTimeout(() => { byId("toast").hidden = true; }, 4800);
}

async function api(path, method = "GET", payload, {signal, keepalive = false, download = false} = {}) {
  const accept = download ? "text/markdown, application/json" : "application/json";
  const options = { method, headers: { Accept: accept }, cache: "no-store", signal, keepalive };
  if (payload instanceof FormData) options.body = payload;
  else if (payload !== undefined) {
    options.headers["Content-Type"] = "application/json";
    options.body = JSON.stringify(payload);
  }
  let response;
  try { response = await fetch(path, options); }
  catch (error) {
    if (error.name === "AbortError") throw error;
    throw new Error("连接失败，请确认服务已启动后重试。");
  }
  if (download && response.ok) {
    if (response.headers.get("Content-Type")?.split(";")[0] !== "text/markdown") {
      throw new Error("未收到 Markdown 文件，请重新登录后再试。");
    }
    return response.blob();
  }
  let result;
  try { result = await response.json(); }
  catch { throw new Error("服务未返回有效数据（HTTP " + response.status + "）。"); }
  if (response.status === 401 && result.code === "login_required") location.replace("/login" + location.hash);
  if (!response.ok || result.error) {
    const error = new Error(result.error || result.message || "请求失败（HTTP " + response.status + "）。");
    error.status = response.status;
    error.result = result;
    throw error;
  }
  return result;
}

function humanSize(bytes) {
  if (!Number.isFinite(Number(bytes)) || bytes == null) return "";
  const value = Number(bytes);
  if (value < 1024) return value + " B";
  if (value < 1024 ** 2) return (value / 1024).toFixed(1) + " KB";
  return (value / 1024 ** 2).toFixed(1) + " MB";
}


function meta(doc) {
  return [doc.page_count > 0 ? doc.page_count + " 页" : "", humanSize(doc.size_bytes)].filter(Boolean).join(" · ");
}


function routeId() {
  if (!location.hash.startsWith("#doc/")) return null;
  try { return decodeURIComponent(location.hash.slice(5).split("?")[0]) || null; } catch { return null; }
}


function totalPages() {
  if (!reader.doc) return 1;
  return reader.view?.pageCount || reader.doc.page_count || 1;
}

function updatePageControls() {
  const total = totalPages();
  byId("page-count").textContent = reader.doc ? total : "—";
  const number = byId("page-number");
  number.max = total;
  if (document.activeElement !== number) number.value = reader.page;
  number.disabled = !reader.doc;
  byId("prev-page").disabled = !reader.doc || reader.page <= 1;
  byId("next-page").disabled = !reader.doc || reader.page >= total;
}

function movePage(value) {
  if (!reader.doc) return;
  const number = Math.trunc(Number(value));
  reader.page = Math.max(1, Math.min(Number.isFinite(number) && number > 0 ? number : reader.page, totalPages()));
  byId("page-number").value = reader.page;
  reader.view?.goTo(reader.page);
}

function updateZoomControls(zoom) {
  reader.zoom = zoom;
  byId("zoom").value = Number((zoom * 100).toFixed(1));
  byId("zoom").disabled = !reader.doc;
  byId("zoom-out").disabled = !reader.doc || zoom <= minZoom;
  byId("zoom-in").disabled = !reader.doc || zoom >= maxZoom;
  byId("zoom-fit").disabled = !reader.doc;
}

function trackReading(bookmark) {
  const {doc, view, mode, zoom} = reader;
  if (!doc || !view?.pageCount || view.closed) return;
  readingStore.track(doc, {...(bookmark || view.position()), mode, zoom, layout: byId("dual-layout").value});
}

function renderReader() {
  const doc = reader.doc;
  if (!doc) return;
  annotations?.setDocument(doc);
  byId("reader-title").textContent = doc.name;
  const status = labels[doc.status] || doc.status;
  byId("reader-meta").textContent = [meta(doc), status].filter(Boolean).join(" · ");
  const working = active(doc);
  byId("read-paper").disabled = !canManage;
  byId("translate").disabled = working;
  byId("translate").querySelector("span").textContent = working ? status : doc.status === "completed" ? "重新翻译" : "翻译全文";
  const banner = byId("reader-status");
  banner.classList.toggle("failed", Boolean(reader.error) || doc.status === "failed");
  banner.hidden = !reader.error && (!canManage || (!working && doc.status !== "failed"));
  byId("job-status").textContent = reader.error ? "状态刷新失败" : status;
  byId("job-detail").textContent = reader.error || doc.error || doc.message || "";
  const progress = byId("job-progress");
  progress.hidden = !working || Boolean(reader.error);
  if (Number(doc.progress) > 0) {
    progress.value = Math.min(100, Number(doc.progress));
    progress.setAttribute("aria-label", "翻译进度 " + progress.value + "%");
    byId("job-status").textContent += " " + Math.round(progress.value) + "%";
  } else {
    progress.removeAttribute("value");
    progress.setAttribute("aria-label", "等待翻译进度");
  }
  const available = { original: true, mono: doc.has_mono, dual: doc.has_mono && doc.has_dual };
  if (!available[reader.mode]) reader.mode = "original";
  reader.page = Math.min(reader.page, totalPages());
  updatePageControls();
  document.querySelectorAll("[data-mode]").forEach(button => {
    const mode = button.dataset.mode;
    button.disabled = !available[mode];
    button.title = available[mode] ? "" : "翻译完成后可用";
    button.classList.toggle("active", mode === reader.mode);
    button.setAttribute("aria-pressed", String(mode === reader.mode));
  });
  const kind = reader.mode;
  const fileLabel = kind === "dual" ? modeLabels.dual : modeLabels[kind] + " PDF";
  const url = fileUrl(doc.id, kind);
  if (canManage) {
    byId("open-file").href = url;
    byId("download-file").href = url + "?download=1";
  }
  byId("download-file").title = "下载" + fileLabel;
  byId("open-file").title = "在新窗口打开" + fileLabel + "，可搜索和选择文档文本";
  byId("open-file").setAttribute("aria-label", byId("open-file").title);
  byId("download-file").setAttribute("aria-label", byId("download-file").title);
  byId("dual-layout-control").hidden = kind !== "dual";
  const focus = kind === "dual" && byId("dual-layout").value === "focus";
  const signature = [doc.id, reader.mode, focus, kind === "original" ? "" : doc.mono_revision].join("/");
  if (signature !== reader.layout) {
    const position = reader.view?.position() || reader.start;
    reader.view?.destroy();
    pdfResources.use(doc);
    reader.layout = signature;
    const sources = (kind === "dual" ? ["original", "mono"] : [kind]).map(type => ({
      kind: type, label: modeLabels[type], revision: type === "original" ? "original" : doc.mono_revision,
      url: fileUrl(doc.id, type) + (type === "mono" ? "?revision=" + encodeURIComponent(doc.mono_revision) : ""),
    }));
    updateZoomControls(reader.zoom);
    reader.view = new PdfReader(byId("viewer"), {
      sources, resources: pdfResources,
      layoutUrl: focus ? page => docPath(doc.id) + "/reading-layout/" + page +
        "?revision=" + encodeURIComponent(doc.mono_revision) : null,
      zoom: reader.zoom, position, onZoom: updateZoomControls, allowExternalOpen: canManage,
      onPage: (page, bookmark) => {
        reader.page = page;
        updatePageControls();
        if (bookmark) trackReading(bookmark);
      },
    });
    annotations?.setView(reader.view);
    reader.view.open();
  }
  document.title = doc.name + " · pdf-translate";
}

async function loadReader(id) {
  const request = ++reader.request;
  try {
    if (!reader.doc) await readingStore.settled();
    const {document: doc} = await api(docPath(id));
    if (routeId() !== id || reader.request !== request) return;
    const finished = reader.doc && active(reader.doc) && doc.status === "completed";
    if (!reader.doc) {
      const {page, fraction, horizontal, mode, layout, zoom} = readingStore.get(doc);
      reader.page = Math.min(page, doc.page_count);
      reader.start = {page: reader.page, fraction, horizontal};
      reader.mode = mode;
      reader.zoom = zoom;
      byId("dual-layout").value = layout;
      // A link from the annotation center takes precedence over the saved viewport.
      const note = annotationTarget?.item;
      const sourcePage = Number(new URLSearchParams(location.hash.split("?")[1]).get("page"));
      if (note && (note.kind === "original" || (note.kind === "mono" && note.revision === doc.mono_revision))) {
        reader.page = note.page;
        reader.start = {page: note.page, fraction: 0, horizontal: 0};
        if (mode !== "dual") reader.mode = note.kind;
      } else if (!note && Number.isInteger(sourcePage) && sourcePage >= 1 && sourcePage <= doc.page_count) {
        // Analysis citations are always PDF page numbers in the original.
        reader.mode = "original";
        reader.page = sourcePage;
        reader.start = {page: sourcePage, fraction: 0, horizontal: 0};
      }
    }
    reader.doc = doc;
    byId("library-back").href = library.returnHref(doc);
    reader.error = "";
    renderReader();
    if (annotationTarget?.item.document_id === id) {
      const {item, mode} = annotationTarget;
      annotationTarget = null;
      annotations.openById(item.id, mode).catch(error => toast(error.message));
    }
    if (finished) toast("翻译完成，可以查看译文和双语 PDF。");
  } catch (error) {
    if (routeId() !== id || reader.request !== request) return;
    if (error.status === 404) { toast("文档已不存在。"); location.hash = "library"; }
    else if (reader.doc) { reader.error = error.message; renderReader(); }
    else {
      byId("reader-title").textContent = "文档载入失败";
      byId("reader-meta").textContent = error.message;
      byId("translate").disabled = true;
      const retry = element("button", "button", "重新载入文档");
      retry.onclick = () => loadReader(id);
      const state = element("div", "list-state");
      state.append(retry);
      byId("viewer").replaceChildren(state);
    }
  }
}

function switchRoute() {
  const id = routeId();
  paperAnalysis?.close();
  trackReading();
  readingStore.leave();
  const inCenter = canManage && location.hash === "#collection/annotations";
  if (!inCenter) annotationCenter?.leave();
  if (annotationTarget?.item.document_id !== id) annotationTarget = null;
  // Exported links carry only identifiers. Resolve the current anchor after login.
  if (id && canManage) {
    const noteId = new URLSearchParams(location.hash.split("?")[1]).get("annotation");
    if (noteId) annotationTarget = {item: {document_id: id, id: noteId}, mode: "locate"};
  }
  byId("annotation-center").hidden = !inCenter;
  byId("drop-area").hidden = inCenter;
  document.querySelector(".library-buttons").hidden = inCenter || !canManage;
  document.querySelector(".library-header h1").textContent = inCenter ? "我的标注" : "PDF 文库";
  reader.request++;
  byId("library").hidden = Boolean(id);
  byId("reader").hidden = !id;
  byId("shell").classList.toggle("reading", Boolean(id));
  if (byId("modal").open) byId("modal").close();
  reader.doc = null;
  annotations?.setDocument(null);
  annotations?.setView(null);
  reader.mode = "original";
  reader.page = 1;
  reader.view?.destroy();
  reader.view = null;
  updatePageControls();
  updateZoomControls(reader.zoom);
  byId("dual-layout-control").hidden = true;
  reader.layout = "";
  reader.error = "";
  byId("viewer").replaceChildren();
  scrollToTop();
  if (id) {
    byId("reader-title").textContent = "正在打开文档…";
    byId("reader-meta").textContent = "";
    byId("reader-status").hidden = true;
    byId("read-paper").disabled = true;
    byId("translate").disabled = true;
    document.querySelectorAll("[data-mode]").forEach(button => { button.disabled = true; });
    byId("open-file").removeAttribute("href");
    byId("download-file").removeAttribute("href");
    loadReader(id);
  } else {
    document.title = inCenter ? "我的标注 · pdf-translate" : "pdf-translate · PDF 文库";
    library.enter();
    if (inCenter) annotationCenter.enter();
  }
}

function dialog(title) {
  dialogVersion++;
  const modal = byId("modal");
  byId("dialog-title").textContent = title;
  modal.setAttribute("aria-labelledby", "dialog-title");
  const body = byId("dialog-body");
  body.replaceChildren();
  if (!modal.open) modal.showModal();
  return body;
}

function control(label, input) {
  const field = element("label", "field");
  field.append(element("span", "", label), input);
  return field;
}

function input(type, value, placeholder) {
  const node = element("input");
  node.type = type;
  node.value = value || "";
  node.placeholder = placeholder || "";
  return node;
}

function formDialog(title, submitLabel, render, onSubmit, danger) {
  const body = dialog(title);
  const version = dialogVersion;
  const form = element("form");
  render(form);
  const error = element("p", "dialog-error");
  error.setAttribute("role", "alert");
  const actions = element("div", "dialog-actions");
  const cancel = element("button", "button", "取消");
  cancel.type = "button";
  cancel.onclick = () => byId("modal").close();
  const submit = element("button", "button " + (danger ? "danger" : "primary"), submitLabel);
  submit.type = "submit";
  actions.append(cancel, submit);
  form.append(error, actions);
  body.append(form);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    error.textContent = "";
    try {
      const closeOnSuccess = await onSubmit();
      if (closeOnSuccess !== false && dialogVersion === version && byId("modal").open) byId("modal").close();
    } catch (failure) { error.textContent = failure.message; }
    finally { submit.disabled = false; }
  });
  (form.querySelector("input, select") || cancel).focus();
}


async function showSettings() {
  const body = dialog("接口设置");
  const version = dialogVersion;
  body.append(element("p", "muted", "正在读取接口设置…"));
  try {
    let {settings} = await api("/api/settings");
    if (dialogVersion !== version || !byId("modal").open) return;
    const protocol = element("select");
    for (const [value, {label}] of Object.entries(modelProtocols)) protocol.add(new Option(label, value));
    protocol.value = settings.protocol || "openai_chat";
    const url = input("url", settings.base_url, "https://api.example.com/v1");
    const urlHint = element("p", "muted protocol-hint");
    urlHint.id = "protocol-endpoint-hint";
    url.setAttribute("aria-describedby", urlHint.id);
    const model = input("text", settings.model, "输入服务商的模型名称");
    const key = input("password", "", settings.has_api_key ? "已保存，留空保留现有密钥" : "输入 API Key");
    url.required = model.required = true;
    key.autocomplete = "new-password";
    key.spellcheck = url.spellcheck = model.spellcheck = false;
    const test = element("button", "button small", "测试已保存配置");
    test.type = "button";
    const report = element("div", "verification-result");
    report.setAttribute("role", "status");
    report.setAttribute("aria-live", "polite");
    const hint = element("p", "muted");
    hint.id = "verify-hint";
    test.setAttribute("aria-describedby", hint.id);
    const fields = [protocol, url, model, key];
    let testing = false, saving = false;
    function updateTestState() {
      const edited = protocol.value !== (settings.protocol || "openai_chat") || url.value.trim() !== settings.base_url ||
        model.value.trim() !== settings.model || Boolean(key.value.trim());
      const ready = settings.has_api_key && settings.base_url && settings.model;
      test.disabled = testing || saving || edited || !ready;
      fields.forEach(field => { field.disabled = testing || saving; });
      urlHint.textContent = "填写基础地址（如 …/v1），或完整端点 …/v1" + modelProtocols[protocol.value].path + "。";
      hint.textContent = edited ? "请先保存修改，再测试这组配置。" : !ready ? "请填写并保存模型、地址和密钥。" :
        "向模型发送一条短消息，测量后端收到完整回复的耗时。";
    }
    function showResult(result) {
      const reachable = result.accessible === true;
      report.className = "verification-result " + (reachable ? "success" : "failed");
      const state = element("div", "probe-state");
      state.append(element("strong", "", reachable ? "可访问" : "不可访问"));
      if (Number.isFinite(result.elapsed_ms)) state.append(element("span", "probe-time", "响应耗时 " + result.elapsed_ms + " ms"));
      const details = [modelProtocols[result.protocol]?.label, result.model];
      if (Number.isInteger(result.upstream_status)) details.push("HTTP " + result.upstream_status);
      report.replaceChildren(state, element("div", "probe-details", details.filter(Boolean).join(" · ")));
      if (!reachable) report.append(element("div", "probe-reason", result.message || result.error));
    }
    async function displayProbe(request) {
      testing = true;
      updateTestState();
      const submit = test.form.querySelector("button[type=submit]");
      submit.disabled = true;
      report.className = "verification-result";
      report.textContent = "正在等待模型回复…";
      try {
        const result = await request;
        if (typeof result.accessible !== "boolean") throw new Error("服务未返回模型测试结果。");
        showResult(result);
      } catch (error) {
        if (typeof error.result?.accessible === "boolean") showResult(error.result);
        else {
          report.textContent = "未取得测试结果。" + error.message;
          report.classList.add("failed");
        }
      } finally {
        if (pendingModelProbe === request) pendingModelProbe = null;
        testing = false;
        submit.disabled = false;
        updateTestState();
      }
    }
    test.onclick = () => {
      updateTestState();
      if (test.disabled) return;
      pendingModelProbe ||= api("/api/settings/verify", "POST");
      displayProbe(pendingModelProbe);
    };
    formDialog("接口设置", "保存设置", form => {
      form.append(control("接口协议", protocol), control("API 地址", url), urlHint, control("模型名称", model), control("API Key", key));
      const verification = element("div", "verification");
      verification.append(test, hint, report);
      form.append(verification);
      form.addEventListener("input", () => { report.textContent = ""; updateTestState(); });
      updateTestState();
    }, async () => {
      const payload = {protocol: protocol.value, base_url: url.value.trim(), model: model.value.trim()};
      if (key.value.trim()) payload.api_key = key.value.trim();
      saving = true;
      updateTestState();
      try {
        const {settings: saved} = await api("/api/settings", "PUT", payload);
        settings = saved;
        protocol.value = saved.protocol || "openai_chat";
        url.value = saved.base_url;
        model.value = saved.model;
        key.value = "";
        key.placeholder = saved.has_api_key ? "已保存，留空保留现有密钥" : "输入 API Key";
        report.className = "verification-result success";
        report.textContent = "接口设置已保存。";
      } finally {
        saving = false;
        updateTestState();
      }
      if (byId("modal").open && test.isConnected && !test.disabled) test.focus();
      return false;
    });
    if (pendingModelProbe) displayProbe(pendingModelProbe);
  } catch (error) {
    if (dialogVersion === version && byId("modal").open) {
      const retry = element("button", "button small", "重新载入");
      retry.onclick = showSettings;
      body.replaceChildren(element("p", "dialog-error", error.message), retry);
    }
  }
}

function languageSelect(selected) {
  const select = element("select");
  for (const [code, name] of Object.entries(languages)) select.add(new Option(name, code));
  if (selected && !(selected in languages)) select.add(new Option(selected, selected));
  select.value = selected;
  return select;
}

function translationDialog({title, description, sourceLang = "en", targetLang = "zh-CN"}, submit) {
  const source = languageSelect(sourceLang);
  const target = languageSelect(targetLang);
  formDialog(title, "开始翻译", form => {
    form.append(element("p", "muted", description), control("原文语言", source), control("目标语言", target));
  }, () => {
    if (source.value.toLowerCase() === target.value.toLowerCase()) throw new Error("请选择不同的原文语言和目标语言。");
    return submit({source_lang: source.value, target_lang: target.value});
  });
}

function translateDoc(doc, onlyUntranslated = false) {
  if (!doc || active(doc)) return;
  translationDialog({title: "翻译全文", description: doc.name, sourceLang: doc.source_lang || "en",
    targetLang: doc.target_lang || "zh-CN"}, async options => {
    if (onlyUntranslated) options.only_untranslated = true;
    const {document: updated} = await api(docPath(doc.id) + "/translate", "POST", options);
    if (routeId() === doc.id) {
      reader.request++;
      reader.doc = updated;
      reader.error = "";
      renderReader();
    } else if (!routeId()) {
      await library.load();
    }
    toast("已提交翻译任务。");
  });
}

function translateFolder(folder, count) {
  translationDialog({
    title: "全部翻译", description: "将「" + folder.name + "」当前层的 " + count + " 份待翻译 PDF 加入队列。",
  }, async options => {
    const {queued_count} = await api("/api/folders/" + encodeURIComponent(folder.id) + "/translate", "POST", options);
    if (!routeId()) await library.load();
    toast(queued_count ? "已将 " + queued_count + " 份 PDF 加入队列，可在「翻译中」查看进度。" : "当前文件夹没有待翻译的 PDF。");
  });
}

function poll() {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(async () => {
    if (!document.hidden) {
      const id = routeId();
      if (id && reader.doc) await loadReader(id);
      else if (!id) await library.load();
    }
    poll();
  }, 3000);
}

byId("close-modal").onclick = () => byId("modal").close();
byId("modal").addEventListener("close", () => { dialogVersion++; });
byId("prev-page").onclick = () => movePage(reader.page - 1);
byId("next-page").onclick = () => movePage(reader.page + 1);
byId("page-number").onchange = event => movePage(event.target.value);
byId("page-number").onkeydown = event => {
  if (event.key === "Enter") { movePage(event.target.value); event.target.blur(); }
};
byId("zoom-out").onclick = () => reader.view?.stepZoom(-1);
byId("zoom-in").onclick = () => reader.view?.stepZoom(1);
byId("zoom-fit").onclick = () => reader.view?.setZoom(1);
byId("zoom").onchange = event => reader.view?.setZoom(event.target.valueAsNumber / 100);
byId("zoom").onkeydown = event => { if (event.key === "Enter") event.target.blur(); };
byId("dual-layout").onchange = renderReader;
document.querySelectorAll("[data-mode]").forEach(button => {
  button.onclick = () => { reader.mode = button.dataset.mode; renderReader(); };
});
byId("logout").onclick = async event => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    readingStore.flush();
    await readingStore.settled();
    await api("/api/logout", "POST", {});
    try { localStorage.setItem("pdf-translate.logout", String(Date.now())); } catch { /* Storage is optional. */ }
    location.replace("/login");
  } catch (error) {
    button.disabled = false;
    toast(error.message);
  }
};
window.addEventListener("storage", event => {
  if (event.key === "pdf-translate.logout" && event.newValue) location.replace("/login" + location.hash);
  if (event.key === "pdf-translate.login" && event.newValue) location.reload();
});
window.addEventListener("pageshow", event => { if (event.persisted) location.reload(); });
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    trackReading();
    readingStore?.flush();
  }
});
window.addEventListener("pagehide", () => {
  trackReading();
  readingStore?.leave();
  reader.view?.destroy();
  pdfResources.clear();
});
async function startLibrary() {
  const {role} = await api("/api/session");
  if (role !== "owner" && role !== "guest") throw new Error("未能确认访问身份，请重新载入。");
  canManage = role === "owner";
  readingStore = createReadingStore({api, canManage, toast});
  library = createFileManager({api, element, icon, control, input, dialog, formDialog, toast, active, labels, meta, modeLabels, readingStore, canManage,
    translateUntranslated: doc => translateDoc(doc, true), translateFolder});
  if (canManage) {
    const [{createAnnotations}, {createAnnotationCenter}, {createTagEditor}, {createPaperAnalysis}] = await Promise.all([
      import("./annotations.js"), import("./annotation-center.js"), import("./annotation-tags.js"),
      import("./paper-analysis.js"),
    ]);
    paperAnalysis = createPaperAnalysis({api, element, icon});
    byId("compare-papers").onclick = paperAnalysis.compare;
    byId("read-paper").onclick = () => paperAnalysis.read(reader.doc);
    const editTags = createTagEditor({api, element, toast, dialog});
    annotations = createAnnotations({
      api, element, toast, editTags, viewer: byId("viewer"), listButton: byId("annotation-list"), navigateTo: navigateToAnnotation,
    });
    annotationCenter = createAnnotationCenter({
      api, element, icon, toast, editTags,
      openAnnotation(item, mode) {
        annotationTarget = {item, mode};
        location.hash = "doc/" + encodeURIComponent(item.document_id);
      },
    });
    byId("settings").onclick = byId("reader-settings").onclick = showSettings;
    byId("translate").onclick = () => translateDoc(reader.doc);
  } else {
    const logout = byId("logout");
    logout.title = logout.querySelector("span").textContent = "退出访客模式";
    logout.setAttribute("aria-label", logout.title);
  }
  document.querySelectorAll("[data-owner-only]").forEach(node => { node.hidden = !canManage; });
  document.querySelectorAll("[data-guest-only]").forEach(node => { node.hidden = canManage; });
  library.bind();
  window.addEventListener("hashchange", switchRoute);
  switchRoute();
  byId("session-state").hidden = true;
  byId("shell").hidden = false;
  poll();
}
startLibrary().catch(error => {
  const retry = element("button", "button", "重新载入");
  retry.onclick = () => location.reload();
  byId("session-state").replaceChildren(element("p", "", error.message), retry);
});
