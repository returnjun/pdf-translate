// node server/tests/annotation_browser.cjs "http://127.0.0.1:8890/#doc/<id>" [screenshot.png]
// node server/tests/annotation_browser.cjs "http://127.0.0.1:8890/#doc/<id>" --stale <annotationId>
// Requires a translated, selectable PDF and a configured live model.
const assert = require("node:assert/strict");
const { randomBytes } = require("node:crypto");
const { chromium } = require("playwright");

const url = new URL(process.argv[2]);
const docId = /^#doc\/([a-f0-9]{32})$/.exec(url.hash)?.[1];
assert(docId, "Pass the reader URL of the document to test");
const base = "/api/documents/" + docId + "/annotations";

function responseOf(page, path, method) {
  return page.waitForResponse(response => new URL(response.url()).pathname === path &&
    response.request().method() === method, {timeout: 150000});
}

async function body(response, status) {
  const json = await response.json();
  assert.equal(response.status(), status, json.error || response.statusText());
  return json;
}

// Measure real PDF text and drag over it with the mouse. Avoid existing marks so
// this run never opens somebody else's thread when the saved mark is revisited.
function availableText({kind, selectionLength}) {
  const viewer = document.querySelector("#viewer").getBoundingClientRect();
  for (const paper of document.querySelectorAll('.pdf-paper[data-kind="' + kind + '"]')) {
    const occupied = [...paper.querySelectorAll(".pdf-annotation-mark")].map(mark => mark.getBoundingClientRect());
    for (const span of paper.querySelectorAll(".pdf-text-layer span")) {
      const text = span.firstChild;
      if (text?.nodeType !== Node.TEXT_NODE || text.length < 3 || span.dir === "rtl") continue;
      for (let i = 0; i < text.length - 2; i += 12) {
        const range = document.createRange();
        range.setStart(text, i);
        range.setEnd(text, Math.min(i + selectionLength, text.length));
        const box = range.getBoundingClientRect();
        if (box.width < box.height || box.left < viewer.left + 2 || box.right > viewer.right - 4 ||
            box.top < viewer.top + 2 || box.bottom > viewer.bottom - 4 || !range.toString().trim()) continue;
        if (occupied.some(r => r.left < box.right && r.right > box.left && r.top < box.bottom && r.bottom > box.top)) continue;
        // Chromium mouse events use integral CSS pixels while PDF glyph bounds
        // are fractional. Begin and end inside the glyph run at real caret stops.
        const left = Math.ceil(box.left + .25), right = Math.floor(box.right - .25);
        const y = Math.floor((box.top + box.bottom) / 2);
        const start = document.caretPositionFromPoint(left, y), end = document.caretPositionFromPoint(right, y);
        if (start?.offsetNode !== text || end?.offsetNode !== text ||
            start.offset !== range.startOffset || end.offset !== range.endOffset) continue;
        return {left, right, y, quote: range.toString().trim(), page: Number(paper.dataset.page)};
      }
    }
  }
  return null;
}

async function beginThread(page, kind, pageCount, action = "问 AI", selectionLength = 18) {
  const jump = page.locator("#page-number");
  let target;
  for (let pageNumber = 1; pageNumber <= pageCount; pageNumber++) {
    await jump.fill(String(pageNumber));
    await jump.press("Enter");
    const ready = page.locator('.pdf-paper[data-kind="' + kind + '"][data-page="' + pageNumber + '"] canvas').first();
    await ready.waitFor({timeout: 45000});
    const handle = await page.waitForFunction(availableText, {kind, selectionLength}, {timeout: 1500}).catch(e => {
      if (e.name !== "TimeoutError") throw e;
      return null;
    });
    if (handle) {
      target = await handle.jsonValue();
      await handle.dispose();
      break;
    }
  }
  assert(target, "Document needs visible, selectable text on the " + kind + " side");
  await page.mouse.move(target.left, target.y);
  await page.mouse.down();
  await page.mouse.move(target.right, target.y, {steps: 10});
  await page.mouse.up();
  const ask = page.getByRole("button", {name: action, exact: true});
  const native = await page.evaluate(({left, right, y}) => {
    const selection = document.getSelection();
    const hit = x => {
      const element = document.elementFromPoint(x, y);
      const caret = document.caretPositionFromPoint(x, y);
      return {element: element?.tagName, class: element?.className,
        text: caret?.offsetNode?.textContent?.slice(0, 40), offset: caret?.offset};
    };
    return {quote: selection.toString().trim(), start: hit(left), end: hit(right)};
  }, target);
  assert.equal(native.quote, target.quote, "Physical selection differs from measured glyphs: " + JSON.stringify({target, native}));
  await ask.waitFor();
  await ask.click();
  const card = page.locator("#annotation-card");
  assert.equal(await card.locator("blockquote").innerText(), target.quote);
  return target;
}

