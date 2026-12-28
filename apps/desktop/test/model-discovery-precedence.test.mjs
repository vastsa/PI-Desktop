import { readMainSource } from "./helpers/source-contracts.mjs";
/**
 * The AI service is the authority on which models it serves.
 *
 * `providersListModels` used to answer from the bundled models.dev snapshot
 * before it ever contacted the endpoint, which offered every model a vendor
 * publishes — including ones a given deployment does not host and ones the key
 * is not entitled to. These tests pin the corrected order: resolve the endpoint,
 * probe the service through that resolution, enrich what it returned with
 * models.dev, and only fall back to the catalog when the endpoint publishes
 * nothing usable.
 */
import assert from "node:assert/strict";
import test from "node:test";

const mainSource = await readMainSource();

/** Body of the providersListModels handler, so offsets are local to it. */
const handler = (() => {
  const start = mainSource.indexOf("IPC.invoke.providersListModels");
  assert.notEqual(start, -1, "providersListModels handler not found");
  // The handler ends at its own fallback return; the next `handle(` registration
  // is not guaranteed to be the create one.
  const end = mainSource.indexOf('source: "fallback", ...resolution, error: discoveryError', start);
  assert.notEqual(end, -1, "could not bound the handler body");
  return mainSource.slice(start, end);
})();

test("the live endpoint is probed before the bundled catalog is consulted", () => {
  const discovery = handler.indexOf("await probeDiscoveryCandidates(");
  const catalog = handler.indexOf("modelsDevCatalog.modelsForProvider(");
  assert.notEqual(discovery, -1, "live discovery call missing");
  assert.notEqual(catalog, -1, "catalog fallback missing");
  assert.ok(
    discovery < catalog,
    "models.dev must not short-circuit ahead of the service's own /models",
  );
});

test("the probe asks the resolved candidates, not the typed URL alone", () => {
  // The typed Base URL is a starting point: a bare host must be able to resolve
  // to the path that answers, and every candidate stays on the typed origin.
  assert.match(handler, /inferEndpointProfile\(\{/);
  assert.match(handler, /candidates: profile\.candidates/);
  assert.match(handler, /origin: profile\.origin/);
  // The renderer reads the answer from the IPC result instead of re-deriving it.
  assert.match(handler, /effectiveBaseUrl: outcome\.effectiveBaseUrl/);
  assert.match(handler, /discoveryStyle: outcome\.discoveryStyle/);
});

test("a catalog-derived list is reported as such, not as the service's answer", () => {
  // The renderer has to be able to tell the user the service published no list.
  assert.match(handler, /source: "catalog" as const/);
  const catalogReturn = handler.slice(handler.indexOf('source: "catalog" as const'));
  assert.match(catalogReturn.slice(0, 200), /discoveryError \? \{ error: discoveryError \}/);
  // The live branch keeps its own distinct source value. What it returns may be
  // widened with the user's configured bindings, but only the rows the endpoint
  // actually served are cached, which the next test pins.
  assert.match(
    handler,
    /await cacheForCurrentProvider\([\s\S]*?outcome\.complete\);\s*return \{[^}]*source: "remote" as const/,
  );
});

test("only a live answer is written back to the model cache", () => {
  // Caching a catalog guess would make it indistinguishable from a real probe
  // on the next cold start.
  const cacheCall = handler.indexOf("await cacheForCurrentProvider(");
  const catalog = handler.indexOf("modelsDevCatalog.modelsForProvider(");
  assert.notEqual(cacheCall, -1, "live discovery cache write missing");
  assert.ok(cacheCall < catalog, "the cache write must belong to the live branch");
  assert.match(handler, /if \(!host \|\| !provider \|\| req\.source === "cache"\) return;/);
  // The cache key stays the saved endpoint, so a resolved candidate never
  // rewrites the cache of a row that has not been saved with it yet.
  assert.match(handler, /const requestBaseUrl = baseUrl\.replace/);
});

test("every returned model is enriched through the published models.dev catalog regardless of origin", () => {
  // `decorate` is what attaches published limits, modalities and thinking
  // levels, so all three branches must route through it.
  assert.match(handler, /const modelsDevModel = .*modelsDevCatalog\.publishedModelFor/);
  assert.match(
    handler,
    /outcome\.models\.map\(\(model\) => decorate\(\{\s*\.\.\.model,\s*discoveryState: "published",\s*reportedContextWindow: model\.contextWindow,\s*reportedMaxTokens: model\.maxTokens,\s*\}\)\)/,
  );
  assert.match(handler, /catalogModels\.map\(\(model\) => decorate\(model\)\)/);
});

test("the stored secret is resolved before probing, so edits need no retyped key", () => {
  const secret = handler.indexOf('"providers.getSecret"');
  const discovery = handler.indexOf("await probeDiscoveryCandidates(");
  assert.notEqual(secret, -1, "stored secret lookup missing");
  assert.ok(secret < discovery, "the key must be resolved before the probe");
});
