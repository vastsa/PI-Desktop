import assert from "node:assert/strict";
import test from "node:test";
import { isProviderClientRestriction } from "@pi-desktop/shared";

const auth = "PROVIDER_UNAUTHORIZED";
const restricted = { code: "client_attestation_denied", message: "Use the official client." };

test("recognizes only explicit 403 client attestation refusals", () => {
  for (const prefix of ["Meta API error (403): ", "403 ", "HTTP 403: ", "Error code: 403 - "]) {
    assert.equal(isProviderClientRestriction(auth, prefix + JSON.stringify(restricted)), true);
    assert.equal(isProviderClientRestriction(auth, prefix + JSON.stringify({ error: restricted })), true);
  }
  assert.equal(isProviderClientRestriction(auth, "", { providerStatus: 403, providerCode: restricted.code }), true);
  assert.equal(isProviderClientRestriction(auth, JSON.stringify(restricted), { providerStatus: 403 }), true);
});

test("does not reinterpret generic authentication, different status or text mentions", () => {
  for (const raw of ["403 Forbidden", "Meta API error (401): " + JSON.stringify(restricted), "403 " + JSON.stringify({ message: "client_attestation_denied" }), "403 " + JSON.stringify({ code: "other" }), "403 {", JSON.stringify(restricted), "client_attestation_denied", "403 " + JSON.stringify([restricted])]) {
    assert.equal(isProviderClientRestriction(auth, raw), false, raw);
  }
  assert.equal(isProviderClientRestriction(auth, "403 " + JSON.stringify(restricted), { providerStatus: 401 }), false);
  assert.equal(isProviderClientRestriction("PROVIDER_ERROR", "403 " + JSON.stringify(restricted)), false);
});

test("text-only notices preserve their generic fallback while transcript metadata is authoritative", () => {
  assert.equal(isProviderClientRestriction(auth, "Access denied"), false);
  assert.equal(isProviderClientRestriction(auth, "Access denied", { providerStatus: 403, providerCode: restricted.code }), true);
  const raw = "403 " + JSON.stringify({ message: "x".repeat(66000), code: restricted.code });
  assert.equal(isProviderClientRestriction(auth, raw), false);
  assert.equal(isProviderClientRestriction(auth, raw, { providerStatus: 403, providerCode: restricted.code }), true);
});

// A generous runtime ceiling distinguishes linear parsing from the prior
// multi-second backtracking without relying on a millisecond microbenchmark.
test("rejects near-limit whitespace without pathological backtracking", () => {
  const raw = "403" + " ".repeat(64 * 1024 - 5) + "X";
  const start = performance.now();
  assert.equal(isProviderClientRestriction(auth, raw), false);
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 2000, `403 prefix parsing took ${elapsed.toFixed(1)} ms`);
});

test("preserves long valid prefixes with or without a separator", () => {
  const body = JSON.stringify(restricted);
  const spaces = " ".repeat(64 * 1024 - body.length - 32);
  for (const prefix of ["403" + spaces, "HTTP 403" + spaces + ": ", "Error code: 403" + spaces + "- "]) {
    assert.equal(isProviderClientRestriction(auth, prefix + body), true);
  }
});
