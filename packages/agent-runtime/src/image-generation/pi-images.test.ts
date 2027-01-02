import { expect, it, vi } from "vitest";
import { createModels, createProvider, type AssistantImages, type ImageModel } from "@earendil-works/pi-ai";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import { createImageBinding, generateImageBatch, type ImageOperationMetadata } from "./index.js";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8=";
const input = { items: [{ prompt: "draw" }] };
const signal = () => new AbortController().signal;
const save = vi.fn(async (_image: unknown, index: number) => `/scratch/${index}.png`);
const endpoint = { baseUrl: "https://images.example/v1", modelId: "custom-image", apiKey: "fixture" };
const nativeResponse = () => Response.json({ id: "response-1", choices: [{ message: {
  content: "Two views", images: [{ image_url: { url: `data:image/png;base64,${png}` } }, { image_url: { url: `data:image/png;base64,${png}` } }],
} }], usage: { prompt_tokens: 10, completion_tokens: 20 } });

it("dispatches native OpenRouter through Pi once, preserving every image, text and usage", async () => {
  const known = openrouterProvider().getAllModels!().find((model): model is ImageModel<string> => model.type === "image");
  expect(known).toBeDefined();
  const binding = createImageBinding({ ...endpoint, vendorKey: "openrouter", modelId: known!.id });
  const generate = vi.spyOn(binding.models, "generateImages");
  const transport = vi.fn<typeof fetch>().mockResolvedValue(nativeResponse());
  const operations: ImageOperationMetadata[] = [];
  const result = await generateImageBatch({ binding, input, signal: signal(), save, fetchImpl: transport, onOperation: op => operations.push(op) });
  expect(generate).toHaveBeenCalledTimes(1);
  expect(generate.mock.calls[0][2]).toMatchObject({ maxRetries: 0 });
  expect(transport).toHaveBeenCalledTimes(1);
  expect(String(transport.mock.calls[0][0])).toContain("/chat/completions");
  expect(JSON.parse(String(transport.mock.calls[0][1]?.body))).toMatchObject({ model: known!.id, stream: false });
  expect(result.map(item => item.status)).toEqual(["succeeded", "succeeded"]);
  expect(operations).toHaveLength(1);
  expect(operations[0]).toMatchObject({ text: ["Two views"], responseId: "response-1", usage: { inputTokens: 10, outputTokens: 20 } });
});

it("dispatches each catalogued OpenRouter image model to the route Pi publishes for it", async () => {
  const catalog = openrouterProvider().getAllModels!().filter((model): model is ImageModel<string> => model.type === "image");
  const imagesRoute = catalog.find(model => model.api === "openrouter-images");
  const chatRoute = catalog.find(model => model.api === "openrouter-chat-images");
  expect(imagesRoute && chatRoute).toBeDefined();

  const imagesTransport = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ data: [{ b64_json: png, media_type: "image/png" }] }));
  const imagesBinding = createImageBinding({ ...endpoint, vendorKey: "openrouter", modelId: imagesRoute!.id, nativeModel: imagesRoute });
  const imagesResults = await generateImageBatch({ binding: imagesBinding, input, signal: signal(), save, fetchImpl: imagesTransport });
  expect(imagesResults.map(item => item.status)).toEqual(["succeeded"]);
  expect(imagesTransport).toHaveBeenCalledTimes(1);
  expect(String(imagesTransport.mock.calls[0][0])).toBe(`${endpoint.baseUrl}/images`);
  expect(JSON.parse(String(imagesTransport.mock.calls[0][1]?.body))).toMatchObject({ model: imagesRoute!.id, prompt: "draw" });

  const chatTransport = vi.fn<typeof fetch>().mockResolvedValue(nativeResponse());
  const chatBinding = createImageBinding({ ...endpoint, vendorKey: "openrouter", modelId: chatRoute!.id, nativeModel: chatRoute });
  const chatResults = await generateImageBatch({ binding: chatBinding, input, signal: signal(), save, fetchImpl: chatTransport });
  expect(chatResults.map(item => item.status)).toEqual(["succeeded", "succeeded"]);
  expect(String(chatTransport.mock.calls[0][0])).toBe(`${endpoint.baseUrl}/chat/completions`);
});

it("never retries native billable failures or falls back to the OpenAI adapter", async () => {
  for (const status of [401, 429, 500]) {
    const transport = vi.fn<typeof fetch>().mockImplementation(async () => new Response("secret", { status }));
    const results = await generateImageBatch({ endpoint: { ...endpoint, vendorKey: "openrouter" }, input, signal: signal(), save, fetchImpl: transport });
    expect(transport).toHaveBeenCalledTimes(1);
    expect(results[0].errorCode).toBe(status === 401 ? "IMAGE_AUTH_FAILED" : `IMAGE_HTTP_${status}`);
    expect(JSON.stringify(results)).not.toContain("secret");
  }
});

