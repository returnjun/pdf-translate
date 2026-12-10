// Run against a completed, multipage document in a running library:
// node server/tests/reader_browser.cjs "http://127.0.0.1:8890/#doc/<id>" [screenshot.png]
// Requires Playwright and Chrome. Set PDF2ZH_TEST_OWNER and PDF2ZH_TEST_OWNER_PASSWORD on an authenticated library.
const assert = require("node:assert/strict");
const { chromium } = require("playwright");

const url = new URL(process.argv[2]);
const docId = /^#doc\/([a-f0-9]{32})$/.exec(url.hash)?.[1];
assert(docId, "Pass the URL of the document reader");
const filePath = `/api/documents/${docId}/files/`;
const layoutPath = `/api/documents/${docId}/reading-layout/`;
const dpi = 2;

async function signIn(context) {
  const username = process.env.PDF2ZH_TEST_OWNER;
  const password = process.env.PDF2ZH_TEST_OWNER_PASSWORD;
  if (username || password) {
    assert(username && password, "Provide both test login credentials");
    const login = await context.request.post(new URL("/api/login", url).href, {data: {username, password}});
    assert.equal(login.status(), 200);
  }
}

// Sample the actual PDF canvas, including layouts that split a page into tiles.
// A filled, white background is insufficient evidence of rendered document content.
function inspectPage({ number, kinds, dpi }) {
  const row = document.querySelector(`.pdf-spread[data-page="${number}"]`);
  const viewer = document.querySelector("#viewer").getBoundingClientRect();
  if (!row) return null;
  const sample = document.createElement("canvas");
  sample.width = sample.height = 96;
  const ctx = sample.getContext("2d", { willReadFrequently: true });
  const papers = [];
  for (const kind of kinds) {
    const paper = row.querySelector(`.pdf-paper[data-kind="${kind}"]`);
    if (!paper) return null;
    let resolution = Infinity;
    let ink = 0;
    const box = paper.getBoundingClientRect();
    for (const canvas of paper.querySelectorAll("canvas")) {
      const rect = canvas.getBoundingClientRect();
      if (!rect.width || !rect.height || !canvas.width || !canvas.height ||
          rect.bottom <= viewer.top || rect.top >= viewer.bottom ||
          rect.right <= viewer.left || rect.left >= viewer.right) continue;
      resolution = Math.min(resolution, canvas.width / rect.width, canvas.height / rect.height);
      ctx.clearRect(0, 0, 96, 96);
      ctx.drawImage(canvas, 0, 0, 96, 96);
      const data = ctx.getImageData(0, 0, 96, 96).data;
      for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] > 128 && data[i] < 228 && data[i + 1] < 228 && data[i + 2] < 228) ink++;
      }
    }
    if (ink < 4 || !Number.isFinite(resolution) || resolution < dpi - 0.03) return null;
    papers.push({ kind, width: box.width, top: box.top, resolution, ink,
      visibleWidth: Number(paper.dataset.visibleWidth) });
  }
  return papers.length ? papers : null;
}

async function renderedPage(page, number, kinds, density = dpi) {
  const handle = await page.waitForFunction(inspectPage, { number, kinds, dpi: density }, { polling: 180 });
  try { return await handle.jsonValue(); } finally { await handle.dispose(); }
}

async function jump(page, number) {
  const input = page.locator("#page-number");
  await input.fill(String(number));
  await input.press("Enter");
  await page.waitForFunction(target => {
    const row = document.querySelector(`.pdf-spread[data-page="${target}"]`);
    const viewport = document.querySelector("#viewer").getBoundingClientRect();
    return Number(document.querySelector("#page-number").value) === target &&
      row?.getBoundingClientRect().top < viewport.bottom &&
      row.getBoundingClientRect().bottom > viewport.top;
  }, number);
}

function checkPixels(papers, density = dpi) {
  for (const paper of papers) {
    assert(paper.resolution >= density - 0.03,
      `${paper.kind}: ${paper.resolution} backing pixels per CSS pixel, expected ${density}`);
  }
  if (papers.length === 2) assert(Math.abs(papers[0].top - papers[1].top) <= 2, "Split pages are vertically misaligned");
}

async function zoomTo(page, percent) {
  const input = page.locator("#zoom");
  await input.fill(String(percent));
  await input.press("Enter");
  assert.equal(Number(await input.inputValue()), percent);
}

