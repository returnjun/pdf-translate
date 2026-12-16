import { readingLabels } from "./reading-store.js";

const byId = id => document.getElementById(id);
const root = "#library";
const folderHash = id => id ? "#folder/" + encodeURIComponent(id) : root;
const filters = {all: "我的文库", recent: "最近阅读", favorites: "我的收藏", annotations: "我的标注",
  ...readingLabels, active: "翻译中", completed: "已翻译"};
const readTime = new Intl.DateTimeFormat("zh-CN", {month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit"});
const compareNames = new Intl.Collator("zh-CN", {numeric: true, sensitivity: "base"}).compare;
const itemPath = item => "/api/" + (item.kind === "folder" ? "folders/" : "documents/") + item.id;
const itemParent = item => item.kind === "folder" ? item.parent_id : item.folder_id;
const itemHref = item => item.kind === "folder" ? folderHash(item.id) : "#doc/" + item.id;
const needsTranslation = doc => !doc.has_mono && (doc.status === "original" || doc.status === "failed");

export function createFileManager({api, element, icon, control, input, dialog, formDialog, toast, active, labels, meta, readingStore, modeLabels,
  canManage, translateUntranslated, translateFolder}) {
  const rootName = canManage ? "我的文库" : "论文文库";
  let folders = new Map(), documents = [], counts = new Map();
  let folderId = null, filter = "all", currentHash = "", selected = "", dragged = null;
  let request = 0, snapshot = "", loaded = false, error = "", uploading = false;

  function ancestors(id) {
    const path = [], seen = new Set();
    while (folders.has(id) && !seen.has(id)) {
      seen.add(id);
      const folder = folders.get(id);
      path.push(folder);
      id = folder.parent_id;
    }
    return path.reverse();
  }

  function folderName(id) { return folders.get(id)?.name || rootName; }

  function pendingInFolder() {
    return documents.filter(doc => doc.folder_id === folderId && needsTranslation(doc)).length;
  }

  function pathName(id) {
    return [rootName, ...ancestors(id).map(folder => folder.name)].join(" / ");
  }

  // Carry the originating view in the reader's history entry across reloads.
  // A directly opened PDF returns to its own folder.
  function returnHref(doc) {
    const from = history.state?.libraryView || currentHash || folderHash(doc.folder_id);
    if (!history.state?.libraryView && currentHash) {
      history.replaceState({...history.state, libraryView: from}, "");
    }
    return from;
  }

  function breadcrumbs() {
    const crumbs = [{id: null, name: rootName}, ...ancestors(folderId)];
    const parts = [];
    for (const crumb of crumbs) {
      if (parts.length) parts.push(element("span", "crumb-separator", "›"));
      const link = element("a", "crumb", crumb.name);
      link.href = folderHash(crumb.id);
      if (canManage) link.dataset.dropFolder = crumb.id || "";
      if (!crumb.id) link.prepend(icon("library"));
      parts.push(link);
    }
    if (filter !== "all") parts.push(element("span", "crumb-separator", "›"), element("span", "crumb", filters[filter]));
    parts.at(-1).setAttribute("aria-current", "page");
    byId("breadcrumbs").replaceChildren(...parts);
  }

  function focusItem(card) {
    byId("file-grid").querySelector(".selected")?.classList.remove("selected");
    selected = card.dataset.id;
    card.classList.add("selected");
  }

  function showContinueReading(readings, visible) {
    const link = byId("continue-reading");
    let latest, time = 0;
    if (visible) {
      for (const doc of documents) {
        const at = Date.parse(readings.get(doc.id).last_read_at);
        if (at > time) { time = at; latest = doc; }
      }
    }
    link.hidden = !latest;
    if (!latest) {
      link.removeAttribute("href");
      link.replaceChildren();
      return;
    }
    const reading = readings.get(latest.id);
    const label = element("strong", "", "继续阅读");
    label.prepend(icon("book"));
    link.href = itemHref(latest);
    link.title = latest.name;
    link.replaceChildren(label, element("span", "resume-name", latest.name),
      element("span", "resume-position", "第 " + reading.page + " / " + latest.page_count + " 页 · " + modeLabels[reading.mode]),
      icon("arrow"));
  }

  async function updateReading(item, change, field) {
    field.disabled = true;
    try {
      await readingStore.update(item, change);
      if (field.isConnected && field.closest("#modal")) byId("modal").close();
      snapshot = "";
      await load();
    } catch (failure) {
      if (field.isConnected && field.closest("#modal[open]")) {
        field.value = readingStore.get(item).status;
        byId("reading-error").textContent = failure.message;
      } else toast(failure.message);
    } finally {
      field.disabled = false;
    }
  }

  function addReadingInfo(card, item, reading) {
    const status = canManage ? readingLabels[reading.status] : "";
    const position = reading.last_read_at ? "第 " + reading.page + " 页" : "";
    if (status || position) {
      const line = element("div", "file-reading", [status, position].filter(Boolean).join(" · "));
      if (canManage) line.dataset.status = reading.status;
      card.append(line);
    }
    if (filter === "recent") {
      const meter = element("div", "reading-position");
      const bar = element("progress");
      bar.max = item.page_count;
      bar.value = reading.page;
      bar.setAttribute("aria-label", item.name + " 的页码位置");
      meter.title = "上次读到第 " + reading.page + " 页，共 " + item.page_count + " 页";
      meter.append(bar, element("span", "", Math.round(bar.position * 100) + "%"));
      card.append(meter);
      const at = new Date(reading.last_read_at);
      const detail = element("time", "reading-detail", modeLabels[reading.mode] + " · " + readTime.format(at));
      detail.dateTime = reading.last_read_at;
      detail.title = at.toLocaleString("zh-CN");
      card.append(detail);
    }
    if (!canManage) return;
    const star = element("button", "file-favorite");
    star.type = "button";
    star.title = (reading.favorite ? "取消收藏" : "收藏") + "《" + item.name + "》";
    star.setAttribute("aria-label", star.title);
    star.setAttribute("aria-pressed", String(reading.favorite));
    star.append(icon("star"));
    star.onclick = () => updateReading(item, {favorite: !reading.favorite}, star);
    card.append(star);
  }

  function makeCard(item, showPath, reading) {
    const isFolder = item.kind === "folder";
    const card = element("div", "file-card");
    card.setAttribute("role", "listitem");
    card.dataset.kind = item.kind;
    card.dataset.id = item.id;
    if (selected === item.id) card.classList.add("selected");
    const link = element("a", "file-name", item.name);
    link.href = itemHref(item);
    link.draggable = false;
    link.title = item.name;
    const graphic = element("span", isFolder ? "folder-glyph" : "pdf-glyph");
    graphic.setAttribute("aria-hidden", "true");
    graphic.append(element("i"));
    if (!isFolder) graphic.append(element("b", "", "PDF"));
    const info = element("div", "file-info");
    if (isFolder) info.append(element("span", "", (counts.get(item.id) || 0) + " 个项目"));
    else info.append(element("span", "pill " + item.status, labels[item.status] || item.status), element("span", "", item.page_count + " 页"));
    if (!isFolder) info.title = meta(item);
    card.append(graphic, link, info);
    if (!isFolder && active(item)) {
      const row = element("div", "file-progress");
      const bar = element("progress");
      bar.max = 100;
      bar.value = item.progress;
      bar.setAttribute("aria-label", item.name + " 的翻译进度");
      const percent = element("span", "file-progress-percent", bar.value + "%");
      percent.setAttribute("aria-hidden", "true");
      row.append(bar, percent);
      card.append(row);
    }
    if (!isFolder) addReadingInfo(card, item, reading);
    if (showPath) {
      const location = element("a", "item-path", pathName(itemParent(item)));
      location.href = folderHash(itemParent(item));
      location.title = "前往 " + location.textContent;
      location.draggable = false;
      card.append(location);
    }
    card.onfocusin = () => focusItem(card);
    card.onclick = event => {
      focusItem(card);
      if (event.target.closest("button,a")) return;
      link.focus();
      if (matchMedia("(pointer: coarse)").matches) location.hash = itemHref(item);
    };
    card.ondblclick = event => { if (!event.target.closest("button,a")) location.hash = itemHref(item); };
    if (!canManage) return card;
    const action = element("button", "file-actions");
    action.type = "button";
    action.title = item.name + "的操作";
    action.setAttribute("aria-label", action.title);
    action.append(icon("more"));
    action.onclick = () => actions(item);
    card.append(action);
    card.draggable = true;
    if (isFolder) card.dataset.dropFolder = item.id;
    card.oncontextmenu = event => { event.preventDefault(); focusItem(card); actions(item); };
    card.onkeydown = event => {
      if (event.key === "F2") { event.preventDefault(); rename(item); }
      if (event.key === "Delete") { event.preventDefault(); remove(item); }
    };
    card.ondragstart = event => {
      if (event.target.closest("button")) { event.preventDefault(); return; }
      dragged = item;
      event.dataTransfer.setData("application/x-pdf-translate-item", item.id);
      event.dataTransfer.effectAllowed = "move";
      card.classList.add("drag-source");
    };
    card.ondragend = () => { dragged = null; clearDrop(); render(); };
    return card;
  }

  function matchesCollection(item, reading) {
    if (filter === "all") return true;
    if (item.kind === "folder") return false;
    if (filter === "recent") return Boolean(reading.last_read_at);
    if (filter === "favorites") return reading.favorite;
    if (filter === "active") return active(item);
    if (filter === "completed") return item.status === "completed";
    return reading.status === filter;
  }

  function render() {
    if (dragged || filter === "annotations") return;
    const query = byId("search").value.trim().toLocaleLowerCase();
    const globalStatus = filter !== "all";
    const readings = new Map(documents.map(doc => [doc.id, readingStore.get(doc)]));
    showContinueReading(readings, !globalStatus && !folderId && !query && !error);
    const items = [...folders.values(), ...documents].filter(item => {
      const parent = itemParent(item);
      if (!matchesCollection(item, readings.get(item.id))) return false;
      if (query) {
        if (!item.name.toLocaleLowerCase().includes(query)) return false;
        return !folderId || ancestors(parent).some(folder => folder.id === folderId);
      }
      return globalStatus || parent === folderId;
    });
    byId("sort").closest(".sort").hidden = filter === "recent";
    const byUpdate = byId("sort").value === "recent";
    items.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "folder" ? -1 : 1;
      if (filter === "recent") {
        return Date.parse(readings.get(b.id).last_read_at) - Date.parse(readings.get(a.id).last_read_at) || compareNames(a.name, b.name);
      }
      if (byUpdate) {
        const timeDiff = (Date.parse(b.updated_at || b.created_at) || 0) - (Date.parse(a.updated_at || a.created_at) || 0);
        if (timeDiff) return timeDiff;
      }
      return compareNames(a.name, b.name);
    });
    const grid = byId("file-grid");
    const focused = document.activeElement;
    const focusId = focused?.closest(".file-card")?.dataset.id;
    const focusTarget = [".file-actions", ".file-favorite"].find(selector => focused?.matches(selector)) || ".file-name";
    grid.replaceChildren(...items.map(item => makeCard(item, Boolean(query) || globalStatus, readings.get(item.id))));
    if (focusId) grid.querySelector('[data-id="' + CSS.escape(focusId) + '"] ' + focusTarget)?.focus({preventScroll: true});
    breadcrumbs();
    const folderCount = items.filter(item => item.kind === "folder").length;
    byId("count").textContent = loaded ? folderCount + " 个文件夹 · " + (items.length - folderCount) + " 份文档" : "正在读取…";
    byId("list-state").hidden = !error && items.length > 0;
    byId("retry-list").hidden = !error;
    let title = "正在载入文库…", detail = "";
    if (error) { title = "文库载入失败"; detail = error; }
    else if (query) { title = "未找到匹配项目"; detail = "试试其他文件名或文件夹名。"; }
    else if (loaded && filter === "recent") { title = "暂无阅读记录"; detail = canManage ? "打开文档后可在这里继续阅读。" : "仅显示本浏览器的访客阅读记录。"; }
    else if (loaded && filter === "favorites") { title = "暂无收藏"; detail = "点击文档左上角的星标即可收藏。"; }
    else if (loaded && globalStatus) { title = "暂无" + filters[filter] + "的文档"; }
    else if (loaded) { title = folderId ? "这个文件夹是空的" : "文库里还没有文件"; detail = canManage ? "拖入 PDF 或新建文件夹。" : ""; }
    byId("state-title").textContent = title;
    byId("state-detail").textContent = detail;
    byId("new-folder").hidden = !canManage || globalStatus;
    const batch = byId("translate-folder");
    batch.hidden = !canManage || !folders.has(folderId);
    if (!batch.hidden) {
      const pending = pendingInFolder();
      batch.disabled = Boolean(error) || pending === 0;
      batch.title = pending ? "翻译当前文件夹中 " + pending + " 份待翻译 PDF" : "当前文件夹没有待翻译的 PDF";
    }
  }

  async function load() {
    if (filter === "annotations") return;
    const serial = ++request;
    try {
      await readingStore.settled();
      if (serial !== request) return;
      const [dirs, docs] = await Promise.all([api("/api/folders"), api("/api/documents")]);
      if (serial !== request) return;
      const json = JSON.stringify([dirs.folders, docs.documents]);
      if (snapshot === json && !error) return;
      snapshot = json;
      error = "";
      loaded = true;
      folders = new Map(dirs.folders.map(f => [f.id, {...f, kind: "folder"}]));
      documents = docs.documents.map(d => ({...d, folder_id: d.folder_id || null, kind: "document"}));
      counts = new Map();
      for (const item of [...folders.values(), ...documents]) {
        const parent = itemParent(item);
        counts.set(parent, (counts.get(parent) || 0) + 1);
      }
      if (folderId && !folders.has(folderId) && !location.hash.startsWith("#doc/")) {
        toast("文件夹已不存在，已返回文库。");
        location.replace(root);
        return;
      }
    } catch (failure) {
      if (serial !== request) return;
      error = failure.message;
    }
    render();
  }

  function enter() {
    const hash = location.hash || root;
    if (currentHash !== hash) {
      selected = "";
      byId("search").value = "";
    }
    currentHash = hash;
    folderId = /^#folder\/([a-zA-Z0-9-]+)$/.exec(hash)?.[1] || null;
    const collection = /^#collection\/([a-z]+)$/.exec(hash)?.[1];
    const activeButton = collection && document.querySelector('[data-filter="' + collection + '"]:not([hidden])');
    filter = activeButton ? collection : "all";
    document.querySelectorAll("[data-filter]").forEach(button => {
      const current = button.dataset.filter === filter;
      button.classList.toggle("current", current);
      if (current) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
    });
    if (filter === "annotations") {
      request++;
      return;
    }
    // A stale bookmarked directory is checked against the next response as well.
    if (folderId && !folders.has(folderId)) snapshot = "";
    render();
    load();
  }

  function handleParentShortcut(event) {
    if (event.key !== "Backspace" && event.key !== "Delete") return;
    if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (byId("library").hidden || byId("modal").open || dragged) return;
    if (event.target.isContentEditable || event.target.closest("input, textarea, select")) return;
    // On a focused card, Delete belongs to the existing file action.
    if (event.key === "Delete" && event.target.closest(".file-card")) return;

    event.preventDefault();
    if (event.repeat) return;
    const folder = folders.get(folderId);
    if (folder) location.hash = folderHash(folder.parent_id);
    else if (filter !== "all") location.hash = root;
  }

  function createFolder() {
    const parent = folderId;
    const name = input("text", "", "文件夹名称");
    name.required = true;
    name.maxLength = 255;
    formDialog("新建文件夹", "创建", form => form.append(control("文件夹名称", name)), async () => {
      const {folder} = await api("/api/folders", "POST", {name: name.value.trim(), parent_id: parent});
      byId("search").value = "";
      selected = folder.id;
      await load();
      toast("已创建文件夹「" + folder.name + "」。");
    });
  }

  function rename(item) {
    const folder = item.kind === "folder";
    const name = input("text", item.name);
    name.required = true;
    name.maxLength = 255;
    formDialog(folder ? "重命名文件夹" : "重命名文档", "保存名称", form => form.append(control(folder ? "文件夹名称" : "文档名称", name)), async () => {
      await api(itemPath(item), "PATCH", {name: name.value.trim()});
      await load();
      toast("名称已更新。");
    });
    name.setSelectionRange(0, !folder && item.name.toLowerCase().endsWith(".pdf") ? item.name.length - 4 : item.name.length);
  }

  function remove(item) {
    const folder = item.kind === "folder", title = folder ? "删除文件夹" : "删除文档";
    formDialog(title, "确认删除", form => form.append(element("p", "muted", folder
      ? "删除文件夹「" + item.name + "」？只有空文件夹可以删除。"
      : "将从文库删除《" + item.name + "》及其译本。此操作无法撤销。")), async () => {
      await api(itemPath(item), "DELETE");
      await load();
      toast(folder ? "文件夹已删除。" : "文档已删除。");
    }, true);
  }

  function canMove(item, dest) {
    return itemParent(item) !== dest && (item.kind !== "folder" || !ancestors(dest).some(f => f.id === item.id));
  }

  async function move(item, dest) {
    await api(itemPath(item), "PATCH", {[item.kind === "folder" ? "parent_id" : "folder_id"]: dest});
    await load();
    toast("已将「" + item.name + "」移至「" + folderName(dest) + "」。");
  }

  function moveDialog(item) {
    const select = element("select");
    const targets = [null, ...[...folders.keys()].sort((a, b) => compareNames(pathName(a), pathName(b)))];
    for (const id of targets) {
      if (canMove(item, id)) select.add(new Option(pathName(id), id || ""));
    }
    if (!select.length) { toast("请先创建一个可移入的文件夹。"); return; }
    formDialog("移动到", "移动", form => form.append(element("p", "muted", item.name), control("目标文件夹", select)), () => move(item, select.value || null));
  }

  function actions(item) {
    const body = dialog(item.name), list = element("div", "action-list");
    const folder = item.kind === "folder";
    if (!folder) {
      const updated = Date.parse(item.updated_at);
      const details = [meta(item), labels[item.status]];
      if (Number.isFinite(updated)) details.push("更新于 " + new Intl.DateTimeFormat("zh-CN").format(updated));
      body.append(element("p", "item-details", details.filter(Boolean).join(" · ")));
      const status = element("select");
      status.id = "reading-status";
      for (const [value, label] of Object.entries(readingLabels)) status.add(new Option(label, value));
      status.value = readingStore.get(item).status;
      status.onchange = () => updateReading(item, {status: status.value}, status);
      const error = element("p", "dialog-error");
      error.id = "reading-error";
      error.setAttribute("role", "alert");
      body.append(control("阅读状态", status), error);
    }
    const choices = [
      [folder ? "打开文件夹" : "打开文档", () => { byId("modal").close(); location.hash = itemHref(item); }],
    ];
    if (!folder && needsTranslation(item)) {
      choices.push(["翻译全文", () => translateUntranslated(item)]);
    }
    choices.push(
      ["重命名", () => rename(item)], ["移动到…", () => moveDialog(item)],
      [folder ? "删除文件夹" : "删除文档", () => remove(item)],
    );
    for (const [label, handler] of choices) {
      const button = element("button", label.startsWith("删除") ? "delete" : "", label);
      button.type = "button";
      button.onclick = handler;
      list.append(button);
    }
    body.append(list);
    list.firstChild.focus();
  }

  async function upload(list, dest, openSingle = false) {
    const files = Array.from(list);
    if (!files.length) return;
    if (uploading) { toast("正在上传，请稍后再试。"); return; }
    uploading = true;
    byId("upload").disabled = true;
    const errors = [], saved = [];
    const origin = location.hash;
    for (const [i, file] of files.entries()) {
      try {
        if (!/\.pdf$/i.test(file.name) && file.type !== "application/pdf") throw new Error("请选择 PDF 文件。");
        byId("upload-status").textContent = "正在上传 " + (i + 1) + "/" + files.length + " · " + file.name;
        const data = new FormData();
        data.append("file", file);
        if (dest) data.append("folder_id", dest);
        saved.push((await api("/api/documents", "POST", data)).document);
      } catch (failure) { errors.push(file.name + "：" + failure.message); }
    }
    byId("file-input").value = "";
    uploading = byId("upload").disabled = false;
    byId("upload-status").textContent = errors.join(" ");
    if (saved.length) {
      byId("search").value = "";
      await load();
      toast("已将 " + saved.length + " 份文档上传至「" + folderName(dest) + "」。");
      if (openSingle && saved.length === 1 && !errors.length && location.hash === origin) location.hash = "#doc/" + saved[0].id;
    }
  }

  function clearDrop() {
    byId("drop-area").querySelector(".drop-target")?.classList.remove("drop-target");
    byId("drop-area").classList.remove("external-drop");
  }

  function drag(event) {
    const external = event.dataTransfer.types.includes("Files");
    if (!external && !dragged) return;
    event.preventDefault();
    const target = event.target.closest("[data-drop-folder]");
    const dest = target ? target.dataset.dropFolder || null : folderId;
    const allowed = external || canMove(dragged, dest);
    if (event.type === "dragover") {
      event.dataTransfer.dropEffect = allowed ? external ? "copy" : "move" : "none";
      const old = byId("drop-area").querySelector(".drop-target");
      if (old !== target || !allowed) old?.classList.remove("drop-target");
      if (allowed && target) target.classList.add("drop-target");
      byId("drop-area").classList.toggle("external-drop", external && !target);
      return;
    }
    const item = dragged;
    dragged = null;
    clearDrop();
    if (!allowed) return;
    if (external) upload(event.dataTransfer.files, dest);
    else move(item, dest).catch(failure => toast(failure.message));
  }

  function bind() {
    document.addEventListener("keydown", handleParentShortcut);
    byId("search").oninput = byId("sort").onchange = render;
    byId("retry-list").onclick = load;
    document.querySelector('[data-filter="all"] span').textContent = rootName;
    document.querySelectorAll("[data-filter]").forEach(button => {
      button.onclick = () => { location.hash = button.dataset.filter === "all" ? root : "#collection/" + button.dataset.filter; };
    });
    const area = byId("drop-area");
    if (!canManage) {
      window.addEventListener("storage", event => {
        if (!byId("library").hidden && (!event.key || event.key.startsWith("pdf-translate.guest.reading."))) render();
      });
      area.ondragover = area.ondrop = event => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "none";
      };
      return;
    }
    byId("translate-folder").onclick = () => {
      const folder = folders.get(folderId), pending = pendingInFolder();
      if (folder && pending) translateFolder(folder, pending);
    };
    byId("new-folder").onclick = createFolder;
    byId("upload").onclick = () => byId("file-input").click();
    byId("file-input").onchange = event => upload(event.target.files, folderId, true);
    area.ondragover = area.ondrop = drag;
    area.ondragleave = event => { if (!area.contains(event.relatedTarget)) clearDrop(); };
  }
  return {bind, enter, load, returnHref};
}
