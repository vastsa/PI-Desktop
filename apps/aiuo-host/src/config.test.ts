import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { parseArgs, resolveConfig } from "./config.js";
import { pairingEndpoints } from "./app.js";
import { FileCredentialStore, loadOrCreateHostId } from "./credentials.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "aiuo-host-test-"));
  dirs.push(dir);
  return dir;
}

describe("config", () => {
  it("parses flags with and without values and validates the port", () => {
    expect(parseArgs(["--pair", "--port", "4123", "--data-dir=/x", "--host-core", "/bin/hc"])).toEqual({ pair: true, port: "4123", "data-dir": "/x", "host-core": "/bin/hc" });
    const config = resolveConfig({ "data-dir": "/data", port: "4123", "host-core": "/bin/hc", sidecar: "/s.js", pair: true }, {});
    expect(config).toMatchObject({ dataDir: "/data", port: 4123, host: "127.0.0.1", hostCoreBinary: "/bin/hc", sidecarEntry: "/s.js", pair: true, logLevel: "info" });
    expect(() => resolveConfig({ port: "70000", "host-core": "/bin/hc", sidecar: "/s.js" }, {})).toThrow(/invalid port/);
    expect(() => resolveConfig({ "host-core": "/bin/hc", sidecar: "/s.js", port: "abc" }, {})).toThrow(/invalid port/);
    expect(() => resolveConfig({ "host-core": "/bin/hc", sidecar: "/s.js", "pairing-lifetime-ms": "abc" }, {})).toThrow(/invalid pairing-lifetime-ms/);
    expect(() => resolveConfig({ "host-core": "/bin/hc", sidecar: "/s.js", "pairing-lifetime-ms": "0" }, {})).toThrow(/invalid pairing-lifetime-ms/);
    expect(resolveConfig({ "host-core": "/bin/hc", sidecar: "/s.js", "log-level": "warn" }, {}).logLevel).toBe("warn");
  });

  it("prefers AIUO_HOST_* environment variables and falls back to legacy PI_HOST_* variables", () => {
    const legacy = resolveConfig(
      { "host-core": "/bin/hc", sidecar: "/s.js" },
      { PI_DESKTOP_DATA_DIR: "/legacy-data", PI_HOST_BIND: "0.0.0.0", PI_HOST_PORT: "9443", PI_HOST_BROWSE_ROOT: "/legacy-root", PI_HOST_LOG_LEVEL: "warn" },
    );
    expect(legacy).toMatchObject({ dataDir: "/legacy-data", host: "0.0.0.0", port: 9443, browseRoot: "/legacy-root", logLevel: "warn" });

    const preferred = resolveConfig(
      { "host-core": "/bin/hc", sidecar: "/s.js" },
      {
        AIUO_HOST_DATA_DIR: "/aiuo-data", PI_DESKTOP_DATA_DIR: "/legacy-data",
        AIUO_HOST_BIND: "10.0.0.2", PI_HOST_BIND: "0.0.0.0",
        AIUO_HOST_PORT: "9444", PI_HOST_PORT: "9443",
        AIUO_HOST_BROWSE_ROOT: "/aiuo-root", PI_HOST_BROWSE_ROOT: "/legacy-root",
        AIUO_HOST_LOG_LEVEL: "error", PI_HOST_LOG_LEVEL: "warn",
      },
    );
    expect(preferred).toMatchObject({ dataDir: "/aiuo-data", host: "10.0.0.2", port: 9444, browseRoot: "/aiuo-root", logLevel: "error" });

    const blankPreferred = resolveConfig(
      { "host-core": "/bin/hc", sidecar: "/s.js" },
      { AIUO_HOST_DATA_DIR: "", PI_DESKTOP_DATA_DIR: "/legacy-data", AIUO_HOST_PORT: "", PI_HOST_PORT: "9443" },
    );
    expect(blankPreferred).toMatchObject({ dataDir: "/legacy-data", port: 9443 });
  });

  it("normalizes --public-url / AIUO_HOST_PUBLIC_URL and builds public-first pairing endpoints", () => {
    const fromFlag = resolveConfig({ "host-core": "/bin/hc", sidecar: "/s.js", "public-url": "host.example.com" }, {});
    expect(fromFlag.publicUrl).toBe("https://host.example.com");

    const fromEnv = resolveConfig({ "host-core": "/bin/hc", sidecar: "/s.js" }, { AIUO_HOST_PUBLIC_URL: "https://host.example.com:8443/v1/racp/ws" });
    expect(fromEnv.publicUrl).toBe("https://host.example.com:8443");

    expect(() => resolveConfig({ "host-core": "/bin/hc", sidecar: "/s.js", "public-url": "http://host.example.com" }, {})).toThrow(/invalid public url/);

    expect(pairingEndpoints({ host: "127.0.0.1", port: 9443 }, "https://host.example.com")).toEqual(["wss://host.example.com/v1/racp/ws"]);
    expect(pairingEndpoints({ host: "192.168.1.50", port: 9443 }, "https://host.example.com")).toEqual([
      "wss://host.example.com/v1/racp/ws",
      "ws://192.168.1.50:9443/v1/racp/ws",
    ]);
    expect(pairingEndpoints({ host: "192.168.1.50", port: 9443 })).toEqual(["ws://192.168.1.50:9443/v1/racp/ws"]);
  });
});

describe("identity and credentials", () => {
  it("mints the host id once and keeps it across restarts", async () => {
    const dir = await tempDir();
    const first = await loadOrCreateHostId(dir);
    expect(first.startsWith("host_")).toBe(true);
    expect(await loadOrCreateHostId(dir)).toBe(first);
    const info = await stat(join(dir, "aiuo-host", "identity.json"));
    expect(info.mode & 0o077).toBe(0);
  });

  it("stores devices and pairings hashed, owner-readable, and survives a reload", async () => {
    const dir = await tempDir();
    const store = new FileCredentialStore(dir);
    await store.saveDevice({ deviceId: "dev_1", label: "laptop", roles: ["owner"], tokenHash: "ab".repeat(32), createdAt: "2026-09-18T00:00:00.000Z" });
    await store.savePairing({ tokenHash: "cd".repeat(32), expiresAt: new Date(Date.now() + 60_000).toISOString() });
    await store.savePairing({ tokenHash: "ef".repeat(32), expiresAt: "2000-01-01T00:00:00.000Z" });
    const raw = await readFile(join(dir, "aiuo-host", "credentials.json"), "utf8");
    expect(raw).not.toContain("pdt1.");
    expect(raw).toContain("ab".repeat(32));
    expect(raw).not.toContain("ef".repeat(32));
    const info = await stat(join(dir, "aiuo-host", "credentials.json"));
    expect(info.mode & 0o077).toBe(0);

    const reloaded = new FileCredentialStore(dir);
    expect((await reloaded.findDeviceByTokenHash("ab".repeat(32)))?.deviceId).toBe("dev_1");
    expect(await reloaded.consumePairing("cd".repeat(32), "2026-09-18T00:00:01.000Z")).toBe(true);
    expect(await reloaded.consumePairing("cd".repeat(32), "2026-09-18T00:00:02.000Z")).toBe(false);
    expect(await reloaded.revokeDevice("dev_1", "2026-09-18T00:00:03.000Z")).toBe(true);
    expect(await reloaded.revokeDevice("dev_1", "2026-09-18T00:00:04.000Z")).toBe(false);
    const again = new FileCredentialStore(dir);
    expect((await again.listDevices())[0]?.revokedAt).toBe("2026-09-18T00:00:03.000Z");
    expect(await again.findPairing("cd".repeat(32))).toBeNull();
  });
});
