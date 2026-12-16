// Run from test_paper_analyses_live with an isolated owner and real model.
const assert = require("node:assert/strict");
const path = require("node:path");
const {chromium} = require("playwright");
const [baseURL, first, second] = process.argv.slice(2);

async function exercise(context, page) {
  const errors = [];
  const find = selector => page.locator(selector);
  const shots = process.env.PDF2ZH_PAPER_SCREENSHOTS;
  const shot = name => shots && page.screenshot({path: path.join(shots, name + ".png")});
  let submissions = 0;
  page.on("pageerror", error => errors.push(error.message));
  page.on("response", r => {
    if (r.status() >= 400) errors.push([r.status(), r.url()]);
    if (r.url().endsWith("/api/paper-analyses") && r.request().method() === "POST") submissions++;
  });
  const data = {username:process.env.PDF2ZH_TEST_USER, password:process.env.PDF2ZH_TEST_PASSWORD};
  assert.equal((await context.request.post("/api/login", {data})).status(), 200);

  async function generate() {
    const response = page.waitForResponse(r => r.url().endsWith("/api/paper-analyses")
      && r.request().method() === "POST");
    await find("#paper-generate").click();
    assert.equal((await response).status(), 202);
    assert.equal((await (await response).json()).analysis.status, "running");
    await find(".paper-progress").waitFor();
  }

  async function verify(name) {
    await find("#paper-report, .paper-error").first().waitFor({timeout:220000});
    if (await find(".paper-error").isVisible()) throw Error(await find(".paper-error").innerText());
    assert.equal(await find(".paper-insight").count(), 3);
    await shot(name);
    const links = find("#paper-report a.paper-source");
    assert(await links.count() > 0);
    const pageTwo = find('a.paper-source[href$="?page=2"]');
    const source = await pageTwo.count() ? pageTwo.first() : links.first();
    const href = await source.getAttribute("href");
    const number = href.split("page=")[1];
    const [pdf] = await Promise.all([context.waitForEvent("page"), source.click()]);
    await pdf.locator('.pdf-paper[data-kind="original"][data-page="' + number + '"] canvas').first().waitFor();
    assert.equal(new URL(pdf.url()).hash, href);
    assert.equal(await pdf.locator("#page-number").inputValue(), number);
    assert.equal(await pdf.locator('[data-mode="original"]').getAttribute("aria-pressed"), "true");
    await pdf.close();
    console.log(name, "visible references:", await links.count(), "opened original PDF page", number);
    return find(".paper-overview p").innerText();
  }

  try {
    await page.goto("/#doc/" + first);
    await find("#read-paper").click();
    await generate();
    await find("#paper-close").click();
    await find("#read-paper").click();
    const overview = await verify("reading");
    assert.equal(await find(".paper-section:not(.paper-insight)").count(), 6);
    await page.reload();
    await find("#read-paper").click();
    await find("#paper-report").waitFor();
    assert.equal(await find(".paper-overview p").innerText(), overview);
    await find("#paper-close").click();
    await find("#library-back").click();
    await find("#compare-papers").click();
    const select = id => find('#paper-options input[value="' + id + '"]');
    await select(first).check();
    assert(await find("#paper-view-selection").isDisabled());
    await find("#paper-search").fill("提取实验");
    assert(await select(first).isHidden());
    await select(second).check();
    await find("#paper-search").fill("");
    await shot("picker");
    await find("#paper-view-selection").click();
    await generate();
    await verify("comparison");
    assert.equal(await find(".paper-matrix tbody tr").count(), 6);
    assert.equal(await find(".paper-matrix tbody td").count(), 12);
    for (const id of [first, second]) assert(await find('a.paper-source[href^="#doc/' + id + '?"]').count());
    await page.setViewportSize({width:390, height:844});
    await find(".paper-body").evaluate(node => { node.scrollTop = 0; });
    assert(await find(".paper-body").evaluate(node => node.scrollWidth <= node.clientWidth + 1));
    await shot("mobile");
    assert.equal(submissions, 2);
    assert.deepEqual(errors, []);
  } catch (error) {
    await shot("failure");
    throw error;
  }
}

(async () => {
  const browser = await chromium.launch({channel:"chrome"});
  try {
    const context = await browser.newContext({baseURL, viewport:{width:1440,height:920}});
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    await exercise(context, page);
  } finally {
    await browser.close();
  }
})().catch(error => {console.error(error); process.exitCode = 1;});
