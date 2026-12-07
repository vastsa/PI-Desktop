import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { join } from "node:path";
import { app, BrowserWindow } from "electron";
import { BrowserHost } from "../../apps/desktop/electron/main/browser-host";
import { BrowserPane } from "../../apps/desktop/electron/main/browser-view";

const artifactDir = process.env.BROWSER_CONSOLE_ARTIFACT_DIR;
if (!artifactDir) throw new Error("BROWSER_CONSOLE_ARTIFACT_DIR is required");
app.setPath("userData", join(artifactDir, "profile"));

/** What the page prints while it loads, before anything attaches to it. */
const LINES = ["page booted", "a warning from the page", "third line"];

async function main() {
  const server = createServer((_request, response) => {
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    response.end(`<!doctype html><html><body><button id="probe">idle</button><script>
      ${LINES.map((line) => `console.log(${JSON.stringify(line)});`).join("\n")}
    </script></body></html>`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");

  // The production host and pane drive the guest, so the check covers the
  // path a plugin's console read takes.
  const window = new BrowserWindow({ width: 900, height: 650, show: true, alwaysOnTop: true });
  const panes: BrowserPane[] = [];
  const host = new BrowserHost({
    createPane: (onState, onOpenUrl) => {
      const pane = new BrowserPane(onState, onOpenUrl);
      panes.push(pane);
      return pane;
    },
    isPluginLoaded: () => true,
    getFileRoots: async () => [],
    onState: () => {},
  });
  const session = "console-read";
  let read: string[] = [];
  try {
    host.setWindow(window);
    host.setChromeSurface({
      pluginId: "pi.browser",
      viewId: "browser",
      visible: true,
      bounds: { x: 0, y: 0, width: 880, height: 630 },
    });
    host.setGuestHole("pi.browser", { x: 0, y: 0, width: 880, height: 630 });
    host.setChromeSession(session, "page");
    await host.navigate({ url: `http://127.0.0.1:${address.port}/` }, session);

    // The page has printed its lines by now and nothing has attached to it:
    // this is the first CDP use on the tab.
    read = (await host.console(50, session)).messages.map((message) => message.text);
    for (const line of LINES) {
      assert.ok(read.includes(line), `the first console read on the tab must include ${JSON.stringify(line)}`);
    }
    // A later read answers the same lines from the buffer.
    const again = (await host.console(50, session)).messages.map((message) => message.text);
    for (const line of LINES) assert.ok(again.includes(line), `a later read must still include ${JSON.stringify(line)}`);
  } finally {
    host.dispose();
    window.destroy();
    server.close();
  }
  console.log(
    `BROWSER_CONSOLE_READ ${JSON.stringify({ ok: true, electron: process.versions.electron, read })}`,
  );
}

app.whenReady().then(main).catch((error: unknown) => {
  console.error("BROWSER_CONSOLE_READ_FAILED", error);
  app.exit(1);
});
