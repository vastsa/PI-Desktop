import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { app, BrowserWindow } from "electron";
import { BrowserPane } from "../../apps/desktop/electron/main/browser-view";

const artifactDir = process.env.BROWSER_LOCAL_FILE_ARTIFACT_DIR;
if (!artifactDir) throw new Error("BROWSER_LOCAL_FILE_ARTIFACT_DIR is required");
const artifactRoot = artifactDir;
app.setPath("userData", join(artifactRoot, "profile"));

async function run(): Promise<void> {
  const workspace = mkdtempSync(join(artifactRoot, "workspace-"));
  const outside = mkdtempSync(join(artifactRoot, "outside-"));
  const outsideStart = join(outside, "start.html");
  const outsideNext = join(outside, "next.html");
  const outsideMissing = join(outside, "missing.html");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(outsideNext, "<!doctype html><title>Outside next</title><p>Outside sibling</p>");
  const outsideNextUrl = pathToFileURL(realpathSync(outsideNext)).href;
  writeFileSync(outsideStart, `<!doctype html><title>Outside start</title>
    <a id="next" href="${outsideNextUrl}">Next local file</a>`);
  const outsideStartUrl = pathToFileURL(realpathSync(outsideStart)).href;

  const certificates = join(process.cwd(), "scripts/e2e/fixtures/certificates");
  const tls = createHttpsServer({
    key: readFileSync(join(certificates, "localhost-key.pem")),
    cert: readFileSync(join(certificates, "localhost-cert.pem")),
  }, (_request, response) => response.end("TLS fixture"));
  tls.listen(0, "127.0.0.1");
  await once(tls, "listening");
  const tlsAddress = tls.address();
  assert(tlsAddress && typeof tlsAddress !== "string");
  const untrusted = "https://localhost:" + tlsAddress.port;
  let blockedHits = 0;
  const blocked = createServer((_request, response) => {
    blockedHits++;
    response.end("unexpected");
  });
  blocked.listen(0, "127.0.0.1");
  await once(blocked, "listening");
  const other = blocked.address();
  assert(other && typeof other !== "string");
  const forbidden = `http://127.0.0.1:${other.port}/`;
  const server = createServer((request, response) => {
    if (request.url === "/redirect") {
      response.writeHead(302, { Location: forbidden }).end();
      return;
    }
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    response.end("<!doctype html><title>HTTP page</title><p>HTTP fixture</p>");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  const httpUrl = `http://127.0.0.1:${address.port}/`;
  const window = new BrowserWindow({ width: 800, height: 600, show: false });
  process.env.PI_CODE_BROWSER_ALLOWED_ORIGINS = [httpUrl, untrusted].join(",");
  const popups: string[] = [];
  const pane = new BrowserPane(() => {}, (url) => popups.push(url));

  try {
    pane.setWindow(window);
    pane.setBounds({ x: 0, y: 0, width: 700, height: 500 });
    pane.setVisible(true);

    const fileUrlState = await pane.navigateAndWait(outsideStartUrl, workspace, 5_000);
    assert.equal(fileUrlState?.url, outsideStartUrl, "file URL outside the workspace loads");
    const wc = pane.getWebContents();
    assert(wc, "browser guest exists after file navigation");
    assert.equal(await wc.executeJavaScript("document.title"), "Outside start");

    const absoluteState = await pane.navigateAndWait(outsideNext, workspace, 5_000);
    assert.equal(absoluteState?.url, outsideNextUrl, "absolute path outside the workspace loads");
    assert.equal(await wc.executeJavaScript("document.title"), "Outside next");

    await pane.navigateAndWait(outsideStart, workspace, 5_000);
    const localWillNavigate = once(wc, "will-navigate").then(([event, url]) => ({
      prevented: event.defaultPrevented,
      url: url as string,
    }));
    const localLinkNavigation = once(wc, "did-navigate").then(([event, url]) => url as string);
    const localPageLoaded = once(wc, "did-finish-load");
    await wc.executeJavaScript("document.querySelector('#next').click()").catch(() => undefined);
    const localAttempt = await localWillNavigate;
    assert.equal(localAttempt.prevented, false, "local pages may navigate outside the workspace");
    assert.equal(await localLinkNavigation, outsideNextUrl, "a local page follows an outside file link");
    await localPageLoaded;
    assert.equal(await wc.executeJavaScript("document.title"), "Outside next");

    await pane.navigateAndWait(httpUrl, workspace, 5_000);
    assert.equal(wc.getURL(), httpUrl, "HTTP fixture loads");

    const missingState = await pane.navigateAndWait(outsideMissing, workspace, 5_000);
    assert.equal(missingState, null, "missing local files are rejected");
    assert.equal(wc.getURL(), httpUrl, "missing files never reach Electron navigation");
    assert.equal(pane.getState()?.loadError, "LOCAL_FILE_NOT_ALLOWED");

    assert.equal(await pane.navigateAndWait(forbidden, workspace), null);
    const load = (url: string) => wc.executeJavaScript(
      `fetch(${JSON.stringify(url)}, {mode:"no-cors"}).then(() => true, () => false)`,
    );
    assert.equal(await load(httpUrl), true);
    assert.equal(await load(forbidden), false);
    assert.equal(await load(httpUrl + "redirect"), false);
    await wc.executeJavaScript(`window.open(${JSON.stringify(forbidden)}); window.open(location.href); void 0`);
    assert.deepEqual(popups, [httpUrl]);
    await pane.navigateAndWait(httpUrl + "redirect", workspace, 5_000);
    assert.equal(blockedHits, 0);
    await pane.navigateAndWait(untrusted, workspace, 5_000);
    assert.match(pane.getState()?.loadError ?? "", /ERR_CERT_/);

    console.log(JSON.stringify({
      ok: true,
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      fileUrl: true,
      absolutePath: true,
      localFileLink: true,
      httpPageLoads: true,
      blockedCrossOriginRequests: true,
      rejectedUntrustedCertificate: true,
      missingFileBlocked: true,
    }));
  } finally {
    pane.dispose();
    blocked.close();
    tls.close();
    if (!window.isDestroyed()) window.destroy();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
}

app.whenReady().then(run).then(
  () => app.exit(0),
  (error: unknown) => { console.error(error); app.exit(1); },
);