it("keeps same-vendor accounts isolated through actual Models auth resolution", async () => {
  const auths: string[] = [];
  await Promise.all(["account-a", "account-b"].map(key => generateImageBatch({
    endpoint: { ...endpoint, providerId: key, vendorKey: "custom", apiKey: key }, input, signal: signal(), save,
    fetchImpl: async (_url, init) => { auths.push(new Headers(init?.headers).get("authorization")!); return Response.json({ data: [{ b64_json: png }] }); },
  })));
  expect(auths.sort()).toEqual(["Bearer account-a", "Bearer account-b"]);
});

it("requires real native image capability for OAuth and resolves supported auth via the shared seam", async () => {
  const resolveAuth = vi.fn(async () => ({ apiKey: "oauth-fixture" }));
  expect(() => createImageBinding({ ...endpoint, authKind: "oauth", resolveAuth })).toThrow("IMAGE_AUTH_UNSUPPORTED");
  const known = openrouterProvider().getAllModels!().find(model => model.type === "image")!;
  const binding = createImageBinding({ ...endpoint, vendorKey: "openrouter", modelId: known.id, nativeModel: known, authKind: "oauth", resolveAuth });
  const transport = vi.fn<typeof fetch>().mockResolvedValue(nativeResponse());
  await generateImageBatch({ binding, input, signal: signal(), save, fetchImpl: transport });
  expect(resolveAuth).toHaveBeenCalledTimes(1);
  expect(new Headers(transport.mock.calls[0][1]?.headers).get("authorization")).toBe("Bearer oauth-fixture");
});

it("retains multiple OpenAI outputs in stable operation order without extra requests", async () => {
  const transport = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ data: [{ b64_json: png }, { b64_json: png }] }));
  const results = await generateImageBatch({ endpoint, input: { items: [{ prompt: "a", count: 2 }] }, signal: signal(), save, fetchImpl: transport });
  expect(results.map(result => result.index)).toEqual([0, 1, 2, 3]);
  expect(transport).toHaveBeenCalledTimes(2);
});

it("honors returned error/aborted and rejects text-only successful responses without paid retries", async () => {
  const model: ImageModel<string> = { type: "image", id: "m", name: "m", api: "fixture", provider: "fixture", baseUrl: endpoint.baseUrl,
    input: ["text"], output: ["image"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  for (const stopReason of ["error", "aborted", "stop"] as const) {
    const generate = vi.fn(async (): Promise<AssistantImages> => ({ api: "fixture", provider: "fixture", model: "m", output: [{ type: "text", text: "no image" }], stopReason, timestamp: 0, errorMessage: "private token" }));
    const models = createModels();
    models.setProvider(createProvider({ id: "fixture", models: [model], auth: { apiKey: { name: "none", resolve: async () => ({ auth: {} }) } }, images: { fixture: { generateImages: generate } } }));
    const results = await generateImageBatch({ binding: { models, model }, input, signal: signal(), save });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(results[0]).toMatchObject({ status: stopReason === "aborted" ? "cancelled" : "failed", errorCode: stopReason === "stop" ? "IMAGE_INVALID_RESPONSE" : stopReason === "aborted" ? "IMAGE_CANCELLED" : "IMAGE_REQUEST_FAILED" });
  }
});

it("cancels while resolving auth without sending a request", async () => {
  let finish!: () => void;
  const controller = new AbortController();
  const resolveAuth = vi.fn(async () => { await new Promise<void>(resolve => { finish = resolve; }); return { apiKey: "fixture" }; });
  const transport = vi.fn<typeof fetch>();
  const run = generateImageBatch({ endpoint: { ...endpoint, resolveAuth }, input, signal: controller.signal, save, fetchImpl: transport });
  await vi.waitFor(() => expect(resolveAuth).toHaveBeenCalledTimes(1));
  controller.abort(); finish();
  expect((await run)[0].status).toBe("cancelled");
  expect(transport).not.toHaveBeenCalled();
});

it("bounds native data URLs and does not claim zero pricing for custom image models", async () => {
  const operations: ImageOperationMetadata[] = [];
  await generateImageBatch({ endpoint: { ...endpoint, vendorKey: "openrouter" }, input, signal: signal(), save,
    fetchImpl: async () => nativeResponse(), onOperation: operation => operations.push(operation) });
  expect(operations[0].usage).toBeDefined();
  expect(operations[0].usage?.cost).toBeUndefined();
  const results = await generateImageBatch({ endpoint: { ...endpoint, vendorKey: "openrouter" }, input, signal: signal(), save,
    fetchImpl: async () => new Response("", { headers: { "content-length": "999999999" } }) });
  expect(results[0].errorCode).toBe("IMAGE_TOO_LARGE");
});

/** A signed-in ChatGPT (Codex) account: an OAuth token, no API key, no catalog entry. */
const codexAccount = {
  baseUrl: "https://chatgpt.example/backend-api",
  modelId: "gpt-image-2.5",
  vendorKey: "openai-codex",
  authKind: "oauth",
  resolveAuth: async () => ({ apiKey: "codex-account-token" }),
};

it("overrides Codex auto size on both routes without retrying unsupported output options", async () => {
  const transport = vi.fn<typeof fetch>(async () => Response.json({ data: [{ b64_json: png }] }));
  const output = { prompt: "portrait", size: "2160x3840", quality: "high", background: "opaque" };
  const results = await generateImageBatch({ endpoint: codexAccount, signal: signal(), save, fetchImpl: transport,
    input: { items: [output, { ...output, images: ["source.png"] }, { ...output, quality: "max" }, { ...output, output_format: "webp" }] },
    loadImages: async () => [{ bytes: Buffer.from(png, "base64"), mimeType: "image/png", extension: "png" }],
  });
  expect(results.map(r => r.errorCode)).toEqual([undefined, undefined, "IMAGE_UNSUPPORTED_QUALITY", "IMAGE_UNSUPPORTED_FORMAT"]);
  expect(transport).toHaveBeenCalledTimes(2);
  for (const [, init] of transport.mock.calls) expect(JSON.parse(String(init?.body))).toMatchObject(output);
});

it("maps OpenRouter tier, aspect and quality to chat config, but exact pixels to the Images body", async () => {
  const chat = vi.fn<typeof fetch>().mockResolvedValue(nativeResponse());
  await generateImageBatch({ endpoint: { ...endpoint, vendorKey: "openrouter" }, signal: signal(), save, fetchImpl: chat,
    input: { items: [{ prompt: "cover", resolution: "4K", aspect_ratio: "9:16", quality: "high" }] } });
  expect(JSON.parse(String(chat.mock.calls[0][1]?.body)).image_config).toEqual({ image_size: "4K", aspect_ratio: "9:16", quality: "high" });
  const nativeModel = openrouterProvider().getAllModels!().find((m): m is ImageModel<string> => m.type === "image" && m.api === "openrouter-images")!;
  const images = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ data: [{ b64_json: png, media_type: "image/png" }] }));
  const output = { prompt: "cover", size: "2160x3840", quality: "high", output_format: "png" };
  await generateImageBatch({ endpoint: { ...endpoint, vendorKey: "openrouter", modelId: nativeModel.id, nativeModel },
    signal: signal(), save, fetchImpl: images, input: { items: [output] } });
  const body = JSON.parse(String(images.mock.calls[0][1]?.body));
  expect(body).toMatchObject(output);
  expect(body).not.toHaveProperty("resolution");
});

