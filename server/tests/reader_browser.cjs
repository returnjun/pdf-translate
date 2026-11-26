// Run against a completed, multipage document in a running library:
// node server/tests/reader_browser.cjs "http://127.0.0.1:8890/#doc/<id>" [screenshot.png]
// Requires Playwright and Chrome. Set PDF2ZH_TEST_BROWSER to use another Chromium executable.
const assert = require("node:assert/strict");
const { chromium } = require("playwright");

const url = new URL(process.argv[2]);
const docId = /^#doc\/([a-f0-9]{32})$/.exec(url.hash)?.[1];
assert(docId, "Pass the URL of the document reader");
const filePath = `/api/documents/${docId}/files/`;
const dpi = 2;

// Sample the actual PDF canvas, including layouts that split a page into tiles.
// A filled, white background is insufficient evidence of rendered document content.
function inspectPage({ number, kinds, dpi, sideOnly }) {
  const row = document.querySelector(`.pdf-spread[data-page="${number}"]`);
  const viewer = document.querySelector("#viewer").getBoundingClientRect();
  if (!row) return null;
  const sample = document.createElement("canvas");
  sample.width = sample.height = 96;
  const ctx = sample.getContext("2d", { willReadFrequently: true });
  const papers = [];
  const frames = kinds.flatMap(kind => kind === "dual" && row.classList.contains("focused-pair")
    ? [{kind, side: "left"}, {kind, side: "right"}] : [{kind}]);
  for (const {kind, side} of frames) {
    if (sideOnly && side !== sideOnly) continue;
    const sideSelector = side ? `[data-side="${side}"]` : "";
    const paper = row.querySelector(`.pdf-paper[data-kind="${kind}"]${sideSelector}`);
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
    papers.push({ kind, side, width: box.width, top: box.top, resolution, ink,
      visibleWidth: Number(paper.dataset.visibleWidth) });
  }
  return papers.length ? papers : null;
}

