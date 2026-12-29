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
let requests = 0;
let downloads = 0;
const server = createServer(async (request, response) => {
  if (request.url === "/image.png" || request.url === "/interrupted.png") {
    downloads++;
    assert.equal(request.headers.authorization, undefined);
    if (request.url === "/interrupted.png") {
      request.socket.destroy();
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
  if (input.includes(REQUEST_FAILURE_PROMPT)) {
    request.socket.destroy();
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
sidecar.setLocalTool("GenerateImages", createImageGenerationTool({ dataDir, getHost: () => host }));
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
  const generated = await execute(session.id, [{ prompt: "cover", count: 2 }, { prompt: "icon" }]);
  assert.equal(generated.ok, true, JSON.stringify(generated));
  assert.equal(generated.content.results.length, 3);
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
  assert.equal(requests, 8);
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
  assert.equal(requests, 8);
  console.log(
    JSON.stringify({
      ok: true,
      fixtureRequests: requests,
      scenarios: [
        "batch-generation",
        "edit-result",
        "large-image-result",
        "url-result",
        "download-error-classification",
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
