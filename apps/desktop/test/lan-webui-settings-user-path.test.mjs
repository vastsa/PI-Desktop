import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { repositoryRoot, resolveElectronBinary, showFrameFixture } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const appDir = join(root, "apps/desktop");
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");

const fixture = String.raw`
import React from "react";
import { createRoot } from "react-dom/client";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { catalogs } from "@pi-desktop/i18n";
import { SystemSettings } from "./src/features/settings/pages/SystemSettings";
import { loadRendererResources } from "./src/lib/renderer-catalogs";
import { applyAppLanguage } from "./src/lib/renderer-language";
import "./src/styles/tokens.css";
import "./src/styles/base.css";
import "./src/styles/ui-kit.css";
import "./src/styles/settings.css";
import "./src/styles/lan-webui.css";

const admin = "pi-desktop/lan-webui/admin";
const changed = "pi-desktop/lan-webui/changed";
const listeners = new Set();
const writes = [];
const copied = [];
const view = {
  enabled: false, running: false, origin: null, address: null, port: null, code: null, devices: [], error: null,
  interfaces: [{ address: "192.168.1.20", name: "Wi-Fi" }],
  publicAccess: { enabled: false, running: false, port: 37181, devices: [], error: null },
};
let stateReads = 0;
let startFails = true;
let issueCount = 0;
const emit = () => { for (const listener of listeners) listener(null); };
const snapshot = (error = view.error) => ({ ok: true, data: structuredClone({ ...view, error }) });

window.piDesktop = {
  platform: "darwin",
  on(channel, listener) {
    if (channel !== changed) return () => {};
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  async invoke(channel, action) {
    if (channel === "pi-desktop/browserCookies/status") return { ok: true, data: { supported: false, profiles: [] } };
    if (channel !== admin) return { ok: true, data: null };
    if (action.kind === "state") {
      if (++stateReads === 1) throw new Error("Desktop temporarily unavailable");
      return snapshot();
    }
    if (action.kind === "public") {
      const { password, ...safe } = action;
      writes.push(safe);
      if (action.action === "start" || action.action === "password") {
        if (password === "rejected test password") {
          // The verifier could not be saved; the listener stays as it was.
          view.publicAccess.error = "SAVE_FAILED";
          emit();
          return snapshot();
        }
        if (password !== (action.action === "start" ? "first password for test" : "replacement test password")) throw new Error("Missing password");
        Object.assign(view.publicAccess, { enabled: true, running: true, port: action.port ?? view.publicAccess.port, error: null });
      } else if (action.action === "issueAppPairing") {
        view.publicAccess.publicUrl = action.publicUrl;
        view.publicAccess.appPairing = { uri: "aiuo://pair#" + "p".repeat(420) + writes.length, expiresAt: Date.now() + 300_000 };
        view.publicAccess.error = null;
      } else if (action.action === "resetAppKey") {
        view.publicAccess.appPairing = null;
        view.publicAccess.devices = view.publicAccess.devices.filter((device) => device.kind !== "app");
      } else if (action.action === "stop") {
        Object.assign(view.publicAccess, { enabled: false, running: false, publicUrl: null, appPairing: null, devices: [], error: null });
      }
      emit();
      return snapshot();
    }
    writes.push(action);
    switch (action.kind) {
      case "start":
        if (startFails) {
          startFails = false;
          emit(); // Main can notify before the IPC reply arrives.
          return snapshot("PORT_IN_USE");
        }
        Object.assign(view, { enabled: true, running: true, address: action.address, port: action.port, origin: "http://" + action.address + ":" + action.port, error: null });
        break;
      case "issueCode":
        issueCount++;
        view.code = { value: ["000012", "034209", "512309", "700001"][issueCount - 1], expiresAt: Date.now() + (issueCount === 1 ? -1000 : 300_000) };
        break;
      case "issueAppPairing":
        view.appPairing = { uri: "aiuo://pair#" + "x".repeat(420) + writes.length, expiresAt: Date.now() + 300_000 };
        break;
      case "resetAppKey":
        view.appPairing = null;
        view.devices = view.devices.filter((device) => device.kind !== "app");
        break;
      case "setRoles":
        view.devices = view.devices.map((device) => device.id === action.id ? { ...device, roles: action.roles } : device);
        break;
      case "revoke":
        view.devices = view.devices.filter((item) => item.id !== action.id);
        break;
      case "stop":
        Object.assign(view, { enabled: false, running: false, origin: null, code: null, devices: [], error: null });
        break;
      default:
        throw new Error("Unexpected LAN action: " + action.kind);
    }
    emit();
    return snapshot();
  },
};
Object.defineProperty(navigator, "clipboard", { value: { async writeText(text) { copied.push(text); } } });

const lanEn = catalogs.en.lan;
await i18n.use(initReactI18next).init({
  lng: "en", fallbackLng: "en", interpolation: { escapeValue: false },
  resources: await loadRendererResources("en"),
});
const rootNode = createRoot(document.getElementById("root"));
rootNode.render(<SystemSettings settings={{}} saveSettings={async () => {}} platform="darwin" />);

const frame = () => new Promise(requestAnimationFrame);
async function wait(fn, label) {
  for (let i = 0; i < 180; i++) {
    const value = fn();
    if (value) return value;
    await frame();
  }
  throw new Error("Timed out: " + label);
}
const check = (condition, label) => { if (!condition) throw new Error(label); };
const q = (selector, node = document) => node?.querySelector(selector);
const section = () => [...document.querySelectorAll(".settings-card-block")].find((card) => q("h3", card)?.textContent === lanEn.title);
const button = (name, node = document) => [...(node?.querySelectorAll("button") ?? [])].find((el) => el.textContent.trim() === name);
const dialog = () => q(".lan-dialog[role=dialog]");
const title = () => q("h2", dialog())?.textContent;
const toggle = () => q('[role="switch"][aria-label="Allow LAN connections"]');
const field = () => q('input[aria-label="Port"]');
const alert = () => q('[role="alert"]', section())?.textContent;
const publicCard = () => [...document.querySelectorAll(".settings-card-block")].find((card) => q("h3", card)?.textContent === lanEn.publicTitle);
const publicAlert = () => q('[role="alert"]', publicCard())?.textContent;
const click = (element) => { check(element && !element.disabled, "Missing or disabled control"); element.focus(); element.click(); };
const press = (key, shiftKey = false) => document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true }));
const input = (value) => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(field(), value);
  field().dispatchEvent(new Event("input", { bubbles: true }));
};
function fitsDialog() {
  const node = dialog();
  const bounds = node.getBoundingClientRect();
  const body = q(".lan-dialog-body", node);
  return bounds.left >= 0 && bounds.right <= innerWidth && bounds.top >= 0 && bounds.bottom <= innerHeight
    && body.scrollWidth <= body.clientWidth + 1 && getComputedStyle(body).overflowY === "auto";
}

window.lanSettingsProbe = async () => {
  await wait(() => button(lanEn.retry, section()), "state error and Retry");
  click(button(lanEn.retry, section()));
  await wait(() => toggle() && !toggle().disabled, "initial state");
  check(toggle().getAttribute("aria-checked") === "false" && !button(lanEn.addDevice), "service starts off");
  check(section().textContent.includes("VPN"), "network selection explains private VPN access");

  input("1");
  await frame();
  click(toggle());
  await wait(() => alert() === lanEn.errors.INVALID_PORT, "invalid port");
  check(field().getAttribute("aria-invalid") === "true" && writes.length === 0, "client validation before start");
  input("38180");
  await frame();
  click(toggle());
  await wait(() => alert() === lanEn.errors.PORT_IN_USE && stateReads >= 3, "start error survives a state refresh");
  click(toggle());
  await wait(() => toggle().getAttribute("aria-checked") === "true" && button(lanEn.addDevice), "listener started");
  check(!field() && !alert() && q(".lan-address-url").textContent === view.origin, "connection status shows copyable address");
  check(!section().textContent.includes(lanEn.addressHint), "the running listener relies on the address bar instead of redundant prose");
  click(button(lanEn.copy));
  await wait(() => button(lanEn.copied), "clipboard feedback");

  click(button(lanEn.addDevice));
  await wait(() => title() === lanEn.pairTitle && dialog().textContent.includes(lanEn.codeExpired), "expired pairing code");
  check(fitsDialog(), "pairing fits a narrow dark window");
  check(dialog().textContent.includes(lanEn.pairDescription), "the code dialog discloses its access");
  check(!q(".lan-pair-qr") && !button(lanEn.copyCode), "expired codes cannot be copied or scanned");
  click(button(lanEn.newCode, dialog()));
  await wait(() => q(".lan-code")?.textContent === "034209" && q(".lan-pair-qr"), "replacement code and QR");
  const qr = q(".lan-pair-qr");
  const firstPath = q("path", qr)?.getAttribute("d");
  check(firstPath && qr.getAttribute("aria-label") === lanEn.pairQrLabel && fitsDialog(), "scannable code fits the dark window");
  click(button(lanEn.copyCode, dialog()));
  await wait(() => button(lanEn.copied, dialog()), "code clipboard feedback");
  await wait(() => dialog().contains(document.activeElement), "focus in pair dialog");
  press("Escape");
  await wait(() => !dialog() && document.activeElement === button(lanEn.addDevice), "Escape returns focus");
  document.documentElement.dataset.theme = "light";
  click(button(lanEn.addDevice));
  await wait(() => q(".lan-code")?.textContent === "512309", "fresh code when opened again");
  check(fitsDialog() && !dialog().querySelector('input[type="checkbox"]'), "pairing fits the light window without permission controls");
  const nextPath = q(".lan-pair-qr path")?.getAttribute("d");
  check(nextPath && nextPath !== firstPath, "the QR changes with the new code");
  q(".lan-dialog-close", dialog()).focus();
  check(!press("Tab", true) && document.activeElement === button(lanEn.newCode, dialog()), "Shift+Tab stays in the pairing dialog");
  view.devices.push({ id: "device", label: "iPhone", lastActiveAt: Date.now(), kind: "browser", roles: ["owner"] });
  view.code = null;
  emit();
  await wait(() => !dialog() && q(".lan-device-name")?.textContent === "iPhone" && document.activeElement === button(lanEn.addDevice), "paired device appears directly and focus returns");
  const access = () => q('.lan-device button[aria-label^="Access for iPhone"]');
  check(access()?.textContent.includes(lanEn.access.full), "a new device starts with full control");
  click(access());
  await wait(() => q('[role="option"], [role="menuitemradio"]'), "access menu opens");
  click([...document.querySelectorAll('[role="option"], [role="menuitemradio"]')].find((item) => item.textContent.includes(lanEn.access.operate)));
  await wait(() => access()?.textContent.includes(lanEn.access.operate), "access is lowered for this device");
  check(JSON.stringify(writes.filter((action) => action.kind === "setRoles")) === JSON.stringify([{ kind: "setRoles", id: "device", roles: ["controller"] }]), "the change addresses only that device");
  click(button(lanEn.remove));
  await wait(() => q(".lan-devices-empty")?.textContent === lanEn.noDevices, "device removed");

  click(button(lanEn.addDevice));
  await wait(() => dialog() && button(lanEn.pairApp, dialog()) && !button(lanEn.pairApp, dialog()).disabled, "device type choice");
  click(button(lanEn.pairApp, dialog()));
  await wait(() => q('.lan-pair-qr[aria-label="' + lanEn.appQrLabel + '"]'), "app pairing QR");
  check(fitsDialog() && !q(".lan-code") && dialog().textContent.includes(lanEn.appDescription), "the app needs only a scan and learns its access");
  const appPath = q(".lan-pair-qr path").getAttribute("d");
  click(button(lanEn.appReset, dialog()));
  await wait(() => dialog().textContent.includes(lanEn.appResetConfirm), "reset asks first");
  check(!writes.some((action) => action.kind === "resetAppKey"), "nothing is reset before confirmation");
  click(button(lanEn.appResetNow, dialog()));
  await wait(() => q(".lan-pair-qr path") && q(".lan-pair-qr path").getAttribute("d") !== appPath, "a new code follows the reset");
  view.devices.push({ id: "app", label: "My phone", lastActiveAt: Date.now(), kind: "app", roles: ["owner"] });
  view.appPairing = null;
  emit();
  await wait(() => !dialog() && q(".lan-device-name")?.textContent === "My phone", "the paired app appears and the dialog closes");
  click(button(lanEn.remove));
  await wait(() => q(".lan-devices-empty"), "app removed");

  const failRestore = () => {
    Object.assign(view, { running: false, origin: null, error: "PORT_IN_USE" });
    emit();
    return wait(() => alert() === lanEn.errors.PORT_IN_USE && q('.lan-status').textContent === lanEn.statusNotRunning, "restore error is visible");
  };
  await failRestore();
  check(toggle().getAttribute("aria-checked") === "true" && field().value === "38180", "enabled preference and port survive a failed bind");
  click(button(lanEn.retry, section()));
  await wait(() => button(lanEn.addDevice) && !alert(), "retry uses the saved binding");
  await failRestore();
  click(toggle());
  await wait(() => toggle().getAttribute("aria-checked") === "false" && !button(lanEn.addDevice), "service stopped");
  const publicToggle = () => q('[role="switch"][aria-label="' + lanEn.publicEnable + '"]');
  check(publicToggle()?.getAttribute("aria-checked") === "false", "public access is off by default");
  const fill = (name, value) => {
    const control = q('input[aria-label="' + name + '"]', dialog());
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(control, value);
    control.dispatchEvent(new Event("input", { bubbles: true }));
  };
  click(publicToggle());
  await wait(() => title() === lanEn.publicEnable, "public access requires setup");
  check(fitsDialog(), "password setup fits a small window");
  fill(lanEn.publicPort, "38281");
  fill(lanEn.publicPassword, "short");
  await frame();
  click(button(lanEn.publicStart, dialog()));
  await wait(() => q('[role="alert"]', dialog()), "weak password rejected before start");
  fill(lanEn.publicPassword, "first password for test");
  fill(lanEn.publicConfirm, "different password for test");
  await frame();
  click(button(lanEn.publicStart, dialog()));
  await wait(() => q('[role="alert"]', dialog())?.textContent === lanEn.errors.PASSWORD_MISMATCH, "password confirmation must match");
  fill(lanEn.publicConfirm, "first password for test");
  await frame();
  click(button(lanEn.publicStart, dialog()));
  await wait(() => !dialog() && document.body.textContent.includes("http://127.0.0.1:38281"), "proxy upstream without a domain field");
  check(toggle().getAttribute("aria-checked") === "false", "public access does not enable LAN pairing");
  click(button(lanEn.publicAppPairAction, publicCard()));
  await wait(() => title() === lanEn.publicAppPair, "public app pair dialog opens");
  check(fitsDialog(), "public app pair dialog fits a small window");
  fill(lanEn.publicUrlLabel, "http://pi.example.com");
  await frame();
  click(button(lanEn.publicGenerateQr, dialog()));
  await wait(() => q('[role="alert"]', dialog())?.textContent === lanEn.errors.INVALID_PUBLIC_URL, "plaintext public url rejected before IPC");
  fill(lanEn.publicUrlLabel, "pi.example.com");
  await frame();
  click(button(lanEn.publicGenerateQr, dialog()));
  await wait(() => q('.lan-pair-qr[aria-label="' + lanEn.appQrLabel + '"]', dialog()), "public app pairing QR generated");
  view.publicAccess.devices.push({ id: "pub-app", label: "Tunnel Phone", lastActiveAt: Date.now(), kind: "app", roles: ["owner"] });
  view.publicAccess.appPairing = null;
  emit();
  await wait(() => !dialog() && publicCard().textContent.includes("Tunnel Phone"), "public paired app closes dialog and appears in devices");
  click(button(lanEn.publicAppPairAction, publicCard()));
  await wait(() => title() === lanEn.publicAppPair && q('.lan-pair-qr[aria-label="' + lanEn.appQrLabel + '"]', dialog()), "reopening with saved publicUrl auto-generates QR");
  press("Escape");
  await wait(() => !dialog(), "public app pair dialog closes on Escape");
  click(button(lanEn.publicChange));
  await wait(() => title() === lanEn.publicChange, "change password");
  check(!q('input[type="password"]', dialog()).value, "password is never read back");
  fill(lanEn.publicPassword, "replacement test password");
  fill(lanEn.publicConfirm, "replacement test password");
  await frame();
  click(button(lanEn.publicSave, dialog()));
  await wait(() => !dialog(), "password changed");
  view.publicAccess.error = "PORT_IN_USE";
  emit();
  await wait(() => publicAlert() === lanEn.errors.PORT_IN_USE, "public error is visible");
  click(button(lanEn.publicChange));
  await wait(() => title() === lanEn.publicChange, "change password after an earlier error");
  check(!q('[role="alert"]', dialog()) && !publicAlert(), "a stale error is not repeated in the password dialog");
  fill(lanEn.publicPassword, "rejected test password");
  fill(lanEn.publicConfirm, "rejected test password");
  await frame();
  click(button(lanEn.publicSave, dialog()));
  await wait(() => q('[role="alert"]', dialog())?.textContent === lanEn.errors.SAVE_FAILED, "a failed save shows its own error");
  check(title() === lanEn.publicChange, "the dialog stays open after a failed save");
  fill(lanEn.publicPassword, "replacement test password");
  fill(lanEn.publicConfirm, "replacement test password");
  await frame();
  click(button(lanEn.publicSave, dialog()));
  await wait(() => !dialog() && !publicAlert(), "password changed after a failed save");
  click(publicToggle());
  await wait(() => publicToggle().getAttribute("aria-checked") === "false", "public access disabled");
  for (const [locale, { lan }] of Object.entries(catalogs)) {
    await applyAppLanguage(locale);
    await wait(() => q('[role="switch"][aria-label="' + lan.enable + '"]') &&
      q('[role="switch"][aria-label="' + lan.publicEnable + '"]'), "WebUI switches in " + locale);
  }
  rootNode.unmount();
  return { writes, copied, remainingListeners: listeners.size };
};
`;

