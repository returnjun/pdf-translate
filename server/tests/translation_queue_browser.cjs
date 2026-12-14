// Called by test_translation_queue_live.py against an isolated, authenticated library.
const assert = require("node:assert/strict");
const path = require("node:path");
const {chromium} = require("playwright");

async function run() {
  const [baseURL, folderId, firstId, secondId] = process.argv.slice(2);
  const batch = process.argv.includes("--batch");
  const folderEndpoint = "/api/folders/" + folderId + "/translate";
  const executablePath = process.env.PDF2ZH_TEST_BROWSER;
  const browser = await chromium.launch(executablePath ? {executablePath} : {channel: "chrome"});
  try {
    const page = await browser.newPage({baseURL, viewport: {width: 1420, height: 900}});
    const api = page.request;
    const errors = [], samples = [];
    page.on("pageerror", error => errors.push(error.message));
    page.on("response", async response => {
      if (new URL(response.url()).pathname !== "/api/documents" || response.request().method() !== "GET") return;
      if (response.status() !== 200) return;
      try {
        for (const doc of (await response.json()).documents) {
          samples.push([doc.id, doc.status, doc.progress]);
        }
      } catch { /* A navigation may cancel its in-flight list request. */ }
    });
    const card = id => page.locator(`.file-card[data-id="${id}"]`);
    const screenshot = async name => {
      if (process.env.PDF2ZH_QUEUE_SCREENSHOTS) {
        await page.screenshot({path: path.join(process.env.PDF2ZH_QUEUE_SCREENSHOTS, name + ".png")});
      }
    };
    const login = await api.post("/api/login", {data: {
      username: process.env.PDF2ZH_TEST_OWNER, password: process.env.PDF2ZH_TEST_OWNER_PASSWORD,
    }});
    assert.equal(login.status(), 200);
    const guest = await browser.newContext({baseURL});
    assert.equal((await guest.request.post("/api/guest")).status(), 200);
    const guestPage = await guest.newPage();
    await guestPage.goto("/#folder/" + folderId);
    await guestPage.locator(`.file-card[data-id="${firstId}"]`).click({button: "right"});
    assert.equal(await guestPage.getByRole("button", {name: "翻译全文", exact: true}).count(), 0);
    assert.equal((await guest.request.post("/api/documents/" + firstId + "/translate",
      {data: {source_lang: "en", target_lang: "zh-CN"}})).status(), 403);
    assert.equal(await guestPage.locator("#translate-folder").isVisible(), false);
    assert.equal((await guest.request.post(folderEndpoint, {data: {}})).status(), 403);
    await guest.close();

    await page.goto("/#folder/" + folderId);
    if (batch) {
      // An active search hides one document but preserves the full folder scope.
      await page.locator("#search").fill("储能摘录");
      await card(secondId).waitFor();
      await card(firstId).waitFor({state: "detached"});
      await page.getByRole("button", {name: "全部翻译", exact: true}).click();
      const dialog = page.getByRole("dialog", {name: "全部翻译"});
      await dialog.getByText(/当前层的 2 份/).waitFor();
      assert.equal(await dialog.getByLabel("原文语言").inputValue(), "en");
      assert.equal(await dialog.getByLabel("目标语言").inputValue(), "zh-CN");
      await screenshot("folder-batch-confirmation");
      const queued = page.waitForResponse(r => new URL(r.url()).pathname === folderEndpoint &&
        r.request().method() === "POST");
      await dialog.getByRole("button", {name: "开始翻译"}).click();
      const response = await queued;
      assert.equal(response.status(), 202);
      const result = await response.json();
      assert.equal(result.queued_count, 2);
      assert.deepEqual(result.document_ids.sort(), [firstId, secondId].sort());
      assert.equal(new URL(page.url()).hash, "#folder/" + folderId);
      await page.getByText(/已将 2 份 PDF 加入队列/).waitFor();
      const repeated = await api.post(folderEndpoint, {data: {}});
      assert.equal(repeated.status(), 200);
      assert.deepEqual(await repeated.json(), {document_ids: [], queued_count: 0});
      await page.waitForFunction(() => document.querySelector("#translate-folder").disabled);
    } else for (const id of [firstId, secondId]) {
      await card(id).click({button: "right"});
      const translate = page.getByRole("dialog").getByRole("button", {name: "翻译全文", exact: true});
      await translate.waitFor();
      if (id === firstId) await screenshot("queue-context-menu");
      await translate.click();
      assert.equal(await page.getByLabel("原文语言").inputValue(), "en");
      assert.equal(await page.getByLabel("目标语言").inputValue(), "zh-CN");
      const queued = page.waitForResponse(r => new URL(r.url()).pathname === "/api/documents/" + id + "/translate" &&
        r.request().method() === "POST");
      await page.getByRole("button", {name: "开始翻译", exact: true}).click();
      const result = await queued;
      assert.equal(result.status(), 202);
      assert.equal((await result.json()).document.status, "queued");
      assert.equal(new URL(page.url()).hash, "#folder/" + folderId);
      await page.getByRole("dialog").waitFor({state: "hidden"});
    }
    await page.locator('[data-filter="active"]').click();
    const queuedCard = batch ? page.locator(".file-card:has(.pill.queued)").first() : card(secondId);
    await queuedCard.getByText("排队中", {exact: true}).waitFor();
    assert.equal(await queuedCard.locator(".file-progress-percent").innerText(), "0%");
    await screenshot("queue-waiting");
    const observed = [];
    const deadline = Date.now() + 300000;
    let captured = false;
    while (Date.now() < deadline) {
      const rows = await page.locator(".file-card[data-id]").evaluateAll(cards => cards.map(card => ({
        id: card.dataset.id, label: card.querySelector(".file-progress-percent")?.textContent,
        value: card.querySelector("progress")?.value,
      })).filter(row => row.value > 0 && row.value < 100));
      for (const {id, label, value} of rows) {
        assert.equal(label, value + "%");
        assert(samples.some(([doc, status, progress]) => doc === id && status === "running" && progress === value),
          "Every visible percentage should come from a real document-list response");
        if (!observed.some(s => s[0] === id && s[1] === value)) observed.push([id, value]);
        if (!captured && value > 1) {
          await screenshot("queue-progress");
          captured = true;
        }
      }
      if (await page.getByText("暂无翻译中的文档", {exact: true}).isVisible()) break;
      await page.waitForTimeout(200);
    }
    for (const id of [firstId, secondId]) {
      const doc = (await (await api.get("/api/documents/" + id)).json()).document;
      assert.equal(doc.status, "completed", doc.error);
      assert.equal(doc.progress, 100);
      assert(doc.has_mono && doc.has_dual);
      assert.equal(await card(id).count(), 0);
    }
    assert(captured, "Expected a visible intermediate engine percentage");
    await page.locator('[data-filter="completed"]').click();
    await card(firstId).waitFor();
    await card(secondId).waitFor();
    await screenshot("queue-completed");
    await card(firstId).click({button: "right"});
    assert.equal(await page.getByRole("dialog").getByRole("button", {name: "翻译全文", exact: true}).count(), 0);
    assert.deepEqual(errors, []);
    console.log(JSON.stringify(observed));
  } finally {
    await browser.close();
  }
}

run().catch(error => {console.error(error); process.exitCode = 1;});
