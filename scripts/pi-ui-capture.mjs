// Run only in an isolated pull_request job without provider or write credentials.
// The same capture driver operates on each revision's own built Electron app.
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import paths from "./pi-ui-paths.cjs";

const [checkout, destination] = process.argv.slice(2);
if (!checkout || !destination) throw new Error("Expected checkout and evidence directory");
const root = resolve(checkout);
const evidence = resolve(destination);
const targets = JSON.parse(process.env.PI_UI_TARGETS);
const { en } = await import(pathToFileURL(join(root, "packages/i18n/dist/index.js")));
const { SETTINGS_NAV } = await import(pathToFileURL(join(root, "apps/desktop/src/lib/settings-search.ts")));
const translate = key => key.split(".").reduce((value, part) => value && Object.hasOwn(value, part) ? value[part] : undefined, en);
const load = (name) => import(pathToFileURL(join(root, "scripts/e2e", name + ".mjs")).href);
const { assertDesktopBuild } = await load("boot");
const { Host, resolveHostBinary } = await load("host");
const { launchLiveVoiceDesktop } = await load("live-voice-desktop");
const { waitFor } = await load("wait");
assertDesktopBuild(root);
const temp = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), "pi-ui-evidence-"));
const dataDir = join(temp, "data");
const home = join(temp, "home");
const profile = join(temp, "profile");
const project = join(temp, "Sample project");
let desktop;

async function settle() {
  await desktop.evaluate(`(async () => {
    await document.fonts.ready;
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
    await frame();
    const transitions = document.getAnimations().filter(animation =>
      animation.playState === 'running' && animation.effect.getComputedTiming().endTime <= 1500);
    await Promise.allSettled(transitions.map(animation => animation.finished));
    await frame();
    return true;
  })()`);
}

async function openSettings() {
  await waitFor(() => desktop.evaluate(`(() => {
    if (document.querySelector('.settings-nav')) return true;
    const close = document.querySelector('[data-surface="startup-guide"] header button, [data-surface="announcement"] header button');
    if (close) close.click();
    else document.querySelector('[data-nav="settings"][aria-expanded="false"]')?.click();
    return false;
  })()`), 15000, "Settings navigation");
  await settle();
}

async function openTab(surface) {
  const tab = SETTINGS_NAV.find(item => item.id === surface);
  if (!tab) return false;
  const label = JSON.stringify(translate(tab.labelKey));
  const title = JSON.stringify(translate(tab.titleKey));
  const found = await desktop.evaluate(`(() => {
    const labels = [...document.querySelectorAll('.settings-nav-label')].filter(node => node.innerText.trim() === ${label});
    if (labels.length !== 1) return false;
    labels[0].closest('button').click();
    return true;
  })()`);
  if (!found) return false;
  await settle();
  return desktop.evaluate(`document.querySelector('.settings-nav-item.active .settings-nav-label')?.innerText.trim() === ${label} &&
    document.querySelector('.settings-section-title span')?.innerText.trim() === ${title} &&
    !!document.querySelector('.settings-content .settings-row')`);
}

