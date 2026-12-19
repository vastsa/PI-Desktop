import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");
const { parse: parseYaml } = createRequire(join(root, "apps/desktop/package.json"))("yaml");

const PROMPT = "Coordinate the review.\n";
const ORACLE = [
  "---",
  "name: oracle",
  "description: Technical judgment, read-only.",
  "tools: inherit",
  "provider: anthropic",
  "model: claude-opus-4",
  "thinkingLevel: high",
  "fallbackModels:",
  "  - anthropic/claude-sonnet-4",
  "  - openai/gpt-5-mini",
  "fallbackThinkingLevels:",
  "  - low",
  "  - inherit",
  "---",
  "",
  "Review only. Do not edit files.",
  "",
].join("\n");
const FIXER = "---\nname: fixer\ndescription: Implements the fix.\ntools: [Read, Edit]\n---\n\nFix it.\n";
const LEGACY_SOURCE = "---\nname: legacy-review\nlabel: Legacy review\npermission: agent\nstages:\n  assess:\n    loop: true\n---\nReview the diff.\n";
const SKILL_DIR = "skills/verify-delivery";
const SKILL_DOC = "---\nname: Verify delivery\ndescription: Check the result.\n---\n\nSee guides/checklist.md.\n";
const SKILL_RESOURCE = "Checklist kept beside the skill.\n";
const SKILL_BYTES = Buffer.from([0, 1, 254, 255]);
const NOTE = "A note not managed by the mode.\n";
const BUNDLE = [
  "name: sisyphus",
  "label: Sisyphus",
  "permission: agent",
  "promptFile: prompts/orchestrator.md",
  "subagents:",
  "  - agents/oracle.agent.md",
  "  - agents/fixer.agent.md",
  "disabledSkills: [not-installed] # Keep it disabled if installed later.",
  "artifacts:",
  "  report:",
  "    path: report.md",
  "    template: templates/report.md",
  "stages:",
  "  review:",
  "    loop: true",
  "",
].join("\n");

const OVERRIDE_GOAL = "---\nname: goal\nlabel: Goal\npermission: agent\nbudget: {maxTurns: 13, maxTokens: 9001}\nstages:\n  work:\n    loop: true\n---\nMy goal instructions.\n";
const INVALID_PLAN = "---\nname: plan\npermission: nope\n---\nUnusable override.\n";
const VERSIONED_AGENT = "version: 3\nid: agent\nlabel: Local Agent\nentry: work\nstages:\n  work:\n    permission: work\n    prompt: Not the shipped recipe.\n    output: reply\n    next: {onPass: finish, onUnmet: none, onInterrupt: pause}\n";

