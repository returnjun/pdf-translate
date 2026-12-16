const endpoint = "/api/paper-analyses";
const letters = "ABCD";
const dateFormat = new Intl.DateTimeFormat("zh-CN", {dateStyle: "medium", timeStyle: "short"});
const notice = "生成时会把从原文 PDF 提取的文本发给已配置的模型。长文会节选，模型服务可能收费。";

function documentPaths(documents, folders) {
  const byId = new Map(folders.map(folder => [folder.id, folder]));
  const paths = new Map();
  const namesInFolder = new Map();
  for (const doc of documents) {
    const names = [];
    let folder = byId.get(doc.folder_id);
    while (folder && names.length < byId.size) {
      names.unshift(folder.name);
      folder = byId.get(folder.parent_id);
    }
    const path = ["我的文库", ...names].join(" / ");
    paths.set(doc.id, path);
    const key = path + " / " + doc.name;
    const first = namesInFolder.get(key);
    if (first) {
      paths.set(first, path + " · " + first.slice(0, 8));
      paths.set(doc.id, path + " · " + doc.id.slice(0, 8));
    } else namesInFolder.set(key, doc.id);
  }
  return paths;
}

export function createPaperAnalysis({api, element, icon}) {
  const dialog = element("dialog");
  dialog.id = "paper-analysis";
  dialog.setAttribute("aria-labelledby", "paper-title");
  dialog.setAttribute("closedby", "any");
  const head = element("header", "paper-head");
  const title = element("h2");
  title.id = "paper-title";
  const back = button("paper-back", "重选论文", compare, "small quiet");
  back.prepend(icon("back"));
  const dismiss = button("paper-close", "", close, "icon-only quiet");
  dismiss.setAttribute("aria-label", "关闭");
  dismiss.append(icon("close"));
  head.append(title, back, dismiss);
  const body = element("div", "paper-body");
  const footer = element("footer", "paper-footer");
  dialog.append(head, body, footer);
  document.body.append(dialog);
  const selected = new Set();
  let controller, timer;

  function button(id, text, action, style = "primary") {
    const node = element("button", "button " + style, text);
    node.type = "button";
    if (id) node.id = id;
    node.onclick = action;
    return node;
  }

  function stop() {
    clearTimeout(timer);
    controller?.abort();
  }

  function close() {
    stop();
    dialog.close();
  }

  // Keep the library's parent-folder keyboard shortcuts out of this dialog.
  dialog.addEventListener("keydown", event => event.stopPropagation());
  dialog.addEventListener("close", () => { if (!dialog.open) stop(); });

  function start(mode) {
    stop();
    controller = new AbortController();
    dialog.dataset.mode = mode;
    title.textContent = mode === "read" ? "AI 论文精读" : "多论文对比";
    back.hidden = mode !== "compare";
    body.replaceChildren(element("p", "muted paper-loading", mode === "picker" ? "正在读取文库…" : "正在读取报告…"));
    footer.replaceChildren();
    if (!dialog.open) dialog.showModal();
    dismiss.focus();
    return controller.signal;
  }

  async function compare() {
    const signal = start("picker");
    try {
      const [{documents}, {folders}] = await Promise.all(
        ["/api/documents", "/api/folders"].map(path => api(path, "GET", undefined, {signal})));
      if (!signal.aborted) picker(documents, documentPaths(documents, folders));
    } catch (error) {
      if (signal.aborted) return;
      body.replaceChildren(element("p", "paper-error", error.message));
      footer.append(button("", "重新加载", compare));
    }
  }

  function picker(documents, paths) {
    const byId = new Map(documents.map(doc => [doc.id, doc]));
    for (const id of selected) if (!byId.has(id)) selected.delete(id);
    const hint = element("p", "muted", "选择 2–4 篇论文，可以跨文件夹对比研究问题、方法、实验结果和局限。");
    const search = element("label", "search");
    const input = element("input");
    input.type = "search";
    input.id = "paper-search";
    input.placeholder = "搜索论文或文件夹";
    input.setAttribute("aria-label", input.placeholder);
    search.append(icon("search"), input);
    const list = element("div");
    list.id = "paper-options";
    const chosen = element("div", "paper-chosen");
    const count = element("p", "muted");
    count.setAttribute("role", "status");
    const next = button("paper-view-selection", "查看对比", () => {
      show([...selected].map(id => byId.get(id)), paths);
    });
    next.append(icon("arrow"));
    const checks = new Map();
    const empty = element("p", "muted paper-loading", documents.length ? "未找到匹配的论文。" : "文库里还没有论文。");
    for (const doc of documents) {
      const label = element("label", "paper-option");
      const check = element("input");
      check.type = "checkbox";
      check.value = doc.id;
      check.onchange = () => {
        if (check.checked) selected.add(doc.id);
        else selected.delete(doc.id);
        update();
      };
      const text = element("span", "paper-option-text");
      text.append(element("strong", "", doc.name), element("small", "", paths.get(doc.id) + " · " + doc.page_count + " 页"));
      label.append(check, text);
      list.append(label);
      checks.set(doc.id, check);
    }
    list.append(empty);

    function update() {
      count.textContent = "已选 " + selected.size + " / 4 篇";
      next.disabled = selected.size < 2;
      for (const [id, check] of checks) {
        check.checked = selected.has(id);
        check.disabled = !check.checked && selected.size >= 4;
      }
      chosen.replaceChildren(...[...selected].map((id, index) => {
        const doc = byId.get(id);
        const remove = button("", "", () => {
          selected.delete(id);
          update();
          input.focus();
        }, "small");
        remove.title = paths.get(id) + " / " + doc.name;
        remove.setAttribute("aria-label", "移除 " + doc.name);
        remove.append(element("b", "", letters[index]), element("span", "", doc.name), icon("close"));
        return remove;
      }));
    }

    input.oninput = () => {
      const key = input.value.trim().toLowerCase();
      let matches = 0;
      for (const doc of documents) {
        const match = (paths.get(doc.id) + " / " + doc.name).toLowerCase().includes(key);
        checks.get(doc.id).parentElement.hidden = !match;
        if (match) matches++;
      }
      empty.hidden = matches > 0;
    };
    empty.hidden = documents.length > 0;
    body.replaceChildren(hint, search, chosen, list);
    footer.append(count, next);
    update();
    input.focus();
  }

  function sources(cell, doc) {
    const content = element("div", "paper-cell");
    content.append(element("p", "", cell.text));
    for (const page of cell.pages) {
      const link = element("a", "paper-source", "第 " + page + " 页");
      link.href = "#doc/" + encodeURIComponent(doc.id) + "?page=" + page;
      link.target = "_blank";
      link.rel = "noopener";
      link.title = "在新标签页打开 " + doc.name + " 第 " + page + " 页";
      link.append(icon("external"));
      content.append(link);
    }
    return content;
  }

  function matrix(rows, docs) {
    const table = element("table", "paper-matrix");
    table.dataset.count = docs.length;
    table.setAttribute("aria-label", "逐项对比");
    const heading = table.createTHead().insertRow();
    heading.append(element("th", "", "对比维度"));
    function label(node, i) {
      node.append(element("b", "paper-letter", letters[i]), docs[i].name);
      return node;
    }
    docs.forEach((doc, i) => {
      const th = element("th");
      th.scope = "col";
      th.title = doc.name;
      th.append(label(element("span", "paper-col-name"), i));
      heading.append(th);
    });
    const tbody = table.createTBody();
    for (const row of rows) {
      const tr = tbody.insertRow();
      const dimension = element("th", "", row.title);
      dimension.scope = "row";
      tr.append(dimension);
      row.cells.forEach((cell, i) => {
        const mobileName = label(element("strong", "paper-mobile-name"), i);
        tr.insertCell().append(mobileName, sources(cell, docs[i]));
      });
    }
    return table;
  }

  function reportContent(report, docs) {
    const article = element("article");
    article.id = "paper-report";
    const overview = element("section", "paper-overview");
    const multi = docs.length > 1;
    overview.append(element("h3", "", multi ? "对比概览" : "论文概览"), element("p", "", report.overview));
    article.append(overview);
    if (multi) article.append(matrix(report.rows, docs));
    else {
      for (const row of report.rows) {
        const section = element("section", "paper-section");
        section.append(element("h3", "", row.title), sources(row.cells[0], docs[0]));
        article.append(section);
      }
    }
    for (const insight of report.insights) {
      const section = element("section", "paper-section paper-insight");
      section.append(element("h3", "", insight.title), element("p", "", insight.text));
      article.append(section);
    }
    return article;
  }

  function documentsList(docs, paths, coverage) {
    const list = element("div", "paper-documents");
    docs.forEach((doc, i) => {
      const item = element("div");
      if (docs.length > 1) item.append(element("b", "paper-letter", letters[i]));
      const name = element("strong", "", doc.name);
      if (docs.some(other => other.id !== doc.id && other.name === doc.name)) {
        name.append(element("small", "", " · " + paths.get(doc.id)));
      }
      let info = doc.page_count + " 页";
      if (coverage) {
        const {truncated, pages} = coverage[i];
        info = (truncated ? "节选 " : "提取 ") + pages.length + " / " + info;
      }
      item.append(name, element("small", "", info));
      list.append(item);
    });
    return list;
  }

  function show(docs, paths) {
    const multi = docs.length > 1;
    const signal = start(multi ? "compare" : "read");
    const ids = docs.map(doc => doc.id);
    const query = new URLSearchParams(ids.map(id => ["document_id", id]));
    const status = element("div", "paper-status");
    status.setAttribute("role", "status");
    const details = element("div");
    const generate = button("paper-generate", "", () => load(true));
    const retry = button("", "重新读取", () => load());
    body.replaceChildren(status, details);
    let previous;

    function render(analysis) {
      const running = analysis?.status === "running";
      const failed = analysis?.status === "failed";
      const report = analysis?.report;
      const papers = analysis?.documents || docs;
      const caption = element("p", "muted");
      if (running && status.querySelector(".paper-progress") && previous?.message === analysis.message) {
        timer = setTimeout(() => load(), 2000);
        return;
      }
      if (running) {
        const progress = element("div", "paper-progress");
        progress.append(element("progress"), element("span", "", analysis.message || "模型正在分析论文…"));
        status.replaceChildren(progress);
        caption.textContent = "可以先关闭窗口，稍后重新打开查看结果。";
      } else if (failed) {
        status.replaceChildren(element("p", "paper-error", analysis.message || "本次生成失败，请重试。"));
      } else status.replaceChildren();

      details.replaceChildren(documentsList(papers, paths, report?.coverage));
      if (report) {
        const when = dateFormat.format(new Date(analysis.updated_at));
        const version = running || failed ? "上次报告 · " : "";
        details.append(element("p", "paper-meta", version + analysis.model + " · " + when + " · 点击页码核对原文"),
          reportContent(report, papers));
      } else if (!analysis) {
        details.append(element("p", "paper-intro", multi
          ? "按研究问题、方法、创新、实验设计、结果和局限逐项对比，归纳共性、分歧和适用场景。生成后可点击页码核对原文。"
          : "梳理研究问题与创新，拆解方法和实验，评估结论的证据与局限，提出值得追问的问题。生成后可点击页码核对原文。"));
      }
      previous = analysis;
      if (!running) {
        caption.textContent = report ? "重新生成会再次将原文文本发给已配置的模型。" : notice;
        generate.disabled = false;
        generate.textContent = failed ? "重试生成" : report ? "重新生成" : multi ? "生成对比" : "生成精读";
      }
      footer.replaceChildren(caption);
      if (running) timer = setTimeout(() => load(), 2000);
      else footer.append(generate);
    }

    async function load(submit = false) {
      clearTimeout(timer);
      generate.disabled = retry.disabled = true;
      if (submit || !previous) status.replaceChildren(element("p", "muted", submit ? "正在提交…" : "正在读取报告…"));
      try {
        const {analysis} = submit
          ? await api(endpoint, "POST", {document_ids: ids}, {signal})
          : await api(endpoint + "?" + query, "GET", undefined, {signal});
        if (!signal.aborted) render(analysis);
      } catch (error) {
        if (signal.aborted) return;
        status.replaceChildren(element("p", "paper-error", error.message));
        retry.disabled = false;
        footer.replaceChildren(retry);
      }
    }
    load();
  }

  return {read: doc => show([doc]), compare, close};
}
