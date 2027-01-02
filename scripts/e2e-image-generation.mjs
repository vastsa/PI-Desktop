/** Isolated host/stdio/HTTP/filesystem candidate gate; no paid providers. */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { register } from "node:module";
import { mkdtemp, mkdir, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { Host, resolveHostBinary } from "./e2e/host.mjs";
import { AgentSidecar } from "../packages/host-runtime/dist/agent-sidecar.js";
register(new URL("../apps/desktop/test/helpers/ts-import-hooks.mjs", import.meta.url));
const { createImageGenerationTool } = await import(
  "../apps/desktop/electron/main/services/image-generation-service.ts"
);
const dataDir = await mkdtemp(join(tmpdir(), "pi-image-e2e-"));
const host = new Host(resolveHostBinary(), dataDir);
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9mQAAAAASUVORK5CYII=",
  "base64",
);
// A PNG-signed payload whose base64 (~8.4M chars) overflowed the old validator (#2128).
const largePng = Buffer.concat([png, Buffer.alloc(6 * 1024 * 1024, 0x5a)]);
const LARGE_PROMPT = "large upscale";
const URL_PROMPT = "URL result";
const RESET_PROMPT = "URL download interrupted";
const REQUEST_FAILURE_PROMPT = "request interrupted";
const BODY_RESET_PROMPT = "pinned download body interrupted";
const FAKE_RESET_PROMPT = "fake-IP download interrupted";
const FAKE_AUTH_PROMPT = "fake-IP download HTTP 401";
const FAKE_SERVER_PROMPT = "fake-IP download HTTP 503";
const FAKE_URL_PROMPT = "fake-IP URL result";
let requests = 0;
let downloads = 0;
const generationOptions = [];
const server = createServer(async (request, response) => {
  if (["/image.png", "/interrupted.png", "/body-interrupted.png", "/unauthorized.png", "/unavailable.png"].includes(request.url)) {
    downloads++;
    assert.equal(request.headers.authorization, undefined);
    if (request.url === "/interrupted.png") {
      request.socket.destroy();
    } else if (request.url === "/body-interrupted.png") {
      response.writeHead(200, { "Content-Type": "image/png", "Content-Length": png.length });
      response.write(png.subarray(0, 24));
      setTimeout(() => response.destroy(), 50);
    } else if (request.url === "/unauthorized.png" || request.url === "/unavailable.png") {
      response.writeHead(request.url === "/unauthorized.png" ? 401 : 503, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { code: "image_host_failure", message: "synthetic image host error" } }));
    } else {
      response.setHeader("Content-Type", "image/png");
      response.end(png);
    }
    return;
  }
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  requests++;
  const input = Buffer.concat(chunks);
  if (request.url.endsWith("/generations")) {
    const { prompt, size = "default", quality = "default" } = JSON.parse(input.toString());
    generationOptions.push(`${prompt}:${size}:${quality}`);
  }
  if (input.includes("rejected icon")) {
    response.writeHead(400, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { code: "invalid_size", message: "Unsupported dimensions", debug: "private" } }));
    return;
  }
  if (input.includes(REQUEST_FAILURE_PROMPT)) {
    request.socket.destroy();
    return;
  }
  const urlCases = [
    [BODY_RESET_PROMPT, "127.0.0.1", "/body-interrupted.png"],
    [FAKE_RESET_PROMPT, "198.18.0.10", "/interrupted.png"],
    [FAKE_AUTH_PROMPT, "198.18.0.10", "/unauthorized.png"],
    [FAKE_SERVER_PROMPT, "198.18.0.10", "/unavailable.png"],
    [FAKE_URL_PROMPT, "198.18.0.10", "/image.png"],
  ];
  const urlCase = urlCases.find(([prompt]) => input.includes(prompt));
  if (urlCase) {
    const [, hostname, path] = urlCase;
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ data: [{ url: `http://${hostname}:${server.address().port}${path}` }] }));
    return;
  }
  if (input.includes(URL_PROMPT) || input.includes(RESET_PROMPT)) {
    const path = input.includes(RESET_PROMPT) ? "/interrupted.png" : "/image.png";
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ data: [{ url: `http://127.0.0.1:${server.address().port}${path}` }] }));
    return;
  }
  const image = input.includes(LARGE_PROMPT) ? largePng : png;
  response.setHeader("Content-Type", "application/json");
  response.end(JSON.stringify({ data: [{ b64_json: image.toString("base64") }] }));
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
// Only the LLM edge is simulated; reverse RPC, authorization and execution are real.
const child = `const rl=require('node:readline').createInterface({input:process.stdin});const p=new Map();rl.on('line',line=>{const m=JSON.parse(line);if(m.method==='probe'){p.set('r'+m.id,m.id);console.log(JSON.stringify({id:'r'+m.id,method:'host.proxy',params:m.params}));}else if(p.has(m.id)){console.log(JSON.stringify({...m,id:p.get(m.id)}));p.delete(m.id);}});`;
const sidecar = new AgentSidecar({
  launch: { command: process.execPath, args: ["-e", child] },
  onStderr: (text) => process.stderr.write(text),
});
sidecar.setHost({
  call: (method, params) => host.call(method, params),
  onNotification: () => () => {},
  onExit: () => () => {},
});
// Simulate the explicitly enabled fake-IP proxy transport with a local HTTP
// fixture. Only the fixed benchmark address can be mapped, and no real proxy,
// DNS configuration or external network is used.
sidecar.setLocalTool("GenerateImages", createImageGenerationTool({
  dataDir,
  getHost: () => host,
  allowFakeIp: () => true,
  fetchImpl: (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === "198.18.0.10") {
      assert.equal(init?.redirect, "error");
      assert.equal(new Headers(init?.headers).has("Authorization"), false);
      url.hostname = "127.0.0.1";
    }
    assert.equal(url.hostname, "127.0.0.1");
    assert.equal(url.port, String(server.address().port));
    return fetch(url, init);
  },
}));
try {
  await host.start();
  const project = join(dataDir, "project");
  await mkdir(project);
  await host.call("workspace.set", { path: project });
  const { provider } = await host.call("providers.create", {
    name: "Image fixture",
    type: "openai_compatible",
    protocol: "openai_compatible",
    authKind: "none",
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    defaultModelId: "image-fixture",
    apiStyle: "chat_completions",
  });
  const binding = { providerId: provider.id, modelId: "image-fixture" };
  await host.call("settings.set", {
    defaultPermissionMode: "auto",
    imageGeneration: binding,
    defaultModelId: "chat-fixture",
  });
  const { session } = await host.call("session.create", {
    title: "Image test",
    mode: "agent",
    projectPath: project,
    providerId: provider.id,
    modelId: "chat-fixture",
  });
  const execute = (id, items) =>
    sidecar.call("probe", {
      method: "tools.execute",
      params: {
        sessionId: id,
        toolCallId: randomUUID(),
        toolName: "GenerateImages",
        mode: "agent",
        args: { items },
      },
    });
  const generated = await execute(session.id, [
    { prompt: "cover", count: 2, size: "2160x3840", quality: "high" }, { prompt: "icon" },
    { prompt: "rejected icon" },
  ]);
  assert.deepEqual(generationOptions.sort(), [
    "cover:2160x3840:high", "cover:2160x3840:high", "icon:default:default", "rejected icon:default:default",
  ]);
  assert.equal(generated.ok, true, JSON.stringify(generated));
  assert.equal(generated.content.results.length, 4);
  // The fixture deliberately ignores size. Report actual pixels, not requested pixels.
  assert.equal(generated.content.results[0].width, 1);
  assert.equal(generated.content.results[0].height, 1);
  assert.deepEqual(generated.content.results[3], {
    index: 3, status: "failed", errorCode: "IMAGE_HTTP_400",
    providerCode: "invalid_size", errorMessage: "Unsupported dimensions",
  });
  const source = generated.content.results[0].path;
  const edited = await execute(session.id, [{ prompt: "green background", images: [source] }]);
  assert.equal(edited.ok, true, JSON.stringify(edited));
  assert.notEqual(edited.content.results[0].path, source);
  const large = await execute(session.id, [{ prompt: LARGE_PROMPT }]);
  assert.equal(large.ok, true, JSON.stringify(large).slice(0, 2000));
  assert.equal(large.content.results[0].status, "succeeded", JSON.stringify(large.content.results[0]));
  assert.ok((await readFile(large.content.results[0].path)).equals(largePng));
  const urlResult = await execute(session.id, [{ prompt: URL_PROMPT }]);
  assert.equal(urlResult.ok, true, JSON.stringify(urlResult));
  assert.deepEqual(await readFile(urlResult.content.results[0].path), png);
  const savedBeforeFailure = (await readdir(dirname(source))).sort();
  const interrupted = await execute(session.id, [{ prompt: RESET_PROMPT }]);
  assert.equal(interrupted.ok, false);
  console.log(JSON.stringify({ scenario: "URL download interrupted", results: interrupted.content.results, requests, downloads }));
  assert.deepEqual(interrupted.content.results, [{ index: 0, status: "failed", errorCode: "IMAGE_DOWNLOAD_FAILED" }]);
  const requestFailure = await execute(session.id, [{ prompt: REQUEST_FAILURE_PROMPT }]);
  assert.equal(requestFailure.ok, false);
  console.log(JSON.stringify({ scenario: "generation request interrupted", results: requestFailure.content.results, requests, downloads }));
  assert.deepEqual(requestFailure.content.results, [{ index: 0, status: "failed", errorCode: "IMAGE_REQUEST_FAILED" }]);
  assert.equal(downloads, 2);
  assert.deepEqual((await readdir(dirname(source))).sort(), savedBeforeFailure);
  const bodyFailure = await execute(session.id, [{ prompt: BODY_RESET_PROMPT }]);
  const fakeReset = await execute(session.id, [{ prompt: FAKE_RESET_PROMPT }]);
  const fakeServer = await execute(session.id, [{ prompt: FAKE_SERVER_PROMPT }]);
  const fakeBatch = await execute(session.id, [{ prompt: FAKE_AUTH_PROMPT, count: 2 }, { prompt: FAKE_URL_PROMPT }]);
  console.log(JSON.stringify({ scenario: "download boundaries", bodyFailure: bodyFailure.content.results, fakeReset: fakeReset.content.results, fakeServer: fakeServer.content.results, fakeBatch: fakeBatch.content.results.map(({ status, errorCode }) => ({ status, errorCode })), requests, downloads }));
  for (const result of [bodyFailure, fakeReset, fakeServer]) {
    assert.equal(result.ok, false);
    assert.deepEqual(result.content.results, [{ index: 0, status: "failed", errorCode: "IMAGE_DOWNLOAD_FAILED" }]);
  }
  assert.deepEqual(fakeBatch.content.results.slice(0, 2), [
    { index: 0, status: "failed", errorCode: "IMAGE_DOWNLOAD_FAILED" },
    { index: 1, status: "failed", errorCode: "IMAGE_DOWNLOAD_FAILED" },
  ]);
  assert.equal(fakeBatch.content.results[2].status, "succeeded");
  assert.deepEqual(await readFile(fakeBatch.content.results[2].path), png);
  assert.equal(downloads, 8);
  assert.equal((await readdir(dirname(source))).length, savedBeforeFailure.length + 1);
  await host.call("session.appendMessage", {
    sessionId: session.id,
    message: {
      id: randomUUID(),
      role: "tool",
      content: "",
      toolName: "GenerateImages",
      toolResult: { details: generated.content },
      createdAt: new Date().toISOString(),
      status: "complete",
    },
  });
  const { session: plan } = await host.call("session.create", {
    title: "Plan",
    mode: "plan",
    projectPath: project,
  });
  const denied = await execute(plan.id, [{ prompt: "must not run" }]);
  assert.equal(denied.ok, false);
  assert.equal(requests, 15);
  await host.restart();
  const restored = await host.call("settings.get");
  assert.deepEqual(restored.imageGeneration, binding);
  assert.equal(restored.defaultModelId, "chat-fixture");
  const recovered = await host.call("session.get", { id: session.id });
  assert.deepEqual(recovered.session.messages[0].toolResult.details, generated.content);
  assert.deepEqual(await readFile(source), png);
  await host.call("settings.set", { imageGeneration: null });
  assert.equal(
    (await execute(session.id, [{ prompt: "unset" }])).errorCode,
    "IMAGE_NOT_CONFIGURED",
  );
  assert.equal(requests, 15);
  console.log(
    JSON.stringify({
      ok: true,
      fixtureRequests: requests,
      scenarios: [
        "batch-generation",
        "provider-error-restart",
        "edit-result",
        "large-image-result",
        "url-result",
        "download-error-classification",
        "fake-ip-download-and-mid-body-interruption",
        "host-plan-denial",
        "settings-and-transcript-restart",
        "clear-binding",
      ],
    }),
  );
} finally {
  await sidecar.dispose();
  await host.stop();
  await new Promise((resolve) => server.close(resolve));
  await rm(dataDir, { recursive: true, force: true });
}