test("Desktop Settings manages LAN pairing and independent public access without a fixed address", {
  timeout: 60_000,
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Isolated Electron test requires a display" : false,
}, async (t) => {
  const temp = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "lan-settings-ui-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  await build({
    stdin: { contents: fixture, resolveDir: appDir, sourcefile: "lan-settings-ui.tsx", loader: "tsx" },
    outfile: join(temp, "fixture.js"),
    loader: { ".woff2": "file" },
    bundle: true,
    platform: "browser",
    format: "esm",
    jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"' },
    alias: Object.fromEntries([
      ["@pi-desktop/i18n", join(root, "packages/i18n/src")],
      ...["react", "react-dom", "i18next", "react-i18next"].map((name) => [name, join(appDir, "node_modules", name)]),
    ]),
  });
  await writeFile(join(temp, "index.html"), '<!doctype html><html lang="en" data-theme="dark"><meta charset="utf-8"><link rel="stylesheet" href="fixture.css"><div id="root"></div><script type="module" src="fixture.js"></script></html>');
  await writeFile(join(temp, "main.cjs"), `
const { app, BrowserWindow } = require("electron");
const { join } = require("node:path");
app.setPath("userData", join(__dirname, "profile"));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: ${showFrameFixture}, useContentSize: true, width: 420, height: 520,
    webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false } });
  win.webContents.on("console-message", (event) => { if (event.level === "error") console.error(event.message); });
  try {
    await win.loadFile(join(__dirname, "index.html"));
    const result = await win.webContents.executeJavaScript("window.lanSettingsProbe()");
    console.log("LAN_SETTINGS " + JSON.stringify(result));
    app.exit(0);
  } catch (error) { console.error(error.stack ?? error); app.exit(1); }
});
`);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(resolveElectronBinary(root).electronBinary, [join(temp, "main.cjs")], { env, signal: t.signal });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  const [code] = await once(child, "close");
  assert.equal(code, 0, output.slice(-6000));
  const line = output.split(/\r?\n/).find((value) => value.startsWith("LAN_SETTINGS "));
  assert.ok(line, output.slice(-6000));
  assert.deepEqual(JSON.parse(line.slice("LAN_SETTINGS ".length)), {
    writes: [
      { kind: "start", address: "192.168.1.20", port: 38180 },
      { kind: "start", address: "192.168.1.20", port: 38180 },
      { kind: "issueCode" }, { kind: "issueCode" }, { kind: "issueCode" },
      { kind: "setRoles", id: "device", roles: ["controller"] },
      { kind: "revoke", id: "device" },
      { kind: "issueCode" }, { kind: "issueAppPairing" }, { kind: "resetAppKey" }, { kind: "issueAppPairing" },
      { kind: "revoke", id: "app" },
      { kind: "start", address: "192.168.1.20", port: 38180 }, { kind: "stop" },
      { kind: "public", action: "start", port: 38281 },
      { kind: "public", action: "issueAppPairing", publicUrl: "https://pi.example.com" },
      { kind: "public", action: "issueAppPairing", publicUrl: "https://pi.example.com" },
      { kind: "public", action: "password" },
      { kind: "public", action: "password" }, { kind: "public", action: "password" }, { kind: "public", action: "stop" },
    ],
    copied: ["http://192.168.1.20:38180", "034209"],
    remainingListeners: 0,
  });
});
