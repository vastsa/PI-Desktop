import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import paths from "./pi-ui-paths.cjs";
import { findBrowser, generateUiDemo, selectPair } from "./pi-ui-demo.mjs";

const base = "b".repeat(40);
const head = "a".repeat(40);
const key = "settings.codeFont";
const targets = { appearance: [key] };
const row = (label, center, options) => ({
  label, center, visible: true, state: label, box: [0.3, center - 0.04, 0.6, 0.08], ...options,
});
const font = row("Font", 0.4);
const codeFont = row("Code font", 0.5, { key });
const other = row("Language", 0.2);
const appearance = "apps/desktop/src/features/settings/pages/AppearanceSettings.tsx";

test("only edited controls in an owned destination can request capture", () => {
  const files = [
    { filename: appearance, patch: ' <LanguageRow labelKey="settings.language" />\n+  labelKey="settings.codeFont"' },
    { filename: "apps/desktop/src/components/settings/ShowThinkingRow.tsx", patch: '- title={t("settings.showThinking")}' },
    { filename: "apps/desktop/src/features/settings/pages/SystemSettings.tsx", patch: '  title={t("settings.keepAwakeWhileRunning")}\n+ checked={true}' },
    { filename: "apps/desktop/src/components/SidebarNavigation.tsx", patch: '+ <span>{t("nav.newTask")}</span>' },
    { filename: "apps/desktop/src/features/chat/composer/ComposerInput.tsx", patch: '+ placeholder={t("chat.message")}' },
  ];
  assert.deepEqual(paths.planUI(files), { visual: true, targets: {
    ...targets, chat: ["settings.showThinking"], system: ["settings.keepAwakeWhileRunning"],
    sidebar: ["nav.newTask"], composer: ["chat.message"],
  } });
  assert.deepEqual(paths.planUI([{ ...files[0], previous_filename: appearance, filename: "old.ts" }]).targets, targets);
  assert.deepEqual(paths.planUI([{ filename: appearance, patch: ' <SettingsRow title={t("settings.theme")} />\n+ save()' }]),
    { visual: false, targets: {} });
});

test("unsupported, partial and unanchored changes never fall back to a workspace", () => {
  for (const file of [
    { filename: "apps/desktop/src/components/FilePreview.tsx", patch: '+<div>{t("nav.newTask")}</div>' },
    { filename: appearance }, { filename: appearance, patch: "+<SettingsRow />" },
    { filename: "apps/desktop/src/styles/settings.css", patch: "+  color: red;" },
  ]) assert.deepEqual(paths.planUI([file]), { visual: true, targets: {} });
  assert.deepEqual(paths.planUI([{ filename: "apps/desktop/src/components/settings/NewRow.tsx", patch: '+title={t("settings.example")}' }]).targets,
    Object.fromEntries(["appearance", "chat", "behavior", "system"].map(surface => [surface, ["settings.example"]])));
});

test("an insertion below the fold must show its shared neighbor in the other revision", () => {
  const before = [[other], [font]];
  const after = [[{ ...codeFont, visible: false }], [font, codeFont]];
  const added = selectPair(before, after, [key]);
  assert.deepEqual([added.before, added.after, added.label, added.boxes], [1, 1, "Code font", [[], [codeFont.box]]]);
  const removed = selectPair(after, before, [key]);
  assert.deepEqual(removed.boxes, [[codeFont.box], []]);
  assert.equal(selectPair([[other]], after, [key]), undefined);
  assert.equal(selectPair([], after, [key]), undefined);
  assert.equal(selectPair([[row("Font", 0.95)]], after, [key]), undefined);
});

test("offscreen, hidden, identical or unrelated rows cannot supply a comparison", () => {
  const current = [[font, codeFont]];
  for (const next of [[], [[font, codeFont, codeFont]], [[font, { ...codeFont, visible: false }]], [[font, { ...codeFont, key: undefined }]],
    [[{ ...font, state: "unrelated" }, codeFont]]]) {
    assert.equal(selectPair(current, next, [key]), undefined);
  }
  assert.equal(selectPair(current, [[font]], ["settings.other"]), undefined);
  const changed = selectPair(current, [[font, { ...codeFont, state: "Mono" }]], [key]);
  assert.equal(changed.change, "Changed");
  assert.deepEqual(changed.boxes, [[codeFont.box], [codeFont.box]]);
});

