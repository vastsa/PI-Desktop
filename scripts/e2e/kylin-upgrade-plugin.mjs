import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function writeFixturePlugin(directory, id, name) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const manifest = {
    schemaVersion: 1,
    id,
    name,
    version: "1.0.0",
    main: "main.js",
    description: "Synthetic plugin used by the Pie Code upgrade baseline.",
    contributes: {
      settings: [
        {
          key: "baselineMarker",
          title: "Baseline marker",
          type: "string",
          default: "",
        },
      ],
    },
    permissions: [],
    activationEvents: ["onStartup"],
  };
  await writeFile(join(directory, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, {
    mode: 0o600,
  });
  await writeFile(
    join(directory, "main.js"),
    "module.exports = { onLoad() {} };\n",
    { mode: 0o600 },
  );
}

export async function verifyPluginPrivateData(path, marker) {
  let text;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    throw new Error(`Missing plugin private settings: ${path}`, { cause: error });
  }
  const value = JSON.parse(text);
  assert.equal(value.baselineMarker, marker, `Unexpected plugin private settings: ${path}`);
  return { path, sha256: createHash("sha256").update(text).digest("hex"), value };
}
