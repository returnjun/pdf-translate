const byId = id => document.getElementById(id);
const root = "#library";
const folderHash = id => id ? "#folder/" + encodeURIComponent(id) : root;
const filters = {all: "我的文库", active: "翻译中", completed: "已翻译"};
const compareNames = new Intl.Collator("zh-CN", {numeric: true, sensitivity: "base"}).compare;
const itemPath = item => "/api/" + (item.kind === "folder" ? "folders/" : "documents/") + item.id;
const itemParent = item => item.kind === "folder" ? item.parent_id : item.folder_id;
const itemHref = item => item.kind === "folder" ? folderHash(item.id) : "#doc/" + item.id;
const needsTranslation = doc => !doc.has_mono && (doc.status === "original" || doc.status === "failed");

export function createFileManager({api, element, icon, control, input, dialog, formDialog, toast, active, labels, meta,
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

  function makeCard(item, showPath) {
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

  function render() {
    if (dragged) return;
    const query = byId("search").value.trim().toLocaleLowerCase();
    const globalStatus = filter !== "all";
    const items = [...folders.values(), ...documents].filter(item => {
      const parent = itemParent(item);
      if (globalStatus && (item.kind === "folder" || (filter === "active" ? !active(item) : item.status !== "completed"))) return false;
      if (query) {
        if (!item.name.toLocaleLowerCase().includes(query)) return false;
        return !folderId || ancestors(parent).some(folder => folder.id === folderId);
      }
      return globalStatus || parent === folderId;
    });
    const recent = byId("sort").value === "recent";
    items.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "folder" ? -1 : 1;
      if (recent) {
        const timeDiff = (Date.parse(b.updated_at || b.created_at) || 0) - (Date.parse(a.updated_at || a.created_at) || 0);
        if (timeDiff) return timeDiff;
      }
      return compareNames(a.name, b.name);
    });
    const grid = byId("file-grid");
    const focused = document.activeElement;
    const focusId = focused?.closest(".file-card")?.dataset.id;
    const focusAction = focused?.classList.contains("file-actions");
    grid.replaceChildren(...items.map(item => makeCard(item, Boolean(query) || globalStatus)));
    if (focusId) grid.querySelector('[data-id="' + CSS.escape(focusId) + '"] ' + (focusAction ? ".file-actions" : ".file-name"))?.focus({preventScroll: true});
    breadcrumbs();
    const folderCount = items.filter(item => item.kind === "folder").length;
    byId("count").textContent = loaded ? folderCount + " 个文件夹 · " + (items.length - folderCount) + " 份文档" : "正在读取…";
    byId("list-state").hidden = !error && items.length > 0;
    byId("retry-list").hidden = !error;
    let title = "正在载入文库…", detail = "";
    if (error) { title = "文库载入失败"; detail = error; }
    else if (query) { title = "未找到匹配项目"; detail = "试试其他文件名或文件夹名。"; }
    else if (globalStatus) { title = filter === "active" ? "暂无翻译中的文档" : "暂无已翻译的文档"; }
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
    document.querySelectorAll("[data-filter]").forEach(button => {
      const current = button.dataset.filter === filter;
      button.classList.toggle("current", current);
      if (current) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
    });
  }

  async function load() {
    const serial = ++request;
    try {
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
    filter = /^#collection\/(active|completed)$/.exec(hash)?.[1] || "all";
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