async function checkTextCopy(page, number, kind) {
  const paper = page.locator(`.pdf-paper[data-page="${number}"][data-kind="${kind}"]`);
  await paper.locator(".pdf-text-layer > span").first().waitFor({state: "attached"});
  // A visible page can show only a figure at the current zoom. Move to the
  // nearest real text on this page before testing a user's mouse selection.
  await paper.evaluate(sheet => {
    const view = document.querySelector("#viewer").getBoundingClientRect();
    const frame = sheet.getBoundingClientRect();
    let nearest = null, distance = Infinity;
    for (const span of sheet.querySelectorAll(".pdf-text-layer > span")) {
      if (span.textContent.trim().length < 2) continue;
      const box = span.getBoundingClientRect();
      if (!box.height || box.right <= frame.left || box.left >= frame.right ||
          box.bottom <= frame.top || box.top >= frame.bottom) continue;
      if (box.top >= view.top && box.bottom <= view.bottom &&
          box.right > view.left && box.left < view.right) return;
      const gap = Math.max(view.top - box.bottom, box.top - view.bottom, 0) +
        Math.max(view.left - box.right, box.left - view.right, 0);
      if (gap < distance) { nearest = span; distance = gap; }
    }
    nearest?.scrollIntoView({block: "center", inline: "nearest"});
  });
  const handle = await page.waitForFunction(({number, kind}) => {
    const paper = document.querySelector(`.pdf-paper[data-page="${number}"][data-kind="${kind}"]`);
    if (!paper) return null;
    const viewer = document.querySelector("#viewer");
    const view = viewer.getBoundingClientRect(), frame = paper.getBoundingClientRect();
    const left = Math.max(view.left, frame.left), right = Math.min(view.left + viewer.clientWidth, frame.right);
    const top = Math.max(view.top, frame.top), bottom = Math.min(view.bottom, frame.bottom);
    for (const span of paper.querySelectorAll(".pdf-text-layer > span")) {
      const text = span.firstChild;
      if (!text?.nodeValue?.trim() || text.length < 2 || span.dir === "rtl") continue;
      const spanBox = span.getBoundingClientRect();
      if (spanBox.right <= left || spanBox.left >= right || spanBox.bottom <= top || spanBox.top >= bottom) continue;
      const range = document.createRange();
      for (let start = 0; start < text.length - 1; start += 12) {
        const end = Math.min(text.length, start + 12);
        range.setStart(text, start);
        range.setEnd(text, end);
        const rect = range.getBoundingClientRect();
        if (rect.width < rect.height || rect.left <= left || rect.right >= right ||
            rect.top <= top || rect.bottom >= bottom) continue;
        // Mouse coordinates are integral CSS pixels; PDF glyph edges are fractional.
        const x0 = Math.ceil(rect.left + .25), x1 = Math.floor(rect.right - .25);
        const y = Math.floor((rect.top + rect.bottom) / 2);
        const from = document.caretPositionFromPoint(x0, y), to = document.caretPositionFromPoint(x1, y);
        if (from?.offsetNode !== text || to?.offsetNode !== text || from.offset !== start || to.offset !== end) continue;
        return {left: x0, right: x1, y, text: text.nodeValue.slice(start, end)};
      }
    }
    return null;
  }, {number, kind});
  const target = await handle.jsonValue();
  await handle.dispose();
  await page.mouse.move(target.left, target.y);
  await page.mouse.down();
  await page.mouse.move(target.right, target.y, {steps: 8});
  await page.mouse.up();
  assert(await page.evaluate(() => window.getSelection().toString()) === target.text,
    `Mouse drag should select the visible ${kind} text`);
  await page.keyboard.press("ControlOrMeta+c");
  const clipboard = await page.evaluate(async () => ({text: await navigator.clipboard.readText(),
    formats: (await navigator.clipboard.read()).flatMap(item => item.types)}));
  assert(clipboard.text === target.text,
    `The clipboard should contain the selected ${kind} PDF text`);
  assert.deepEqual(clipboard.formats, ["text/plain"], "Copying must omit the transparent text layer's HTML styles");
  await page.evaluate(() => window.getSelection().removeAllRanges());
}

