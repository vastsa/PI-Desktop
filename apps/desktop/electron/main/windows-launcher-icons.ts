import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { DiscoveredApp } from "./local-apps.ts";

const MAX_BYTES = 64 * 1024;
const DISK_LIMIT = 512;
const CACHE_FILE = /^[a-f0-9]{64}\.png$/;

async function diskKey(app: DiscoveredApp): Promise<string | null> {
  if (!app.shortcutPath || !app.launchTarget) return null;
  const hash = createHash("sha256").update(`v1:${app.iconIndex ?? 0}`);
  for (const path of new Set([app.shortcutPath, app.launchTarget, app.iconPath])) {
    if (!path) continue;
    if (!/^[a-z]:[\\/]/i.test(path)) return null;
    const info = await stat(path).catch(() => null);
    if (!info) return null;
    hash.update(JSON.stringify([path, info.size, info.mtimeMs, info.ctimeMs]));
  }
  return `${hash.digest("hex")}.png`;
}

async function trim(directory: string): Promise<void> {
  const files = (await readdir(directory)).filter((name) => CACHE_FILE.test(name));
  if (files.length <= DISK_LIMIT) return;
  const ages = await Promise.all(files.map(async (name) => {
    const path = join(directory, name);
    return { path, age: (await stat(path)).mtimeMs };
  }));
  ages.sort((left, right) => left.age - right.age);
  await Promise.all(ages.slice(0, -DISK_LIMIT).map(({ path }) => unlink(path)));
}

function validPng(data: Buffer | null): data is Buffer {
  return Boolean(data && data.length >= 24 && data.length <= MAX_BYTES &&
    data.readUInt32BE(0) === 0x89504e47 && data.readUInt32BE(16) <= 96 && data.readUInt32BE(20) <= 96);
}

export function createWindowsIconLoader(
  dataDir: string,
  extract: (key: string) => Promise<Buffer | null>,
  fallback: (path: string) => Promise<string | null>,
) {
  const directory = join(dataDir, "launcher-icons");
  const pending = new Map<DiscoveredApp, Promise<string | null>>();
  const memory = new Map<DiscoveredApp, string>();
  const waiting: (() => void)[] = [];
  let active = 0;
  let writes = 0;

  async function load(app: DiscoveredApp): Promise<string | null> {
    if ([app.iconPath, app.launchTarget].some((path) => path && /^[\\/]{2}/.test(path))) return null;
    if (active >= 4) await new Promise<void>((resolve) => waiting.push(resolve));
    else active++;
    try {
      const key = await diskKey(app);
      const path = key && join(directory, key);
      if (path) {
        const bytes = await readFile(path).catch(() => null);
        if (validPng(bytes)) return `data:image/png;base64,${bytes.toString("base64")}`;
      }
      const png = app.shellKey ? await extract(app.shellKey).catch(() => null) : null;
      if (!validPng(png)) {
        if (!app.launchTarget) return null;
        const url = await fallback(app.launchTarget).catch(() => null);
        return url && url.length <= MAX_BYTES ? url : null;
      }
      if (path) {
        try {
          await mkdir(directory, { recursive: true });
          await writeFile(path, png, { flag: "wx" });
          if (writes++ % 32 === 0) await trim(directory);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") console.warn("Launcher icon cache write failed");
        }
      }
      return `data:image/png;base64,${png.toString("base64")}`;
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  }

  return async (app: DiscoveredApp): Promise<string | null> => {
    const cached = memory.get(app) ?? pending.get(app);
    if (cached) return cached;
    if (pending.size >= 96) return null;
    const result = load(app).then((url) => {
      if (url) memory.set(app, url);
      const first = memory.keys().next();
      if (memory.size > 200 && !first.done) memory.delete(first.value);
      return url;
    }).finally(() => pending.delete(app));
    pending.set(app, result);
    return result;
  };
}
