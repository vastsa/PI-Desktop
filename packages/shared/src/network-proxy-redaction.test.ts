import { expect, it } from "vitest";

import { REDACTED_PROXY_PASSWORD, redactNetworkProxy, restoreNetworkProxy } from "./network-proxy.js";

const saved = { mode: "custom", url: "http://me:p%40ss@10.0.0.2:8080", bypass: "localhost" } as const;

it("withholds only the password and puts it back for the same proxy", () => {
  const read = redactNetworkProxy(saved);
  expect(read).toEqual({ ...saved, url: `http://me:${REDACTED_PROXY_PASSWORD}@10.0.0.2:8080` });
  expect(restoreNetworkProxy({ ...read, mode: "direct" }, saved)).toEqual({ ...saved, mode: "direct" });
  expect(redactNetworkProxy({ mode: "custom", url: "http://10.0.0.2:8080" }).url).toBe("http://10.0.0.2:8080");
  expect(redactNetworkProxy({ mode: "custom", url: "me:secret at host" }).url).toBe("");
});

it.each(["http://me:X@evil.example:8080", "http://me:X@10.0.0.2:9090", "http://you:X@10.0.0.2:8080", "socks5://me:X@10.0.0.2:8080"])(
  "never gives the saved password to %s", (url) => {
    expect(restoreNetworkProxy({ mode: "custom", url: url.replace("X", REDACTED_PROXY_PASSWORD) }, saved)).toBeNull();
    expect(restoreNetworkProxy({ mode: "custom", url }, saved)).toEqual({ mode: "custom", url });
  },
);
