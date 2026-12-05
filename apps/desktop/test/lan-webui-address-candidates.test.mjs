import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const { listLanInterfaces } = await import("../electron/main/lan-webui/service.ts");

/** A minimal networkInterfaces() entry; only family, address and internal matter here. */
const entry = (address, family = "IPv4", internal = false) => ({
  address, family, internal, mac: "00:11:22:33:44:55", netmask: "255.255.255.0", cidr: null,
});

test("lan address candidates cover the RFC 6598 CGNAT range boundaries", () => {
  const source = {
    tailscale0: [entry("100.64.0.1"), entry("100.127.255.254")],
    wg0: [entry("100.63.255.255"), entry("100.128.0.1"), entry("8.8.8.8")],
  };
  assert.deepEqual(listLanInterfaces(source), [
    { address: "100.64.0.1", name: "tailscale0" },
    { address: "100.127.255.254", name: "tailscale0" },
    { address: "127.0.0.1", name: "loopback" },
  ]);
});

test("lan address candidates keep the RFC 1918 private boundaries", () => {
  const source = {
    eth0: [entry("10.0.0.1"), entry("172.16.0.1"), entry("172.31.255.254"), entry("192.168.1.1")],
    eth1: [entry("172.15.255.255"), entry("172.32.0.1"), entry("11.0.0.1"), entry("192.169.0.1")],
  };
  assert.deepEqual(listLanInterfaces(source), [
    { address: "10.0.0.1", name: "eth0" },
    { address: "172.16.0.1", name: "eth0" },
    { address: "172.31.255.254", name: "eth0" },
    { address: "192.168.1.1", name: "eth0" },
    { address: "127.0.0.1", name: "loopback" },
  ]);
});

test("lan address candidates include IPv6 ULA (fc00::/7) and exclude other IPv6 ranges", () => {
  const source = {
    eth0: [entry("fd12::1", "IPv6"), entry("fc00::1", "IPv6"), entry("fe80::1", "IPv6"),
      entry("2001:db8::1", "IPv6"), entry("fd12::1%eth0", "IPv6")],
  };
  assert.deepEqual(listLanInterfaces(source), [
    { address: "fd12::1", name: "eth0" },
    { address: "fc00::1", name: "eth0" },
    { address: "fd12::1", name: "eth0" },
    { address: "127.0.0.1", name: "loopback" },
  ]);
});

test("lan address candidates exclude internal entries and global unicast IPv6, always ending with loopback", () => {
  const source = {
    eth0: [entry("2001:db8::1", "IPv6"), entry("fe80::1", "IPv6"), entry("192.168.0.2")],
    lo0: [entry("127.0.0.1", "IPv4", true), entry("::1", "IPv6", true)],
  };
  assert.deepEqual(listLanInterfaces(source), [
    { address: "192.168.0.2", name: "eth0" },
    { address: "127.0.0.1", name: "loopback" },
  ]);
});