async function renderedAnswer(locator, source) {
  await locator.waitFor();
  const matches = await locator.evaluate(async (answer, markdown) => {
    const {renderMarkdown} = await import("/webui/annotation-markdown.js");
    const expected = document.createElement("div");
    expected.append(renderMarkdown(markdown));
    return answer.hasChildNodes() && answer.innerHTML === expected.innerHTML;
  }, source);
  assert(matches, "Displayed answer must render this exact turn's API Markdown");
}

async function clickOutside(page) {
  const viewer = await page.locator("#viewer").boundingBox();
  await page.mouse.click(viewer.x + 2, viewer.y + 25);
}

async function openFromList(page, id) {
  await page.locator("#annotation-list").click();
  const reading = responseOf(page, base + "/" + id, "GET");
  await page.locator('#annotation-index button[data-annotation-id="' + id + '"]').click();
  const {annotation} = await body(await reading, 200);
  await renderedAnswer(page.locator("#annotation-card .annotation-answer").last(), annotation.turns.at(-1).answer);
  return annotation;
}

function assertCardAt(actual, expected) {
  for (const key of ["x", "y", "width", "height"]) {
    assert(Math.abs(actual[key] - expected[key]) <= 1, `${key}: expected ${expected[key]}, got ${actual[key]}`);
  }
}

async function moveCard(page, target) {
  const card = page.locator("#annotation-card");
  const heading = await card.locator(".annotation-head h2").boundingBox();
  const grip = {x: Math.round(heading.x + heading.width / 2), y: Math.round(heading.y + heading.height / 2)};
  await page.mouse.move(grip.x, grip.y);
  await page.mouse.down();
  await page.mouse.move(...target(grip), {steps: 10});
  await page.mouse.up();
  return card.boundingBox();
}

async function checkCardMovement(page, minTravel = {x: 100, y: 70}) {
  const card = page.locator("#annotation-card"), viewer = await page.locator("#viewer").boundingBox();
  const before = await card.boundingBox();
  const input = card.getByRole("textbox", {name: "向 AI 提问"});
  await input.fill("尚未发送的问题");
  const upper = await moveCard(page, () => [1, 1]);
  const viewport = page.viewportSize();
  const lower = await moveCard(page, () => [viewport.width - 2, viewport.height - 2]);
  assert(upper.x >= viewer.x - 1 && upper.x <= viewer.x + 16, "Left border must stop inside the reader");
  assert(upper.y >= viewer.y - 1 && upper.y <= viewer.y + 16, "Top border must stop inside the reader");
  const rightGap = viewer.x + viewer.width - (lower.x + lower.width);
  const bottomGap = viewer.y + viewer.height - (lower.y + lower.height);
  assert(rightGap >= -1 && rightGap <= 16 && bottomGap >= -1 && bottomGap <= 16, "Right and bottom borders must stay inside the reader");
  const horizontal = lower.x - upper.x, vertical = lower.y - upper.y;
  assert(horizontal >= minTravel.x && vertical >= minTravel.y, `Title drag moved ${horizontal} × ${vertical} pixels`);
  const dx = -Math.min(100, minTravel.x), dy = -Math.min(50, minTravel.y);
  const moved = await moveCard(page, grip => [grip.x + dx, grip.y + dy]);
  assertCardAt(moved, {...before, x: lower.x + dx, y: lower.y + dy});
  assert.equal(await input.inputValue(), "尚未发送的问题");
  console.log(JSON.stringify({viewport, titleDragTravel: {horizontal, vertical}, width: moved.width, height: moved.height}));
  return moved;
}