async function checkPan(page) {
  const viewer = page.locator("#viewer");
  const box = await viewer.boundingBox();
  const anchor = page.locator('.pdf-spread[data-page="4"] .pdf-paper[data-kind="original"]');
  const paperBox = await anchor.boundingBox();
  const x = box.x + box.width * .35;
  const y = Math.max(box.y, paperBox.y) + 120;
  const zoom = Number(await page.locator("#zoom").inputValue());
  await page.mouse.move(x, y);
  await page.keyboard.down("Control");
  await page.mouse.wheel(0, -90);
  await page.keyboard.up("Control");
  await page.waitForFunction(before => document.querySelector("#zoom").valueAsNumber > before, zoom);
  const afterZoom = await anchor.boundingBox();
  assert(Math.abs(afterZoom.x + (x - paperBox.x) * afterZoom.width / paperBox.width - x) < 3 &&
    Math.abs(afterZoom.y + (y - paperBox.y) * afterZoom.height / paperBox.height - y) < 3,
    "Ctrl + wheel must keep the point under the cursor in place");

  await viewer.evaluate(el => { el.scrollLeft = 0; });
  const before = await viewer.evaluate(el => ({x: el.scrollLeft, y: el.scrollTop}));
  await page.mouse.move(box.x + box.width * .7, box.y + box.height * .6);
  await page.mouse.down({button: "middle"});
  await page.mouse.move(box.x + box.width * .25, box.y + box.height * .5, {steps: 8});
  await page.mouse.up({button: "middle"});
  const after = await viewer.evaluate(el => ({x: el.scrollLeft, y: el.scrollTop}));
  assert(after.x > before.x + 300 && after.y > before.y + 30, "Middle-button dragging must pan both axes");
  const horizontalScroll = el => ({x: el.scrollLeft, max: el.scrollWidth - el.clientWidth});
  await page.keyboard.down("Shift");
  await page.mouse.wheel(0, 100000);
  await page.keyboard.up("Shift");
  await page.waitForFunction(() => {
    const viewer = document.querySelector("#viewer");
    return viewer.scrollLeft >= viewer.scrollWidth - viewer.clientWidth - 1;
  });
  const right = await viewer.evaluate(horizontalScroll);
  assert(right.x > after.x && right.max > 0, "Shift + wheel must reach the right edge");
  const paper = page.locator('.pdf-spread[data-page="4"] .pdf-paper[data-kind="mono"]');
  const edge = await paper.evaluate(el => el.getBoundingClientRect().right);
  const visibleEdge = await viewer.evaluate(el => el.getBoundingClientRect().left + el.clientWidth);
  assert(edge <= visibleEdge + 1 && edge >= visibleEdge - 32, "The translation's right edge must be visible");
  checkPixels(await renderedPage(page, 4, ["mono"]));
  await viewer.press("ArrowLeft");
  await page.waitForFunction(previous => document.querySelector("#viewer").scrollLeft < previous, right.x);
  await zoomTo(page, 800);
  assert(await page.locator("#zoom-in").isDisabled());
  await jump(page, 4);
  await viewer.evaluate(el => { el.scrollLeft = el.scrollWidth; });
  await page.waitForFunction(density => {
    const paper = document.querySelector('.pdf-spread[data-page="4"] .pdf-paper[data-kind="mono"]');
    const viewer = document.querySelector("#viewer");
    const view = viewer.getBoundingClientRect();
    const edge = paper.getBoundingClientRect().right;
    if (edge > view.left + viewer.clientWidth + 1 || edge < view.right - 36) return false;
    return [...paper.querySelectorAll("canvas")].some(canvas => {
      const tile = canvas.getBoundingClientRect();
      return Math.abs(tile.right - edge) < 1 && tile.bottom > view.top && tile.top < view.bottom &&
        Math.min(canvas.width / tile.width, canvas.height / tile.height) >= density - .03;
    });
  }, dpi);
  console.log("Bilingual zoom: cursor anchored, drag on both axes, full right edge at 800%");
}