async function renderedPage(page, number, kinds, density = dpi, sideOnly = null) {
  const handle = await page.waitForFunction(inspectPage, { number, kinds, dpi: density, sideOnly }, { polling: 180 });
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

function checkPixels(papers) {
  for (const paper of papers) {
    assert(paper.resolution >= dpi - 0.03,
      `${paper.kind}: ${paper.resolution} backing pixels per CSS pixel at DPR ${dpi}`);
  }
  if (papers.length === 2) assert(Math.abs(papers[0].top - papers[1].top) <= 2, "Split pages are vertically misaligned");
}

async function checkMobileComparison(browser) {
  const density = 3;
  const context = await browser.newContext({
    viewport: {width: 390, height: 844}, deviceScaleFactor: density, isMobile: true, hasTouch: true,
  });
  try {
    const page = await context.newPage();
    await page.goto(url.href);
    await page.locator('[data-mode="dual"]').tap();
    const layout = page.locator("#dual-layout");
    await layout.selectOption("full");
    const [whole] = await renderedPage(page, 1, ["dual"], density);
    await layout.selectOption("focus");
    const [source] = await renderedPage(page, 1, ["dual"], density, "left");
    const first = page.locator('.pdf-spread[data-page="1"]');
    const left = await first.locator('[data-side="left"]').boundingBox();
    const right = await first.locator('[data-side="right"]').boundingBox();
    assert.ok(Math.abs(left.x - right.x) < 1 && right.y >= left.y + left.height,
      "The two columns should read in order on a narrow screen");
    assert.ok(Math.abs(left.width - whole.width) < 2);
    const viewport = await page.locator("#viewer").boundingBox();
    await page.mouse.move(viewport.x + viewport.width / 2, viewport.y + viewport.height / 2);
    await page.mouse.wheel(0, Math.ceil(right.y - viewport.y + 20));
    const [translation] = await renderedPage(page, 1, ["dual"], density, "right");
    assert.equal(await page.locator("#page-number").inputValue(), "1");
    const next = await page.locator('.pdf-spread[data-page="2"]').boundingBox();
    await page.mouse.wheel(0, Math.ceil(next.y - viewport.y + 20));
    await page.waitForFunction(() => document.querySelector("#page-number").value === "2");
    const nextLayout = await context.request.get(new URL(filePath + "dual/layout/2", url).href);
    assert.equal(nextLayout.status(), 200);
    await renderedPage(page, 2, ["dual"], density, (await nextLayout.json()).columns.length ? "left" : null);
    console.log(`Mobile 390×844: whole → focus, page 1 source → translation → page 2; type scale ` +
      (source.width / source.visibleWidth / (whole.width / whole.visibleWidth)).toFixed(2) +
      `×, source/translation density ${source.resolution.toFixed(2)}/${translation.resolution.toFixed(2)}`);
  } finally { await context.close(); }
}

async function run() {
  const executablePath = process.env.PDF2ZH_TEST_BROWSER;
  const browser = await chromium.launch(executablePath ? { executablePath } : { channel: "chrome" });
  try {
    const context = await browser.newContext({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: dpi });
    const meta = await context.request.get(new URL(`/api/documents/${docId}`, url).href);
    assert.equal(meta.status(), 200);
    const { document: doc } = await meta.json();
    assert(doc.page_count >= 6 && doc.has_mono && doc.has_dual, "Choose a translated document with at least six pages");
    const page = await context.newPage();
    const loaded = new Set();
    const errors = [];
    page.on("response", r => {
      const path = new URL(r.url()).pathname;
      if (path.startsWith(filePath) && r.ok()) loaded.add(path.slice(filePath.length));
    });
    page.on("pageerror", err => errors.push(err.message));
    await page.goto(url.href);
    await page.locator("#viewer canvas").first().waitFor({ timeout: 45000 });

    for (const [mode, kinds] of Object.entries({ original: ["original"], mono: ["mono"], split: ["original", "mono"], dual: ["dual"] })) {
      await page.locator(`[data-mode="${mode}"]`).click();
      await jump(page, 1);
      const first = await renderedPage(page, 1, kinds);
      checkPixels(first);
      const viewer = await page.locator("#viewer").boundingBox();
      await page.mouse.move(viewer.x + viewer.width / 2, viewer.y + viewer.height / 2);
      const rowHeight = await page.locator('.pdf-spread[data-page="1"]').evaluate(el => el.getBoundingClientRect().height);
      await page.mouse.wheel(0, Math.ceil(rowHeight + 60));
      await page.waitForFunction(() => Number(document.querySelector("#page-number").value) > 1);
      const next = Number(await page.locator("#page-number").inputValue());
      checkPixels(await renderedPage(page, next, kinds));
      await page.mouse.wheel(0, -Math.ceil(rowHeight + 120));
      await page.waitForFunction(() => document.querySelector("#page-number").value === "1");

      await jump(page, doc.page_count - 1);
      checkPixels(await renderedPage(page, doc.page_count - 1, kinds));
      const activePages = await page.locator(".pdf-spread:has(canvas)").count();
      assert(activePages < doc.page_count && activePages <= 10,
        `${activePages} of ${doc.page_count} pages have live canvases after a jump`);

      await jump(page, 4);
      const fit = await renderedPage(page, 4, kinds);
      await page.locator("#zoom").selectOption("1.5");
      await page.waitForFunction(width => {
        const paper = document.querySelector('.pdf-spread[data-page="4"] .pdf-paper');
        return paper?.getBoundingClientRect().width > width * 1.4;
      }, fit[0].width);
      const zoomed = await renderedPage(page, 4, kinds);
      checkPixels(zoomed);
      await page.locator("#zoom").selectOption("1");
      await page.waitForFunction(width =>
        Math.abs(document.querySelector('.pdf-spread[data-page="4"] .pdf-paper').getBoundingClientRect().width - width) < 3,
      fit[0].width);
      checkPixels(await renderedPage(page, 4, kinds));
      console.log(`${mode}: wheel 1 → ${next} → 1, jump ${doc.page_count - 1} → 4, ` +
        `fit ${Math.round(fit[0].width)} → 150% ${Math.round(zoomed[0].width)} CSS px, ` +
        `density ${zoomed[0].resolution.toFixed(2)}, live pages ${activePages}/${doc.page_count}`);
    }
    await jump(page, 1);
    const focused = await renderedPage(page, 1, ["dual"]);
    const layoutResponse = await context.request.get(new URL(filePath + "dual/layout/1", url).href);
    assert.equal(layoutResponse.status(), 200);
    const {columns} = await layoutResponse.json();
    assert.equal(focused.length, Math.max(columns.length, 1));
    assert.equal(await page.locator("#dual-layout").inputValue(), "focus");
    await page.locator("#dual-layout").selectOption("full");
    const complete = await renderedPage(page, 1, ["dual"]);
    assert.equal(complete.length, 1, "Original layout should show a single printed sheet");
    if (columns.length) {
      for (const [index, {width, visibleWidth}] of focused.entries()) {
        assert.ok(Math.abs(visibleWidth / complete[0].visibleWidth - (columns[index][2] - columns[index][0])) < 0.002);
        assert.ok(width / visibleWidth >= 0.98 * complete[0].width / complete[0].visibleWidth,
          "Reading area should not make the text smaller");
      }
      console.log("First-page type scale in focus layout:",
        (focused[0].width / focused[0].visibleWidth / (complete[0].width / complete[0].visibleWidth)).toFixed(2) + "×");
    }
    await page.locator("#dual-layout").selectOption("focus");
    checkPixels(await renderedPage(page, 1, ["dual"]));
    for (const kind of ["original", "mono", "dual"]) assert(loaded.has(kind), `No real PDF response for ${kind}`);
    assert.deepEqual([...loaded].filter(path => path.includes("/pages/")), [], "The reader fetched raster previews");
    assert.deepEqual(errors, [], "Uncaught browser errors");
    if (process.argv[3]) await page.screenshot({ path: process.argv[3] });
    if (columns.length) await checkMobileComparison(browser);
  } finally { await browser.close(); }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