async function checkEditorAndResize(page) {
  const card = page.locator("#annotation-card");
  const input = card.getByRole("textbox", {name: "向 AI 提问"});
  await input.fill("第一行");
  await input.press("Shift+Enter");
  assert.equal(await input.inputValue(), "第一行\n");
  // Reproduce the composition/Enter event ordering used to commit a Chinese candidate.
  await input.dispatchEvent("compositionstart");
  await input.press("Enter");
  await input.dispatchEvent("compositionend");
  assert(await input.isEnabled(), "Committing an IME candidate must leave the composer open");
  await input.fill("");
  const viewer = await page.locator("#viewer").boundingBox();
  const start = await card.boundingBox();
  assert(start.width >= 475 && start.height >= 450, "Desktop dialog should be large enough for reading");
  const growLeft = start.x - viewer.x > viewer.x + viewer.width - start.x - start.width;
  const edge = card.locator(growLeft ? '[data-edge="w"]' : '[data-edge="e"]');
  const grip = await edge.boundingBox();
  const x = grip.x + grip.width / 2, y = grip.y + grip.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + (growLeft ? -70 : 70), y, {steps: 8});
  await page.mouse.up();
  const resized = await card.boundingBox();
  assert(resized.width >= start.width + 65, "Dragging a side border must widen the dialog");
  return {defaultWidth: start.width, defaultHeight: start.height, resizedWidth: resized.width};
}

async function question(page, text, annotationId, created) {
  const card = page.locator("#annotation-card");
  const input = card.getByRole("textbox", {name: "向 AI 提问"});
  await input.fill(text);
  // Register both listeners before sending. A fast local model can finish before
  // the test framework has read the preceding draft creation response.
  const turns = page.waitForResponse(response => {
    const path = new URL(response.url()).pathname;
    return response.request().method() === "POST" && path.startsWith(base + "/") && path.endsWith("/turns");
  }, {timeout: 150000});
  const create = !annotationId && responseOf(page, base, "POST").then(async result => {
    const {annotation} = await body(result, 201);
    annotationId = annotation.id;
    created.add(annotationId);
  });
  const [response] = await Promise.all([turns, create, input.press("Enter")]);
  assert.equal(new URL(response.url()).pathname, base + "/" + annotationId + "/turns");
  const {annotation} = await body(response, 200);
  const last = annotation.turns.at(-1);
  assert.equal(last.question, text);
  assert(last.answer.trim(), "Expected a real model answer");
  await renderedAnswer(card.locator(".annotation-answer").nth(annotation.turns.length - 1), last.answer);
  return annotation;
}

// Compare the saved highlight with the actual text after changing the page crop,
// reading mode and zoom. Presence of a colored rectangle alone is insufficient.
async function alignedMark(page, note) {
  const mark = page.locator('.pdf-annotation-mark[data-annotation-id="' + note.id + '"]').first();
  await mark.scrollIntoViewIfNeeded();
  await page.waitForFunction(({kind, page, quote, id}) => {
    const paper = document.querySelector('.pdf-paper[data-kind="' + kind + '"][data-page="' + page + '"]');
    const mark = paper?.querySelector('.pdf-annotation-mark[data-annotation-id="' + id + '"]');
    if (!mark) return false;
    const box = mark.getBoundingClientRect();
    for (const span of paper.querySelectorAll(".pdf-text-layer span")) {
      const text = span.firstChild;
      if (text?.nodeType !== Node.TEXT_NODE) continue;
      const index = text.nodeValue.indexOf(quote);
      if (index < 0) continue;
      const range = document.createRange();
      range.setStart(text, index);
      range.setEnd(text, index + quote.length);
      const glyphs = range.getBoundingClientRect();
      const centerX = glyphs.left + glyphs.width / 2, centerY = glyphs.top + glyphs.height / 2;
      if (box.left <= centerX && centerX <= box.right && box.top <= centerY && centerY <= box.bottom &&
          Math.abs(box.height - glyphs.height) <= Math.max(3, glyphs.height * .15)) return true;
    }
    return false;
  }, {kind: note.kind, page: note.page, quote: note.quote, id: note.id});
  return mark;
}

