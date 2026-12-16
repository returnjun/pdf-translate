// Invoked by test_reading_library.py with a fresh database and published PDFs.
const assert = require("node:assert/strict");
const path = require("node:path");
const {chromium} = require("playwright");
const [baseURL, id, other] = process.argv.slice(2);
const docPath = "/api/documents/" + id;
const shots = process.env.PDF2ZH_READING_SCREENSHOTS;

async function verify(browser) {
  const page = await browser.newPage({baseURL, viewport: {width: 1366, height: 850}});
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("response", response => {
    if (response.status() >= 400) errors.push(response.status() + " " + response.url());
  });
  const shot = async name => {
    if (shots) await page.screenshot({path: path.join(shots, name + ".png")});
  };
  const find = selector => page.locator(selector);
  const nav = async name => {
    const selector = '[data-filter="' + name + '"]';
    await find(selector).click();
    // The hashchange event commits the selected collection after the click.
    await find(selector + '[aria-current="page"]').waitFor();
  };
  const back = async () => {
    await find("#library-back").click();
    await find("#library").waitFor();
  };
  const card = doc => find('.file-card[data-id="' + doc + '"]');
  const first = card(id);
  const reading = async () => (await (await page.request.get(docPath)).json()).document.reading;
  const canvas = (kind, pageNo) => find('.pdf-paper[data-page="' + pageNo +
    '"][data-kind="' + kind + '"] canvas').first().waitFor();
  const data = {username: process.env.PDF2ZH_TEST_USER, password: process.env.PDF2ZH_TEST_PASSWORD};
  assert.equal((await page.request.post("/api/login", {data})).status(), 200);
  await page.goto("/");
  await first.locator(".file-favorite").click();
  await first.locator('.file-favorite[aria-pressed="true"]').waitFor();
  await nav("favorites");
  assert.equal(await find(".file-card").count(), 1);
  assert.equal((await reading()).last_read_at, null);
  await first.locator(".file-favorite").click();
  await first.waitFor({state: "hidden"});
  await nav("unread");
  await first.locator(".file-favorite").click();
  await first.locator('.file-favorite[aria-pressed="true"]').waitFor();
  await card(other).locator(".file-name").click();
  await canvas("original", 1);
  await back();
  await card(other).waitFor({state: "hidden"});
  await first.locator(".file-name").click();
  await canvas("original", 1);
  await find('[data-mode="dual"]').click();
  await find("#dual-layout").selectOption("full");
  await canvas("mono", 1);
  await find("#zoom").fill("150");
  await find("#zoom").press("Enter");
  await find("#next-page").click();
  await canvas("mono", 2);
  const viewer = find("#viewer");
  const coords = node => {
    const rect = node.querySelector('.pdf-spread[data-page="2"]').getBoundingClientRect();
    return {y: (node.getBoundingClientRect().top - rect.top) / rect.height,
      x: node.scrollLeft / (node.scrollWidth - node.clientWidth)};
  };
  await viewer.evaluate(node => {
    const rect = node.querySelector('.pdf-spread[data-page="2"]').getBoundingClientRect();
    node.scrollTop += rect.top - node.getBoundingClientRect().top + rect.height * .25;
    node.scrollLeft = .6 * (node.scrollWidth - node.clientWidth);
  });
  const before = await viewer.evaluate(coords);
  // Leave immediately, without waiting for a debounce timer or a periodic refresh.
  await back();
  await first.waitFor({state: "hidden"});
  await nav("recent");
  await first.locator(".reading-detail").waitFor();
  assert.equal(await find(".file-card").first().getAttribute("data-id"), id);
  assert.match(await first.innerText(), /双语 PDF/);
  assert.equal(await card(other).locator(".reading-position").textContent(), "50%");
  const state = await reading();
  assert.deepEqual([state.page, state.zoom, state.status, state.favorite, state.layout, state.mode],
    [2, 1.5, "reading", true, "full", "dual"]);
  console.log("GET document after immediate return", JSON.stringify(state));
  await shot("recent");
  await nav("reading");
  await first.click({button: "right"});
  await find("#reading-status").selectOption("read");
  await first.waitFor({state: "hidden"});
  await nav("read");
  await first.waitFor();
  await nav("all");
  await find("#continue-reading").waitFor();
  assert.match(await find("#continue-reading").innerText(), /第 2 \/ 2 页/);
  await shot("library");
  await find("#continue-reading").click();
  await canvas("mono", 2);
  await page.reload();
  await canvas("mono", 2);
  await canvas("original", 2);
  assert.equal(await find("#page-number").inputValue(), "2");
  assert.equal(await find("#zoom").inputValue(), "150");
  assert.equal(await find("#dual-layout").inputValue(), "full");
  const after = await viewer.evaluate(coords);
  assert(Math.abs(before.y - after.y) < .005 && Math.abs(before.x - after.x) < .005,
    JSON.stringify({before, after}));
  console.log("Restored viewport", {before, after});
  await shot("restored");
  await back();
  await nav("annotations");
  await find(".annotation-result").nth(1).waitFor();
  await shot("notes");
  await find('[data-annotation-type="chat"]').click();
  await find(".annotation-result-count").filter({hasText: "暂无"}).waitFor();
  await find('[data-annotation-type="note"]').click();
  await find("#annotation-search").fill("光照强度");
  await find(".annotation-result mark").waitFor();
  assert.equal(await find(".annotation-result").count(), 1);
  await find(".open-annotation").click();
  await find(".pdf-annotation-mark:focus").waitFor();
  assert.equal(await find("#annotation-card").isVisible(), false);
  await page.waitForFunction(() => {
    const marker = document.querySelector(".pdf-annotation-mark")?.getBoundingClientRect();
    const view = document.querySelector("#viewer").getBoundingClientRect();
    return marker && marker.bottom > view.top && marker.top < view.bottom &&
      marker.right > view.left && marker.left < view.right;
  });
  assert.equal(await find("#page-number").inputValue(), "1");
  await canvas("original", 1);
  await shot("located");
  await back();
  await find('[data-open-mode="personal"]').click();
  await find("#annotation-card .annotation-note-text").waitFor();
  await find("#annotation-card").getByText("编辑想法", {exact: true}).click();
  await page.getByRole("textbox", {name: "我的想法"}).fill("光照强度和温度都需要记录。");
  await find("#annotation-card").getByText("保存想法", {exact: true}).click();
  await find(".annotation-note-text").filter({hasText:"温度"}).waitFor();
  await back();
  await find(".annotation-result").filter({hasText:"温度"}).waitFor();
  assert.equal(await find("#annotation-search").inputValue(), "光照强度");
  await page.setViewportSize({width: 390, height: 844});
  for (const section of ["annotations", "recent"]) {
    await nav(section);
    await find(section === "annotations" ? ".annotation-result" : ".reading-detail").first().waitFor();
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await shot(section + "-mobile");
  }
  const saved = await reading();
  assert.equal(saved.status, "read");
  assert.equal(saved.page, 1);
  await find("#logout").click();
  await page.getByRole("button", {name:"以访客身份浏览"}).click();
  await nav("all");
  await first.waitFor();
  assert.equal(await find(".file-favorite:visible, [data-filter=annotations]:visible, #continue-reading:visible").count(), 0);
  assert.equal(await reading(), undefined);
  await first.locator(".file-name").click();
  await canvas("original", 1);
  assert.equal(await find("#zoom").inputValue(), "100");
  await find("#next-page").click();
  await canvas("original", 2);
  await back();
  await nav("recent");
  await first.locator(".reading-detail").waitFor();
  await page.reload();
  await first.locator(".file-name").click();
  await canvas("original", 2);
  assert.equal(await find("#page-number").inputValue(), "2");
  assert.deepEqual(errors, []);
  console.log("Verified filters, annotation search, navigation, edit, mobile layout and independent guest history.");
}

(async () => {
  const executablePath = process.env.PDF2ZH_TEST_BROWSER;
  const browser = await chromium.launch(executablePath ? {executablePath} : {channel:"chrome"});
  try { await verify(browser); }
  finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
