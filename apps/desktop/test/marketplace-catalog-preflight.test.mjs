import assert from "node:assert/strict";
import test from "node:test";
import { validateCatalog } from "../../../scripts/check-marketplace-catalog.mjs";

const packageFields = {
  version: "1.0.0",
  shasum: "a".repeat(64),
  url: "https://raw.githubusercontent.com/vastsa/pi-desktop-plugins/main/packages/demo.hello-1.0.0.piplug",
  sizeBytes: 1024,
  permissions: ["ui.panel"],
};

function catalog(plugin) {
  return {
    schemaVersion: 1,
    providerId: "official",
    plugins: [plugin],
  };
}

const catalogUrl = "https://raw.githubusercontent.com/vastsa/pi-desktop-plugins/main/catalog.json";

test("preflight accepts a string catalog author", () => {
  const errors = validateCatalog(
    catalog({
      id: "demo.hello",
      author: "PI-Desktop",
      versions: [packageFields],
    }),
    "demo.hello",
    catalogUrl,
  );
  assert.deepEqual(errors, []);
});

test("preflight accepts an empty author string when the catalog carries a publisher", () => {
  const warnings = [];
  const errors = validateCatalog(
    catalog({
      id: "demo.hello",
      author: "",
      publisherId: "pi-desktop",
      versions: [packageFields],
    }),
    "",
    catalogUrl,
    warnings,
  );
  assert.deepEqual(errors, []);
  assert.deepEqual(warnings, []);
});

test("an empty author without a named publisher warns without rejecting valid package metadata", () => {
  const warnings = [];
  const errors = validateCatalog(
    catalog({ id: "demo.hello", author: "", versions: [packageFields] }),
    "",
    catalogUrl,
    warnings,
  );
  assert.deepEqual(errors, []);
  assert.deepEqual(warnings, ["demo.hello: display author and publisher are missing"]);
});

test("legacy file grants warn and an unscoped current write grant still fails", () => {
  const plugin = (permissions) => catalog({
    id: "demo.hello",
    author: "PI-Desktop",
    versions: [{ ...packageFields, permissions }],
  });
  const warnings = [];
  assert.deepEqual(
    validateCatalog(plugin(["fs.write.workspace"]), "", catalogUrl, warnings),
    [],
  );
  assert.deepEqual(warnings, [
    "demo.hello@1.0.0: fs.write.workspace predates file scopes and grants no default write scope",
  ]);
  assert.deepEqual(
    validateCatalog(plugin(["fs.write"]), "", catalogUrl),
    ["demo.hello@1.0.0: fs.write is declared with no fs.write scope to go with it"],
  );
});

test("the catalog's own HTTPS host can serve packages without allowing another host", () => {
  const source = "https://plugins.example.test/catalog.json";
  const plugin = (url) => catalog({
    id: "demo.hello",
    author: "PI-Desktop",
    versions: [{ ...packageFields, url }],
  });
  assert.deepEqual(
    validateCatalog(plugin("packages/demo.hello.piplug"), "", source),
    [],
  );
  assert.deepEqual(
    validateCatalog(plugin("https://downloads.example.test/demo.hello.piplug"), "", source),
    ["demo.hello@1.0.0: downloads.example.test is not a package host the client will download from"],
  );
});

test("preflight rejects an author object the catalog parser cannot read", () => {
  const errors = validateCatalog(
    catalog({
      id: "com.vastsa.voice-assistant",
      author: { name: "VastSa", url: "https://github.com/vastsa" },
      versions: [packageFields],
    }),
    "com.vastsa.voice-assistant",
    catalogUrl,
  );
  assert.ok(
    errors.some((error) =>
      error.includes("author must be a string"),
    ),
    errors.join("\n"),
  );
});
