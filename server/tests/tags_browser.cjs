// test_reading_library.py supplies an isolated, authenticated library with 15 saved excerpts.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const {chromium} = require("playwright");
const [baseURL, first, second, noteId] = process.argv.slice(2);
const shots = process.env.PDF2ZH_TAG_SCREENSHOTS;

async function run(page) {
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("response", response => {
    if (response.status() >= 400) errors.push([response.status(), response.url()]);
  });
  const find = selector => page.locator(selector);
  const shot = async name => {
    if (shots) await page.screenshot({path: path.join(shots, name + ".png")});
  };
  const count = async n => {
    await find(".annotation-result-count").filter({hasText: "共 " + n + " 条"}).waitFor();
    assert.equal(await find("article.annotation-result").count(), Math.min(n, 12));
  };
  const article = find('.annotation-result[data-annotation-id="' + noteId + '"]');
  const doc = find("#annotation-document");
  const tag = find("#annotation-tag");
  const input = find("#annotation-tag-input");
  const selectedButton = find("#annotation-export-selected");
  const save = async () => {
    const request = page.waitForResponse(r => r.request().method() === "PUT" && r.url().endsWith("/tags"));
    await find("#save-annotation-tags").click();
    assert.equal((await request).status(), 200);
    await find("#modal").waitFor({state:"hidden"});
    return (await (await request).json()).annotation.tags;
  };
  async function download(button, expectedCount) {
    const [download, response] = await Promise.all([
      page.waitForEvent("download"),
      page.waitForResponse(r => r.url().endsWith("/api/annotations/export")),
      button.click(),
    ]);
    assert.equal(response.status(), 200);
    assert.match(response.headers()["content-type"], /^text\/markdown; charset=utf-8/);
    assert.match(download.suggestedFilename(), /\.md$/);
    const bytes = await fs.readFile(await download.path());
    assert.deepEqual(bytes, await response.body());
    const text = new TextDecoder("utf-8", {fatal:true}).decode(bytes);
    assert.equal((text.match(/^### /gm) || []).length, expectedCount);
    assert.equal((text.match(/\?annotation=/g) || []).length, expectedCount);
    console.log("Chrome downloaded", expectedCount, "annotations,", bytes.length, "bytes");
    return text;
  }

  const data = {username: process.env.PDF2ZH_TEST_USER, password: process.env.PDF2ZH_TEST_PASSWORD};
  assert.equal((await page.request.post("/api/login", {data})).status(), 200);
  await page.goto("/#collection/annotations");
  await count(15);
  await tag.selectOption(",untagged");
  await count(1);
  await article.locator('input[type="checkbox"]').check();
  await article.locator(".edit-annotation-tags").click();
  await input.fill("文".repeat(33));
  await input.press("Enter");
  await find("#annotation-tag-error").filter({hasText:"32"}).waitFor();
  await input.fill("");
  await find('.tag-suggestions button[data-tag="重点内容"]').click();
  await input.fill("储能，储能");
  await input.press("Enter");
  await shot("editor");
  assert.deepEqual(await save(), ["重点内容", "储能"]);
  await find(".annotation-result-count").filter({hasText:"没有匹配"}).waitFor();
  assert(await find("#annotation-export-all").isDisabled());
  assert(await selectedButton.isHidden());
  await tag.selectOption("储能");
  await count(1);
  await article.locator('[data-open-mode="personal"]').click();
  const card = find("#annotation-card");
  await card.getByText("编辑想法", {exact:true}).click();
  const editor = card.getByRole("textbox", {name:"我的想法"});
  const draft = await editor.inputValue() + " 补充电量。";
  await editor.fill(draft);
  await card.locator(".edit-tags").click();
  await find("#close-modal").click();
  assert.equal(await editor.inputValue(), draft);
  await card.locator(".edit-tags").click();
  await find('.tag-selected button[data-tag="重点内容"]').click();
  await input.fill("复习");
  assert.deepEqual(await save(), ["储能", "复习"]);
  assert.equal(await editor.inputValue(), draft);
  await card.getByText("保存想法", {exact:true}).click();
  await card.locator(".annotation-note-text").filter({hasText:"补充电量"}).waitFor();
  await find("#library-back").click();
  await count(1);
  await article.locator(".annotation-tag").filter({hasText:"复习"}).click();
  assert.equal(await tag.inputValue(), "复习");
  await count(1);
  await tag.selectOption("");
  await count(15);
  await doc.selectOption(second);
  await count(2);
  if (shots) await find("#toast").waitFor({state:"hidden"});
  await shot("paper");
  const paper = await download(find("#annotation-export-all"), 2);
  assert.match(paper, /## Storage\.pdf/);
  assert(!paper.includes("Photovoltaic.pdf") && paper.includes(draft) && paper.includes("储能"));
  const target = baseURL + "/#doc/" + second + "?annotation=" + noteId;
  assert(paper.includes(target));
  const linked = await page.context().newPage();
  await linked.goto(target);
  await linked.locator('.pdf-annotation-mark[data-annotation-id="' + noteId + '"]:focus').waitFor();
  await linked.close();

  await tag.selectOption("实验方法");
  await count(1);
  await doc.selectOption(first);
  await count(13);
  const checks = find(".annotation-result input[type=checkbox]");
  await find("#annotation-select-page").check();
  assert.equal(await find(".annotation-result input:checked").count(), 12);
  await find("#annotation-clear-selection").click();
  assert.equal(await find(".annotation-result input:checked").count(), 0);
  await checks.first().check();
  const one = await checks.first().inputValue();
  await find(".annotation-pagination").getByText("下一页").click();
  await find(".annotation-pagination").getByText("2 / 2").waitFor();
  await checks.check();
  const two = await checks.inputValue();
  const selected = await download(selectedButton, 2);
  assert(selected.includes(one) && selected.includes(two));
  const all = await download(find("#annotation-export-all"), 13);
  assert(!all.includes("Storage.pdf") && !all.includes("光伏观测 14"));
  for (let i = 1; i <= 13; i++) assert(all.includes("光伏观测 " + String(i).padStart(2, "0")));
  await find(".annotation-pagination").getByText("上一页").click();
  await find(".annotation-pagination").getByText("1 / 2").waitFor();
  assert(await checks.first().isChecked());
  await shot("selection");
  await find("#annotation-search").fill("光伏观测 05");
  await count(1);
  assert(await selectedButton.isHidden());
  const filtered = await download(find("#annotation-export-all"), 1);
  assert(filtered.includes("光伏观测 05"));
  await page.setViewportSize({width:390, height:844});
  await checks.check();
  await shot("mobile");
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.deepEqual(errors, []);
}

(async () => {
  const executablePath = process.env.PDF2ZH_TEST_BROWSER;
  const browser = await chromium.launch(executablePath ? {executablePath} : {channel:"chrome"});
  const context = await browser.newContext({baseURL, viewport:{width:1366,height:850}});
  const page = await context.newPage();
  try { await run(page); }
  catch (error) {
    if (shots) await page.screenshot({path:path.join(shots, "failure.png")});
    throw error;
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