const rendererSource = String.raw`
import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { parseDocument } from "yaml";
import { initReactI18next } from "react-i18next";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";
import { IPC } from "@pi-desktop/shared";
import { ComposerModePicker } from "../../apps/desktop/src/features/chat/composer/ComposerModePicker";
import { ModeRunStatusBar } from "../../apps/desktop/src/features/modes/ModeRunStatusBar";
import { ModesSettingsPage } from "../../apps/desktop/src/features/modes/ModesSettingsPage";
import { startModesSync } from "../../apps/desktop/src/features/modes/modes-sync";
import { runPaletteCommand } from "../../apps/desktop/src/lib/commands";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";
import { ToastHost } from "../../apps/desktop/src/components/Toast";

await i18n.use(initReactI18next).init({
  lng: "en",
  keySeparator: false,
  resources: { en: { translation: flattenCatalog(catalogs.en) } },
  interpolation: { escapeValue: false },
});
const t = i18n.t.bind(i18n);
const now = "2026-11-07T00:00:00Z";
const provider = (vendorKey, name, protocol, ids) => ({
  id: "fixture-" + vendorKey, name, vendorKey, protocol, type: "native", enabled: true,
  authKind: "apikey", hasSecret: true, models: ids.map((id) => ({ id })), createdAt: now, updatedAt: now,
});
useAppStore.setState({ providers: [
  provider("anthropic", "Anthropic", "anthropic", ["claude-opus-4", "claude-sonnet-4"]),
  provider("openai", "OpenAI", "openai-responses", ["gpt-5", "gpt-5-mini"]),
] });
window.confirm = () => true;
const stopSync = startModesSync();
const picks = [];
let show;
function Harness() {
  const [view, setView] = React.useState("picker");
  const [open, setOpen] = React.useState(true);
  show = (next) => flushSync(() => setView(next));
  const content = view === "picker" ? React.createElement(ComposerModePicker, {
    t, mode: "agent", planningLive: false, open, setOpen, controlsBlocked: false,
    onCloseOtherMenus: () => {}, onSelect: (mode) => picks.push(mode),
  }) : view === "run" ? React.createElement(ModeRunStatusBar, { sessionId: "session-1" })
    : React.createElement(ModesSettingsPage);
  return React.createElement(React.Fragment, null, content, React.createElement(ToastHost));
}
const root = createRoot(document.getElementById("root"));
flushSync(() => root.render(React.createElement(Harness)));

const fixture = window.modeFixture.command;
// A hidden Electron window on Windows may never deliver animation frames.
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
async function waitFor(predicate, description) {
  const deadline = performance.now() + 4000;
  do {
    const value = await predicate();
    if (value) return value;
    await tick();
  } while (performance.now() < deadline);
  throw new Error(description + ": " + document.body.innerText.slice(-1500));
}
const query = (selector, scope = document) => scope.querySelector(selector);
const all = (selector, scope = document) => [...scope.querySelectorAll(selector)];
const button = (label, scope) => all("button", scope).find((node) =>
  (node.getAttribute("aria-label") ?? node.textContent.trim()) === label);
const field = (label) => query('textarea[aria-label="' + label + '"]');
const modeSource = () => field(t("modes.settings.modeMap"));
const diagnostics = () => query('[data-testid="modes-validation"]');
const legacySource = () => field(t("modes.settings.source"));
const prompt = () => field(t("modes.settings.promptTitle"));
const currentId = () => query('[data-testid="modes-tabs"]')?.dataset.modeId;
const modeRow = (id) => query('button[data-mode-id="' + id + '"]:not([aria-disabled="true"])');
const tabs = () => all('[data-testid="modes-tabs"] [role="tab"]');
const tabLabels = () => tabs().map((node) => node.textContent.trim());
const roleRow = (reference) => query('[data-role-reference="' + reference + '"]');
const checked = (node) => node?.getAttribute("aria-checked");
const skillSwitch = () => button(t("settings.enableCapability", { name: "Verify delivery" }));
const skillsDirectory = () => query('[data-testid="modes-skills-directory"]')?.textContent;
const save = () => button(t("modes.settings.save"));
const openFolder = () => button(t("modes.settings.openSkillsDirectory"));
const click = (node) => flushSync(() => node.click());
const discardDialog = () => query('[data-testid="mode-discard-dialog"]');
const showCatalog = () => {
  if (!query('[data-testid="modes-directory"]')) click(button(t("modes.settings.listTitle")));
  const dialog = discardDialog();
  if (dialog) click(button(t("modes.settings.discardChanges"), dialog));
};
const selectMode = async (id) => {
  showCatalog();
  click(await waitFor(() => modeRow(id), "Mode row missing: " + id));
  await waitFor(() => currentId() === id && tabs().every((node) => !node.disabled), "Mode did not open: " + id);
};
function selectTab(label) {
  const tab = tabs().find((node) => node.textContent.trim() === label);
  click(tab);
  const panel = document.getElementById(tab.getAttribute("aria-controls"));
  if (tab.getAttribute("aria-selected") !== "true" || !panel || panel.hidden || panel.getAttribute("aria-labelledby") !== tab.id) {
    throw new Error("Selected tab is not attached to its visible panel: " + label);
  }
}
const typeInto = (element, value) => {
  const proto = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  flushSync(() => {
    Object.getOwnPropertyDescriptor(proto, "value").set.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
function addPromptField(name, text) {
  typeInto(query('input[aria-label="' + t("modes.settings.promptFieldName") + '"]'), name);
  click(button(t("modes.settings.addPromptField")));
  typeInto(field(name), text);
}
async function enterId(action, id) {
  click(button(action));
  const form = await waitFor(() => query(".modes-settings-new"), "Mode id form did not open");
  typeInto(query("input", form), id);
  return query('button[type="submit"]', form);
}
async function choose(trigger, option) {
  click(trigger);
  click(await waitFor(() => all('[role="option"]').find((node) => node.textContent.trim() === option), "Missing option: " + option));
}
async function releaseReply() {
  await fixture("release");
  // Flush the delivered IPC reply and its React update before reading the DOM.
  await tick();
  await tick();
}
const sent = async (channel) => (await fixture("calls")).filter((call) => call.channel === channel).map((call) => call.input);

window.modeEditorProbe = async () => {
  show("settings");
  await waitFor(() => button(t("modes.settings.newMode")), "Settings unavailable");
  click(await enterId(t("modes.settings.newMode"), "probe-editor"));
  const source = await waitFor(modeSource, "YAML editor unavailable");
  const original = source.value;
  const simulate = () => button(t("modes.editor.simulate"));
  const dialog = () => query('[data-testid="mode-simulation-dialog"]');
  const key = (element, value) => flushSync(() => element.dispatchEvent(new KeyboardEvent("keydown", { key: value, bubbles: true, cancelable: true })));
  const token = () => query('.mode-yaml-mirror span[style*="color"]');
  const firstToken = await waitFor(token, "Shiki did not highlight the YAML");
  const firstColor = firstToken.style.color;
  const firstTheme = document.documentElement.dataset.theme;
  document.documentElement.dataset.theme = firstTheme === "light" ? "dark" : "light";
  await waitFor(() => token()?.style.color && token().style.color !== firstColor, "Theme switch did not update YAML tokens");
  if (source.value !== original) throw new Error("Theme change edited the draft");

  source.focus();
  typeInto(source, "version: 3\nstages:\n  inspect:\n    next:\n      on");
  const suggestions = () => query('[role="listbox"][aria-label="' + t("modes.editor.completions") + '"]');
  await waitFor(suggestions, "No suggestions for next keys");
  key(source, "ArrowDown");
  if (query('[aria-selected="true"]', suggestions())?.textContent !== "onUnmet") throw new Error("Completion highlight did not move");
  key(source, "Enter");
  if (!source.value.endsWith("onUnmet: ") || suggestions() || source.selectionStart !== source.value.length || document.activeElement !== source) {
    throw new Error("Completion did not replace the prefix and retain the caret");
  }
  flushSync(() => document.execCommand("undo"));
  if (!source.value.endsWith("      on") || suggestions()) throw new Error("Completion is not a single native undo step");
  typeInto(source, "version: 3\nstages:\n  inspect:\n    per");
  await waitFor(suggestions, "No stage permission suggestion");
  key(source, "Escape");
  if (suggestions() || !source.value.endsWith("per")) throw new Error("Escape modified the draft or left suggestions open");
  typeInto(source, "version: 3\nstages:\n  inspect:\n    gates: [{require: draft, id: verify}]\n    next:\n      onPass:\n        ver");
  await waitFor(() => suggestions()?.textContent === "verify", "No completion for the current stage's scoped gate");
  flushSync(() => source.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })));
  if (suggestions()) throw new Error("Starting IME composition left the completion active");
  flushSync(() => source.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })));

  const broken = parseDocument(original);
  for (const name of ["repeat", "context", "bad1", "bad2", "bad3", "bad4", "bad5"]) broken.setIn(["stages", "inspect", name], true);
  broken.setIn(["stages", "inspect", "gates"], [{ require: "draft", id: "verify" }, { require: "draft", id: "verify" }, { approved: "draft" }]);
  broken.setIn(["stages", "inspect", "next", "onPass"], { missing: "finish" });
  const toolbar = save().parentElement;
  if (save().previousElementSibling !== simulate() || all("button", toolbar).filter((node) => node.textContent.trim() === t("modes.editor.simulate")).length !== 1) {
    throw new Error("Simulate is not the single toolbar button next to Save");
  }
  await i18n.addResourceBundle("zh-CN", "translation", flattenCatalog(catalogs["zh-CN"])).changeLanguage("zh-CN");
  typeInto(source, broken.toString());
  click(simulate());
  await waitFor(() => diagnostics()?.querySelector('[role="alert"]')?.textContent.includes("工作流不再支持 repeat"), "Localized error missing");
  const errors = diagnostics().textContent;
  if (!errors.includes("批准门使用 approve") || !errors.includes("此阶段已使用门 ID verify") || !errors.includes("此阶段未声明门 ID missing")
    || !save().disabled || dialog() || getComputedStyle(diagnostics()).resize !== "vertical" || diagnostics().scrollHeight <= diagnostics().clientHeight) {
    throw new Error("Invalid draft did not show compact localized diagnostics and block simulation");
  }
  await i18n.changeLanguage("en");

  const edit = parseDocument(original);
  edit.setIn(["stages", "preview"], edit.getIn(["stages", "inspect"]));
  edit.deleteIn(["stages", "inspect"]);
  edit.set("entry", "preview");
  const currentDraft = edit.toString();
  typeInto(source, currentDraft);
  await fixture("hold", IPC.invoke.modesValidate, "probe-editor");
  click(simulate());
  await waitFor(() => fixture("held"), "Simulation validation did not start");
  typeInto(source, currentDraft + "\n# Updated draft\n");
  await releaseReply();
  if (dialog()) throw new Error("Stale simulation opened after a draft edit");
  simulate().focus();
  click(simulate());
  const preview = await waitFor(dialog, "Simulation dialog did not open");
  if (!preview.querySelector("code")?.textContent.includes("preview")) throw new Error("Simulation did not use the unsaved stage");
  click(button(t("modes.editor.action.submit"), preview));
  if (!preview.textContent.includes(t("modes.editor.phase.finished"))) throw new Error("Simulation did not finish after Submit");
  click(button(t("modes.editor.restart"), preview));
  if (!button(t("modes.editor.action.submit"), preview)) throw new Error("Restart did not reset the simulation");
  key(document.activeElement, "Escape");
  await waitFor(() => !dialog() && document.activeElement === simulate(), "Escape did not restore toolbar focus");
  if (source.value !== currentDraft + "\n# Updated draft\n" || (await sent(IPC.invoke.modesBundleWrite)).length) throw new Error("Simulation saved or changed the draft");
  return { checked: true };
};

window.modeSwitchProbe = async () => {
  await waitFor(() => modeRow("sisyphus"), "Initial picker missing");
  show("settings");
  const modeSwitch = (id) => query('[data-mode-id="' + id + '"]')?.closest('[role="listitem"]')?.querySelector('[role="switch"]');
  const toggle = async (id, value) => {
    click(await waitFor(() => modeSwitch(id), "Switch missing: " + id));
    await waitFor(() => checked(modeSwitch(id)) === String(value), "Switch did not persist: " + id);
  };
  const goal = await waitFor(() => modeSwitch("goal"), "Missing Goal switch");
  const warning = () => goal.closest('[role="listitem"]').textContent.includes(t("modes.errors.preferenceInvalid"));
  if (checked(goal) !== "false" || !warning()) throw new Error("Unreadable preference looks disabled");
  await toggle("goal", true);
  await waitFor(() => !warning(), "Repair did not clear preference warning");
  await toggle("plan", false);
  await toggle("sisyphus", false);
  let blockedCommand = false;
  try { await runPaletteCommand("builtin.mode.plan"); } catch (error) { blockedCommand = error.message === t("modes.picker.unavailable"); }
  show("picker");
  const filtered = await waitFor(() => all('[role="menuitemradio"]').length && all('[role="menuitemradio"]'), "Filtered picker missing");
  const afterDisable = filtered.map((item) => item.textContent.trim());
  show("settings");
  await toggle("plan", true);
  const independent = checked(modeSwitch("sisyphus"));

  const shipped = query('[data-mode-id="goal"]');
  if (query('[data-testid="mode-override-reminder"]') || query('[data-testid="mode-override-dialog"]')) throw new Error("No-override users received migration UI");
  if (shipped.closest("button")) throw new Error("Shipped Goal unexpectedly opens an editor");
  click(shipped);
  if (currentId() || (await sent(IPC.invoke.modesRead)).length) throw new Error("Shipped definition was editable");
  return { afterDisable, blockedCommand, independent };
};

window.modeOverrideProbe = async () => {
  const reminder = () => query('[data-testid="mode-override-reminder"]');
  const dialog = () => query('[data-testid="mode-override-dialog"]');
  const migration = (key, options) => t("modes.override." + key, options);
  const row = (id) => query('[data-mode-id="' + id + '"]');
  const compare = (label) => button(migration("compareMode", { name: label }));
  const act = (key, scope = dialog()) => {
    const action = scope && button(migration(key), scope);
    if (!action) throw new Error("Missing override action " + key + ": " + document.body.innerText.slice(-1500));
    click(action);
  };
  const selections = async () => (await fixture("calls")).filter(({ channel }) => channel === IPC.invoke.modesSelectBuiltin);
  show("settings");
  await waitFor(reminder, "Official legacy override did not prompt for a decision");
  if (dialog() || row("agent").closest("button") || all('[data-mode-id="agent"]').length !== 1) {
    throw new Error("The reminder must be nonblocking and the versioned Agent must not open or duplicate a row");
  }
  for (const id of ["plan", "goal"]) if (all('[data-mode-id="' + id + '"]').length !== 1) throw new Error("Duplicate builtin: " + id);
  await selectMode("goal");
  if (!legacySource()?.value.includes("My goal instructions.") || legacySource().disabled || (await selections()).length) {
    throw new Error("Valid legacy Goal was not editable by default");
  }
  showCatalog();
  click(button(migration("compareMode", { name: "Goal" }), reminder()));
  click(button(t("common.close"), await waitFor(dialog, "Reminder Compare did not open")));
  if (dialog() || !reminder() || (await selections()).length) throw new Error("Comparison changed the selected definition");
  act("later", reminder());
  if (reminder() || (await selections()).length) throw new Error("Later persisted a decision");
  show("picker"); show("settings");
  await waitFor(reminder, "The undecided reminder did not return on a new visit");
  act("keepLegacy", reminder());
  await waitFor(async () => (await selections()).length === 1 && !button(migration("keepLegacy"), reminder() ?? document), "Keep legacy did not acknowledge Goal");
  await selectMode("goal");
  const original = legacySource().value;
  if (!original.includes("My goal instructions.") || legacySource().disabled) throw new Error("Valid legacy Goal was not editable");
  const saved = original + "\nKeep this saved edit.\n";
  typeInto(legacySource(), saved);
  click(save());
  await waitFor(async () => (await sent(IPC.invoke.modesWrite)).length === 1 && save()?.disabled, "Legacy Goal was not saved");
  const unsaved = saved + "Never persist this draft.\n";
  typeInto(legacySource(), unsaved);
  const trigger = compare("Goal");
  trigger.focus();
  click(trigger);
  const details = await waitFor(dialog, "Comparison unavailable in the editor");
  for (const copy of ["13", "9,001", "20", "Unlimited", "evidence check", "Permissions", "Prompt source", "Legacy override", "Shipped builtin", "not copied or converted"]) {
    if (!details.textContent.includes(copy)) throw new Error("Missing comparison detail: " + copy);
  }
  act("useBuiltin");
  if (!details.textContent.includes(migration("discardDraft")) || (await selections()).length !== 1) {
    throw new Error("Switch skipped explicit confirmation or did not warn about the draft");
  }
  click(button(t("common.cancel"), dialog()));
  await waitFor(() => !dialog() && document.activeElement === trigger, "Cancel did not restore focus");
  if (legacySource().value !== unsaved) throw new Error("Cancel lost the draft");
  click(trigger);
  act("useBuiltin");
  act("confirmAction");
  await waitFor(() => !dialog() && row("goal") && !row("goal").closest("button"), "Shipped Goal was not selected read-only");
  click(await waitFor(() => compare("Goal"), "Permanent Goal comparison unavailable"));
  act("useLegacy");
  act("confirmAction");
  await waitFor(() => !dialog() && modeRow("goal"), "Switching back did not re-enable the legacy editor");
  await selectMode("goal");
  if (legacySource().value !== saved) throw new Error("Switching changed the legacy source");
  showCatalog();
  if (row("plan").closest("button")) throw new Error("Invalid Plan opened as editable");
  click(await waitFor(() => compare("Plan"), "Invalid Plan comparison unavailable"));
  if (!dialog().textContent.includes("permission") || !dialog().textContent.includes("Draft round limit: 5") || button(migration("useLegacy"), dialog())) {
    throw new Error("Invalid Plan did not show its diagnostic, omitted the shipped stage budget, or allowed activation");
  }
  act("useBuiltin");
  act("confirmAction");
  await waitFor(() => !dialog() && !reminder(), "Explicit selection of shipped Plan did not clear the reminder");
  if ((await sent(IPC.invoke.modesDelete)).length || (await sent(IPC.invoke.modesWrite)).length !== 1) throw new Error("Switch wrote or deleted a definition");
  return (await selections()).map(({ input: id, rest: [selection, fingerprint] }) => [id, selection, typeof fingerprint === "string" && Boolean(fingerprint)]);
};
window.modesProbe = async () => {
  try {
    const result = {};
    const items = await waitFor(() => {
      const found = all('[role="menuitemradio"]');
      return found.some((item) => item.dataset.modeId === "sisyphus") && found;
    }, "Picker never loaded user modes");
    result.pickerLabels = items.slice(0, 4).map((item) => item.textContent.trim());
    const broken = items.find((item) => item.dataset.modeId === "broken");
    result.unavailableReason = broken.title;
    result.unavailable = broken.getAttribute("aria-disabled");
    click(broken);
    click(items.find((item) => item.dataset.modeId === "sisyphus"));
    result.picks = [...picks];

    show("run");
    await waitFor(() => button("Approve"), "Waiting run not shown");
    result.waitingRun = query('[data-testid="mode-run-bar"]').innerText;
    click(button("Approve"));
    click(await waitFor(() => !button("Approve") && !button("Pause")?.disabled && button("Pause"), "Approve did not apply"));
    await waitFor(() => button("Resume") && !button("Resume").disabled, "Pause did not apply");
    await fixture("budget-exhausted");
    await waitFor(() => document.body.innerText.includes("Budget exhausted"), "Pushed budget was not shown");
    click(button("Edit"));
    const form = query('[data-testid="mode-run-edit"]');
    const [objective, turns, tokens] = all("textarea, input", form);
    typeInto(turns, "0");
    result.invalidBudgetBlocked = save().disabled;
    typeInto(objective, "Review the docs too");
    typeInto(turns, "40");
    typeInto(tokens, "200000");
    click(save());
    await waitFor(() => !query('[data-testid="mode-run-edit"]') && document.body.innerText.includes("Rounds 2/40"), "Run edit did not apply");
    await fixture("conflict");
    click(button("Resume"));
    await waitFor(() => document.body.innerText.includes("changed in the meantime") && !button("Remove").disabled, "Revision conflict not shown");
    const details = button("Objective");
    if (!details || button("Stop")) throw new Error("Legacy run did not receive the shared controls");
    click(details);
    await waitFor(() => query(".mode-run-details p")?.textContent === "Review the docs too", "Edited objective missing");
    click(details);
    await waitFor(() => !query(".mode-run-details"), "Objective did not collapse");
    await fixture("next-run");
    await waitFor(() => document.body.innerText.includes("Round") && !button("Resume"), "Previous run did not close");
    click(await waitFor(() => button("Remove"), "New run was not shown"));
    click(await waitFor(() => button("Remove run"), "Remove confirmation not shown"));
    await waitFor(() => !query('[data-testid="mode-run-bar"]'), "Removed run still visible");
    result.runResolve = await sent(IPC.invoke.modesRunResolve);
    result.runControl = await sent(IPC.invoke.modesRunControl);
    result.runUpdate = await sent(IPC.invoke.modesRunUpdate);

    await fixture("workflow-review", 1);
    await waitFor(() => query('.mode-artifact-content')?.textContent === "Immutable plan <v1>", "Revision 1 was not loaded inline");
    const feedback = await waitFor(() => query(".mode-artifact-review textarea"), "Rejection feedback field not shown");
    typeInto(feedback, "界".repeat(1366));
    result.oversizeRejectionBlocked = button("Reject").disabled && feedback.getAttribute("aria-invalid") === "true";
    typeInto(feedback, "Narrow scope and add verification.");
    click(button("Reject"));
    await waitFor(() => !button("Approve revision 1"), "Rejection did not apply");

    await fixture("hold", IPC.invoke.modesRunReviewArtifact);
    await fixture("workflow-review");
    const approveVersion = await waitFor(() => button("Approve revision 2"), "Composed review not shown");
    result.workflowApproveDisabled = approveVersion.disabled;
    await waitFor(() => fixture("held"), "Snapshot load not held");
    await fixture("release");
    result.workflowPreview = (await waitFor(() => query(".mode-artifact-content"), "Exact version not displayed")).textContent;
    click(await waitFor(() => !button("Approve revision 2")?.disabled && button("Approve revision 2"), "Reviewed version cannot be approved"));
    click(await waitFor(() => button("Adjust this run’s budget"), "Exhausted approved plan did not offer a budget adjustment"));
    const budgetForm = query('[data-testid="mode-run-edit"]');
    if (query("textarea", budgetForm) || button("Start work on revision 2")) throw new Error("Budget edit may not change scope or start work");
    if (!button("Abandon this run")) throw new Error("No way to abandon the exhausted run");
    typeInto(query("input", budgetForm), "4");
    click(button("Save", budgetForm));
    const start = await waitFor(() => button("Start work on revision 2"), "Saving budget did not return to the pending start");
    if ((await sent(IPC.invoke.modesRunResolve)).some((request) => request.action === "start")) throw new Error("Budget adjustment started work");
    result.workflowWaitingStart = query('[data-testid="mode-decision-card"]').innerText;
    click(start);
    await waitFor(() => !button("Start work on revision 2"), "Start did not apply");
    if (button("Run controls") || query('[data-testid="mode-decision-card"], [data-testid="mode-run-bar"]')) {
      throw new Error("Ordinary custom run kept decision or progress chrome after start");
    }
    result.workflowResolve = (await sent(IPC.invoke.modesRunResolve)).slice(1);
    result.workflowReview = await sent(IPC.invoke.modesRunReviewArtifact);
    await fixture("paired-runs");
    await waitFor(() => all('[data-testid="mode-run-bar"]').length === 2, "Goal and Plan progress must coexist");
    const goalPanel = all('[data-testid="mode-run-bar"]').find((panel) => button("Resume", panel));
    if (!goalPanel?.innerText.includes("7 / 12")) throw new Error("Goal budget replaced by Plan budget");
    if (!button("Abandon this run")) throw new Error("Exhausted Plan lost its decision");
    click(button("Abandon this run"));
    await waitFor(() => all('[data-testid="mode-run-bar"]').length === 1 && button("Resume"), "Abandon must leave the Goal alone");
    const abandoned = (await sent(IPC.invoke.modesRunControl)).at(-1);
    if (abandoned.action !== "stop" || abandoned.runId !== "paired-plan") throw new Error("Wrong run abandoned");

    show("settings");
    result.directory = (await waitFor(() => query('[data-testid="modes-directory"]'), "Settings list missing")).textContent;
    result.catalogPresentation = ["agent", "ptc", "plan", "goal", "sisyphus", "catalog-two", "catalog-simple", "catalog-empty"].map((id) => {
      const row = query('[data-mode-id="' + id + '"]');
      if (!row) throw new Error("Catalog row missing: " + id);
      const toggle = query('[role="switch"]', row.closest('[role="listitem"]'));
      if (!toggle) throw new Error("Catalog switch missing: " + id);
      return {
        id,
        stagedLabel: row.innerText.includes(t("modes.settings.staged")),
        toggleAfterRow: Boolean(row.compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING),
      };
    });
    const toggle = query('[role="switch"]', modeRow("catalog-two").closest('[role="listitem"]'));
    click(toggle);
    await waitFor(() => checked(toggle) === "false" && !toggle.disabled, "Catalog switch did not disable the custom mode");
    result.switchKeptCatalogOpen = !!modeRow("catalog-two") && !modeSource();
    click(toggle);
    await waitFor(() => checked(toggle) === "true" && !toggle.disabled, "Catalog switch did not re-enable the custom mode");
    await selectMode("sisyphus");
    result.tabs = tabLabels();
    result.detailReplacesCatalog = !modeRow("sisyphus") && !query('[data-testid="modes-directory"]');
    result.modeOnly = !prompt();
    result.source = modeSource().value;
    const compatibility = () => query('[data-testid="modes-legacy-compatibility"]');
    result.yamlCompatibility = (await waitFor(() => compatibility()?.innerText.includes("stages.review.loop") && compatibility(), "YAML compatibility missing")).innerText;
    typeInto(modeSource(), "version: 1\n" + result.source);
    result.inPlaceFormatChangeBlocked = save().disabled;
    typeInto(modeSource(), result.source);
    selectTab(t("modes.settings.promptTitle"));
    result.prompt = prompt().value;
    result.promptOnly = !modeSource();
    selectTab("Mode");
    result.globalDefault = checked(button(t("modes.settings.includeGlobalSubagents")));
    click(button(t("modes.settings.includeGlobalSubagents")));
    click(save());
    await waitFor(() => save()?.disabled, "Include global subagents did not save");
    await selectMode("legacy-review");
    result.legacyTabs = tabLabels();
    result.legacySource = legacySource().value;
    result.mdCompatibility = (await waitFor(() => compatibility()?.innerText.includes("stages.assess.loop") && compatibility(), "Markdown compatibility missing")).innerText;

    click(await enterId("Duplicate", "legacy-copy"));
    await waitFor(() => currentId() === "legacy-copy" && legacySource(), "Legacy duplicate did not open");
    const legacyCopy = legacySource().value;
    typeInto(legacySource(), legacyCopy.replace("permission: agent", "permission: invalid"));
    let focusOut = 0;
    legacySource().addEventListener("focusout", () => { focusOut++; }, { once: true });
    flushSync(() => { legacySource().focus(); legacySource().blur(); });
    if (!focusOut) throw new Error("Fixture did not deliver native focusout; document focus=" + document.hasFocus());
    await waitFor(() => query('[data-testid="modes-validation"]').innerText.includes("Errors"), "Legacy validation errors not shown");
    result.legacyErrorsBlockSave = save().disabled;
    typeInto(legacySource(), legacyCopy);
    click(save());
    await waitFor(() => save()?.disabled, "Legacy duplicate did not save");
    showCatalog();
    const create = await enterId("New mode", "my-mode");
    click(button("Plan", query('[aria-label="Workflow template"]')));
    click(create);
    await waitFor(() => currentId() === "my-mode", "New mode not opened");
    result.newTabs = tabLabels();
    selectTab(t("modes.settings.promptTitle"));
    result.newHasPrompt = field("plan-1").value.length > 0;
    result.newCanSave = !save().disabled;
    result.newDuplicateDisabled = button("Duplicate").disabled;
    result.hasAddStagePicker = Boolean(button(t("modes.run.stage")));
    typeInto(field("plan-2"), "Implement and verify the approved plan.");
    addPromptField("handoff", "List pending plan decisions.");
    addPromptField("temporary", "Remove this unused declaration.");
    click(button(t("modes.run.remove") + " temporary"));
    click(save());
    await waitFor(() => save()?.disabled, "New bundle was not created");
    showCatalog();
    const newRow = await waitFor(() => modeRow("my-mode"), "Created mode missing from list");
    result.newIconMatchesPlan = Boolean(newRow.querySelector("svg.lucide-clipboard-paste"));
    await selectMode("my-mode");
    selectTab(t("modes.settings.promptTitle"));
    result.customFields = [field("plan-2").value, field("handoff").value, Boolean(field("plan-1"))];

    selectTab("Mode");
    const original = modeSource().value;
    result.afterPromptDeclaration = original;
    const missingBranch = parseDocument(original);
    missingBranch.setIn(["stages", "implement", "next", "onUnmet"], "wait");
    const branchError = "stages.implement.next.onUnmet: requires a gate";
    const branchWritesBefore = (await sent(IPC.invoke.modesBundleWrite)).length;
    typeInto(modeSource(), missingBranch.toString());
    flushSync(() => { modeSource().focus(); modeSource().blur(); });
    const branchAlert = () => diagnostics()?.querySelector('[role="alert"]');
    await waitFor(() => branchAlert()?.textContent.includes(branchError) && save().disabled, "Blur did not block saving an incomplete v3 transition");
    typeInto(modeSource(), missingBranch.toString() + "\n# Check Save without blur\n");
    click(save());
    await waitFor(() => branchAlert()?.textContent.includes(branchError) && save().disabled, "Save did not diagnose an incomplete v3 transition");
    result.incompleteTransitionWrites = (await sent(IPC.invoke.modesBundleWrite)).length - branchWritesBefore;
    const revised = "# Author note\n---\n" + original.replace(/prompt: \[\s*plan-1(?:,\s*handoff)?\s*\]/, "prompt: [plan-1, extraCheck]\n    guidance: [budgetInPrompt, followUp]");
    if (!revised.includes("[plan-1, extraCheck]")) throw new Error("Fixture stage prompt not found");
    typeInto(modeSource(), revised);
    selectTab(t("modes.settings.promptTitle"));
    result.typedFieldStartsEmpty = field("extraCheck")?.value === "" && field("followUp")?.value === "";
    selectTab("Mode");
    const writesBefore = (await sent(IPC.invoke.modesBundleWrite)).length;
    flushSync(() => { modeSource().focus(); modeSource().blur(); });
    const error = await waitFor(branchAlert, "YAML validation error not shown under the source");
    await waitFor(() => all('.toast.error').some(node => node.textContent.includes('extraCheck')), "Blur did not show a field-specific popup");
    if (!save().disabled) throw new Error("Known invalid draft remains writable");
    result.invalidYaml = {
      message: error.textContent,
      linked: modeSource().getAttribute("aria-invalid") === "true"
        && modeSource().getAttribute("aria-describedby") === diagnostics().id,
      writes: (await sent(IPC.invoke.modesBundleWrite)).length - writesBefore,
    };
    await fixture("hold", IPC.invoke.modesValidate, "my-mode");
    typeInto(modeSource(), revised + "\n# Different unsaved revision\n");
    flushSync(() => { modeSource().focus(); modeSource().blur(); });
    await waitFor(() => fixture("held"), "Blur validation was not held");
    const staleToasts = all('.toast.error').length;
    await selectMode("sisyphus");
    await releaseReply();
    result.staleInvalidYamlHidden = !branchAlert();
    if (all('.toast.error').length > staleToasts) throw new Error("Discarded draft produced a late toast");
    result.staleSaveDidNotWrite = (await sent(IPC.invoke.modesBundleWrite)).length === writesBefore;

    await selectMode("my-mode");
    typeInto(modeSource(), revised);
    selectTab(t("modes.settings.promptTitle"));
    typeInto(field("extraCheck"), "Check edge cases.\nRecord the result.");
    typeInto(field("followUp"), "Tie follow-up to the findings.");
    await fixture("hold", IPC.invoke.modesValidate, "my-mode");
    click(save());
    await waitFor(() => fixture("held"), "Valid save validation was not held");
    await selectMode("sisyphus");
    await releaseReply();
    result.staleValidSaveDidNotWrite = (await sent(IPC.invoke.modesBundleWrite)).length === writesBefore;
    await selectMode("my-mode");
    typeInto(modeSource(), revised);
    selectTab(t("modes.settings.promptTitle"));
    typeInto(field("extraCheck"), "Check edge cases.\nRecord the result.");
    typeInto(field("followUp"), "Tie follow-up to the findings.");
    click(save());
    await waitFor(() => save()?.disabled, "Typed prompt did not save");
    await selectMode("my-mode");
    selectTab(t("modes.settings.promptTitle"));
    result.typedFieldReopened = field("extraCheck").value;
    selectTab("Mode");
    result.newReopened = modeSource().value;
    result.typedPromptReferenceReopened = result.newReopened.includes("[plan-1, extraCheck]");

    await selectMode("sisyphus");
    click(await enterId("Duplicate", "sisyphus-copy"));
    await waitFor(() => currentId() === "sisyphus-copy" && save()?.disabled, "Host copy did not open");
    result.copyMap = modeSource().value;
    result.copyGlobal = checked(button(t("modes.settings.includeGlobalSubagents")));
    selectTab(t("modes.settings.promptTitle"));
    result.copyPrompt = prompt().value;
    selectTab("Skills");
    result.copiedSkillEnabled = checked(await waitFor(() => skillSwitch(), "Copy did not discover its own skill"));
    selectTab("Subagents");
    result.copyRoles = all("[data-role-reference]").map((node) => node.dataset.roleReference);
    result.copyCalls = await sent(IPC.invoke.modesCopy);
    result.copyWasNotWritten = !(await sent(IPC.invoke.modesBundleWrite)).some(({ id }) => id === "sisyphus-copy")
      && !(await sent(IPC.invoke.modesWrite)).some(({ id }) => id === "sisyphus-copy");
    result.copyTakenDisabled = (await enterId("Duplicate", "sisyphus")).disabled;
    click(button("Cancel"));

    click(roleRow("agents/oracle.agent.md"));
    result.roleReplacesList = !roleRow("agents/oracle.agent.md") && !!query('[data-testid="mode-role-detail"]');
    const roleDetail = () => query('[data-testid="mode-role-detail"]');
    const showRoleModel = () => click(all('[role="tab"]', roleDetail()).find((tab) => tab.textContent.trim() === t("extensions.subagents.model")));
    showRoleModel();
    const model = () => button(t("extensions.subagents.model"), query('[role="tabpanel"]', roleDetail()));
    result.roleInitialModel = model().textContent.trim();
    await choose(model(), "gpt-5");
    const reasoning = () => button(t("extensions.subagents.thinking"), query(".modes-settings-fallback"));
    await choose(reasoning(), "medium");
    click(save());
    click(button(t("modes.settings.rolesTitle"), roleDetail()));
    if (!roleRow("agents/oracle.agent.md") || roleDetail()) throw new Error("Returning from a role did not restore its list");
    await waitFor(() => save()?.disabled, "Role change did not save");
    await selectMode("sisyphus");
    await selectMode("sisyphus-copy");
    selectTab("Subagents");
    result.roleSelectionCleared = !query('[data-role-reference][aria-current="true"]');
    click(roleRow("agents/oracle.agent.md"));
    showRoleModel();
    result.roleModelReopened = model().textContent.trim();
    result.fallbackThinkingReopened = reasoning().textContent.trim();

    // Unlike an occupied mode id, an unmanaged directory is not in the list.
    click(await enterId("Duplicate", "occupied"));
    await waitFor(() => document.body.innerText.includes('the destination "occupied" already exists'), "Host copy conflict was not shown");
    await waitFor(() => !button("Cancel").disabled, "Conflict did not re-enable form");
    click(button("Cancel"));
    result.copyConflict = currentId();

    await fixture("hold", IPC.invoke.modesCopy, "late-copy");
    click(await enterId("Duplicate", "late-copy"));
    await waitFor(() => fixture("held"), "Duplicate reply not held");
    await selectMode("my-mode");
    await releaseReply();
    await waitFor(() => save()?.disabled, "Late copy did not settle");
    result.modeAfterStaleCopy = [currentId(), modeSource().value];

    // Refuse writing over an unmanaged path from a saved mode.
    await selectMode("sisyphus");
    typeInto(modeSource(), modeSource().value.replace("prompts/orchestrator.md", "notes.md"));
    const writes = (await sent(IPC.invoke.modesBundleWrite)).length;
    click(save());
    await waitFor(() => branchAlert()?.textContent.includes("promptFile: " + t("modes.settings.referencesFixed")), "Reference error not below YAML");
    result.noUnmanagedWrite = (await sent(IPC.invoke.modesBundleWrite)).length === writes;
    await selectMode("legacy-review");
    await selectMode("sisyphus");

    selectTab("Skills");
    await waitFor(() => skillSwitch(), "Private skill not listed");
    result.skillsDirectory = skillsDirectory();
    result.skillLabel = !!skillSwitch();
    result.skillInitiallyOn = checked(skillSwitch());
    click(openFolder());
    await waitFor(async () => (await fixture("opened")).length && !openFolder()?.disabled, "Open folder not handed to shell");
    result.skillsOpened = await fixture("opened");

    // A mode-local switch must not discard an unrelated prompt draft.
    selectTab(t("modes.settings.promptTitle"));
    const originalPrompt = prompt().value;
    typeInto(prompt(), "Unsaved prompt edit");
    selectTab("Skills");
    click(skillSwitch());
    await waitFor(() => checked(skillSwitch()) === "false" && !skillSwitch().disabled, "Skill did not turn off");
    selectTab(t("modes.settings.promptTitle"));
    result.promptAfterToggle = prompt().value;
    typeInto(prompt(), originalPrompt);

    // Complete a settings write after the user opened a different mode.
    selectTab("Skills");
    await fixture("hold", IPC.invoke.modesBundleSettings, "sisyphus");
    click(skillSwitch());
    await waitFor(() => fixture("held"), "Skill settings reply not held");
    await selectMode("my-mode");
    await releaseReply();
    await waitFor(() => save()?.disabled, "Settings write did not settle");
    result.modeAfterStaleWrite = [currentId(), modeSource().value];
    result.skillPatches = await sent(IPC.invoke.modesBundleSettings);

    // Complete a bundle read and a skills read out of order.
    showCatalog();
    await fixture("hold", IPC.invoke.modesBundleRead, "sisyphus");
    click(modeRow("sisyphus"));
    await waitFor(() => fixture("held"), "Bundle reply not held");
    await selectMode("sisyphus-copy");
    await releaseReply();
    result.modeAfterStaleRead = [currentId(), modeSource().value];

    await fixture("hold", IPC.invoke.modesSkills, "sisyphus");
    await selectMode("sisyphus");
    selectTab("Skills");
    await waitFor(() => fixture("held"), "Skills reply not held");
    await selectMode("my-mode");
    selectTab("Skills");
    await waitFor(() => skillsDirectory(), "Current mode's skills directory not shown");
    await releaseReply();
    result.afterStaleSkills = [currentId(), skillsDirectory(), Boolean(skillSwitch())];
    await selectMode("sisyphus");
    selectTab("Skills");
    await waitFor(() => skillSwitch(), "Original skill did not reload");
    result.skillReenabled = checked(skillSwitch());

    showCatalog();
    const beforeBuiltinReads = (await sent(IPC.invoke.modesRead)).length;
    for (const id of ["agent", "ptc", "plan", "goal"]) {
      const row = await waitFor(() => query('[data-mode-id="' + id + '"]'), "Missing builtin " + id);
      if (row.closest('button') || !row.closest('[role="listitem"]').querySelector('[role="switch"]')) throw new Error("Builtin must have only a switch: " + id);
      click(row);
    }
    if (currentId() || (await sent(IPC.invoke.modesRead)).length !== beforeBuiltinReads) throw new Error("Builtin opened an editor");
    result.builtinsSwitchOnly = true;
    async function createFromStarter(id, starter) {
      showCatalog();
      const create = await enterId("New mode", id);
      click(button(starter, query('[aria-label="Workflow template"]')));
      click(create);
      await waitFor(() => currentId() === id, "Starter draft not opened: " + id);
    }
    await createFromStarter("review-goal", "Goal");
    const writesBeforeBuiltin = (await sent(IPC.invoke.modesBundleWrite)).length;
    const builtinEdit = parseDocument(modeSource().value);
    builtinEdit.addIn(["stages", "work", "prompt"], "handoff");
    builtinEdit.setIn(["stages", "work", "guidance", "hasHistory"], "goalChecklist");
    builtinEdit.setIn(["prompts", "备用文本"], "尚未引用也保留");
    typeInto(modeSource(), builtinEdit.toString());
    selectTab(t("modes.settings.promptTitle"));
    result.builtinEmptyFields = field("handoff")?.value === "" && field("goalChecklist")?.value === "";
    result.builtinConditionNotAField = !field("hasHistory");
    result.unusedLocalPrompt = field("备用文本")?.value;
    result.modeScopeShown = document.body.innerText.includes(t("modes.settings.modePromptsScope"));
    typeInto(field("handoff"), "Record remaining goal criteria.");
    typeInto(field("goalChecklist"), "Check the known evidence.");
    const renameField = query('input[aria-label="' + t("modes.settings.renamePromptField", { name: "goalChecklist" }) + '"]');
    renameField.focus(); typeInto(renameField, "历史复核"); flushSync(() => renameField.blur());
    await waitFor(() => field("历史复核")?.value === "Check the known evidence." && !field("goalChecklist"), "Chinese rename did not synchronize");
    selectTab("Mode");
    const renamedDraft = parseDocument(modeSource().value);
    if (renamedDraft.getIn(["stages", "work", "guidance", "hasHistory"]) !== "历史复核") throw new Error("Renaming left a dangling guidance reference");
    if ((await sent(IPC.invoke.modesBundleWrite)).length !== writesBeforeBuiltin) throw new Error("Tab changes wrote an unsaved draft");
    click(save());
    await waitFor(() => save()?.disabled, "Custom named field was not saved");
    await selectMode("my-mode");
    selectTab(t("modes.settings.promptTitle"));
    result.customAfterBuiltin = field("handoff").value;
    await selectMode("review-goal");
    selectTab(t("modes.settings.promptTitle"));
    result.builtinReopened = field("handoff").value;
    result.builtinGuidanceReopened = field("历史复核").value;
    selectTab("Mode");
    result.builtinSavedSource = modeSource().value;
    await createFromStarter("advice-agent", "Agent");
    const adviceDraft = parseDocument(modeSource().value);
    adviceDraft.setIn(["stages", "work", "guidance"], { hasHistory: "agent-1" });
    const checksBefore = (await sent(IPC.invoke.modesValidate)).length;
    const savesBefore = (await sent(IPC.invoke.modesBundleWrite)).length;
    typeInto(modeSource(), adviceDraft.toString());
    flushSync(() => { modeSource().focus(); modeSource().blur(); });
    const adviceText = t("modes.settings.historyInputMissing");
    await waitFor(() => all('.toast.warning').some(node => node.textContent.includes(adviceText)), "Missing localized advisory popup");
    if (save().disabled || !diagnostics()?.textContent.includes(adviceText)) throw new Error("Advisory blocked Save or was not visible inline");
    if ((await sent(IPC.invoke.modesBundleWrite)).length !== savesBefore) throw new Error("Advisory wrote to disk");
    click(save());
    await waitFor(async () => (await sent(IPC.invoke.modesBundleWrite)).length === savesBefore + 1 && save()?.disabled === true, "Advisory prevented saving");
    result.blurAndSaveChecks = (await sent(IPC.invoke.modesValidate)).length - checksBefore;
    result.globalInstructionWrites = (await sent(IPC.invoke.agentInstructionsSave)).length;

    // The real Settings editor must not enter Electron's native modal loop.
    let nativeConfirms = 0;
    window.confirm = () => { nativeConfirms++; return false; };
    const savedDraft = modeSource().value;
    const pendingDraft = savedDraft + "\n# Unsaved confirmation probe\n";
    const writeCount = (await sent(IPC.invoke.modesBundleWrite)).length;
    typeInto(modeSource(), pendingDraft);
    const back = button(t("modes.settings.listTitle"));
    back.focus();
    click(back);
    if (nativeConfirms) throw new Error("Dirty navigation used a blocking native confirmation");
    const dialog = await waitFor(discardDialog, "Application discard confirmation not shown");
    if (dialog.getAttribute("role") !== "alertdialog") throw new Error("Discard confirmation is not a modal alert");
    const cancel = button(t("common.cancel"), dialog);
    await waitFor(() => document.activeElement === cancel, "Discard confirmation did not focus Cancel");
    click(cancel);
    await waitFor(() => !discardDialog() && document.activeElement === back, "Cancel did not restore focus");
    if (modeSource()?.value !== pendingDraft) throw new Error("Cancel lost the draft");
    typeInto(modeSource(), pendingDraft + "# Still editable\n");
    if (!modeSource().value.includes("# Still editable")) throw new Error("Editing did not resume");
    click(back);
    click(button(t("modes.settings.discardChanges"), await waitFor(discardDialog, "Second discard confirmation not shown")));
    await waitFor(() => !discardDialog() && query('[data-testid="modes-directory"]'), "Discard did not return to the catalog");
    await selectMode("advice-agent");
    if (modeSource().value !== savedDraft || (await sent(IPC.invoke.modesBundleWrite)).length !== writeCount) {
      throw new Error("Discard changed the saved mode");
    }

    typeInto(modeSource(), pendingDraft);
    const copyCount = (await sent(IPC.invoke.modesCopy)).length;
    const submitCopy = await enterId("Duplicate", "copy-after-discard");
    click(submitCopy);
    const copyDialog = await waitFor(discardDialog, "Dirty copy did not ask for confirmation");
    click(button(t("common.cancel"), copyDialog));
    await waitFor(() => !discardDialog() && submitCopy.isConnected && !submitCopy.disabled, "Cancel left the copy form blocked");
    if ((await sent(IPC.invoke.modesCopy)).length !== copyCount) throw new Error("Cancelled copy reached the host");
    click(submitCopy);
    click(button(t("modes.settings.discardChanges"), await waitFor(discardDialog, "Copy confirmation was not reopened")));
    await waitFor(() => currentId() === "copy-after-discard" && modeSource(), "Confirmed copy did not open");
    if (modeSource().value.includes("Unsaved confirmation probe") || (await sent(IPC.invoke.modesCopy)).length !== copyCount + 1) {
      throw new Error("Confirmed copy did not use only the saved bundle");
    }
    await createFromStarter("late-created", t("modes.settings.starterBlank"));
    const lateDraft = modeSource().value;
    const otherSource = lateDraft + "\n# Saved by another editor\n";
    await fixture("external-mode-create", otherSource);
    click(save());
    const exists = t("modes.settings.modeAlreadyExists", { id: "late-created" });
    await waitFor(() => all(".toast.error").some((node) => node.textContent.includes(exists)) && save()?.disabled === false,
      "First save did not report the late mode conflict");
    if (modeSource().value !== lateDraft) throw new Error("A conflict discarded the new draft");
    result.lateMode = otherSource;

    const reference = "prompts/orchestrator.md";
    const readError = t("modes.settings.fileReadFailed", { reference });
    showCatalog();
    await fixture("external-prompt", "x".repeat(32_769));
    click(modeRow("sisyphus"));
    await waitFor(() => all(".toast.error").some((node) => node.textContent.includes(readError)), "Oversized prompt opened as an empty draft");
    if (currentId()) throw new Error("Editor opened before the managed prompt was readable");
    await fixture("external-prompt", "Coordinate the review.\n");
    await selectMode("sisyphus");
    const revisedLabel = modeSource().value.replace("label: Sisyphus", "label: Safe revision");
    typeInto(modeSource(), revisedLabel);
    await fixture("external-prompt", "x".repeat(32_769));
    const writesBeforeReadFailure = (await sent(IPC.invoke.modesBundleWrite)).length;
    click(save());
    await waitFor(async () => (await sent(IPC.invoke.modesBundleWrite)).length === writesBeforeReadFailure + 1
      && save()?.disabled === false && all(".toast.error").some((node) => node.textContent.includes(readError)),
      "Save did not report the externally broken prompt");
    if (modeSource().value !== revisedLabel || (await fixture("external-prompt-size")) !== 32_769) {
      throw new Error("A failed read changed the draft or its external prompt");
    }
    await fixture("external-prompt", "Coordinate the review.\n");
    click(save());
    await waitFor(() => save()?.disabled && !button(t("modes.settings.saving")), "The repaired file could not be saved");
    result.modeWithRepairedFile = revisedLabel;
    return result;
  } finally {
    stopSync();
    root.unmount();
  }
};
`;

