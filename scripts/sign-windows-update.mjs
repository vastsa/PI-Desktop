import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import { lstat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { parseSignedRelease, SIGNED_UPDATE_NAME } from "../apps/desktop/electron/main/signed-update.ts";

const [directory, version, ...paths] = process.argv.slice(2);
if (!directory || !version || !paths.length || paths.length > 2) {
  throw new Error("Usage: node scripts/sign-windows-update.mjs <release-dir> <version> <x64=installer.exe> [arm64=installer.exe]");
}
const trust = JSON.parse(readFileSync(new URL("../apps/desktop/resources/pi-update-trust.json", import.meta.url), "utf8"));
const privateKey = createPrivateKey({ key: Buffer.from(readFileSync(0, "utf8").trim(), "base64"), type: "pkcs8", format: "der" });
const key = createPublicKey(privateKey).export({ type: "spki", format: "der" }).toString("base64");
if (key !== trust.key) throw new Error("The release key does not match the published update trust configuration");
const files = [];
for (const item of paths) {
  const match = /^(x64|arm64)=(.+)$/.exec(item);
  if (!match) throw new Error("Select the architecture of each installer");
  const [, arch, path] = match;
  const stat = await lstat(path);
  if (!stat.isFile()) throw new Error("The installer must be a regular file");
  const digest = createHash("sha512");
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  files.push({ arch, name: basename(path), size: stat.size, sha512: digest.digest("base64") });
}
const release = { schema: 1, product: "PI-Desktop", owner: trust.owner, repo: trust.repo, version, files };
const payload = Buffer.from(JSON.stringify(release), "utf8");
const manifest = JSON.stringify({ payload: payload.toString("base64"),
  signature: sign(null, payload, privateKey).toString("base64") });
parseSignedRelease(manifest, trust, version);
await writeFile(join(directory, SIGNED_UPDATE_NAME), manifest + "\n", { flag: "wx" });
