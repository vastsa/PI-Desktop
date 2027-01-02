import assert from "node:assert/strict";
import test from "node:test";

import { remoteHostErrorKey } from "../src/lib/remote-host-errors.ts";
import { catalogs } from "@pi-desktop/i18n";

test("live pairing and database failures have localized remedies", () => {
  for (const [step, key] of [["host-in-use", "hostInUse"], ["database-too-new", "databaseTooNew"], ["database-check-failed", "databaseCheckFailed"]]) {
    assert.equal(remoteHostErrorKey({ code: "HOST_BOOTSTRAP_FAILED", details: { step } }), `remote:${key}`);
    for (const [locale, { remote }] of Object.entries(catalogs)) {
      assert.ok(remote[key]?.trim(), `${locale}: ${key}`);
    }
  }
});

test("remoteHostErrorKey maps a failed SSH bootstrap to a dedicated message", () => {
  const error = Object.assign(new Error("ssh command failed with exit code 255: Permission denied, please try again."), {
    errorCode: "HOST_BOOTSTRAP_FAILED",
  });
  assert.equal(remoteHostErrorKey(error), "remote:hostBootstrapFailed");
});

test("remoteHostErrorKey reads the IPC-wire `code` field as a fallback", () => {
  const error = Object.assign(new Error("bootstrap failed"), { code: "HOST_BOOTSTRAP_FAILED" });
  assert.equal(remoteHostErrorKey(error), "remote:hostBootstrapFailed");
});

test("remoteHostErrorKey falls back to the generic message for an unmapped code", () => {
  const error = Object.assign(new Error("boom"), { errorCode: "SOME_UNKNOWN_CODE" });
  assert.equal(remoteHostErrorKey(error), "remote:operationFailed");
});

test("only an explicit unpublished macOS target gets the platform explanation", () => {
  for (const target of ["darwin-x64", "darwin-arm64"]) {
    assert.equal(remoteHostErrorKey({ code: "HOST_BOOTSTRAP_FAILED", details: { target } }), "remote:hostPlatformUnsupported");
  }
  for (const target of ["linux-x64", "unknown", null]) {
    assert.equal(remoteHostErrorKey({ code: "HOST_BOOTSTRAP_FAILED", details: { target } }), "remote:hostBootstrapFailed");
  }
  for (const [locale, { remote }] of Object.entries(catalogs)) {
    assert.match(remote.hostPlatformUnsupported, /Linux/, locale);
    assert.match(remote.hostPlatformUnsupported, /macOS/, locale);
  }
});

test("hostBootstrapFailed is distinct from the generic fallback in every locale", () => {
  for (const [locale, { remote }] of Object.entries(catalogs)) {
    assert.match(remote.hostBootstrapFailed, /SSH/, locale);
    assert.notEqual(remote.hostBootstrapFailed, remote.operationFailed, locale);
  }
});