async function checkStale(page, api, doc, id) {
  assert(/^[a-f0-9]{32}$/.test(id || ""), "Pass the saved annotation ID belonging to the old translation");
  const path = base + "/" + id;
  const {annotation: before} = await body(await api.get(new URL(path, url).href), 200);
  assert(before.saved && before.kind === "mono" && before.stale && before.revision !== doc.mono_revision,
    "Use an already-retranslated document and a saved annotation from its previous translation");
  assert(before.turns.length, "The old conversation must have history");
  await page.goto(url.href);
  for (const mode of ["mono", "dual"]) {
    await page.locator('[data-mode="' + mode + '"]').click();
    await page.locator('.pdf-paper[data-kind="mono"] canvas').first().waitFor({timeout: 45000});
    await page.locator("#page-number").fill(String(before.page));
    await page.locator("#page-number").press("Enter");
    await page.locator('.pdf-paper[data-kind="mono"][data-page="' + before.page + '"] canvas').first().waitFor();
    assert.equal(await page.locator('.pdf-annotation-mark[data-annotation-id="' + id + '"]').count(), 0,
      "Old coordinates must never be painted on a newly translated PDF");
  }
  await page.locator("#annotation-list").click();
  const item = page.locator('#annotation-index button[data-annotation-id="' + id + '"]');
  await item.waitFor();
  assert((await item.textContent()).includes("旧译本"));
  const reading = responseOf(page, path, "GET");
  await item.click();
  await body(await reading, 200);
  const card = page.locator("#annotation-card");
  await card.locator(".annotation-answer").last().waitFor();
  assert.match(await card.innerText(), /旧译本/);
  assert.equal(await card.locator(".annotation-quote").textContent(), before.quote);
  const answers = card.locator(".annotation-answer");
  assert.equal(await answers.count(), before.turns.length);
  for (const [index, turn] of before.turns.entries()) await renderedAnswer(answers.nth(index), turn.answer);
  const follow = await question(page, "请结合保存的这段摘录，用一句中文概括其含义。", id);
  assert(follow.saved && follow.stale);
  assert.equal(follow.id, id);
  assert.equal(follow.turns.length, before.turns.length + 1);
  assert.deepEqual(follow.turns.slice(0, -1), before.turns);
  assert.equal(await page.locator('.pdf-annotation-mark[data-annotation-id="' + id + '"]').count(), 0);
  console.log(JSON.stringify({staleAnnotation: id, previousRevision: before.revision, currentRevision: doc.mono_revision,
    oldHighlightCount: 0, turnsAfterRealFollowup: follow.turns.length}));
}

