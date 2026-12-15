// Run only in an isolated pull_request job without provider or write credentials.
// The same capture driver operates on each revision's own built Electron app.
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [checkout, destination] = process.argv.slice(2);
if (!checkout || !destination) throw new Error("Expected checkout and evidence directory");
const root = resolve(checkout);
const evidence = resolve(destination);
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
  const settle = () => desktop.evaluate("document.fonts.ready.then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))))");
  await settle();
  await desktop.screenshot("workspace.png");
  await waitFor(() => desktop.evaluate(`(() => {
    if (document.querySelector('.settings-nav')) return true;
    const close = document.querySelector('[data-surface="startup-guide"] header button, [data-surface="announcement"] header button');
    if (close) close.click();
    else document.querySelector('[data-nav="settings"][aria-expanded="false"]')?.click();
    return false;
  })()`), 15000, "Settings overview");
  await settle();
  await desktop.screenshot("settings.png");
  const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  await writeFile(join(evidence, "revision.txt"), sha + "\n");
} finally {
  await desktop?.close();
  await rm(temp, { recursive: true, force: true, maxRetries: 5 });
}
