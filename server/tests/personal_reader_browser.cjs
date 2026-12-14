const assert = require("node:assert/strict");

async function checkPersonalReader({page, api, url, base, beginThread, body, responseOf}) {
  const requests = [];
  page.on("request", req => requests.push(new URL(req.url()).pathname));
  const absolute = path => new URL(path, url).href;
  const card = page.locator("#annotation-card");
  const action = name => card.getByRole("button", {name, exact: true});
  const noteText = "我的理解：光伏电池把光能转成电能。\n想核对不同光照下的电表读数。";
  const revision = noteText + "\n补充：区分功率与电量。";
  assert.equal((await api.get(absolute(base))).status(), 401);
  await page.goto(url.href);
  await page.getByRole("heading", {name: "登录文库"}).waitFor();
  if (process.env.PDF2ZH_LOGIN_SCREENSHOT) await page.screenshot({path: process.env.PDF2ZH_LOGIN_SCREENSHOT});
  await page.getByLabel("账号", {exact: true}).fill(process.env.PDF2ZH_PERSONAL_TEST_USER || "reader-test");
  await page.getByLabel("密码", {exact: true}).fill(process.env.PDF2ZH_PERSONAL_TEST_PASSWORD);
  await page.getByRole("button", {name: "登录", exact: true}).click();
  await page.waitForURL(url.href);
  const selection = await beginThread(page, "original", 2, "写想法", 60);
  const editor = card.getByRole("textbox", {name: "我的想法"});
  await editor.fill(noteText);
  const create = responseOf(page, base, "POST");
  await action("保存想法").click();
  const first = (await body(await create, 201)).annotation;
  assert(first.saved && first.quote === selection.quote && first.personal_note === noteText);
  assert.deepEqual(first.turns, []);
  const path = base + "/" + first.id;
  await page.reload();
  await page.getByRole("button", {name: "标注", exact: true}).click();
  await page.locator('#annotation-index button[data-annotation-id="' + first.id + '"]').click();
  const display = card.locator(".annotation-note-text");
  await display.waitFor();
  assert.equal(await display.textContent(), noteText);
  await action("编辑想法").click();
  await editor.fill("这次修改应被放弃");
  await page.locator("#reader-title").click();
  await action("放弃修改").click();
  await card.waitFor({state: "hidden"});
  assert.equal((await body(await api.get(absolute(path)), 200)).annotation.personal_note, noteText);
  await page.getByRole("button", {name: "标注", exact: true}).click();
  await page.locator('#annotation-index button[data-annotation-id="' + first.id + '"]').click();
  await action("编辑想法").click();
  await editor.fill(revision);
  const save = responseOf(page, path + "/save", "POST");
  await action("保存想法").click();
  const updated = (await body(await save, 200)).annotation;
  assert.equal(updated.personal_note, revision);
  assert(updated.note_version > first.note_version);
  await display.waitFor();
  if (process.env.PDF2ZH_PERSONAL_SCREENSHOT) {
    await page.locator("#toast").waitFor({state: "hidden"});
    await page.screenshot({path: process.env.PDF2ZH_PERSONAL_SCREENSHOT});
  }
  await action("AI 问答").click();
  await card.getByRole("textbox", {name: "向 AI 提问"}).waitFor();
  await action("个人想法").click();
  assert.equal(await display.textContent(), revision);
  assert.equal(requests.filter(path => path.endsWith("/turns")).length, 0);
  const peer = await page.context().newPage();
  await peer.goto(url.origin);
  await peer.getByRole("button", {name:"退出登录"}).click();
  await page.waitForURL(u => u.pathname === "/login");
  assert.equal((await api.get(absolute(path))).status(), 401);
  assert.equal((await api.get(absolute(base.replace(/\/annotations$/, "/files/original")))).status(), 401);
  await peer.close();
  console.log("Personal note 201; edited 200; two-tab logout 401; zero model requests.");
}

module.exports = {checkPersonalReader};
