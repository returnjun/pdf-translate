// node server/tests/protocol_browser.cjs [screenshots-directory] [configured-library-url]
// Edits only its temporary library. The optional configured library receives one real model probe.
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { existsSync } = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const { chromium } = require("playwright");

const project = path.resolve(__dirname, "../..");
const runtime = path.join(project, ".web-runtime", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
const python = process.env.PDF2ZH_TEST_PYTHON || (existsSync(runtime) ? runtime : "python");
const startup = `
import sys, threading
from tempfile import TemporaryDirectory
from flask import Flask
from werkzeug.serving import make_server
sys.path.insert(0, 'tests')
from postgres_test import isolated_postgres
from utils.web_library import register_library
with TemporaryDirectory() as tmp, isolated_postgres() as dsn:
    app = Flask(__name__)
    library = register_library(app, tmp, dsn=dsn)
    server = make_server('127.0.0.1', 0, app, threaded=True)
    thread = threading.Thread(target=server.serve_forever)
    thread.start()
    print(server.server_port, flush=True)
    try:
        sys.stdin.read()
    finally:
        server.shutdown()
        thread.join()
        server.server_close()
        library.close()
`;

async function check(browser, url, writable, screenshots) {
  const page = await browser.newPage({ viewport: { width: 1170, height: 840 } });
  try {
    await page.goto(url);
    await page.getByRole("button", { name: "接口设置", exact: true }).first().click();
    const form = page.getByRole("dialog", { name: "接口设置" });
    const protocol = form.getByLabel("接口协议");
    const test = form.getByRole("button", { name: "测试已保存配置" });
    await protocol.waitFor();
    const cases = writable
      ? [["anthropic_messages", "messages"], ["openai_responses", "responses"], ["openai_chat", "chat/completions"]]
      : [[await protocol.inputValue()]];
    for (const [value, endpoint] of cases) {
      if (writable) {
        await protocol.selectOption(value);
        const base = new URL("/v1", url).href;
        await form.getByLabel("API 地址").fill(base + "/" + endpoint);
        await form.getByLabel("模型名称").fill("ui-verification");
        await form.getByLabel("API Key").fill("local-test");
        assert(await test.isDisabled(), "Unsaved configuration must not be probed");
        await form.getByRole("button", { name: "保存设置" }).click();
        await form.getByText("接口设置已保存。").waitFor();
        assert.equal(await form.getByLabel("API 地址").inputValue(), base);
      }
      assert.equal(await form.getByLabel("API Key").inputValue(), "");
      const response = page.waitForResponse(r => r.url().endsWith("/api/settings/verify"));
      await test.click();
      const result = await (await response).json();
      assert.equal(result.accessible, !writable);
      assert.equal(result.protocol, value);
      assert(Number.isInteger(result.elapsed_ms) && result.elapsed_ms >= 0);
      assert.equal(result.upstream_status, writable ? 404 : 200);
      await form.getByText(writable ? "不可访问" : "可访问", { exact: true }).waitFor();
      await form.getByText("响应耗时 " + result.elapsed_ms + " ms", { exact: true }).waitFor();
      await form.getByText(new RegExp("HTTP " + result.upstream_status + "$")).waitFor();
      if (screenshots && (!writable || value === "anthropic_messages")) {
        await page.screenshot({ path: path.join(screenshots, "protocol-" + (writable ? "unavailable" : "accessible") + ".png") });
      }
      console.log(value, "accessible=" + result.accessible, "upstream HTTP", result.upstream_status, result.elapsed_ms, "ms");
    }
  } finally { await page.close(); }
}

async function main() {
  const browser = await chromium.launch(process.env.PDF2ZH_TEST_BROWSER ?
    { executablePath: process.env.PDF2ZH_TEST_BROWSER } : { channel: "chrome" });
  try {
    const server = spawn(python, ["-u", "-c", startup], {
      cwd: path.join(project, "server"), windowsHide: true, stdio: ["pipe", "pipe", "inherit"],
    });
    const exited = once(server, "exit");
    try {
      const lines = readline.createInterface({ input: server.stdout });
      const { value } = await lines[Symbol.asyncIterator]().next();
      assert(Number(value) > 0, "Temporary library did not start");
      await check(browser, "http://127.0.0.1:" + value, true, process.argv[2]);
    } finally {
      server.stdin.end();
      await exited;
    }
    if (process.argv[3]) await check(browser, process.argv[3], false, process.argv[2]);
  } finally { await browser.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