async function checkMobileComparison(browser) {
  const density = 3;
  const context = await browser.newContext({
    viewport: {width: 390, height: 844}, deviceScaleFactor: density, isMobile: true, hasTouch: true,
  });
  try {
    await signIn(context);
    const page = await context.newPage();
    await page.goto(url.href);
    await page.locator('[data-mode="dual"]').tap();
    const layout = page.locator("#dual-layout");
    await layout.selectOption("full");
    const [whole] = await renderedPage(page, 1, ["original"], density);
    await layout.selectOption("focus");
    const [source] = await renderedPage(page, 1, ["original"], density);
    const first = page.locator('.pdf-spread[data-page="1"]');
    const left = await first.locator('.pdf-paper[data-kind="original"]').boundingBox();
    const right = await first.locator('.pdf-paper[data-kind="mono"]').boundingBox();
    assert.ok(Math.abs(left.x - right.x) < 1 && right.y >= left.y + left.height,
      "The two columns should read in order on a narrow screen");
    assert.ok(Math.abs(left.width - whole.width) < 2);
    const viewport = await page.locator("#viewer").boundingBox();
    await page.mouse.move(viewport.x + viewport.width / 2, viewport.y + viewport.height / 2);
    await page.mouse.wheel(0, Math.ceil(right.y - viewport.y + 20));
    const [translation] = await renderedPage(page, 1, ["mono"], density);
    assert.equal(await page.locator("#page-number").inputValue(), "1");
    const next = await page.locator('.pdf-spread[data-page="2"]').boundingBox();
    await page.mouse.wheel(0, Math.ceil(next.y - viewport.y + 20));
    await page.waitForFunction(() => document.querySelector("#page-number").value === "2");
    await renderedPage(page, 2, ["original"], density);
    console.log(`Mobile 390×844: whole → focus, page 1 source → translation → page 2; type scale ` +
      (source.width / source.visibleWidth / (whole.width / whole.visibleWidth)).toFixed(2) +
      `×, source/translation density ${source.resolution.toFixed(2)}/${translation.resolution.toFixed(2)}`);
  } finally { await context.close(); }
}