it("serves a signed-in Codex account's image model on the vendor's Codex routes", async () => {
  const transport = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ data: [{ b64_json: png }] }));
  const results = await generateImageBatch({ endpoint: codexAccount, input, signal: signal(), save, fetchImpl: transport });
  expect(results.map(result => result.status)).toEqual(["succeeded"]);
  const [url, init] = transport.mock.calls[0];
  expect(String(url)).toBe("https://chatgpt.example/backend-api/codex/images/generations");
  expect(new Headers(init?.headers).get("authorization")).toBe("Bearer codex-account-token");
  expect(JSON.parse(String(init?.body))).toEqual({ model: "gpt-image-2.5", prompt: "draw", size: "auto" });
});

it("edits a Codex account's image as inline data URLs instead of a multipart form", async () => {
  const transport = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ data: [{ b64_json: png }] }));
  const bytes = Buffer.from(png, "base64");
  const results = await generateImageBatch({
    endpoint: codexAccount,
    input: { items: [{ prompt: "draw", images: ["0.png"] }] },
    signal: signal(), save, fetchImpl: transport,
    loadImages: async () => [{ bytes, mimeType: "image/png", extension: "png" }],
  });
  expect(results.map(result => result.status)).toEqual(["succeeded"]);
  const [url, init] = transport.mock.calls[0];
  expect(String(url)).toBe("https://chatgpt.example/backend-api/codex/images/edits");
  expect(new Headers(init?.headers).get("content-type")).toBe("application/json");
  const body = JSON.parse(String(init?.body));
  expect(Object.keys(body).sort()).toEqual(["images", "model", "prompt", "size"]);
  expect(body.images[0].image_url).toBe(`data:image/png;base64,${png}`);
});

it("keeps an already-prefixed Codex base URL and still requires the account token", async () => {
  const transport = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ data: [{ b64_json: png }] }));
  await generateImageBatch({
    endpoint: { ...codexAccount, baseUrl: "https://chatgpt.example/backend-api/codex/" },
    input, signal: signal(), save, fetchImpl: transport,
  });
  expect(String(transport.mock.calls[0][0])).toBe("https://chatgpt.example/backend-api/codex/images/generations");
  expect(() => createImageBinding({ ...codexAccount, resolveAuth: undefined }))
    .toThrow("IMAGE_AUTH_UNSUPPORTED");
});