// The real preload and mode handlers run in Electron. Run state and the OS
// file manager are the only simulated service edges; bundle operations hit disk.
const mainSource = `
import { app, BrowserWindow, ipcMain } from "electron";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const root = ${JSON.stringify(root)};
const dir = import.meta.dirname;
app.setPath("userData", join(dir, "profile"));
app.commandLine.appendSwitch("disable-background-networking");

async function main() {
  register(pathToFileURL(join(root, "apps/desktop/test/helpers/ts-import-hooks.mjs")));
  const { registerModesIpc } = await import(pathToFileURL(join(root, "apps/desktop/electron/main/ipc/modes-ipc.ts")));
  const { createModeCatalogService } = await import(pathToFileURL(join(root, "apps/desktop/electron/main/runtime/mode-catalog.ts")));
  const win = new BrowserWindow({ show: false, width: 1200, height: 900,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false,
      preload: join(dir, "preload.cjs"), backgroundThrottling: false } });
  win.webContents.session.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*"] }, (_details, reply) => reply({ cancel: true }));
  const calls = [];
  const opened = [];
  const catalog = createModeCatalogService({ dir: join(dir, "modes"), composedBuiltins: true });
  let hold;
  let rejectNextControl = false;
  let parkedGoal;
  const { IPC } = await import(pathToFileURL(join(root, "packages/shared/src/protocol.ts")));
  ipcMain.handle("modes-ui:fixture", async (_event, command, ...args) => {
    if (command === "calls") return calls;
    if (command === "opened") return opened;
    if (command === "external-mode-create") {
      const modeDir = join(dir, "modes", "late-created");
      mkdirSync(modeDir);
      writeFileSync(join(modeDir, "mode.yaml"), args[0], { flag: "wx" });
      return;
    }
    if (command === "external-prompt" || command === "external-prompt-size") {
      const promptPath = join(dir, "modes/sisyphus/prompts/orchestrator.md");
      if (command === "external-prompt-size") return readFileSync(promptPath).length;
      writeFileSync(promptPath, args[0]);
      return;
    }
    if (command === "paired-runs") {
      const composition = { entry: "work", ui: { icon: "target", overlays: ["goal"] } };
      const goal = { ...run, modeId: "goal", id: "parked-goal", state: "paused", revision: 2, roundsCompleted: 7, maxTurns: 12, composition };
      run = { ...run, id: "paired-plan", modeId: "plan", composition, state: "waiting", waitReason: "approval", roundsCompleted: 1, maxTurns: 1,
        workflowDecision: { kind: "start", artifactId: "plan", artifactRevision: 1 } };
      parkedGoal = goal;
      for (const row of [goal, run]) win.webContents.send(IPC.event.modesChanged, { sessionId: row.sessionId, run: row });
      return;
    }
    if (command === "workflow-review") {
      const artifactRevision = args[0] ?? 2;
      run = { ...run, id: "workflow-run", input: "Original planning request", state: "waiting", activeTurnId: undefined, waitReason: "approval", revision: 28 + artifactRevision,
        composition: { entry: "design", objective: false, ui: { icon: "clipboard", overlays: [] } },
        workflowDecision: { kind: "approval", artifactId: "plan", artifactRevision, expiresAtMs: Date.now() + 60000 } };
      win.webContents.send(IPC.event.modesChanged, { sessionId: run.sessionId, run });
      return;
    }
    if (command === "budget-exhausted" || command === "next-run") {
      if (command === "next-run") win.webContents.send(IPC.event.modesChanged, { sessionId: run.sessionId, run: { ...run, revision: run.revision + 1, state: "stopped" } });
      run = command === "budget-exhausted" ? { ...run, state: "budget_exhausted", revision: 9 }
        : { ...run, id: "run-2", state: "running", revision: 20 };
      win.webContents.send(IPC.event.modesChanged, { sessionId: run.sessionId, run });
      return;
    }
    if (command === "conflict") { rejectNextControl = true; return; }
    if (command === "held") return Boolean(hold?.release);
    if (command === "hold") {
      if (hold) throw new Error("Fixture reply is already held");
      hold = { channel: args[0], id: args[1] };
      return;
    }
    if (command === "release") {
      if (!hold?.release) throw new Error("No fixture reply to release");
      hold.release();
      hold = undefined;
      // Allow the held handler to reply before the fixture acknowledges release.
      await new Promise(setImmediate);
      return;
    }
    throw new Error("Unexpected fixture command: " + command);
  });
  let run = {
    id: "run-1", sessionId: "session-1", modeId: "sisyphus", snapshotHash: "h", input: "go",
    stageId: "design", state: "waiting", waitReason: "approval", revision: 3,
    roundsCompleted: 2, tokensUsed: 0, maxTurns: null, maxTokens: null, artifactPaths: {},
    createdAt: "2026-11-07T00:00:00Z", updatedAt: "2026-11-07T00:00:00Z",
  };
  function moveRun(state) {
    run = { ...run, state, waitReason: undefined, revision: run.revision + 1 };
    return { run, continue: state === "running" };
  }
  registerModesIpc({
    catalog,
    registrar: { handle(channel, handler) {
      ipcMain.handle(channel, async (_event, input, ...rest) => {
        calls.push({ channel, input, rest });
        try {
          const data = await handler(input, ...rest);
          const id = typeof input === "string" ? input : input?.id ?? input?.toId;
          if (hold?.channel === channel && hold.id === id && !hold.release) {
            await new Promise((release) => { hold.release = release; });
          }
          return { ok: true, data };
        } catch (error) {
          return { ok: false, error: { message: error.message, code: error.errorCode, details: error.data } };
        }
      });
    } },
    runs: {
      get: async () => ({ run }),
      listOpen: async () => ({ runs: [run, parkedGoal].filter((row) => row && !["finished", "stopped"].includes(row.state)) }),
      control: async ({ action }) => {
        if (rejectNextControl) {
          rejectNextControl = false;
          throw Object.assign(new Error("revision conflict"), { errorCode: "MODE_REVISION_CONFLICT" });
        }
        return moveRun({ pause: "paused", resume: "running", stop: "stopped", remove: "stopped" }[action]);
      },
      reviewArtifact: async ({ artifactRevision }) => ({ artifact: { artifactId: "plan", revision: artifactRevision, content: "Immutable plan <v" + artifactRevision + ">" } }),
      resolve: async ({ action }) => {
        if (run.id !== "workflow-run") return moveRun("running");
        if (action === "approve") {
          run = { ...run, revision: 31, maxTurns: run.roundsCompleted, workflowDecision: { kind: "start", artifactId: "plan", artifactRevision: 2 } };
          return { run, continue: false };
        }
        run = { ...run, workflowDecision: undefined };
        return moveRun("running");
      },
      update: async ({ input, budget }) => {
        run = { ...run, ...(input === undefined ? {} : { input }), ...budget, revision: run.revision + 1 };
        return { run, continue: false };
      },
    },
    openPath: async (folder) => { opened.push(folder); return ""; },
  });
  const consoleMessages = [];
  win.webContents.on("console-message", (event) => consoleMessages.push(event.message));
  try {
    await win.loadFile(join(dir, "index.html"));
    // A hidden window does not normally dispatch focusout. Let Chromium drive
    // genuine focus transitions without activating a window on the user's desktop.
    win.webContents.debugger.attach("1.3");
    await win.webContents.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
    return await win.webContents.executeJavaScript(process.argv.includes("--editor-probe") ? "window.modeEditorProbe()"
      : process.argv.includes("--switch-probe") ? "window.modeSwitchProbe()"
      : process.argv.includes("--override-probe") ? "window.modeOverrideProbe()" : "window.modesProbe()");
  } catch (err) {
    throw new Error(err.stack + "\\n" + consoleMessages.join("\\n"));
  } finally {
    if (win.webContents.debugger.isAttached()) win.webContents.debugger.detach();
  }
}
function finish(report) {
  writeFileSync(join(dir, "result.json"), JSON.stringify(report));
  app.exit(report.error ? 1 : 0);
}
app.whenReady().then(main).then(
  (result) => finish({ result }),
  (error) => finish({ error: String(error.stack ?? error) }),
);
`;

