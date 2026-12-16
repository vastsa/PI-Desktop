import test from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseSignedRelease,
  verifyOffer,
  verifyInstaller,
  releaseAssetUrl,
} from "../electron/main/signed-update.ts";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const source = { owner: "example-owner", repo: "PI-Desktop" };
const trust = { ...source, key: publicKey.export({ type: "spki", format: "der" }).toString("base64") };
const bytes = Buffer.from("MZ fixture installer");
const version = "1.2.3-beta.1";
const asset = { arch: "x64", name: "PI-Desktop-Setup-" + version + ".exe", size: bytes.length,
  sha512: createHash("sha512").update(bytes).digest("base64") };
const release = { schema: 1, product: "PI-Desktop", ...source, version, files: [asset] };
function signed(payload) {
  const data = Buffer.from(JSON.stringify(payload));
  return JSON.stringify({ payload: data.toString("base64"), signature: sign(null, data, privateKey).toString("base64") });
}
test("a signed release binds installer name, digest, arch and publisher source to the offer", () => {
  const manifest = parseSignedRelease(signed(release), trust, version);
  const local = verifyOffer(manifest, { version, files: [{ url: asset.name, sha512: asset.sha512, size: asset.size }] }, "x64");
  assert.deepEqual(local, asset);
  assert.throws(() => verifyOffer(manifest, { version, files: [{ url: "https://example.com/" + asset.name, sha512: asset.sha512, size: asset.size }] }, "x64"));
  assert.throws(() => verifyOffer(manifest, { version, files: [{ url: asset.name, sha512: "fake", size: asset.size }] }, "x64"));
  assert.throws(() => verifyOffer(manifest, { version, files: [{ url: asset.name, sha512: asset.sha512, size: asset.size }] }, "arm64"));
});
test("rejects a replay across repositories or versions, altered envelope and unsafe artifact paths", () => {
  assert.throws(() => parseSignedRelease(signed(release), { ...trust, owner: "another" }, version));
  assert.throws(() => parseSignedRelease(signed(release), trust, "1.2.3-beta.2"));
  const envelope = JSON.parse(signed(release));
  envelope.payload = Buffer.from(JSON.stringify({ ...release, version: "1.2.3-beta.2" })).toString("base64");
  assert.throws(() => parseSignedRelease(JSON.stringify(envelope), trust, version), /signature/i);
  assert.throws(() => parseSignedRelease(signed({ ...release, files: [{ ...asset, name: "../a.exe" }] }), trust, version));
  assert.throws(() => releaseAssetUrl(trust, "../other", "pi-desktop-update.json"));
  assert.throws(() => releaseAssetUrl({ ...trust, owner: "x/y" }, version, "pi-desktop-update.json"));
});
test("matching downloaded bytes are accepted and mutated bytes are rejected", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-signed-test-"));
  const file = join(root, asset.name);
  try {
    await writeFile(file, bytes);
    await verifyInstaller(file, asset);
    await writeFile(file, Buffer.from(bytes).fill(65));
    await assert.rejects(verifyInstaller(file, asset));
  } finally { await rm(file, { force: true }); await rm(root, { force: true, recursive: true }); }
});