test("adjacent new settings share the frame and each gets its own measured highlight", () => {
  const reply = row("Reply font", 0.6, { key: "settings.replyFont" });
  const pair = selectPair([[font]], [[font, codeFont, reply]], [key, reply.key]);
  assert.equal(pair.label, "Code font · Reply font");
  assert.deepEqual(pair.boxes, [[], [codeFont.box, reply.box]]);
});

function fixture(context) {
  const root = mkdtempSync(join(process.env.PI_SCRATCH_DIR || tmpdir(), "pi-comparison-test-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  for (const side of ["before", "after"]) mkdirSync(join(root, side));
  const setFrames = (side, sha, items) => writeFileSync(join(root, side, "manifest.json"),
    JSON.stringify({ sha, frames: { appearance: [items] } }));
  setFrames("before", base, [font]);
  setFrames("after", head, [font, codeFont]);
  const image = tone => readFileSync(new URL(`../apps/desktop/src/assets/brand/logo-${tone}.png`, import.meta.url));
  const before = image("light");
  const after = image("dark");
  const writeImage = (side, buffer) => writeFileSync(join(root, side, "appearance-0.png"), buffer);
  writeImage("before", before);
  writeImage("after", after);
  return { root, before, after, setFrames, writeImage, run: () => generateUiDemo(root, "appearance", base, head, targets, null) };
}

test("reject mixed revisions, untrusted paths, malformed images and injected marker geometry", context => {
  const sample = fixture(context);
  assert.throws(() => generateUiDemo(sample.root, "../outside", base, head, targets), /Unknown capture/);
  assert.throws(() => generateUiDemo(sample.root, "appearance", head, base, targets), /revision/);
  sample.writeImage("after", "not a PNG");
  assert.throws(sample.run, /PNG/);
  sample.setFrames("after", head, [font, { ...codeFont, box: [0, 0, "url(external)", 1] }]);
  assert.throws(sample.run, /metadata/);
  assert.ok(!existsSync(join(sample.root, "preview")));
});

test("matching metadata alone cannot turn identical screenshots into a demo", context => {
  const sample = fixture(context);
  sample.writeImage("after", sample.before);
  assert.equal(sample.run(), false);
  assert.ok(!existsSync(join(sample.root, "preview")));
});

test("the offline view embeds untouched PNGs, not executable text from a capture", context => {
  const sample = fixture(context);
  sample.setFrames("after", head, [font, { ...codeFont, label: "</strong><script>alert(1)</script>" }]);
  assert.equal(sample.run(), true);
  const output = name => readFileSync(join(sample.root, "preview", name));
  assert.deepEqual(output("before.png"), sample.before);
  assert.deepEqual(output("after.png"), sample.after);
  const html = output("demo.html").toString();
  assert.match(html, /Settings → Appearance/);
  assert.match(html, /default-src 'none'/);
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /<script|<iframe|https?:|javascript:|sample workspace/i);
  for (const image of [sample.before, sample.after]) assert.ok(html.includes(image.toString("base64")));
  for (const sha of [base, head]) assert.ok(output("revisions.txt").includes(sha));
});

test("CI CLI publishes a switchable comparison only for matching evidence", context => {
  const sample = fixture(context);
  const output = join(sample.root, "result");
  const run = () => execFileSync(process.execPath, ["scripts/pi-ui-demo.mjs", sample.root, "appearance", base, head], {
    env: { ...process.env, PI_UI_TARGETS: JSON.stringify(targets), GITHUB_OUTPUT: output },
  });
  sample.setFrames("after", head, [font]);
  run();
  assert.ok(!existsSync(join(sample.root, "preview")));
  sample.setFrames("after", head, [font, codeFont]);
  run();
  assert.equal(readFileSync(output, "utf8"), "matched=false\nmatched=true\n");
  const html = readFileSync(join(sample.root, "preview/demo.html"), "utf8");
  for (const id of ["both", "before", "after", "highlight"]) assert.ok(html.includes(`id="${id}"`));
  if (findBrowser()) assert.equal(readFileSync(join(sample.root, "preview/comparison.png")).readUInt32BE(16), 2048);
});
