import assert from "node:assert/strict";
import { get } from "node:http";
import { buffer } from "node:stream/consumers";
import test from "node:test";
import { gunzipSync } from "node:zlib";
import { webui } from "./helpers/lan-webui-fixture.mjs";

const script = `/* ${"page ".repeat(1000)} */`;
const assets = new Map([
  ["/index.html", { type: "text/html; charset=utf-8", body: '<script src="/app.js" defer></script><a href="/missing">x</a>' }],
  ["/app.js", { type: "text/javascript; charset=utf-8", body: script }],
  ["/assets/chunk-1.js", { type: "text/javascript; charset=utf-8", body: () => Buffer.from(script), immutable: true }],
  ["/picture.png", { type: "image/png", body: Buffer.alloc(4096, 1) }],
]);
const read = (url, headers = {}) => new Promise((resolve, reject) => {
  get(url, { headers }, async (response) => resolve({ status: response.statusCode, headers: response.headers, body: await buffer(response) })).on("error", reject);
});

test("page files are compressed, and unchanged ones are not downloaded again", async (t) => {
  const { origin } = await webui(t, { assets });
  const gzip = { "Accept-Encoding": "gzip, deflate" };

  const index = await read(`${origin}/`, gzip);
  assert.match(index.headers["content-security-policy"], /(?:^|; )manifest-src 'self';/);
  assert.equal(index.headers["cache-control"], "no-cache", "a new version is noticed on the next visit");
  const page = index.body.toString();
  const [, versioned] = /src="(\/app\.js\?v=[^"]+)"/.exec(page);
  assert.match(page, /href="\/missing"/);

  for (const path of [versioned, "/assets/chunk-1.js"]) for (let visit = 0; visit < 2; visit += 1) {
    const file = await read(origin + path, gzip);
    assert.equal(file.headers["content-encoding"], "gzip");
    assert.ok(file.body.length < script.length / 10);
    assert.equal(gunzipSync(file.body).toString(), script);
    assert.match(file.headers["cache-control"], /immutable/);
    assert.match(file.headers["content-security-policy"], /default-src 'none'/);
  }

  // Another version, or none, is checked again and answered without a body.
  const stale = await read(`${origin}/app.js?v=old`, gzip);
  assert.equal(stale.headers["cache-control"], "no-cache");
  const unchanged = await read(`${origin}/app.js`, { ...gzip, "If-None-Match": stale.headers.etag });
  assert.deepEqual([unchanged.status, unchanged.body.length], [304, 0]);

  for (const headers of [{}, { "Accept-Encoding": "gzip;q=0" }]) {
    const plain = await read(`${origin}/app.js`, headers);
    assert.equal(plain.headers["content-encoding"], undefined);
    assert.equal(plain.body.toString(), script);
  }
  assert.equal((await read(`${origin}/picture.png`, gzip)).headers["content-encoding"], undefined);
  assert.equal((await read(`${origin}/nothing.js`)).status, 404);
});
