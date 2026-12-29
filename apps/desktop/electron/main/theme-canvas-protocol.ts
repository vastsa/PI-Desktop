import { net, session, type CustomScheme } from "electron";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { getModuleDirectory } from "./module-path";
import { pluginSessionPartition } from "./plugin-partition";

export const CANVAS_SCHEME: CustomScheme = {
  scheme: "pi-theme-canvas",
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
};
const origin = `${CANVAS_SCHEME.scheme}://studio`;
const installed = new Map<string, Electron.Session>();
const policy = [
  "default-src 'none'", "script-src 'self'", "style-src 'self' 'unsafe-inline'",
  "font-src 'self' data: plugin-asset:", "img-src 'self' data: blob: plugin-asset:",
  "connect-src 'none'", "base-uri 'none'", "form-action 'none'", "sandbox allow-scripts allow-same-origin",
].join("; ");

// Install only in an authorized author's partition. Never proxy arbitrary URLs,
// renderer HTML routes, development servers, source maps or plugin files.
export function enableThemeCanvas(owner: string) {
  if (!installed.has(owner)) {
    const partition = session.fromPartition(pluginSessionPartition(owner));
    const root = join(getModuleDirectory(import.meta.url), "../renderer");
    partition.protocol.handle('plugin-asset', async request => {
      const url = new URL(request.url);
      if (request.method !== 'GET' || url.host !== owner || url.username || url.password) {
        return new Response(null, { status: 404 });
      }
      // The default session's existing asset handler rechecks the registered path.
      return net.fetch(request.url);
    });
    const canvas = async (request: Request) => {
      const url = new URL(request.url);
      const entry = request.url === `${origin}/index.html?themeCanvas=1`;
      if (request.method !== "GET" || url.host !== "studio" || url.username || url.password ||
          (!entry && !/^\/assets\/[\w.-]+\.(js|css|woff2?|svg|png|webp|avif|jpg|jpeg|gif|ttf)$/i.test(url.pathname))) {
        return new Response(null, { status: 404 });
      }
      const path = pathToFileURL(join(root, url.pathname.slice(1)));
      try {
        const resource = await net.fetch(path.href);
        const headers = new Headers(resource.headers);
        headers.set("Content-Security-Policy", policy);
        headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), clipboard-read=(), clipboard-write=()");
        return new Response(resource.body, { status: resource.status, headers });
      } catch { return new Response(null, { status: 404 }); }
    };
    try {
      partition.protocol.handle(CANVAS_SCHEME.scheme, canvas);
    } catch (error) {
      partition.protocol.unhandle('plugin-asset');
      throw error;
    }
    installed.set(owner, partition);
  }
  return { version: 1, url: `${origin}/index.html?themeCanvas=1` };
}

// A persistent partition can outlive the authorized plugin and its views.
export function disableThemeCanvas(owner: string) {
  const partition = installed.get(owner);
  if (!partition) return;
  installed.delete(owner);
  try { partition.protocol.unhandle(CANVAS_SCHEME.scheme); }
  finally { partition.protocol.unhandle('plugin-asset'); }
}
