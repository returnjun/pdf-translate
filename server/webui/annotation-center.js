const pageSize = 12;
const types = {all: "全部", note: "个人想法", chat: "AI 问答"};
const untagged = ",untagged"; // Commas cannot occur in saved tags.
const timestamp = new Intl.DateTimeFormat("zh-CN", {dateStyle: "medium", timeStyle: "short"});

function documentOptions(documents) {
  const names = new Map(), paths = new Map();
  for (const {name, folder_path} of documents) {
    names.set(name, (names.get(name) || 0) + 1);
    const key = name + "/" + folder_path;
    paths.set(key, (paths.get(key) || 0) + 1);
  }
  return documents.map(({id, name, folder_path}) => {
    let label = name;
    if (names.get(name) > 1) label += " · " + (folder_path || "我的文库");
    if (paths.get(name + "/" + folder_path) > 1) label += " · " + id.slice(0, 8);
    return new Option(label, id);
  });
}

function tagOption(tag) {
  return new Option(["全部标签", "未分类"].includes(tag) ? "标签 · " + tag : tag, tag);
}

function downloadName() {
  const now = new Date();
  const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(n => String(n).padStart(2, "0"));
  return "我的标注-" + date.join("-") + ".md";
}

export function createAnnotationCenter({api, element, icon, openAnnotation, editTags, toast}) {
  const center = document.getElementById("annotation-center");
  const tools = element("div", "annotation-tools");
  const filters = element("div", "annotation-filters");
  filters.setAttribute("role", "group");
  filters.setAttribute("aria-label", "标注类型");
  const search = element("label", "search");
  const input = element("input");
  input.id = "annotation-search";
  input.type = "search";
  input.maxLength = 500;
  input.placeholder = "搜索文档、标签、摘录、想法或问答";
  input.setAttribute("aria-label", "搜索标注");
  search.append(icon("search"), input);
  const docs = select("annotation-document", "论文");
  const tags = select("annotation-tag", "标签");
  tags.add(new Option("未分类", untagged));
  tools.append(filters, docs, tags, search);
  const status = element("p", "annotation-result-count");
  status.setAttribute("role", "status");
  const bulk = element("div", "annotation-bulk");
  const pageLabel = element("label");
  const pageCheck = element("input");
  pageCheck.id = "annotation-select-page";
  pageCheck.type = "checkbox";
  pageLabel.append(pageCheck, "全选本页");
  const clear = button("清空选择", "button quiet small", () => {
    selected.clear();
    syncSelection();
  });
  clear.id = "annotation-clear-selection";
  const exportSelected = button("", "button small primary", () => download(true));
  exportSelected.id = "annotation-export-selected";
  exportSelected.title = "将选中的标注导出为 Markdown";
  const exportAll = button("", "button small", () => download(false));
  exportAll.id = "annotation-export-all";
  exportAll.title = "将当前筛选结果的所有页导出为 Markdown";
  const exportLabel = element("span", "", "导出 Markdown");
  exportAll.append(icon("download"), exportLabel);
  bulk.append(status, pageLabel, clear, exportSelected, exportAll);
  const results = element("div", "annotation-results");
  const pages = element("nav", "annotation-pagination");
  pages.setAttribute("aria-label", "标注分页");
  center.append(tools, bulk, results, pages);
  const selected = new Set();
  let type = "all", offset = 0, timer, request, filterRequest, exporting;

  function button(label, style, action) {
    const node = element("button", style, label);
    node.type = "button";
    node.onclick = action;
    return node;
  }

  function select(id, label) {
    const node = element("select");
    node.id = id;
    node.add(new Option("全部" + label, ""));
    node.setAttribute("aria-label", label + "筛选");
    node.onchange = () => {
      node.title = node.selectedOptions[0].text;
      changeFilters();
    };
    return node;
  }

  // Keep a filter active even if its last note was deleted or reclassified.
  // Silently widening the result set would also widen the next export.
  function setOptions(node, options) {
    const previous = node.selectedOptions[0];
    const valid = options.find(option => node === tags
      ? option.value.toLowerCase() === previous.value.toLowerCase() : option.value === previous.value);
    if (previous.value && !valid) options.push(previous);
    node.replaceChildren(node.options[0], ...options);
    node.value = valid?.value ?? previous.value;
    node.title = node.selectedOptions[0].text;
  }

  async function refreshFilters() {
    filterRequest?.abort();
    filterRequest = new AbortController();
    const {signal} = filterRequest;
    try {
      const data = await api("/api/annotations/filters", "GET", undefined, {signal});
      if (signal.aborted) return;
      setOptions(docs, documentOptions(data.documents));
      setOptions(tags, [new Option("未分类", untagged), ...data.tags.map(tagOption)]);
    } catch (error) {
      if (!signal.aborted) toast("读取标注筛选项失败。" + error.message);
    }
  }

  function criteria() {
    const params = {q: input.value.trim(), type};
    if (docs.value) params.document_id = docs.value;
    if (tags.value === untagged) params.untagged = "1";
    else if (tags.value) params.tag = tags.value;
    return params;
  }

  function changeFilters() {
    selected.clear();
    load(0);
  }

  for (const [value, label] of Object.entries(types)) {
    const tab = button(label, "tab", () => {
      if (type === value) return;
      type = value;
      changeFilters();
    });
    tab.dataset.annotationType = value;
    filters.append(tab);
  }

  function syncSelection() {
    const checks = results.querySelectorAll('input[type="checkbox"]');
    let count = 0;
    for (const check of checks) {
      check.checked = selected.has(check.value);
      if (check.checked) count++;
    }
    pageCheck.checked = count > 0 && count === checks.length;
    pageCheck.indeterminate = count > 0 && count < checks.length;
    pageLabel.hidden = !checks.length;
    exportAll.disabled = !checks.length || Boolean(exporting);
    clear.hidden = exportSelected.hidden = !selected.size;
    exportSelected.disabled = Boolean(exporting);
    exportSelected.textContent = "导出选中（" + selected.size + "）";
  }

  pageCheck.onchange = () => {
    for (const check of results.querySelectorAll('input[type="checkbox"]')) {
      if (pageCheck.checked) selected.add(check.value);
      else selected.delete(check.value);
    }
    syncSelection();
  };

  async function download(onlySelected) {
    if (exporting) return;
    const body = onlySelected ? {ids: [...selected]} : {filters: criteria()};
    exporting = new AbortController();
    const {signal} = exporting;
    syncSelection();
    try {
      const blob = await api("/api/annotations/export", "POST", body, {download: true, signal});
      if (signal.aborted) return;
      const link = element("a");
      link.href = URL.createObjectURL(blob);
      link.download = downloadName();
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 30000);
    } catch (error) {
      if (!signal.aborted) toast("导出失败。" + error.message);
    } finally {
      if (!signal.aborted) {
        exporting = null;
        syncSelection();
      }
    }
  }

  // Center the snippet on a match even if it is far into a long note.
  function excerpt(node, text, query) {
    const index = query ? text.toLowerCase().indexOf(query.toLowerCase()) : -1;
    if (index === -1) {
      node.textContent = text.slice(0, 350);
    } else {
      const start = Math.max(0, index - 20);
      const end = index + query.length;
      node.append((start ? "…" : "") + text.slice(start, index),
        element("mark", "", text.slice(index, end)), text.slice(end, end + 300));
    }
    return node;
  }

  function result(item, query) {
    const card = element("article", "annotation-result");
    card.dataset.annotationId = item.id;
    const header = element("header");
    const check = element("input");
    check.type = "checkbox";
    check.value = item.id;
    check.setAttribute("aria-label", "选择《" + item.document_name + "》第 " + item.page + " 页标注");
    check.onchange = () => {
      if (check.checked) selected.add(item.id);
      else selected.delete(item.id);
      syncSelection();
    };
    const heading = element("h2");
    heading.title = item.document_name;
    heading.append(icon("file"), excerpt(element("span"), item.document_name, query));
    header.append(heading, check);
    const meta = element("div", "annotation-result-meta");
    const kind = item.stale ? "旧译本" : item.kind === "mono" ? "译文" : "原文";
    const time = element("time", "", timestamp.format(new Date(item.updated_at)));
    time.dateTime = item.updated_at;
    meta.append(element("span", item.stale ? "stale" : "", kind + " · 第 " + item.page + " 页"), time);
    card.append(header, meta, excerpt(element("blockquote"), item.quote, query));

    const actions = element("footer");
    if (item.personal_note) {
      card.append(excerpt(element("p", "annotation-result-note"), item.personal_note, query));
      const note = button("查看想法", "button quiet small", () => openAnnotation(item, "personal"));
      note.dataset.openMode = "personal";
      actions.append(note);
    }
    if (item.turn_count) {
      const preview = element("p", "annotation-result-chat");
      preview.append(element("strong", "", "AI 问答 · " + item.turn_count + " 轮"));
      if (item.match_text) preview.append("　", excerpt(element("span"), item.match_text, query));
      card.append(preview);
      const chat = button("继续追问", "button quiet small", () => openAnnotation(item, "chat"));
      chat.dataset.openMode = "chat";
      actions.append(chat);
    }
    const labels = element("div", "annotation-result-tags");
    for (const tag of item.tags) {
      const chip = button("", "annotation-tag", () => {
        const option = Array.from(tags.options).find(o => o.value.toLowerCase() === tag.toLowerCase());
        if (!option) tags.add(tagOption(tag));
        tags.value = tags.value.toLowerCase() === tag.toLowerCase() ? "" : option?.value || tag;
        tags.dispatchEvent(new Event("change"));
        tools.scrollIntoView({block: "nearest"});
      });
      chip.setAttribute("aria-pressed", String(tag.toLowerCase() === tags.value.toLowerCase()));
      labels.append(excerpt(chip, tag, query));
    }
    const edit = button("编辑标签", "edit-annotation-tags", () => editTags(item, updated => {
      const active = criteria();
      const staysTagged = active.untagged ? !updated.tags.length
        : !active.tag || updated.tags.some(tag => tag.toLowerCase() === active.tag.toLowerCase());
      const matches = !active.q || [item.document_name, item.quote, updated.personal_note, item.match_text, ...updated.tags]
        .some(text => text.toLowerCase().includes(active.q.toLowerCase()));
      if (!staysTagged || !matches) selected.delete(item.id);
      if (center.hidden) return;
      refreshFilters();
      load(offset);
    }));
    labels.append(edit);
    card.append(labels);
    const open = button(item.stale ? "查看旧标注" : "定位标注", "button small open-annotation",
      () => openAnnotation(item, item.stale ? undefined : "locate"));
    open.append(icon("arrow"));
    actions.append(open);
    card.append(actions);
    return card;
  }

  function paginate(total) {
    pages.hidden = total <= pageSize;
    if (pages.hidden) return;
    const previous = button("上一页", "button small", () => load(offset - pageSize, true));
    const next = button("下一页", "button small", () => load(offset + pageSize, true));
    previous.disabled = offset === 0;
    next.disabled = offset + pageSize >= total;
    pages.replaceChildren(previous, element("span", "", (1 + offset / pageSize) + " / " + Math.ceil(total / pageSize)), next);
  }

  function cancel() {
    clearTimeout(timer);
    request?.abort();
  }

  async function load(start, scroll = false) {
    cancel();
    request = new AbortController();
    const {signal} = request;
    offset = start;
    const active = criteria();
    const params = new URLSearchParams({...active, limit: pageSize, offset});
    for (const tab of filters.children) {
      const selected = tab.dataset.annotationType === type;
      tab.classList.toggle("active", selected);
      tab.setAttribute("aria-pressed", String(selected));
    }
    if (scroll) tools.scrollIntoView({block: "start"});
    status.textContent = "正在读取标注…";
    exportLabel.textContent = "导出 Markdown";
    results.replaceChildren();
    syncSelection();
    pages.hidden = true;
    try {
      const {annotations, total} = await api("/api/annotations?" + params, "GET", undefined, {signal});
      if (signal.aborted) return;
      // Deleting the last entry on a page can shrink the list while away.
      if (offset && offset >= total) return load(Math.max(0, Math.ceil(total / pageSize) - 1) * pageSize);
      if (!total) {
        status.textContent = active.q || active.tag || active.untagged || active.document_id
          ? "没有匹配的标注，试试其他筛选条件。" : type === "all"
          ? "还没有保存的标注。在 PDF 中选中文字，写下想法或保存 AI 问答后，就能在这里查看。"
          : "暂无已保存的" + types[type] + "。";
        return;
      }
      status.textContent = "共 " + total + " 条标注 · 最近更新";
      exportLabel.textContent = "导出 Markdown（" + total + " 条）";
      results.replaceChildren(...annotations.map(item => result(item, active.q)));
      syncSelection();
      paginate(total);
    } catch (error) {
      if (signal.aborted) return;
      status.textContent = "读取标注失败。" + error.message;
      results.append(button("重新加载", "button small", () => load(offset)));
    }
  }

  function searchAfterInput(event) {
    cancel();
    selected.clear();
    status.textContent = "正在搜索标注…";
    exportLabel.textContent = "导出 Markdown";
    results.replaceChildren();
    pages.hidden = true;
    syncSelection();
    if (!event.isComposing) timer = setTimeout(() => load(0), 250);
  }
  input.addEventListener("input", searchAfterInput);
  input.addEventListener("compositionend", searchAfterInput);
  input.addEventListener("keydown", event => {
    if (event.key === "Enter" && !event.isComposing) load(0);
  });
  return {
    enter() {
      refreshFilters();
      load(offset);
    },
    leave() {
      cancel();
      filterRequest?.abort();
      exporting?.abort();
      exporting = null;
      results.replaceChildren();
    },
  };
}
