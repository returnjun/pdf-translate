import { renderMarkdown } from "./annotation-markdown.js";

const side = item => item.kind === "mono" ? "译文" : "原文";
const locationText = item => (item.stale ? "旧译本" : side(item)) + " · 第 " + item.page + " 页";
const clamp = (value, min, max) => Math.max(min, Math.min(value, max));

function fitCardSize(preferred, initial, available, minimum, spaceToDrag) {
  if (preferred && preferred <= available) return preferred;
  return Math.min(preferred || initial, available, Math.max(minimum, available - spaceToDrag));
}

export function createAnnotations({api, element, toast, viewer, listButton, navigateTo, editTags}) {
  function button(label, style, action) {
    const node = element("button", "button small " + style, label);
    node.type = "button";
    node.onclick = action;
    return node;
  }

  function panel(id, label) {
    const node = element("section", "annotation-panel");
    node.id = id;
    node.hidden = true;
    node.setAttribute("role", "dialog");
    node.setAttribute("aria-label", label);
    return node;
  }

  const selectionMenu = element("div", "annotation-selection-menu");
  selectionMenu.setAttribute("role", "group");
  selectionMenu.setAttribute("aria-label", "选区操作");
  function openSelection(mode) {
    const selected = selection;
    hideSelectionMenu();
    if (selected) leave(() => openThread(selected, selected.anchor, false, mode));
  }
  selectionMenu.append(button("问 AI", "primary", () => openSelection("chat")),
    button("写想法", "quiet", () => openSelection("personal")));
  selectionMenu.hidden = true;
  selectionMenu.addEventListener("pointerdown", event => event.preventDefault());
  const card = panel("annotation-card", "划词标注");
  const index = panel("annotation-index", "本文标注");
  const modal = document.getElementById("modal");
  document.body.append(selectionMenu, card, index);
  listButton.setAttribute("aria-controls", index.id);
  listButton.setAttribute("aria-expanded", "false");
  listButton.disabled = true;

  let doc, view, selection, thread, documentRefresh, saved = [];
  let refreshVersion = 0, frame = 0, loadError = "", loading = false;
  const sending = new Map();
  const base = () => "/api/documents/" + encodeURIComponent(doc.id) + "/annotations";
  const sizeKey = "pdf-translate.annotation-size";
  const positionKey = note => "pdf-translate.annotation-position." + note.document_id + "." + note.id;
  const tabPositions = new Map();
  let preferredSize, drag;
  try {
    const stored = JSON.parse(localStorage.getItem(sizeKey));
    if (Number.isFinite(stored?.width) && Number.isFinite(stored?.height) && stored.width > 0 && stored.height > 0) preferredSize = stored;
  } catch { /* Storage may be unavailable in private browsing. */ }

  function storedPosition(note) {
    if (!note.id) return null;
    const key = positionKey(note);
    if (tabPositions.has(key)) return tabPositions.get(key);
    try {
      const point = JSON.parse(localStorage.getItem(key));
      if (Number.isFinite(point?.left) && Number.isFinite(point?.top)) return point;
    } catch { /* An invalid or unavailable preference falls back to the quote. */ }
    return null;
  }

  function storePosition(note, point) {
    const key = positionKey(note);
    try {
      if (point) localStorage.setItem(key, JSON.stringify(point));
      else localStorage.removeItem(key);
      tabPositions.delete(key);
    } catch { tabPositions.set(key, point); }
  }

  function rememberMove(start) {
    const {left, top} = card.getBoundingClientRect();
    if (left === start.left && top === start.top) return;
    thread.position = {left, top};
    if (thread.note.saved) storePosition(thread.note, thread.position);
    else thread.draftPosition = thread.position;
  }

  const handles = ["n", "s", "e", "w", "nw", "ne", "sw", "se"].map(edge => {
    const handle = element("span", "annotation-resize");
    handle.dataset.edge = edge;
    handle.setAttribute("aria-hidden", "true");
    return handle;
  });

  function limits() {
    const bounds = viewer.getBoundingClientRect(), viewport = window.visualViewport;
    const left = viewport?.offsetLeft || 0, top = viewport?.offsetTop || 0;
    return {
      left: Math.max(bounds.left, left) + 6, top: Math.max(bounds.top, top) + 6,
      right: Math.min(bounds.right, left + (viewport?.width || window.innerWidth)) - 6,
      bottom: Math.min(bounds.bottom, top + (viewport?.height || window.innerHeight)) - 6,
    };
  }

  card.addEventListener("pointerdown", event => {
    if (event.button !== 0 || drag || !thread) return;
    const edge = event.target.closest(".annotation-resize")?.dataset.edge;
    if (!edge && (!event.target.closest(".annotation-head") || event.target.closest("button"))) return;
    event.preventDefault();
    drag = {edge, pointer: event.pointerId, x: event.clientX, y: event.clientY,
      box: card.getBoundingClientRect(), startPosition: thread.position};
    card.setPointerCapture(event.pointerId);
    card.style.cursor = edge ? getComputedStyle(event.target).cursor : "grabbing";
  });
  card.addEventListener("pointermove", event => {
    if (!thread || drag?.pointer !== event.pointerId) return;
    const {edge, box} = drag;
    const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
    if (!edge) {
      if (dx || dy || thread.position) moveCard(box.left + dx, box.top + dy);
      return;
    }
    const area = limits();
    const minWidth = Math.min(300, area.right - area.left), minHeight = Math.min(270, area.bottom - area.top);
    const left = edge.includes("w") ? clamp(box.left + dx, area.left, box.right - minWidth) : box.left;
    const right = edge.includes("e") ? clamp(box.right + dx, box.left + minWidth, area.right) : box.right;
    const top = edge.includes("n") ? clamp(box.top + dy, area.top, box.bottom - minHeight) : box.top;
    const bottom = edge.includes("s") ? clamp(box.bottom + dy, box.top + minHeight, area.bottom) : box.bottom;
    thread.position = {left, top};
    preferredSize = {width: right - left, height: bottom - top};
    position();
  });
  function finishDrag(pointer) {
    if (!drag || drag.pointer !== pointer) return;
    const {edge, box, startPosition} = drag;
    drag = null;
    if (card.hasPointerCapture(pointer)) card.releasePointerCapture(pointer);
    card.style.cursor = "";
    if (thread && thread.position !== startPosition && !thread.discarded) rememberMove(box);
    if (edge && preferredSize) {
      try { localStorage.setItem(sizeKey, JSON.stringify(preferredSize)); } catch { /* Size still applies in this tab. */ }
    }
  }
  for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) {
    card.addEventListener(type, event => finishDrag(event.pointerId));
  }

  function moveCard(left, top) {
    const box = card.getBoundingClientRect(), area = limits();
    left = clamp(left, area.left, area.right - box.width);
    top = clamp(top, area.top, area.bottom - box.height);
    if (left === box.left && top === box.top) return;
    thread.position = {left, top};
    position();
  }

  card.addEventListener("keydown", event => {
    if (!thread || !event.target.matches(".annotation-move-title")) return;
    const direction = {ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1]}[event.key];
    if (!direction) return;
    event.preventDefault();
    event.stopPropagation();
    const box = card.getBoundingClientRect();
    moveCard(box.left + 12 * direction[0], box.top + 12 * direction[1]);
    rememberMove(box);
  });

  function markers() {
    const records = saved.filter(item => !item.stale);
    if (thread && !thread.note.saved && !thread.note.stale) {
      records.push({...thread.note, id: thread.note.id || "selection-draft"});
    }
    view?.setAnnotations(records);
  }

  async function refresh() {
    if (!doc) return;
    const version = ++refreshVersion;
    loading = true;
    loadError = "";
    renderList();
    try {
      const {annotations} = await api(base());
      if (version !== refreshVersion) return;
      saved = annotations;
      markers();
    } catch (error) {
      if (version === refreshVersion) loadError = error.message;
    } finally {
      if (version === refreshVersion) {
        loading = false;
        renderList();
      }
    }
  }

  function showList(show) {
    index.hidden = !show;
    listButton.setAttribute("aria-expanded", String(show));
    if (show) {
      hideSelectionMenu();
      refresh();
      index.querySelector("button")?.focus();
    }
    schedulePosition();
  }

  function renderTags(node, tags = []) {
    node.hidden = !tags.length;
    node.title = tags.join("、");
    node.replaceChildren(...tags.map(tag => element("span", "", tag)));
  }

  function renderList() {
    if (index.hidden) return;
    const header = element("header", "annotation-head");
    const close = button("关闭", "quiet", () => { showList(false); listButton.focus(); });
    close.setAttribute("aria-label", "关闭标注列表");
    header.append(element("h2", "", "本文标注"), close);
    const content = element("div", "annotation-index-content");
    if (loadError) {
      content.append(element("p", "annotation-error", loadError), button("重新加载", "", refresh));
    } else if (loading && !saved.length) {
      content.append(element("p", "muted", "正在读取标注…"));
    } else if (!saved.length) {
      content.append(element("p", "muted", "还没有保存的标注。选中 PDF 文字后可以写想法，也可以问 AI。"));
    } else {
      for (const item of saved) {
        const row = button("", "annotation-list-item", () => openThread(item, null, true));
        row.dataset.annotationId = item.id;
        row.append(element("small", "", locationText(item)), element("span", "", item.quote));
        if (item.personal_note) row.append(element("span", "annotation-list-note", item.personal_note));
        if (item.tags?.length) {
          const tags = element("span", "annotation-tags");
          renderTags(tags, item.tags);
          row.append(tags);
        }
        content.append(row);
      }
    }
    index.replaceChildren(header, content);
    schedulePosition();
  }

  function hideSelectionMenu() {
    selection = null;
    selectionMenu.hidden = true;
  }

  function closeThread() {
    if (drag) finishDrag(drag.pointer);
    clearTimeout(thread?.poll);
    thread = null;
    card.hidden = true;
    card.replaceChildren();
    markers();
  }

  function dismiss() {
    leave(() => { viewer.focus({preventScroll: true}); });
  }

  function changedNote(active) {
    return active?.edit && active.edit.text !== active.edit.original;
  }

  function editNote(active) {
    const original = active.note.personal_note || "";
    active.edit = {original, text: original, version: active.note.note_version || 0};
  }

  function canSave(active) {
    if (active.busy || active.missing) return false;
    if (changedNote(active)) return Boolean(active.edit.text.trim() || active.note.turns.length);
    return !active.note.saved && Boolean(active.note.turns.length);
  }

  function needsSaveChoice() {
    return changedNote(thread) || (thread && !thread.note.saved &&
      (thread.note.id || thread.busy || (thread.input?.value ?? thread.text).trim()));
  }

  function leave(next) {
    if (needsSaveChoice()) {
      thread.onLeave = next;
      renderThread();
      return;
    }
    closeThread();
    next();
  }

  function openThread(item, anchor, fromList = false, mode = item.personal_note ? "personal" : "chat") {
    hideSelectionMenu();
    showList(false);
    if (fromList && !item.stale) navigateTo(item);
    const active = {
      note: {...item, saved: Boolean(item.id), turns: item.turns || []}, endpoint: base(),
      anchor, position: storedPosition(item), text: "", busy: "", loaded: !item.id, error: "", onLeave: null, pending: null, entries: new Map(),
      mode, edit: null,
    };
    if (mode === "personal" && !item.id) editNote(active);
    thread = active;
    document.getSelection()?.removeAllRanges();
    markers();
    if (item.id) readThread(active);
    else renderThread(true);
  }

  async function readThread(active, silent = false) {
    clearTimeout(active.poll);
    if (!silent) {
      active.busy = "load";
      active.error = "";
      renderThread();
    }
    const path = active.endpoint + "/" + active.note.id;
    try {
      const {annotation} = await api(path);
      if (thread !== active || active.discarded) return;
      if (annotation.turns.length > active.note.turns.length) active.scrollToEnd = true;
      active.note = annotation;
      active.loaded = true;
      active.busy = annotation.busy || sending.has(path) ? "remote" : "";
      if (active.busy) active.poll = setTimeout(() => readThread(active, true), 1200);
    } catch (error) {
      if (thread !== active || active.discarded) return;
      active.error = error.message;
      active.busy = "";
      active.loaded = false;
      if (error.status === 404) {
        active.missing = true;
        storePosition(active.note, null);
        refresh();
      }
    }
    renderThread();
  }

  function modeButtons(active) {
    const group = element("div", "annotation-modes");
    group.setAttribute("role", "group");
    group.setAttribute("aria-label", "标注内容");
    for (const [mode, label] of [["personal", "个人想法"], ["chat", "AI 问答"]]) {
      const tab = button(label, "quiet", () => {
        if (active.mode === mode) return;
        active.mode = mode;
        if (mode === "personal" && !active.edit && !active.note.personal_note) editNote(active);
        renderThread(true);
      });
      tab.setAttribute("aria-pressed", String(active.mode === mode));
      tab.disabled = !active.loaded || Boolean(active.busy || active.onLeave || active.confirmDelete);
      group.append(tab);
    }
    const tags = element("span", "annotation-tags");
    renderTags(tags, active.note.tags);
    group.append(tags);
    return group;
  }

  function manageTags(active) {
    const edit = button("管理标签", "quiet edit-tags", () => editTags(active.note, annotation => {
      if (doc?.id !== annotation.document_id) return;
      if (thread === active && !active.discarded) {
        // Only tags changed here. Keep the draft, its version and both editors' caret positions intact.
        active.note.tags = annotation.tags;
        renderTags(card.querySelector(".annotation-tags"), annotation.tags);
      }
      refresh();
    }));
    edit.disabled = Boolean(active.busy || active.onLeave || active.confirmDelete);
    return edit;
  }

  function deleteButton(active) {
    const remove = button("删除标注", "quiet annotation-remove", () => {
      active.confirmDelete = true;
      renderThread();
    });
    remove.disabled = active.busy === "save" || active.busy === "delete";
    return remove;
  }

  function personalView(active) {
    const section = element("section", "annotation-personal");
    section.setAttribute("aria-label", "个人想法");
    if (!active.loaded) return section;
    const {note, edit} = active;
    const actions = element("div", "annotation-actions");
    const confirming = active.onLeave || active.confirmDelete;
    if (edit && !confirming) {
      const conflict = Boolean(note.id && edit.version !== note.note_version);
      if (conflict) {
        const latest = element("details", "annotation-note-conflict");
        latest.open = true;
        latest.append(element("summary", "", "其他窗口保存的最新想法"),
          element("p", "", note.personal_note || "（已清空）"));
        section.append(latest);
      }
      const editor = element("textarea", "annotation-note-editor");
      editor.setAttribute("aria-label", "我的想法");
      editor.placeholder = "写下你对这段文字的理解或疑问…";
      editor.maxLength = 10000;
      editor.value = edit.text;
      editor.disabled = Boolean(active.busy);
      active.editor = editor;
      const save = button(conflict ? "保存我的版本" : "保存想法", "primary", () => saveThread(active, conflict));
      const enableSave = () => { save.disabled = !changedNote(active) || !canSave(active); };
      enableSave();
      editor.addEventListener("input", () => { edit.text = editor.value; enableSave(); });
      section.append(editor);
      if (note.saved) {
        actions.append(deleteButton(active));
        const cancel = button("取消编辑", "quiet", () => {
          active.edit = null;
          active.error = "";
          if (!note.personal_note) active.mode = "chat";
          renderThread();
        });
        cancel.disabled = Boolean(active.busy);
        actions.append(cancel);
      }
      actions.append(save);
    } else {
      section.append(element("p", "annotation-note-text", edit?.text ?? note.personal_note ?? ""));
      if (!confirming) {
        if (note.saved) actions.append(deleteButton(active));
        actions.append(button("编辑想法", "", () => { editNote(active); renderThread(true); }));
      }
    }
    if (!confirming) section.append(actions);
    return section;
  }

  function chatHistory(active) {
    const history = element("div", "annotation-history");
    history.setAttribute("role", "log");
    history.setAttribute("aria-label", "问答记录");
    for (const turn of active.note.turns) {
      let entry = active.entries.get(turn.request_id);
      if (!entry) {
        entry = element("div", "annotation-turn");
        const answer = element("div", "annotation-answer");
        answer.append(renderMarkdown(turn.answer));
        entry.append(element("small", "annotation-location", "第 " + turn.number + " 轮"),
          element("p", "annotation-question", turn.question), answer);
        active.entries.set(turn.request_id, entry);
      }
      history.append(entry);
    }
    if (active.busy === "send" && active.pending) {
      history.append(element("p", "annotation-question", active.pending.question));
    }
    return history;
  }

  function renderThread(focusInput = false) {
    const active = thread;
    if (!active) return;
    const note = active.note;
    if (active.input) active.text = active.input.value;
    if (active.history) active.chatScroll = active.history.scrollTop;
    const header = element("header", "annotation-head");
    const heading = element("div", "annotation-move-title");
    heading.tabIndex = 0;
    heading.setAttribute("role", "group");
    heading.setAttribute("aria-label", "移动标注窗口");
    heading.title = "拖动标题栏移动窗口，也可聚焦后按方向键移动";
    heading.setAttribute("aria-description", heading.title);
    heading.append(element("small", "annotation-location", locationText(note)), element("h2", "", "划词标注"));
    const close = button("关闭", "quiet", dismiss);
    close.setAttribute("aria-label", active.mode === "chat" ? "关闭问答" : "关闭标注");
    header.append(heading);
    if (note.saved && active.loaded && !active.missing) header.append(manageTags(active));
    header.append(close);
    const quote = element("blockquote", "annotation-quote", note.quote);
    active.editor = null;
    active.history = active.mode === "chat" ? chatHistory(active) : null;
    card.replaceChildren(header, quote, modeButtons(active), active.history || personalView(active));
    if (note.stale) card.append(element("p", "annotation-hint", "此标注来自旧译本。可继续查看和追问已保存的摘录。"));
    if (active.error) {
      const error = element("p", "annotation-error", active.error);
      error.setAttribute("role", "alert");
      card.append(error);
    }
    if (active.busy) {
      const status = element("p", "annotation-hint", {
        load: "正在读取对话…", send: "正在等待 AI 回复…", remote: "正在等待 AI 回复…", save: "正在保存…", delete: "正在删除…",
      }[active.busy]);
      status.setAttribute("role", "status");
      card.append(status);
    }
    active.input = null;
    if (active.onLeave || active.confirmDelete) {
      const actions = element("div", "annotation-actions");
      if (active.confirmDelete) {
        card.append(element("p", "annotation-hint", "删除这条标注、个人想法及全部问答？"));
        const remove = button("确认删除", "danger", () => removeThread(active));
        remove.disabled = active.busy === "delete";
        actions.append(remove);
      } else {
        const edited = changedNote(active);
        card.append(element("p", "annotation-hint", edited ? "要保存这次写下的想法吗？" : "要保留这段问答吗？"));
        const save = button(edited ? "保存想法" : "保存标注", "primary", () => saveThread(active));
        save.disabled = !canSave(active) || (edited && note.id && active.edit.version !== note.note_version);
        const discard = button(note.saved ? "放弃修改" : "放弃", "", () => {
          if (!note.saved) return removeThread(active);
          closeThread();
          active.onLeave();
        });
        discard.disabled = active.busy === "delete" || active.busy === "save";
        actions.append(save, discard);
      }
      const stay = button(active.mode === "personal" || changedNote(active) ? "继续编辑" : "继续对话", "quiet", () => {
        active.onLeave = null;
        active.confirmDelete = false;
        if (changedNote(active)) active.mode = "personal";
        renderThread(true);
      });
      stay.disabled = active.busy === "save" || active.busy === "delete";
      actions.append(stay);
      card.append(actions);
    } else if (!active.loaded) {
      if (!active.busy && !active.missing) card.append(button("重新加载", "", () => readThread(active)));
    } else if (active.mode === "chat") {
      const form = element("form", "annotation-composer");
      const input = element("textarea");
      input.setAttribute("aria-label", "向 AI 提问");
      input.maxLength = 2000;
      input.rows = 2;
      input.placeholder = note.turns.length ? "继续追问…" : "针对这段文字提问…";
      input.setAttribute("aria-description", "Enter 发送，Shift+Enter 换行");
      input.title = "Enter 发送，Shift+Enter 换行";
      input.value = active.text;
      input.disabled = Boolean(active.busy);
      active.input = input;
      const actions = element("div", "annotation-actions");
      const send = button("发送", "primary", null);
      send.type = "submit";
      const enableSend = () => { send.disabled = !input.value.trim() || Boolean(active.busy); };
      input.addEventListener("input", enableSend);
      let composing = false, compositionEnded = -Infinity;
      input.addEventListener("compositionstart", () => { composing = true; });
      input.addEventListener("compositionend", () => { composing = false; compositionEnded = performance.now(); });
      input.addEventListener("keydown", event => {
        if (event.key !== "Enter" || event.shiftKey || event.altKey || composing || event.isComposing || event.keyCode === 229) return;
        event.preventDefault();
        // Some IMEs commit the candidate immediately before dispatching Enter.
        if (!event.repeat && performance.now() - compositionEnded > 50 && !send.disabled) form.requestSubmit();
      });
      form.onsubmit = event => { event.preventDefault(); if (!send.disabled) sendTurn(active); };
      enableSend();
      if (note.saved) {
        actions.append(deleteButton(active));
      } else if (note.turns.length) {
        const save = button("保存标注", "", () => saveThread(active));
        save.disabled = Boolean(active.busy);
        actions.append(save);
      }
      actions.append(send);
      form.append(input, actions);
      card.append(form);
    }
    card.append(...handles);
    card.hidden = false;
    position();
    if (active.history) {
      active.history.scrollTop = active.scrollToEnd ? active.history.scrollHeight : active.chatScroll || 0;
      active.scrollToEnd = false;
    }
    if (focusInput) (active.editor || active.input)?.focus({preventScroll: true});
  }

  async function sendTurn(active) {
    const question = active.input.value.trim();
    if (active.busy || !question) return;
    if (active.pending?.question !== question) active.pending = {question, request_id: crypto.randomUUID()};
    active.busy = "send";
    active.error = "";
    active.scrollToEnd = true;
    renderThread();
    try {
      if (!active.note.id) {
        const {kind, revision, page, quote, rects} = active.note;
        const {annotation} = await api(active.endpoint, "POST", {kind, revision, page, quote, rects});
        if (thread !== active || active.discarded) {
          await api(active.endpoint + "/" + annotation.id, "DELETE");
          return;
        }
        active.note = annotation;
        active.loaded = true;
        markers();
      }
      const path = active.endpoint + "/" + active.note.id;
      const request = api(path + "/turns", "POST", {...active.pending, expected_turn_count: active.note.turns.length});
      sending.set(path, request);
      let result;
      try { result = await request; }
      finally { if (sending.get(path) === request) sending.delete(path); }
      if (thread !== active || active.discarded) return;
      active.note = result.annotation;
      active.pending = null;
      active.text = "";
      if (active.input) active.input.value = "";
      active.scrollToEnd = true;
    } catch (error) {
      if (thread !== active || active.discarded) return;
      active.error = error.message;
      if (active.note.id && (error.status === 409 || error.status === 404)) {
        if (error.status === 404 && !active.note.saved && !active.note.stale) {
          active.note = {...active.note, id: null, turns: []};
          active.pending = null;
          active.error = "这段临时问答已过期，可重新发送当前问题。";
          markers();
        } else {
          await readThread(active, true);
        }
      }
    } finally {
      if (thread === active && !active.discarded && active.busy === "send") {
        active.busy = "";
        renderThread(!active.onLeave);
      }
    }
  }

  async function saveThread(active, resolveConflict = false) {
    if (!canSave(active)) return;
    const edit = changedNote(active) ? active.edit : null;
    if (edit && active.note.id && edit.version !== active.note.note_version && !resolveConflict) {
      active.onLeave = null;
      active.mode = "personal";
      renderThread(true);
      return;
    }
    active.busy = "save";
    active.error = "";
    renderThread();
    try {
      let annotation;
      if (!active.note.id) {
        const {kind, revision, page, quote, rects} = active.note;
        // Replay the same create after an uncertain response, even if the user has
        // since edited the text. Any later change goes to the same annotation.
        active.creation ??= {kind, revision, page, quote, rects, request_id: crypto.randomUUID(), personal_note: edit.text};
        ({annotation} = await api(active.endpoint, "POST", active.creation));
        active.note = annotation;
        if (edit.text !== active.creation.personal_note) {
          edit.version = 1;
          annotation = null;
        }
        active.creation = null;
      }
      if (!annotation) {
        const body = edit ? {personal_note: edit.text, expected_note_version: resolveConflict ? active.note.note_version : edit.version} : {};
        ({annotation} = await api(active.endpoint + "/" + active.note.id + "/save", "POST", body));
      }
      if (active.draftPosition) {
        storePosition(annotation, active.draftPosition);
        active.draftPosition = null;
      }
      if (thread !== active) return;
      ++refreshVersion;
      loading = false;
      active.note = annotation;
      active.edit = null;
      if (active.mode === "personal" && !annotation.personal_note) active.mode = "chat";
      saved = [annotation, ...saved.filter(item => item.id !== annotation.id)];
      markers();
      if (active.onLeave) {
        closeThread();
        active.onLeave();
      }
      toast(edit ? "个人想法已保存。" : "标注已保存。");
    } catch (error) {
      if (thread !== active) return;
      active.error = error.message;
      if (error.status && error.status < 500) active.creation = null;
      if (edit && active.note.id && error.status === 409) {
        active.onLeave = null;
        active.mode = "personal";
        await readThread(active, true);
      }
      if (error.status === 404) active.missing = true;
    } finally {
      if (thread === active) {
        active.busy = "";
        renderThread();
      }
    }
  }

  async function removeThread(active) {
    clearTimeout(active.poll);
    active.busy = "delete";
    active.discarded = true;
    active.error = "";
    renderThread();
    try {
      if (active.note.id) await api(active.endpoint + "/" + active.note.id, "DELETE");
    } catch (error) {
      if (thread !== active) return;
      if (error.status !== 404) {
        active.error = error.message;
        active.discarded = false;
        await readThread(active, true);
        return;
      }
    }
    if (active.note.id) storePosition(active.note, null);
    if (thread !== active) return;
    ++refreshVersion;
    loading = false;
    saved = saved.filter(item => item.id !== active.note.id);
    closeThread();
    if (active.onLeave) active.onLeave();
    else viewer.focus({preventScroll: true});
  }

  function position() {
    if (!doc) return;
    const bounds = limits();
    const {top, bottom} = bounds;
    if (!index.hidden) {
      index.style.top = top + "px";
      index.style.right = Math.max(8, window.innerWidth - listButton.getBoundingClientRect().right) + "px";
      index.style.maxHeight = Math.max(60, bottom - top) + "px";
    }
    if (thread) positionAtQuote(card, thread.note, thread.anchor, bounds);
    if (!selectionMenu.hidden && selection) positionAtQuote(selectionMenu, selection, selection.anchor, bounds);
  }

  function positionAtQuote(floating, active, fallback, bounds) {
    const {top, bottom} = bounds;
    const paper = active.stale ? null : viewer.querySelector('.pdf-paper[data-kind="' + active.kind + '"][data-page="' + active.page + '"]');
    const paperBox = paper?.getBoundingClientRect();
    const mark = paper?.querySelector('[data-annotation-id="' + CSS.escape(active.id || "selection-draft") + '"]');
    const anchor = mark?.getBoundingClientRect() || fallback;
    let left = Math.max(bounds.left, paperBox?.left ?? bounds.left) + 4;
    let right = Math.min(bounds.right, paperBox?.right ?? bounds.right) - 4;
    if (right - left < 80) { left = bounds.left; right = bounds.right; }
    if (floating === card) {
      const availableWidth = bounds.right - bounds.left;
      const defaultWidth = right - left >= 480 ? Math.min(600, right - left) : 600;
      const width = fitCardSize(preferredSize?.width, defaultWidth, availableWidth, 300, 32);
      const height = fitCardSize(preferredSize?.height, 600, bottom - top, 270, 48);
      card.style.width = width + "px";
      card.style.height = height + "px";
      if (width > right - left || thread.position) { left = bounds.left; right = bounds.right; }
      if (thread.position) {
        // A smaller viewport can constrain the display without changing the user's preference.
        card.style.left = clamp(thread.position.left, left, right - width) + "px";
        card.style.top = clamp(thread.position.top, top, bottom - height) + "px";
        return;
      }
    }
    const size = floating.getBoundingClientRect();
    const x = anchor ? anchor.left : right - size.width;
    let y = anchor ? anchor.bottom + 5 : top;
    if (anchor && y + size.height > bottom && anchor.top - size.height - 5 >= top) y = anchor.top - size.height - 5;
    floating.style.left = clamp(x, left, right - size.width) + "px";
    floating.style.top = clamp(y, top, bottom - size.height) + "px";
  }

  function schedulePosition() {
    if (!frame) frame = requestAnimationFrame(() => { frame = 0; position(); });
  }

  viewer.addEventListener("pdf-selection", event => {
    selection = event.detail;
    selectionMenu.hidden = !selection || !doc;
    schedulePosition();
  });
  viewer.addEventListener("pdf-annotation", event => {
    annotationClicked = true;
    const {annotation, anchor} = event.detail;
    if (thread && (annotation.id === thread.note.id || annotation.id === "selection-draft")) {
      (thread.editor || thread.input)?.focus({preventScroll: true});
      return;
    }
    leave(() => openThread(annotation, anchor, false));
  });
  listButton.onclick = () => leave(() => showList(index.hidden));
  // A highlight delegates its click through the PDF text layer. Let that
  // handler switch threads before deciding whether this was an outside click.
  let annotationClicked = false;
  function internalClick(event) {
    const path = event.composedPath();
    // Cancel and close buttons may close the dialog before the click bubbles.
    return [card, selectionMenu, index, listButton, modal].some(item => path.includes(item));
  }
  document.addEventListener("click", event => {
    annotationClicked = false;
    if (internalClick(event) || !needsSaveChoice()) return;
    const control = event.target.closest("a,button,input,select,label");
    if (control && !control.closest(".pdf-paper") && !document.querySelector("dialog[open]")) {
      event.preventDefault();
      event.stopPropagation();
      if (!thread.onLeave) leave(() => { if (control.isConnected) control.click(); });
    }
  }, true);
  document.addEventListener("click", event => {
    if (annotationClicked || internalClick(event) || document.querySelector("dialog[open]")) return;
    if (!index.hidden) showList(false);
    if (thread && !thread.onLeave) leave(() => {});
  });
  viewer.addEventListener("scroll", schedulePosition, {passive: true});
  window.addEventListener("resize", schedulePosition);
  window.visualViewport?.addEventListener("resize", schedulePosition);
  const observer = new ResizeObserver(schedulePosition);
  observer.observe(viewer);
  observer.observe(card);
  document.addEventListener("keydown", event => {
    if (event.key !== "Escape" || document.querySelector("dialog[open]")) return;
    if (thread) dismiss();
    else if (!index.hidden) { showList(false); listButton.focus(); }
    else hideSelectionMenu();
  });

  return {
    async openById(id, mode) {
      // Resolve against the current PDF revision, even when the center's
      // listing predates a retranslation or a deletion in another window.
      if (!doc || !id) return;
      const version = refreshVersion;
      await documentRefresh;
      if (version !== refreshVersion || thread || !index.hidden) return;
      const item = saved.find(note => note.id === id);
      if (loadError || !item) {
        toast(loadError || "找不到这条标注，可能已被删除。");
        return;
      }
      if (mode === "locate") {
        if (!item.stale) return navigateTo(item, true);
        mode = undefined;
      }
      openThread(item, null, true, mode === "personal" && !item.personal_note ? "chat" : mode);
    },
    setDocument(next) {
      const switched = next?.id !== doc?.id;
      const revised = next?.mono_revision !== doc?.mono_revision;
      if (switched) {
        ++refreshVersion;
        const previous = thread;
        if (previous?.note.id && !previous.note.saved && previous.busy !== "save") {
          api(previous.endpoint + "/" + previous.note.id, "DELETE").catch(() => {});
        }
        closeThread();
        hideSelectionMenu();
        showList(false);
        saved = [];
        view = null;
      }
      doc = next;
      listButton.disabled = !doc;
      if (doc && (switched || revised)) {
        if (thread?.note.kind === "mono" && thread.note.revision !== doc.mono_revision) {
          thread.note.stale = true;
          renderThread();
        }
        documentRefresh = refresh();
      }
    },
    setView(next) {
      view = next;
      hideSelectionMenu();
      markers();
      schedulePosition();
    },
  };
}
