import { readMainSource } from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import test from "node:test";

const mainSource = await readMainSource();

test("desktop boot wires the packaged and development catalog resources", () => {
  assert.match(mainSource, /new ModelsDevCatalog\(\{/);
  assert.match(mainSource, /catalogPath: app\.isPackaged/);
  assert.match(mainSource, /join\(process\.resourcesPath, "models\.dev", "api\.json"\)/);
  assert.match(mainSource, /join\(app\.getAppPath\(\), "resources", "models\.dev", "api\.json"\)/);
  assert.match(mainSource, /modelsDevCatalog\.loadLocal\(\)/);
  assert.match(mainSource, /modelsDevCatalog\.refresh\(\)/);
  assert.match(mainSource, /providersRefreshModelCatalog/);
  assert.doesNotMatch(mainSource, /modelsDevCatalog\.persist/);
});