async function run() {
  const executablePath = process.env.PDF2ZH_TEST_BROWSER;
  const browser = await chromium.launch(executablePath ? {executablePath} : {channel: "chrome"});
  const created = new Set();
  try {
    const context = await browser.newContext({viewport: {width: 1480, height: 950}});
    const page = await context.newPage(), api = context.request;
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    if (process.argv[3] === "--personal") {
      const {checkPersonalReader} = require("./personal_reader_browser.cjs");
      await checkPersonalReader({page, api, url, base, beginThread, body, responseOf});
      assert.deepEqual(errors, []);
      return;
    }
    const request = path => api.get(new URL(path, url).href);
    const username = process.env.PDF2ZH_TEST_OWNER, password = process.env.PDF2ZH_TEST_OWNER_PASSWORD;
    if (username && password) {
      await body(await api.post(new URL("/api/login", url).href, {data: {username, password}}), 200);
    }
    const {document: doc} = await body(await request("/api/documents/" + docId), 200);
    if (process.argv[3] === "--history") {
      const id = process.argv[4];
      const {annotation} = await body(await request(base + "/" + id), 200);
      assert.equal(annotation.turns.length, 11);
      assert(annotation.summary_through > 0);
      const code = /SOLAR-[0-9A-F]+/.exec(annotation.turns[0].question)[0];
      await page.goto(url.href);
      await page.locator("#annotation-list").click();
      await page.locator('#annotation-index [data-annotation-id="' + id + '"]').click();
      const visible = page.locator("#annotation-card .annotation-turn");
      await visible.nth(10).waitFor();
      assert.equal(await visible.count(), 11);
      for (const [index, turn] of annotation.turns.entries()) {
        await renderedAnswer(visible.nth(index).locator(".annotation-answer"), turn.answer);
      }
      const follow = await question(page, "首次约定的实验组代号是什么？只回答代号。", id, created);
      assert.equal(follow.turns.length, 12);
      assert(follow.turns.at(-1).answer.includes(code));
      assert.deepEqual(errors, []);
      console.log("Browser re-opened all 11 turns, verified the twelfth reply recalled the summarized code.");
      return;
    }
    assert(doc.has_mono && doc.has_dual && doc.mono_revision, "Use a completed bilingual document");
    if (process.argv[3] === "--stale") {
      await checkStale(page, api, doc, process.argv[4]);
      assert.deepEqual(errors, []);
      return;
    }
    try {
      await page.goto(url.href);
      await page.locator('[data-mode="dual"]').click();
      const selection = await beginThread(page, "mono", doc.page_count);
      const dimensions = await checkEditorAndResize(page);
      const draftPosition = await checkCardMovement(page);
      const token = randomBytes(6).toString("hex").toUpperCase();
      const firstQuestion = "请按 Markdown 格式回答。第一段只写 **阅读要点**，空一行后写两个以「- 」开头的无序列表项。" +
        "第一项用一句中文解释摘录，第二项原样写出我们本轮约定的代号 " + token + "。请直接输出，不加代码围栏。";
      const note = await question(page, firstQuestion, null, created);
      assert.equal(note.kind, "mono");
      assert.equal(note.revision, doc.mono_revision);
      assert.equal(note.page, selection.page);
      assert.equal(note.quote, selection.quote);
      assert.equal(note.saved, false);
      assert(note.rects.length && note.rects.every(([x0,y0,x1,y1]) => 0 <= x0 && x0 < x1 && x1 <= 1 &&
        0 <= y0 && y0 < y1 && y1 <= 1));
      const card = page.locator("#annotation-card"), path = base + "/" + note.id;
      assertCardAt(await card.boundingBox(), draftPosition);
      const firstAnswer = card.locator(".annotation-answer").first();
      assert(note.turns[0].answer.includes(token));
      assert.equal(await firstAnswer.locator("strong").first().innerText(), "阅读要点");
      assert(await firstAnswer.locator("ul > li").count() >= 2, "Markdown list items must appear as a semantic list");
      await clickOutside(page);
      await card.getByText("要保留这段问答吗？", {exact: true}).waitFor();
      const saving = responseOf(page, path + "/save", "POST");
      await card.getByRole("button", {name: "保存标注", exact: true}).click();
      assert.equal((await body(await saving, 200)).annotation.saved, true);
      await card.waitFor({state: "hidden"});
      assert((await body(await request(base), 200)).annotations.some(n => n.id === note.id));

      await page.reload();
      assert.deepEqual((await openFromList(page, note.id)).turns, note.turns);
      assertCardAt(await card.boundingBox(), draftPosition);
      assert.equal(await page.locator('[data-mode="mono"]').getAttribute("aria-pressed"), "true");
      await alignedMark(page, note);
      await clickOutside(page);
      await card.waitFor({state: "hidden"});
      await page.locator('[data-mode="dual"]').click();

      // A separate selection on the left of this same document must still open beside its text.
      const otherSelection = await beginThread(page, "original", doc.page_count);
      const anchored = await card.boundingBox();
      assert(anchored.x < draftPosition.x - 100, "New selection inherited another note's manual position");
      assert(otherSelection.right >= anchored.x - 20 && otherSelection.left <= anchored.x + anchored.width + 20 &&
        otherSelection.y >= anchored.y - 25 && otherSelection.y <= anchored.y + anchored.height + 25,
        "The new question must open beside the selected glyphs");
      const otherPosition = await moveCard(page, () => [1, 1]);
      const other = await question(page, "请用一句话概括这句原文。", null, created);
      const otherPath = base + "/" + other.id;
      const saveOther = responseOf(page, otherPath + "/save", "POST");
      await card.getByRole("button", {name: "保存标注", exact: true}).click();
      assert.equal((await body(await saveOther, 200)).annotation.saved, true);
      await card.getByRole("button", {name: "删除标注"}).waitFor();
      await page.reload();
      await openFromList(page, other.id);
      assertCardAt(await card.boundingBox(), otherPosition);
      await clickOutside(page);
      await card.waitFor({state: "hidden"});

      await page.setViewportSize({width: 390, height: 844});
      await openFromList(page, note.id);
      const constrained = await card.boundingBox(), reader = await page.locator("#viewer").boundingBox();
      assert(constrained.x >= reader.x && constrained.y >= reader.y &&
        constrained.x + constrained.width <= reader.x + reader.width + 1 &&
        constrained.y + constrained.height <= reader.y + reader.height + 1,
        "A remembered desktop position must remain visible on a smaller screen");
      await clickOutside(page);
      await card.waitFor({state: "hidden"});
      await page.setViewportSize({width: 1480, height: 950});
      await page.locator('[data-mode="dual"]').click();
      await page.locator("#dual-layout").selectOption("full");
      const zoom = page.locator("#zoom");
      await zoom.fill("125");
      await zoom.press("Enter");
      const mark = await alignedMark(page, note);
      assert.equal(await page.locator('.pdf-paper[data-kind="original"] [data-annotation-id="' + note.id + '"]').count(), 0);
      const box = await mark.boundingBox();
      const reopening = responseOf(page, path, "GET");
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      await body(await reopening, 200);
      await card.getByRole("textbox").waitFor();
      assertCardAt(await card.boundingBox(), draftPosition);
      await checkCardMovement(page);
      const savedPosition = await moveCard(page, grip => [grip.x - 140, grip.y - 24]);
      assert(Math.abs(savedPosition.x - draftPosition.x) > 100, "The updated position must differ from the first save");
      const follow = await question(page, "只回答上一次对话中我们约定的代号。", note.id, created);
      assertCardAt(await card.boundingBox(), savedPosition);
      assert.equal(follow.turns.length, 2);
      assert(follow.turns[1].answer.toUpperCase().includes(token), "The model must recall the prior turn's unique code");
      if (process.argv[3]) await page.screenshot({path: process.argv[3]});
      console.log(JSON.stringify({document: docId, annotation: note.id, page: note.page, kind: note.kind,
        firstAnswerChars: note.turns[0].answer.length, secondAnswerChars: follow.turns[1].answer.length,
        contextRecalled: true, matchedHighlightAtZoom: 125, markdownBoldAndList: true, enterSent: true,
        titleDragWithinReader: true, firstSavedPosition: draftPosition, secondSavedPosition: otherPosition,
        newSelectionPosition: anchored, narrowReopen: constrained, positionAfterReply: savedPosition, ...dimensions}));
      await page.reload();
      await openFromList(page, other.id);
      assertCardAt(await card.boundingBox(), otherPosition);
      await clickOutside(page);
      await card.waitFor({state: "hidden"});
      assert.deepEqual((await openFromList(page, note.id)).turns, follow.turns);
      assertCardAt(await card.boundingBox(), savedPosition);
      await card.getByRole("textbox", {name: "向 AI 提问"}).fill(
        "请从背景、关键概念、适用条件、具体例子四方面解释这段摘录，每方面写一个约一百字的自然段。");
      const inFlight = responseOf(page, path + "/turns", "POST");
      const started = page.waitForRequest(r => new URL(r.url()).pathname === path + "/turns" && r.method() === "POST");
      await card.getByRole("button", {name: "发送", exact: true}).click();
      const pending = await started;
      await card.getByRole("button", {name: "删除标注", exact: true}).click();
      const removing = responseOf(page, path, "DELETE");
      await card.getByRole("button", {name: "确认删除", exact: true}).click();
      await body(await removing, 200);
      await card.waitFor({state: "hidden"});
      const late = await inFlight;
      assert([404, 200].includes(late.status()), "Unexpected status of the real model request during deletion: " + late.status());
      if (late.status() === 200) assert.equal((await late.json()).annotation.turns.length, 3);
      const replay = await api.post(new URL(path + "/turns", url).href, {data: pending.postDataJSON()});
      await body(replay, 404);
      assert.equal((await request(path)).status(), 404);
      await mark.waitFor({state: "detached"});
      assert(!(await body(await request(base), 200)).annotations.some(n => n.id === note.id));
      const listing = responseOf(page, base, "GET");
      await page.locator("#annotation-list").click();
      await body(await listing, 200);
      assert.equal(await page.locator('#annotation-index [data-annotation-id="' + note.id + '"]').count(), 0);
      await page.getByRole("button", {name: "关闭标注列表"}).click();
      assert.equal(await card.locator(".annotation-turn").count(), 0);
      console.log(JSON.stringify({deletedDuringTurn: note.id, concurrentTurnStatus: late.status(), replayStatus: replay.status()}));
      created.delete(note.id);
      assert.equal((await api.delete(new URL(otherPath, url).href)).status(), 200);
      created.delete(other.id);

      await page.setViewportSize({width: 390, height: 844});
      await page.locator('[data-mode="original"]').click();
      await page.locator("#zoom-fit").click();
      await beginThread(page, "original", doc.page_count);
      const mobile = await card.boundingBox();
      assert(mobile.x >= 0 && mobile.x + mobile.width <= 391 && mobile.y >= 0 && mobile.y + mobile.height <= 845,
        "The question card must fit the narrow viewport");
      const mobilePosition = await checkCardMovement(page, {x: 20, y: 20});
      const draft = await question(page, "只用一句话解释这段原文。", null, created);
      assertCardAt(await card.boundingBox(), mobilePosition);
      assert.equal(draft.kind, "original");
      assert.equal(draft.saved, false);
      assert(!(await body(await request(base), 200)).annotations.some(n => n.id === draft.id));
      await clickOutside(page);
      await card.getByText("要保留这段问答吗？", {exact: true}).waitFor();
      const discarding = responseOf(page, base + "/" + draft.id, "DELETE");
      await card.getByRole("button", {name: "放弃", exact: true}).click();
      await body(await discarding, 200);
      await card.waitFor({state: "hidden"});
      assert.equal((await request(base + "/" + draft.id)).status(), 404);
      created.delete(draft.id);
      assert.deepEqual(errors, []);
      console.log("Saved annotation deleted, unsaved conversation discarded; both API reads returned 404.");
    } finally {
      for (const id of created) {
        const result = await api.delete(new URL(base + "/" + id, url).href);
        assert([200, 404].includes(result.status()), "Failed to clean up this test's annotation " + id);
      }
    }
  } finally { await browser.close(); }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