function inspectFrame(surface, labels) {
  const selector = { sidebar: "aside.sidebar", composer: ".composer-shell" }[surface];
  const container = document.querySelector(selector ?? ".settings-content");
  if (!container) return null;
  const bounds = container.getBoundingClientRect();
  const elements = selector ? container.querySelectorAll("button, input, textarea, [role=button]") : container.querySelectorAll(".settings-row");
  const items = [];
  for (const element of elements) {
    const rect = element.getBoundingClientRect();
    if (!rect.width || !rect.height || !element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    const label = selector ? (element.innerText.trim() || element.placeholder) : element.querySelector(".settings-row-title")?.innerText.trim();
    if (!label || label.length > 160) continue;
    const key = labels.find(entry => entry[1] === label)?.[0];
    const center = rect.top + rect.height / 2;
    const visible = rect.top >= Math.max(0, bounds.top) && rect.bottom <= Math.min(innerHeight, bounds.bottom) &&
      rect.left >= 0 && rect.right <= innerWidth && element.contains(document.elementFromPoint(rect.left + rect.width / 2, center));
    const controls = [element, ...element.querySelectorAll('button, input, select, [aria-checked]')].map(control =>
      [control.getAttribute('role'), control.getAttribute('aria-checked'), control.disabled, control.checked]);
    items.push({ label, key, visible, center: (center - bounds.top) / bounds.height,
      box: visible ? [rect.left / innerWidth, rect.top / innerHeight, rect.width / innerWidth, rect.height / innerHeight] : null,
      state: JSON.stringify([label, element.innerText, controls, Math.round(rect.height)]) });
  }
  return { items, end: !!selector || container.scrollTop + container.clientHeight >= container.scrollHeight - 1 };
}

async function capture(surface, keys) {
  const workspace = surface === "sidebar" || surface === "composer";
  if (!workspace && !await openTab(surface)) return [];
  const labels = keys.map(key => [key, translate(key)]).filter(([, text]) => typeof text === "string");
  const frames = [];
  for (let index = 0; index < 12; index++) {
    if (!workspace) {
      await desktop.evaluate(`(() => {
        const pane = document.querySelector('.settings-content');
        pane.scrollTo({top: Math.floor(pane.clientHeight * 0.6) * ${index}, behavior: 'instant'});
        return true;
      })()`);
      await settle();
    }
    const frame = await desktop.evaluate(`(${inspectFrame})(${JSON.stringify(surface)}, ${JSON.stringify(labels)})`);
    if (!frame) break;
    await desktop.screenshot(`${surface}-${index}.png`);
    frames.push(frame.items);
    if (frame.end) break;
  }
  return frames;
}

try {
  for (const path of [dataDir, home, profile, project, evidence]) await mkdir(path, { recursive: true });
  const host = new Host(resolveHostBinary(), dataDir);
  try {
    await host.start();
    await host.call("workspace.set", { path: project });
    await host.call("settings.set", { language: "en", developerMode: false, onboardingDismissed: true, autoGenerateTitle: false });
    const { provider } = await host.call("providers.create", {
      name: "Demo", vendorKey: "custom", type: "openai_compatible", protocol: "openai_compatible",
      baseUrl: "http://127.0.0.1:1/v1", authKind: "api_key_and_base_url", defaultModelId: "fixture",
      secretValue: "local-fixture", apiStyle: "chat_completions",
    });
    await host.call("session.create", { title: "Review workspace", mode: "agent", providerId: provider.id, modelId: "fixture" });
  } finally {
    await host.stop();
  }
  desktop = await launchLiveVoiceDesktop({ root, dataDir, profile, home, evidence, syntheticMicrophone: false });
  const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  const frames = {};
  await openSettings();
  for (const { id } of SETTINGS_NAV) {
    if (Object.hasOwn(paths.surfaces, id) && Object.hasOwn(targets, id)) frames[id] = await capture(id, targets[id]);
  }
  if (targets.sidebar || targets.composer) {
    await desktop.evaluate(`document.querySelector('[data-nav="close-settings"]').click()`);
    await settle();
    await waitFor(() => desktop.evaluate(`(() => {
      const advance = document.querySelector('.update-cards .update-card-nav-btn:last-child');
      if (advance) advance.click();
      return !document.querySelector('[aria-modal="true"]') &&
        !!document.querySelector('[data-nav="settings"][aria-expanded="false"]');
    })()`), 15000, "Unobstructed workspace");
    await settle();
    for (const surface of ["sidebar", "composer"]) {
      if (Object.hasOwn(targets, surface)) frames[surface] = await capture(surface, targets[surface]);
    }
  }
  await writeFile(join(evidence, "manifest.json"), JSON.stringify({ sha, frames }));
} finally {
  await desktop?.close();
  await rm(temp, { recursive: true, force: true, maxRetries: 5 });
}
