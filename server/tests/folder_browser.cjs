// node server/tests/folder_browser.cjs [screenshot-directory]
// Starts the actual Flask library on a random loopback port with its own database.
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
const setup = `
import base64, json, sys, threading
from tempfile import TemporaryDirectory
import pymupdf
from werkzeug.serving import make_server
sys.path.insert(0, 'tests')
from postgres_test import isolated_postgres, owner_test_app
with TemporaryDirectory() as root, isolated_postgres() as dsn, pymupdf.open() as pdf:
    pdf.new_page().insert_text((72, 90), "Literature search methods", fontsize=20)
    app, credentials = owner_test_app(root, dsn)
    library = app.extensions["pdf_library"]
    server = make_server('127.0.0.1', 0, app, threaded=True)
    thread = threading.Thread(target=server.serve_forever)
    thread.start()
    print(json.dumps({'port': server.server_port, 'pdf': base64.b64encode(pdf.tobytes()).decode(),
                      'credentials': credentials}), flush=True)
    try:
        sys.stdin.read()
    finally:
        server.shutdown()
        thread.join()
        server.server_close()
        library.close()
`;

async function checkLibrary(baseURL, bytes, credentials, screenshots) {
  const executablePath = process.env.PDF2ZH_TEST_BROWSER;
  const browser = await chromium.launch(executablePath ? { executablePath } : { channel: "chrome" });
  try {
    const page = await browser.newPage({ baseURL, viewport: { width: 1440, height: 900 } });
    assert.equal((await page.request.post("/api/login", { data: credentials })).status(), 200);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    const card = (kind, id) => page.locator(`#file-grid [data-kind="${kind}"][data-id="${id}"]`);
    const dialog = () => page.getByRole("dialog");
    const atFolder = id => page.locator(`#breadcrumbs [aria-current="page"][href="${id ? "#folder/" + id : "#library"}"]`)
      .waitFor({ timeout: 4000 });
    const response = (method, route) => page.waitForResponse(r =>
      r.request().method() === method && new URL(r.url()).pathname === route);
    const createFolder = async (name) => {
      await page.locator("#new-folder").click();
      await dialog().getByLabel("文件夹名称").fill(name);
      const created = response("POST", "/api/folders");
      await dialog().getByRole("button", { name: "创建", exact: true }).click();
      const r = await created;
      assert.equal(r.status(), 201);
      const { folder } = await r.json();
      await card("folder", folder.id).waitFor();
      return folder.id;
    };
    const erase = async (kind, id) => {
      await card(kind, id).locator(".file-name").press("Delete");
      const route = "/api/" + (kind === "folder" ? "folders/" : "documents/") + id;
      const erased = response("DELETE", route);
      await dialog().getByRole("button", { name: "确认删除" }).click();
      assert.equal((await erased).status(), 200);
      await card(kind, id).waitFor({ state: "detached" });
    };
    await page.goto("/#library");
    const folderId = await createFolder("参考文献");
    const otherFolder = await createFolder("研读笔记");
    const uploaded = response("POST", "/api/documents");
    await page.locator("#file-input").setInputFiles({ name: "文献检索方法.pdf", mimeType: "application/pdf", buffer: bytes });
    const uploadResult = await uploaded;
    assert.equal(uploadResult.status(), 201);
    const doc = (await uploadResult.json()).document;
    assert.equal(doc.folder_id, null);
    await page.waitForURL("**/#doc/" + doc.id);
    await page.locator("#library-back").click();
    const file = card("document", doc.id);
    const folder = card("folder", folderId);
    await file.waitFor();
    if (screenshots) await page.screenshot({ path: path.join(screenshots, "folder-library.png") });

    const docPath = "/api/documents/" + doc.id;
    const moved = response("PATCH", docPath);
    await file.dragTo(folder);
    const moveResult = await moved;
    assert.equal(moveResult.status(), 200);
    assert.equal((await moveResult.json()).document.folder_id, folderId);
    await file.waitFor({ state: "detached" });
    await folder.locator(".file-name").click();
    await page.waitForURL("**/#folder/" + folderId);
    await file.locator(".file-name").press("F2");
    await dialog().getByLabel("文档名称").fill("文献检索方法（已整理）.pdf");
    const renamed = response("PATCH", docPath);
    await dialog().getByRole("button", { name: "保存名称" }).click();
    assert.equal((await renamed).status(), 200);
    await page.reload();
    await file.getByText("文献检索方法（已整理）.pdf", { exact: true }).waitFor();
    const persisted = (await (await page.request.get(docPath)).json()).document;
    assert.equal(persisted.folder_id, folderId);
    assert.equal(persisted.name, "文献检索方法（已整理）.pdf");
    if (screenshots) await page.screenshot({ path: path.join(screenshots, "folder-contents.png") });

    // Arrive from a collection so browser history and the real parent disagree.
    const childId = await createFolder("精读");
    const child = card("folder", childId);
    await page.locator('[data-filter="completed"]').click();
    await page.waitForURL("**/#collection/completed");
    await page.goto("/#folder/" + childId);
    await atFolder(childId);
    const search = page.locator("#search");
    await search.fill("ab");
    await search.press("Backspace");
    assert.equal(await search.inputValue(), "a");
    await search.press("Home");
    await search.press("Delete");
    assert.equal(await search.inputValue(), "");
    await page.locator("#new-folder").click();
    await dialog().getByRole("button", { name: "取消" }).press("Backspace");
    assert(await dialog().isVisible());
    await page.keyboard.press("Escape");
    await page.keyboard.press("Control+Backspace");
    await page.keyboard.press("Shift+Delete");
    await atFolder(childId);

    await page.keyboard.down("Backspace");
    await atFolder(folderId);
    await page.keyboard.down("Backspace");
    await page.keyboard.up("Backspace");
    assert.equal(new URL(page.url()).hash, "#folder/" + folderId, "Holding the key must stop after one level");
    await child.locator(".file-name").click();
    await atFolder(childId);
    await page.keyboard.press("Delete");
    await atFolder(folderId);
    await erase("folder", childId);
    await file.locator(".file-name").press("Backspace");
    await atFolder(null);
    await page.keyboard.press("Backspace");
    assert.equal(new URL(page.url()).hash, "#library");
    await page.locator('[data-filter="active"]').click();
    await page.waitForURL("**/#collection/active");
    await page.keyboard.press("Backspace");
    await atFolder(null);
    await folder.locator(".file-name").click();
    await atFolder(folderId);

    const opened = response("GET", docPath + "/files/original");
    await file.locator(".file-name").click();
    const pdf = await opened;
    assert.equal(pdf.status(), 200);
    assert.deepEqual(await pdf.body(), bytes);
    await page.locator("#viewer canvas").first().waitFor();
    await page.locator("#viewer").press("Backspace");
    await page.keyboard.press("Delete");
    assert.equal(new URL(page.url()).hash, "#doc/" + doc.id);
    await page.locator("#library-back").click();
    await page.waitForURL("**/#folder/" + folderId);
    const root = page.locator('[data-drop-folder=""]').first();
    const restored = response("PATCH", docPath);
    await file.dragTo(root);
    assert.equal((await (await restored).json()).document.folder_id, null);
    await file.waitFor({ state: "detached" });
    await root.click();
    await erase("document", doc.id);
    await erase("folder", folderId);
    await erase("folder", otherFolder);
    assert.deepEqual((await (await page.request.get("/api/folders")).json()).folders, []);
    assert.deepEqual((await (await page.request.get("/api/documents")).json()).documents, []);
    assert.deepEqual(errors, []);
    console.log("Passed: parent navigation, keyboard guards, create folders, upload, drag, F2 rename, refresh, read original PDF and confirm deletion.");
  } finally {
    await browser.close();
  }
}

async function run() {
  const server = spawn(python, ["-u", "-c", setup], {
    cwd: path.join(project, "server"), windowsHide: true, stdio: ["pipe", "pipe", "inherit"],
  });
  const exited = once(server, "exit");
  try {
    const lines = readline.createInterface({ input: server.stdout });
    const { value } = await lines[Symbol.asyncIterator]().next();
    assert(value, "Temporary PDF library did not start");
    const { port, pdf, credentials } = JSON.parse(value);
    await checkLibrary("http://127.0.0.1:" + port, Buffer.from(pdf, "base64"), credentials, process.argv[2]);
  } finally {
    server.stdin.end();
    await exited;
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
