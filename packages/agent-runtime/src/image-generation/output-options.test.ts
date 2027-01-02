import { expect, it, vi } from "vitest";
import { generateImageBatch } from "./index.js";
import { imageGenerationParameters } from "./tool.js";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9mQAAAAASUVORK5CYII=";
const endpoint = { baseUrl: "https://images.example/v1", modelId: "gpt-image-2.6-sunburst", apiKey: "fixture" };
const options = { size: "2160x3840", quality: "high", background: "transparent", output_format: "webp" };
function fixture() {
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ data: [{ b64_json: png }] }));
  return { endpoint, fetchImpl, signal: new AbortController().signal, save: async () => "out.png",
    loadImages: async () => [{ bytes: Buffer.from(png, "base64"), mimeType: "image/png", extension: "png" }] };
}

it("advertises output controls and keeps them scoped to each generation and edit", async () => {
  const f = fixture();
  const results = await generateImageBatch({ ...f, input: { items: [
    { prompt: "cover", count: 2, ...options }, { prompt: "icon" },
    { prompt: "edit", images: ["input.png"], ...options },
  ] } });
  expect(results.map(r => r.status)).toEqual(Array(4).fill("succeeded"));
  const bodies = f.fetchImpl.mock.calls.map(([, init]) => init?.body);
  const json = bodies.filter((body): body is string => typeof body === "string").map(body => JSON.parse(body));
  expect(json.filter(body => body.prompt === "cover")).toEqual(Array(2).fill({ model: endpoint.modelId, prompt: "cover", n: 1, ...options }));
  expect(json.find(body => body.prompt === "icon")).toEqual({ model: endpoint.modelId, prompt: "icon", n: 1 });
  const form = bodies.find(body => body instanceof FormData);
  for (const [key, value] of Object.entries(options)) {
    expect(form?.get(key)).toBe(value);
    expect(imageGenerationParameters.items.items.properties).toHaveProperty(key);
  }
});

it.each([{ size: "0x20" }, { size: "4K" }, { quality: "ultra" }, { background: "transparent", output_format: "jpeg" },
  { size: "1024x1024", aspect_ratio: "9:16" }, { resolution: "huge" }])("rejects malformed batches before billing: %j", async output => {
  const f = fixture();
  await expect(generateImageBatch({ ...f, input: { items: [{ prompt: "valid" }, { prompt: "bad", ...output }] } }))
    .rejects.toMatchObject({ errorCode: "INVALID_ARGUMENT" });
  expect(f.fetchImpl).not.toHaveBeenCalled();
});

it.each(["4320x7680", "1025x1024", "256x256", "3072x3072", "3840x800"])("does not bill unsupported GPT dimensions %s", async size => {
  const f = fixture();
  const results = await generateImageBatch({ ...f, input: { items: [{ prompt: "bad", size }] } });
  expect(results[0].errorCode).toBe("IMAGE_UNSUPPORTED_SIZE");
  expect(f.fetchImpl).not.toHaveBeenCalled();
});
