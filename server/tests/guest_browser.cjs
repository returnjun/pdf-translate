// node server/tests/guest_browser.cjs http://127.0.0.1:8890/
// --check-owner additionally verifies switching identities in an isolated test library.
const assert = require("node:assert/strict");
const path = require("node:path");
const {chromium} = require("playwright");

const base = new URL(process.argv[2]).origin;
const checkOwner = process.argv.includes("--check-owner");
const shots = process.env.PDF2ZH_GUEST_SCREENSHOTS;
const managementButtons = "#settings:visible, #upload:visible, #new-folder:visible, .file-actions:visible, " +
  "#reader-settings:visible, #translate:visible, #annotation-list:visible, #download-file:visible";

async function screenshot(page, name) {
  if (shots) await page.screenshot({path: path.join(shots, "guest-" + name + ".png")});
}

async function renderPage(page, kind, number = 1) {
  const paper = page.locator(`.pdf-paper[data-kind="${kind}"][data-page="${number}"]`).first();
  await paper.locator("canvas").first().waitFor({timeout: 45000});
  return paper;
}

async function run() {
  const executablePath = process.env.PDF2ZH_TEST_BROWSER;
  const browser = await chromium.launch(executablePath ? {executablePath} : {channel: "chrome"});
  try {
    const context = await browser.newContext({baseURL: base, viewport: {width: 1440, height: 900}});
    const page = await context.newPage();
    const errors = [], unexpected = [];
    page.on("pageerror", error => errors.push(error.message));
    function watchGuest(req) {
      const p = new URL(req.url()).pathname;
      if (!p.startsWith("/api/")) return;
      const reading = req.method() === "GET" && (/^\/api\/(folders|documents|session)$/.test(p) ||
        /^\/api\/documents\/[a-f0-9]{32}(?:$|\/(?:reading-layout\/|files\/))/.test(p));
      const sessionChange = req.method() === "POST" && ["/api/guest", "/api/logout"].includes(p);
      if (!reading && !sessionChange) unexpected.push(req.method() + " " + p);
    }
    page.on("request", watchGuest);
    const api = context.request;
    const status = async route => (await api.get(route)).status();
    assert.equal(await status("/api/documents"), 401);
    await page.goto(base);
    const entry = page.getByRole("button", {name: "以访客身份浏览"});
    await entry.waitFor();
    await screenshot(page, "login");
    await entry.click();
    await page.locator("#logout:visible").waitFor();
    assert.equal((await (await api.get("/api/session")).json()).role, "guest");
    const {documents} = await (await api.get("/api/documents")).json();
    const doc = process.env.PDF2ZH_GUEST_DOCUMENT
      ? documents.find(d => d.id === process.env.PDF2ZH_GUEST_DOCUMENT)
      : documents.find(d => d.has_mono && d.has_dual) || documents[0];
    assert(doc, "The guest reading check needs an existing PDF");
    const {folders} = await (await api.get("/api/folders")).json();
    const ancestors = [];
    for (let parent = doc.folder_id; parent;) {
      const folder = folders.find(f => f.id === parent);
      assert(folder && !ancestors.includes(folder), "Missing or cyclic parent folder");
      ancestors.unshift(folder);
      parent = folder.parent_id;
    }
    for (const folder of ancestors) {
      await page.locator(`.file-name[href="#folder/${folder.id}"]`).click();
    }
    const link = page.locator(`.file-name[href="#doc/${doc.id}"]`);
    await link.waitFor();
    assert.equal(await page.locator(managementButtons).count(), 0);
    assert.equal(await page.locator(".file-card[draggable=true]").count(), 0);
    if (checkOwner) {
      await link.focus();
      await link.press("F2");
      await link.press("Delete");
      assert.equal(await page.locator("dialog[open]").count(), 0);
    }
    await screenshot(page, "library");
    await link.click();
    const original = await renderPage(page, "original");
    assert.equal(await page.locator("#reader-title").textContent(), doc.name);
    assert.equal(await page.locator(managementButtons).count(), 0);
    const ac = "/api/documents/" + doc.id;
    assert.equal(await status(ac + "/files/original"), 200);
    assert.equal(await status("/api/settings"), 403);
    assert.equal(await status(ac + "/annotations"), 403);
    if (checkOwner) {
      const span = original.locator(".pdf-text-layer span").filter({hasText: "Solar"}).first();
      await span.dblclick();
      assert((await page.evaluate(() => document.getSelection().toString().trim())).length > 0);
      assert.equal(await page.getByRole("button", {name: /^(问 AI|写想法)$/}).count(), 0);
      assert.equal(await page.locator(".pdf-annotation-mark").count(), 0);
    }
    if (doc.page_count > 1) {
      await page.locator("#next-page").click();
      await renderPage(page, "original", 2);
      assert.equal(await page.locator("#page-number").inputValue(), "2");
      await page.locator("#prev-page").click();
    }
    if (doc.has_mono) {
      await page.getByRole("button", {name: "译文", exact: true}).click();
      await renderPage(page, "mono");
    }
    if (doc.has_mono && doc.has_dual) {
      await page.getByRole("button", {name: "双语 PDF", exact: true}).click();
      await renderPage(page, "original");
      await renderPage(page, "mono");
      assert.equal(await status(ac + "/files/dual"), 200);
    }
    await screenshot(page, "reader");

    const peer = await context.newPage();
    await peer.goto(base + "/#doc/" + doc.id);
    await renderPage(peer, "original");
    await page.locator("#library-back").click();
    await page.locator("#logout").click();
    await peer.waitForURL(u => u.pathname === "/login");
    await page.waitForURL(u => u.pathname === "/login");
    assert.equal(await status(ac + "/files/original"), 401);
    assert.deepEqual(unexpected, [], "The ordinary guest interface requested a restricted operation");
    page.off("request", watchGuest);
    if (checkOwner) {
      await page.getByLabel("账号", {exact: true}).fill("library-owner");
      await page.getByLabel("密码", {exact: true}).fill(process.env.PDF2ZH_GUEST_TEST_OWNER_PASSWORD);
      await page.getByRole("button", {name: "登录", exact: true}).click();
      await page.locator("#upload:visible").waitFor();
      assert.equal((await (await api.get("/api/session")).json()).role, "owner");
      assert.equal(await status("/api/settings"), 200);
      await page.goto(base + "/#doc/" + doc.id);
      await renderPage(page, "original");
      await page.locator("#annotation-list").click();
      await page.locator("#annotation-index button[data-annotation-id]").first().click();
      const note = page.locator("#annotation-card .annotation-note-text");
      await note.waitFor();
      assert.equal(await note.textContent(), "测试用私人阅读笔记");
      await page.locator("#library-back").click();
      await page.locator("#logout").click();
      await page.waitForURL(u => u.pathname === "/login");
      assert.equal(await status("/api/settings"), 401);
    }
    assert.deepEqual(errors, []);
    console.log("Guest browsed folders and PDF pages; original HTTP 200, private notes/settings 403, signed-out PDF 401." +
      (doc.has_mono && doc.has_dual ? " Translated and bilingual canvases rendered." : "") +
      (checkOwner ? " Owner signed in and reopened their note." : ""));
  } finally {
    await browser.close();
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
