import { readFileSync, readdirSync } from "node:fs";
import { extname, join } from "node:path";
import type { LanAsset } from "./server";

const TYPES: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".woff2": "font/woff2",
  ".svg": "image/svg+xml", ".png": "image/png", ".gif": "image/gif", ".jpg": "image/jpeg", ".webp": "image/webp",
};

/**
 * The Settings page and the renderer chunks it shares with Desktop. Only names
 * found in the build directory are served. Empty when Desktop runs from the
 * development server, which has no build.
 */
export function settingsPageAssets(renderer: string): Array<[string, LanAsset]> {
  let page: Buffer;
  let names: string[];
  try {
    page = readFileSync(join(renderer, "webui-settings.html"));
    names = readdirSync(join(renderer, "assets"));
  } catch {
    return [];
  }
  return [
    ["/settings.html", { type: "text/html; charset=utf-8", body: page, bundled: true }],
    ...names.flatMap((name): Array<[string, LanAsset]> => {
      const type = TYPES[extname(name)];
      return type ? [[`/assets/${name}`, { type, body: () => readFileSync(join(renderer, "assets", name)), immutable: true }]] : [];
    }),
  ];
}
