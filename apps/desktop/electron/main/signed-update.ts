import { createHash, createPublicKey, verify } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat } from "node:fs/promises";
import { basename } from "node:path";

export type ReleaseSource = { owner: string; repo: string };
export type UpdateTrust = ReleaseSource & { key: string };
export type SignedInstaller = { arch: "x64" | "arm64"; name: string; size: number; sha512: string };
export type SignedRelease = ReleaseSource & {
  schema: 1;
  product: "PI-Desktop";
  version: string;
  files: SignedInstaller[];
};
type Offer = { version: string; files: Array<{ url: string; sha512: string; size?: number }> };

export const SIGNED_UPDATE_NAME = "pi-desktop-update.json";
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_INSTALLER_BYTES = 1024 * 1024 * 1024;
const RELEASE_VERSION = /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[a-zA-Z0-9][a-zA-Z0-9.-]{0,62})?$/;
const REPOSITORY_PART = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/;
const WINDOWS_ASSET = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,159}$/;

export function releaseAssetUrl(source: ReleaseSource, version: string, name: string): URL {
  if (!REPOSITORY_PART.test(source.owner) || !REPOSITORY_PART.test(source.repo) ||
      !RELEASE_VERSION.test(version) || !WINDOWS_ASSET.test(name)) {
    throw new Error("Invalid update release address");
  }
  return new URL("https://github.com/" + source.owner + "/" + source.repo +
    "/releases/download/v" + version + "/" + name);
}

export function parseSignedRelease(serialized: string, trust: UpdateTrust, version: string): SignedRelease {
  releaseAssetUrl(trust, version, SIGNED_UPDATE_NAME);
  if (Buffer.byteLength(serialized, "utf8") > MAX_MANIFEST_BYTES) throw new Error("Update manifest is too large");
  const envelope = JSON.parse(serialized);
  if (!envelope || typeof envelope.payload !== "string" || typeof envelope.signature !== "string") {
    throw new Error("Invalid signed update manifest");
  }
  const bytes = Buffer.from(envelope.payload, "base64");
  const signature = Buffer.from(envelope.signature, "base64");
  const key = createPublicKey({ key: Buffer.from(trust.key, "base64"), type: "spki", format: "der" });
  if (signature.length !== 64 || key.asymmetricKeyType !== "ed25519" || !verify(null, bytes, key, signature)) {
    throw new Error("The update manifest signature is invalid");
  }
  const manifest = JSON.parse(bytes.toString("utf8")) as SignedRelease;
  if (!manifest || manifest.schema !== 1 || manifest.product !== "PI-Desktop" ||
      manifest.owner !== trust.owner || manifest.repo !== trust.repo || manifest.version !== version ||
      !Array.isArray(manifest.files) || manifest.files.length < 1 || manifest.files.length > 2) {
    throw new Error("The signed update belongs to a different release or publisher");
  }
  const architectures = new Set<string>();
  for (const file of manifest.files) {
    if (!file || (file.arch !== "x64" && file.arch !== "arm64") || architectures.has(file.arch) ||
        typeof file.name !== "string" || !WINDOWS_ASSET.test(file.name) || !file.name.endsWith(".exe") ||
        !file.name.includes("-" + version) || !Number.isSafeInteger(file.size) || file.size < 2 ||
        file.size > MAX_INSTALLER_BYTES || typeof file.sha512 !== "string" || !/^[A-Za-z0-9+/]{86}==$/.test(file.sha512)) {
      throw new Error("Invalid signed installer metadata");
    }
    architectures.add(file.arch);
  }
  return manifest;
}

export function verifyOffer(release: SignedRelease, offer: Offer, arch: string): SignedInstaller {
  const installer = release.files.find((file) => file.arch === arch);
  // NSIS offers use one downloadable EXE. Verify that the artifact Electron
  // will select is exactly the one named in the signed metadata.
  const offered = offer.files[0];
  if (!installer || offer.version !== release.version || offer.files.length !== 1 ||
      !offered || offered.url !== installer.name || offered.sha512 !== installer.sha512 ||
      offered.size !== installer.size) {
    throw new Error("The available installer does not match the signed release");
  }
  return installer;
}

export async function verifyInstaller(path: string, file: SignedInstaller): Promise<void> {
  const stat = await lstat(path);
  if (basename(path) !== file.name || !stat.isFile() || stat.size !== file.size) {
    throw new Error("The downloaded installer name or size is invalid");
  }
  const digest = createHash("sha512");
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  if (digest.digest("base64") !== file.sha512) throw new Error("The downloaded installer checksum is invalid");
}

export async function fetchSignedRelease(trust: UpdateTrust, version: string): Promise<SignedRelease> {
  const response = await fetch(releaseAssetUrl(trust, version, SIGNED_UPDATE_NAME), { signal: AbortSignal.timeout(10_000) });
  if (!response.ok || !response.body) throw new Error("Signed update manifest is unavailable");
  const stream = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await stream.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_MANIFEST_BYTES) throw new Error("Update manifest is too large");
      chunks.push(Buffer.from(value));
    }
  } finally {
    await stream.cancel().catch(() => undefined);
    stream.releaseLock();
  }
  return parseSignedRelease(Buffer.concat(chunks).toString("utf8"), trust, version);
}
