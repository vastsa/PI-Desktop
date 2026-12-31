import { createHash } from "node:crypto";
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import type { LanAsset } from "./server";

const compress = promisify(gzip);
const COMPRESSIBLE = /^(?:text\/|image\/svg)/;
const MIN_COMPRESS_BYTES = 1024;

const acceptsGzip = (request: IncomingMessage) =>
  String(request.headers["accept-encoding"] ?? "").split(",").some((entry) => {
    const [name, ...parameters] = entry.trim().toLowerCase().split(";");
    return name === "gzip" && !parameters.some((parameter) => /^\s*q=0(?:\.0*)?\s*$/.test(parameter));
  });

/**
 * Serves the page's files with as little transfer as the browser allows: text
 * is compressed once, and a file the entry page names by version is never
 * asked for again until its content changes.
 */
export function createAssetDelivery(assets: ReadonlyMap<string, LanAsset>) {
  const versions = new Map<string, string>();
  for (const [path, { body }] of assets) {
    if (typeof body !== "function") versions.set(path, createHash("sha256").update(body).digest("base64url").slice(0, 16));
  }
  const entry = assets.get("/index.html");
  let index: Buffer | null = null;
  if (entry && typeof entry.body !== "function") {
    index = Buffer.from(Buffer.from(entry.body).toString("utf8").replace(/\b(src|href)="(\/[^"?#]+)"/g, (match, attribute: string, path: string) => {
      const version = versions.get(path);
      return version ? `${attribute}="${path}?v=${version}"` : match;
    }));
    versions.set("/index.html", createHash("sha256").update(index).digest("base64url").slice(0, 16));
  }
  const compressed = new Map<string, Promise<Buffer>>();

  const read = (path: string, asset: LanAsset): Buffer => {
    if (path === "/index.html" && index) return index;
    return Buffer.from(typeof asset.body === "function" ? asset.body() : asset.body);
  };

  /** `false` when no asset has this path. */
  return async (request: IncomingMessage, response: ServerResponse, url: URL, headers: (asset: LanAsset) => OutgoingHttpHeaders): Promise<boolean> => {
    const path = url.pathname === "/" ? "/index.html" : url.pathname;
    const asset = assets.get(path);
    if (!asset) return false;
    const version = versions.get(path);
    const immutable = asset.immutable || (version !== undefined && url.searchParams.get("v") === version);
    const etag = version && `W/"${version}"`;
    const common: OutgoingHttpHeaders = {
      ...headers(asset),
      "Content-Type": asset.type,
      "Cache-Control": immutable ? "private, max-age=31536000, immutable" : "no-cache",
      Vary: "Accept-Encoding",
      ...(etag ? { ETag: etag } : {}),
    };
    if (etag && String(request.headers["if-none-match"] ?? "").split(",").some((tag) => tag.trim() === etag)) {
      response.writeHead(304, common).end();
      return true;
    }
    let body: Buffer;
    let encoded = false;
    const known = COMPRESSIBLE.test(asset.type) && acceptsGzip(request) ? compressed.get(path) : undefined;
    if (known) {
      body = await known;
      encoded = true;
    } else {
      body = read(path, asset);
      if (COMPRESSIBLE.test(asset.type) && body.length >= MIN_COMPRESS_BYTES && acceptsGzip(request)) {
        const work = compress(body);
        compressed.set(path, work);
        work.catch(() => compressed.delete(path));
        body = await work;
        encoded = true;
      }
    }
    response.writeHead(200, { ...common, "Content-Length": body.length, ...(encoded ? { "Content-Encoding": "gzip" } : {}) });
    response.end(body);
    return true;
  };
}
