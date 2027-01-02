import assert from "node:assert/strict";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { app, BrowserWindow, nativeImage } from "electron";
import { BrowserHost } from "../../apps/desktop/electron/main/browser-host";
import { BrowserPane } from "../../apps/desktop/electron/main/browser-view";
import { createBrowserOperations } from "../../apps/desktop/electron/main/racp-host/browser";
import { createLocalSessions } from "../../apps/desktop/electron/main/racp-host/conversations";

const output = process.env.BROWSER_REMOTE_ARTIFACT_DIR;
if (!output) throw new Error("BROWSER_REMOTE_ARTIFACT_DIR is required");
app.setPath("userData", join(output, "profile"));

/** A paired device uses a page that is hidden on the computer. */
async function probe(output: string) {
  const server = createServer((_request, response) => {
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    response.end(`<!doctype html><title>Remote</title><style>body{margin:0;height:4000px;background:rgb(45,107,199)}
      button{position:absolute;left:50%;top:100px;width:120px;height:60px}input{position:absolute;left:10px;top:200px;width:200px;height:40px}</style>
      <form onsubmit="event.preventDefault();window.sent=document.querySelector('input').value"><input></form>
      <button onclick="window.taps=(window.taps||0)+1;document.body.style.background='rgb(177,77,47)'">Tap</button>`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  const window = new BrowserWindow({ width: 1000, height: 700, show: true });
  const host = new BrowserHost({
    createPane: (onState, onOpenUrl) => new BrowserPane(onState, onOpenUrl), isPluginLoaded: () => true, getFileRoots: async () => [], onState: () => {},
  });
  const browser = createBrowserOperations({ browser: host, sessions: createLocalSessions(async () => new Set(["A"])), shrink: (jpeg) => jpeg });
  try {
    await window.loadURL("data:text/html,<h1>Remote browser validation</h1>");
    host.setWindow(window);
    const { tabId } = await browser["browser/navigate"]({ sessionId: "A", url: `http://127.0.0.1:${address.port}/` });
    const page = { sessionId: "A", tabId };
    const read = (expression: string) => host.evaluate(expression, "A", tabId);
    const settled = () => new Promise((resolve) => setTimeout(resolve, 300));
    await settled();

    const first = await browser["browser/getFrame"](page);
    assert.equal(first.state.title, "Remote");
    const image = nativeImage.createFromBuffer(Buffer.from(first.picture!.data, "base64"));
    assert(image.getSize().width > 0);
    writeFileSync(join(output, "first.jpg"), Buffer.from(first.picture!.data, "base64"));
    const same = await browser["browser/getFrame"]({ ...page, after: first.tag });
    assert.equal(same.picture, undefined, "an unchanged page sends no picture");

    const [width, height] = await read("[innerWidth, innerHeight]") as [number, number];
    await browser["browser/input"]({ ...page, input: { type: "tap", x: 0.5 + 60 / width, y: 130 / height } });
    assert.equal(await read("window.taps"), 1);
    await settled();
    assert.notEqual((await browser["browser/getFrame"]({ ...page, after: first.tag })).picture, undefined, "a tap shows in the next picture");

    await browser["browser/input"]({ ...page, input: { type: "tap", x: 100 / width, y: 220 / height } });
    await browser["browser/input"]({ ...page, input: { type: "text", text: "héllo 你好x" } });
    await browser["browser/input"]({ ...page, input: { type: "key", key: "Backspace" } });
    await browser["browser/input"]({ ...page, input: { type: "key", key: "Enter" } });
    assert.equal(await read("window.sent"), "héllo 你好");
    await browser["browser/input"]({ ...page, input: { type: "scroll", x: 0.5, y: 0.5, dx: 0, dy: 1 } });
    await settled();
    assert(Number(await read("scrollY")) > 0, "a swipe scrolls the page");

    host.closeTab("A", tabId);
    await assert.rejects(browser["browser/getFrame"](page), { code: "NOT_FOUND" });
    console.log("BROWSER_REMOTE {\"ok\":true}");
  } finally {
    host.dispose();
    window.destroy();
    server.close();
  }
}

app.whenReady().then(() => probe(output)).then(() => app.exit(0), (error) => { console.error(error); app.exit(1); });