async function run() {
  const executablePath = process.env.PDF2ZH_TEST_BROWSER;
  const browser = await chromium.launch(executablePath ? { executablePath } : { channel: "chrome" });
  try {
    const context = await browser.newContext({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 1 });
    await context.grantPermissions(["clipboard-read", "clipboard-write"], {origin: url.origin});
    await signIn(context);
    const meta = await context.request.get(new URL(`/api/documents/${docId}`, url).href);
    assert.equal(meta.status(), 200);
    const { document: doc } = await meta.json();
    assert(doc.page_count >= 6 && doc.has_mono && doc.has_dual, "Choose a translated document with at least six pages");
    const page = await context.newPage();
    const loaded = new Set();
    const fileOpens = [];
    const errors = [];
    page.on("response", r => {
      const path = new URL(r.url()).pathname;
      if (path.startsWith(filePath) && r.ok()) loaded.add(path.slice(filePath.length));
    });
    page.on("request", request => {
      const path = new URL(request.url()).pathname;
      if ((path === filePath + "original" || path === filePath + "mono") && !request.headers().range) {
        fileOpens.push(path.slice(filePath.length));
      }
    });
    page.on("pageerror", err => errors.push(err.message));
    await page.goto(url.href);
    await page.locator("#viewer canvas").first().waitFor({ timeout: 45000 });
    assert.deepEqual(await page.locator("[data-mode]").allTextContents(), ["原文", "译文", "双语 PDF"]);

    for (const [mode, kinds] of Object.entries({ original: ["original"], mono: ["mono"], dual: ["original", "mono"] })) {
      const density = mode === "dual" ? dpi : 1;
      await page.locator(`[data-mode="${mode}"]`).click();
      await jump(page, 1);
      const first = await renderedPage(page, 1, kinds, density);
      checkPixels(first, density);
      for (const kind of kinds) await checkTextCopy(page, 1, kind);
      const viewer = await page.locator("#viewer").boundingBox();
      await page.mouse.move(viewer.x + viewer.width / 2, viewer.y + viewer.height / 2);
      const rowHeight = await page.locator('.pdf-spread[data-page="1"]').evaluate(el => el.getBoundingClientRect().height);
      await page.mouse.wheel(0, Math.ceil(rowHeight + 60));
      await page.waitForFunction(() => Number(document.querySelector("#page-number").value) > 1);
      const next = Number(await page.locator("#page-number").inputValue());
      checkPixels(await renderedPage(page, next, kinds, density), density);
      await page.mouse.wheel(0, -Math.ceil(rowHeight + 120));
      await page.waitForFunction(() => document.querySelector("#page-number").value === "1");

      await jump(page, doc.page_count - 1);
      checkPixels(await renderedPage(page, doc.page_count - 1, kinds, density), density);
      const activePages = await page.locator(".pdf-spread:has(canvas)").count();
      assert(activePages < doc.page_count && activePages <= 10,
        `${activePages} of ${doc.page_count} pages have live canvases after a jump`);

      await jump(page, 4);
      const fit = await renderedPage(page, 4, kinds, density);
      if (mode === "dual") {
        const zoom = page.locator("#zoom");
        const paper = page.locator('.pdf-spread[data-page="4"] .pdf-paper[data-kind="original"]');
        await page.getByRole("button", {name: "放大", exact: true}).click();
        assert.equal(await zoom.inputValue(), "125");
        assert((await paper.boundingBox()).width > fit[0].width * 1.24);
        await page.getByRole("button", {name: "缩小", exact: true}).click();
        assert.equal(await zoom.inputValue(), "100");
        assert(Math.abs((await paper.boundingBox()).width - fit[0].width) < 2);
      }
      await zoomTo(page, 150);
      await page.waitForFunction(width => {
        const paper = document.querySelector('.pdf-spread[data-page="4"] .pdf-paper');
        return paper?.getBoundingClientRect().width > width * 1.4;
      }, fit[0].width);
      const zoomed = await renderedPage(page, 4, [kinds[0]], density);
      checkPixels(zoomed, density);
      await checkTextCopy(page, 4, kinds[0]);
      if (mode === "dual") {
        await zoomTo(page, 437.5);
        await jump(page, 4);
        await checkPan(page);
      }
      await page.locator("#zoom-fit").click();
      await jump(page, 4);
      await page.waitForFunction(width =>
        Math.abs(document.querySelector('.pdf-spread[data-page="4"] .pdf-paper').getBoundingClientRect().width - width) < 3,
      fit[0].width);
      checkPixels(await renderedPage(page, 4, kinds, density), density);
      console.log(`${mode}: wheel 1 → ${next} → 1, jump ${doc.page_count - 1} → 4, ` +
        `fit ${Math.round(fit[0].width)} → 150% ${Math.round(zoomed[0].width)} CSS px, ` +
        `density ${zoomed[0].resolution.toFixed(2)}, live pages ${activePages}/${doc.page_count}`);
    }
    await jump(page, 1);
    const focused = await renderedPage(page, 1, ["original", "mono"]);
    const layoutResponse = await context.request.get(new URL(layoutPath + "1", url).href);
    assert.equal(layoutResponse.status(), 200);
    const {frame} = await layoutResponse.json();
    assert.equal(focused.length, 2);
    assert.equal(await page.locator("#dual-layout").inputValue(), "focus");
    await page.locator("#dual-layout").selectOption("full");
    const complete = await renderedPage(page, 1, ["original", "mono"]);
    for (const kind of ["original", "mono"]) await checkTextCopy(page, 1, kind);
    if (frame.length) {
      for (const [index, {width, visibleWidth}] of focused.entries()) {
        assert.ok(Math.abs(visibleWidth / complete[index].visibleWidth - (frame[2] - frame[0])) < 0.002);
        assert.ok(width / visibleWidth >= 0.98 * complete[index].width / complete[index].visibleWidth,
          "Reading area should not make the text smaller");
      }
      console.log("First-page type scale in focus layout:",
        (focused[0].width / focused[0].visibleWidth / (complete[0].width / complete[0].visibleWidth)).toFixed(2) + "×");
    }
    await page.locator("#dual-layout").selectOption("focus");
    checkPixels(await renderedPage(page, 1, ["original", "mono"]));
    for (const kind of ["original", "mono"]) assert(loaded.has(kind), `No real PDF response for ${kind}`);
    assert(!loaded.has("dual"), "Comparison should render the individual PDFs");
    assert.equal(await page.locator("#download-file").getAttribute("href"), filePath + "dual?download=1");
    assert.equal((await context.request.get(new URL(filePath + "dual?download=1", url).href)).status(), 200);
    assert.deepEqual(fileOpens, ["original", "mono"], "Switching views must reuse each loaded PDF");
    assert([...loaded].filter(path => path.includes("/pages/")).every(path => /^(original|mono)\/pages\/\d+$/.test(path)),
      "Reading previews must use the same protected single-page routes");
    assert.deepEqual(errors, [], "Uncaught browser errors");
    if (process.argv[3]) await page.screenshot({ path: process.argv[3] });
    await page.locator("#library-back").click();
    await page.waitForURL(current => !current.hash.startsWith("#doc/"));
    await page.goto(url.href);
    await renderedPage(page, 1, ["original"], 1);
    assert.deepEqual(fileOpens, ["original", "mono"], "Reopening the same document should reuse its PDF data");
    assert.deepEqual(errors, [], "Uncaught browser errors when reopening the reader");
    await checkMobileComparison(browser);
  } finally { await browser.close(); }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