async function writeFixture(files, directory) {
  for (const [relativePath, contents] of Object.entries(files)) {
    const path = join(directory, relativePath);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, contents);
  }
}

async function runElectron(temp, probe) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(process.env.PI_DESKTOP_ELECTRON_BIN ?? resolveElectronBinary(root).electronBinary, [join(temp, "main.mjs"), "--" + probe + "-probe"], {
    env, cwd: root, stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => { output += chunk; });
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill();
  }, 90_000);
  try {
    const code = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    const report = JSON.parse(await readFile(join(temp, "result.json"), "utf8").catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return "null";
    }));
    assert.equal(code, 0, report?.error ?? `${timedOut ? "Electron probe timed out" : "No Electron probe report"}\n${output}`);
    assert.ok(report?.result, "Missing Electron probe result");
    return report.result;
  } finally {
    clearTimeout(timer);
  }
}

for (const [probe, title] of [
  ["switch", "modes: independent builtin and custom chat switches"],
  ["override", "modes: legacy builtin reminder, comparison and reversible selection"],
  ["editor", "modes: YAML editor completion, diagnostics and unsaved simulation"],
  ["settings", "modes: grouped Electron settings create, copy and edit private mode documents"],
]) test(title, {
  timeout: 120_000,
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Requires an Electron display" : false,
}, async (t) => {
  const temp = await mkdtemp(join(await realpath(process.env.PI_SCRATCH_DIR || tmpdir()), "modes-ui-"));
  try {
    const modes = join(temp, "modes");
    const original = join(modes, "sisyphus");
    const copy = join(modes, "sisyphus-copy");
    await writeFixture({
      "sisyphus/mode.yaml": BUNDLE,
      "sisyphus/prompts/orchestrator.md": PROMPT,
      "sisyphus/agents/oracle.agent.md": ORACLE,
      "sisyphus/agents/fixer.agent.md": FIXER,
      "sisyphus/notes.md": NOTE,
      "sisyphus/templates/report.md": "Private report template.\n",
      ["sisyphus/" + SKILL_DIR + "/SKILL.md"]: SKILL_DOC,
      ["sisyphus/" + SKILL_DIR + "/guides/checklist.md"]: SKILL_RESOURCE,
      ["sisyphus/" + SKILL_DIR + "/assets/raw.bin"]: SKILL_BYTES,
      "occupied/notes.md": NOTE,
      "legacy-review/mode.md": LEGACY_SOURCE,
      "broken/mode.yaml": "name: broken\ninvalid: true\n",
      "catalog-simple/mode.yaml": "name: catalog-simple\npermission: agent\n",
      "catalog-empty/mode.yaml": "name: catalog-empty\npermission: agent\nstages: {}\n",
      "catalog-two/mode.yaml": "version: 1\nid: catalog-two\nui: {icon: clipboard, overlays: []}\nentry: draft\nstages:\n  draft:\n    permission: inspect\n    prompt: Review the request.\n    next: {onPass: {stage: work, approval: none}}\n  work:\n    permission: work\n    prompt: Finish the request.\n",
    }, modes);
    if (probe === "switch") await writeFixture({ ".availability/mode-goal.json": "tru" }, modes);
    if (probe === "override") await writeFixture({
      "goal/mode.md": OVERRIDE_GOAL, "plan/mode.md": INVALID_PLAN, "agent/mode.yaml": VERSIONED_AGENT,
    }, modes);
    await Promise.all([
      build({
        stdin: { contents: rendererSource, resolveDir: join(root, "scripts/e2e"), loader: "tsx" },
        outfile: join(temp, "renderer.js"), bundle: true, platform: "browser", format: "esm", jsx: "automatic",
        define: { "process.env.NODE_ENV": '"production"', "import.meta.env": "{}" },
        loader: { ".css": "empty" },
        alias: {
          "@pi-desktop/i18n": join(root, "packages/i18n/src"),
          "@pi-desktop/shared": join(root, "packages/shared/src"),
          react: join(root, "apps/desktop/node_modules/react"),
          "react-dom": join(root, "apps/desktop/node_modules/react-dom"),
          i18next: join(root, "apps/desktop/node_modules/i18next"),
          "react-i18next": join(root, "apps/desktop/node_modules/react-i18next"),
        },
        nodePaths: [join(root, "apps/desktop/node_modules")],
      }),
      build({
        stdin: {
          contents: `import "./index.ts";
            import { contextBridge, ipcRenderer } from "electron";
            contextBridge.exposeInMainWorld("modeFixture", {
              command: (...args) => ipcRenderer.invoke("modes-ui:fixture", ...args),
            });`,
          resolveDir: join(root, "apps/desktop/electron/preload"),
        },
        outfile: join(temp, "preload.cjs"), bundle: true, platform: "node", external: ["electron"],
        alias: { "@pi-desktop/shared": join(root, "packages/shared/src") },
      }),
      writeFixture({
        "index.html": `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'self'; style-src 'self' 'unsafe-inline'"><link rel="stylesheet" href="modes.css"><link rel="stylesheet" href="mode-editor.css"><body><div id="root"></div><script type="module" src="renderer.js"></script>`,
        "modes.css": await readFile(join(root, "apps/desktop/src/styles/modes.css")),
        "mode-editor.css": await readFile(join(root, "apps/desktop/src/styles/mode-editor.css")),
        "main.mjs": mainSource,
      }, temp),
    ]);

    const result = await runElectron(temp, probe);
    if (probe === "editor") {
      assert.equal(result.checked, true);
      return;
    }
    if (probe === "override") {
      assert.deepEqual(result, [["goal", "legacy", true], ["goal", "builtin", true], ["goal", "legacy", true], ["plan", "builtin", true]]);
      assert.equal(await readFile(join(modes, "goal/mode.md"), "utf8"), OVERRIDE_GOAL + "\nKeep this saved edit.\n");
      assert.equal(await readFile(join(modes, "plan/mode.md"), "utf8"), INVALID_PLAN);
      assert.equal(await readFile(join(modes, "agent/mode.yaml"), "utf8"), VERSIONED_AGENT);
      return;
    }
    if (probe === "switch") {
      assert.ok(result.afterDisable.includes("Agent") && result.afterDisable.includes("Goal"));
      assert.ok(!result.afterDisable.includes("Plan") && !result.afterDisable.includes("Sisyphus"));
      assert.equal(result.independent, "false");
      assert.equal(result.blockedCommand, true);
      return;
    }
    await t.test("catalog badges reflect stage transitions and switches follow their rows", () => {
      assert.deepEqual(result.catalogPresentation, [
        { id: "agent", stagedLabel: false, toggleAfterRow: true },
        { id: "ptc", stagedLabel: false, toggleAfterRow: true },
        { id: "plan", stagedLabel: true, toggleAfterRow: true },
        { id: "goal", stagedLabel: true, toggleAfterRow: true },
        { id: "sisyphus", stagedLabel: false, toggleAfterRow: true },
        { id: "catalog-two", stagedLabel: true, toggleAfterRow: true },
        { id: "catalog-simple", stagedLabel: false, toggleAfterRow: true },
        { id: "catalog-empty", stagedLabel: false, toggleAfterRow: true },
      ]);
      assert.equal(result.switchKeptCatalogOpen, true);
    });
    await t.test("grouped tabs, user mode picker, run controls and legacy compatibility", () => {
      assert.deepEqual(result.pickerLabels, ["Agent", "PTC", "Plan", "Goal"]);
      assert.equal(result.unavailable, "true");
      assert.match(result.unavailableReason, /^Unavailable: .*invalid:/);
      assert.deepEqual(result.picks, ["sisyphus"]);
      assert.match(result.waitingRun, /Rounds 2\/∞/);
      assert.equal(result.invalidBudgetBlocked, true);
      const action = (expectedRevision, action, runId = "run-1") => ({ sessionId: "session-1", runId, expectedRevision, action });
      assert.deepEqual(result.runResolve, [action(3, "approve")]);
      assert.equal(result.workflowApproveDisabled, true);
      assert.equal(result.workflowPreview, "Immutable plan <v2>");
      assert.match(result.workflowWaitingStart, /Waiting to start/);
      assert.doesNotMatch(result.workflowWaitingStart, /Round 2|Edit|Remove/);
      assert.doesNotMatch(result.workflowWaitingStart, /∞/);
      assert.equal(result.oversizeRejectionBlocked, true);
      assert.ok(result.workflowReview.some((request) => request.artifactRevision === 1));
      assert.deepEqual(result.workflowReview.at(-1), { sessionId: "session-1", runId: "workflow-run", artifactRevision: 2 });
      assert.deepEqual(result.workflowResolve, [
        { ...action(29, "reject", "workflow-run"), artifactRevision: 1, feedback: "Narrow scope and add verification." },
        { ...action(30, "approve", "workflow-run"), artifactRevision: 2 },
        { ...action(32, "start", "workflow-run"), artifactRevision: 2 },
      ]);
      assert.deepEqual(result.runControl, [action(4, "pause"), action(10, "resume"), action(20, "remove", "run-2")]);
      assert.deepEqual(result.runUpdate, [{ sessionId: "session-1", runId: "run-1", expectedRevision: 9,
        input: "Review the docs too", budget: { maxTurns: 40, maxTokens: 200000 },
      }]);
      assert.equal(result.directory, modes);
      assert.deepEqual(result.tabs, ["Mode", "Mode prompts", "Subagents", "Skills"]);
      assert.equal(result.detailReplacesCatalog, true);
      assert.equal(result.modeOnly, true);
      assert.equal(result.promptOnly, true);
      assert.equal(result.roleReplacesList, true);
      assert.equal(result.source, BUNDLE);
      assert.equal(result.prompt, PROMPT);
      assert.equal(result.globalDefault, "false");
      assert.deepEqual(result.legacyTabs, ["Mode"]);
      assert.equal(result.legacyErrorsBlockSave, true);
      assert.equal(result.legacySource, LEGACY_SOURCE);
      assert.match(result.yamlCompatibility, /stages\.review\.loop.*repeat/s);
      assert.match(result.mdCompatibility, /stages\.assess\.loop.*repeat/s);
      assert.doesNotMatch(result.mdCompatibility, /stages\.review\.loop/);
      assert.equal(result.inPlaceFormatChangeBlocked, true);
    });

    await t.test("first Save creates YAML and Duplicate copies via the host without flattening", async () => {
      assert.deepEqual(result.newTabs, result.tabs);
      assert.equal(result.newDuplicateDisabled, true);
      assert.equal(await readFile(join(modes, "legacy-copy/mode.md"), "utf8"), LEGACY_SOURCE.replace("name: legacy-review", "name: legacy-copy"));
      assert.equal(result.newCanSave, true);
      assert.equal(result.newHasPrompt, true);
      assert.equal(result.newIconMatchesPlan, true);
      const recipe = parseYaml(result.newReopened);
      assert.equal(recipe.version, 3);
      assert.equal(recipe.stages.draft.next.onInterrupt, "stop");
      assert.deepEqual(recipe.stages.draft.next.onUnmet, { review: "draft", all: "wait" });
      assert.equal(recipe.stages.draft.budget.maxTurns, 5);
      assert.deepEqual(recipe.stages.implement.next, { onPass: "finish", onUnmet: "none", onInterrupt: "stop" });
      assert.equal(result.incompleteTransitionWrites, 0);
      assert.equal(recipe.id, "my-mode");
      assert.deepEqual(recipe.stages.draft.next.onPass, { stage: "implement", approval: "none" });
      assert.match(recipe.description, /^[\x20-\x7e]+$/);
      assert.match(recipe.description, /read-only.*approv/i);
      assert.equal(recipe.promptFile, undefined);
      await assert.rejects(readFile(join(modes, "my-mode/prompts/mode.md")), { code: "ENOENT" });
      assert.deepEqual(result.copyCalls, [{ fromId: "sisyphus", toId: "sisyphus-copy" }]);
      assert.equal(result.copyWasNotWritten, true);
      assert.equal(result.copyConflict, "sisyphus-copy");
      assert.deepEqual(result.modeAfterStaleCopy, ["my-mode", result.newReopened]);
      assert.equal(await readFile(join(modes, "occupied/notes.md"), "utf8"), NOTE);
      await assert.rejects(readFile(join(modes, "occupied/mode.yaml")), { code: "ENOENT" });
      assert.equal(result.copyTakenDisabled, true);
      assert.equal(result.copyGlobal, "true");
      assert.match(result.copyMap, /^name: sisyphus-copy\n/);
      assert.equal(result.copyPrompt, PROMPT);
      assert.deepEqual(result.copyRoles, ["agents/oracle.agent.md", "agents/fixer.agent.md"]);
      assert.equal(await readFile(join(copy, "prompts/orchestrator.md"), "utf8"), PROMPT);
      assert.equal(await readFile(join(copy, "agents/fixer.agent.md"), "utf8"), FIXER);
      assert.equal(await readFile(join(copy, "templates/report.md"), "utf8"), "Private report template.\n");
      assert.equal(await readFile(join(original, "agents/oracle.agent.md"), "utf8"), ORACLE);
      assert.equal(result.noUnmanagedWrite, true);
      assert.equal(await readFile(join(original, "notes.md"), "utf8"), NOTE);
      await assert.rejects(readFile(join(copy, "notes.md")), { code: "ENOENT" });
    });

    await t.test("named prompt add, edit and removal persist without sharing fields across modes", async () => {
      assert.equal(result.hasAddStagePicker, false);
      const declaration = parseYaml(result.afterPromptDeclaration);
      assert.deepEqual(declaration.stages.draft.prompt, ["plan-1"]);
      assert.deepEqual(declaration.stages.implement.prompt, ["plan-2"]);
      assert.equal(declaration.prompts.handoff, "List pending plan decisions.");
      assert.equal(Object.hasOwn(declaration.prompts, "temporary"), false);
      assert.equal(result.typedFieldStartsEmpty, true);
      assert.match(result.invalidYaml.message, /stages\.draft\.prompt:.*extraCheck/i);
      assert.equal(result.invalidYaml.linked, true);
      assert.equal(result.invalidYaml.writes, 0);
      assert.equal(result.staleInvalidYamlHidden, true);
      assert.equal(result.staleSaveDidNotWrite, true);
      assert.equal(result.staleValidSaveDidNotWrite, true);
      assert.equal(result.typedFieldReopened, "Check edge cases.\nRecord the result.");
      assert.equal(result.typedPromptReferenceReopened, true);
      const recipe = parseYaml(await readFile(join(modes, "my-mode/mode.yaml"), "utf8"));
      assert.deepEqual(recipe.stages.draft.prompt, ["plan-1", "extraCheck"]);
      assert.deepEqual(recipe.stages.draft.guidance, ["budgetInPrompt", "followUp"]);
      assert.equal(recipe.prompts.followUp, "Tie follow-up to the findings.");
      assert.equal(Object.hasOwn(recipe.prompts, "plan-1"), true);
      assert.deepEqual(result.customFields, ["Implement and verify the approved plan.", "List pending plan decisions.", true]);
      assert.equal(result.customAfterBuiltin, "List pending plan decisions.");
      assert.equal(result.builtinsSwitchOnly, true);
      assert.equal(result.builtinEmptyFields, true);
      assert.equal(result.builtinConditionNotAField, true);
      assert.equal(result.builtinGuidanceReopened, "Check the known evidence.");
      assert.equal(result.unusedLocalPrompt, "尚未引用也保留");
      assert.equal(result.modeScopeShown, true);
      assert.equal(result.globalInstructionWrites, 0);
      assert.equal(result.blurAndSaveChecks, 1);
      const goal = parseYaml(result.builtinSavedSource);
      assert.equal(goal.version, 3);
      assert.deepEqual(goal.stages.work.next, { onPass: "finish", onUnmet: { stage: "work", approval: "none" }, onInterrupt: "pause" });
      assert.equal(goal.stages.work.permission, "work");
      assert.deepEqual(goal.stages.work.guidance, { firstTurn: "goal-start", hasHistory: "历史复核", lastTurn: "goal-final" });
      assert.equal(result.builtinReopened, "Record remaining goal criteria.");
    });

    await t.test("primary model and alternative thinking persist in only the edited role", async () => {
      assert.equal(result.roleInitialModel, "claude-opus-4");
      assert.equal(result.roleModelReopened, "gpt-5");
      assert.equal(result.fallbackThinkingReopened, "medium");
      assert.equal(result.roleSelectionCleared, true);
      const role = await readFile(join(copy, "agents/oracle.agent.md"), "utf8");
      assert.match(role, /^model: openai\/gpt-5$/m);
      assert.match(role, /^fallbackModels: \[anthropic\/claude-sonnet-4, openai\/gpt-5-mini\]$/m);
      assert.match(role, /^fallbackThinkingLevels: \[medium, inherit\]$/m);
      assert.match(role, /^thinkingLevel: high$/m);
      assert.match(role, /^tools: \[inherit\]$/m);
      assert.doesNotMatch(result.copyMap, /^model:/m);
    });

    await t.test("opening and toggling mode skills preserves other choices and newer selections", async () => {
      assert.equal(result.skillsDirectory, join(original, "skills"));
      assert.equal(result.skillLabel, true);
      assert.deepEqual(result.skillsOpened, [join(original, "skills")]);
      assert.equal(result.skillInitiallyOn, "true");
      assert.deepEqual(result.skillPatches, [
        { id: "sisyphus", disabledSkills: ["not-installed", "verify-delivery"] },
        { id: "sisyphus", disabledSkills: ["not-installed"] },
      ]);
      assert.equal(result.promptAfterToggle, "Unsaved prompt edit");
      assert.equal(result.skillReenabled, "true");
      assert.deepEqual(result.modeAfterStaleWrite, ["my-mode", result.newReopened]);
      assert.deepEqual(result.modeAfterStaleRead, ["sisyphus-copy", result.copyMap]);
      assert.deepEqual(result.afterStaleSkills, ["my-mode", join(modes, "my-mode/skills"), false]);
      assert.equal(await readFile(join(original, SKILL_DIR, "SKILL.md"), "utf8"), SKILL_DOC);
      assert.equal(await readFile(join(original, SKILL_DIR, "guides/checklist.md"), "utf8"), SKILL_RESOURCE);
    });

    await t.test("Duplicate also retains the private skill document and its nested resource", async () => {
      assert.equal(result.copiedSkillEnabled, "true");
      assert.equal(await readFile(join(copy, SKILL_DIR, "SKILL.md"), "utf8"), SKILL_DOC);
      assert.equal(await readFile(join(copy, SKILL_DIR, "guides/checklist.md"), "utf8"), SKILL_RESOURCE);
      assert.deepEqual(await readFile(join(copy, SKILL_DIR, "assets/raw.bin")), SKILL_BYTES);
    });
    await t.test("first Save rejects a late duplicate and an unreadable prompt can be repaired and retried", async () => {
      assert.equal(await readFile(join(modes, "late-created/mode.yaml"), "utf8"), result.lateMode);
      assert.equal(await readFile(join(original, "mode.yaml"), "utf8"), result.modeWithRepairedFile);
      assert.match(result.modeWithRepairedFile, /label: Safe revision/);
      assert.equal(await readFile(join(original, "prompts/orchestrator.md"), "utf8"), PROMPT);
    });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
