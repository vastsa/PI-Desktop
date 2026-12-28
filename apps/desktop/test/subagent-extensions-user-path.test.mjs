import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");
const fixture = String.raw`
import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { catalogs } from "@pi-desktop/i18n";
import { IPC } from "@pi-desktop/shared";
import { AgentSubagentsPage } from "../../apps/desktop/src/components/settings/AgentSubagentsPage";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";
import "../../apps/desktop/src/styles/tokens.css";
import "../../apps/desktop/src/styles/base.css";
import "../../apps/desktop/src/styles/ui-kit.css";
import "../../apps/desktop/src/styles/settings.css";
import "../../apps/desktop/src/styles/providers.css";
import "../../apps/desktop/src/styles/extensions.css";

await i18n.use(initReactI18next).init({ lng: "en", resources: { en: { translation: catalogs.en } } });
const projectPath = "C:/fixture";
const record = (id, name) => ({ id, name, description: "Review documents", tools: ["Read"], enabled: true, path: id + ".md" });
const old = record("legacy", "Legacy");
const inherited = { ...record("legacy-inherited", "Legacy inherited"), tools: ["inherit"] };
const custom = { ...record("custom", "Custom"), extensionLoading: { skills: { mode: "auto", include: ["missing/skill", "skill-000"] }, mcp: { mode: "off", include: [] } } };
const single = { ...record("single", "Single"), extensionLoading: { skills: { mode: "auto", include: ["skill-000"] }, mcp: { mode: "follow", exclude: ["absent-server", "global"] } } };
const privateSkill = (id, name = "Skill 000") => ({ id: "subagent:" + id, name, description: "Private fixture skill" });
const kept = privateSkill("kept", "Existing private skill");
const privateOwner = {
  ...record("owner", "Private owner"), privateSkills: [kept],
  extensionLoading: { skills: { mode: "auto", include: ["skill-000", kept.id] } },
};
const originals = [old, inherited, custom, single, privateOwner];
const saves = [];
const previews = [];
const imported = new Map();
let previewResponse;
let nextSave;
function pendingResponse() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function applyImports(record, payload) {
  const { privateSkillImports, ...fields } = payload;
  return privateSkillImports
    ? { ...record, ...fields, privateSkills: [...(record.privateSkills ?? []), ...privateSkillImports.map((id) => imported.get(id))] }
    : { ...record, ...fields };
}
const skills = Array.from({ length: 250 }, (_, index) => {
  const number = String(index).padStart(3, "0");
  return { kind: "skill", skillId: "skill-" + number, title: "Skill " + number, description: index < 17 ? "Review documents" : "Other task" };
});
skills.push({ kind: "skill", skillId: "review-plugin/check", title: "Review plugin contribution " + "Long skill name ".repeat(50), description: "Review documents ".repeat(50) });
skills.push({ kind: "template", skillId: "not-a-skill", title: "Do not list" });
const server = (id, label, enabled = true) => ({ id, label, enabled, description: undefined });
const routed = IPC.invoke;
const catalogCalls = new Map();
let nextPlugins;
function deferPlugins() {
  let resolve, reject;
  nextPlugins = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { resolve, reject };
}
function invokeFixture(channel, payload) {
  switch (channel) {
    case routed.subagentList: return { subagents: originals };
    case routed.subagentCatalog: return { builtins: [{ name: "explorer", source: "builtin", description: "Built-in", enabled: true, tools: ["Read"] }] };
    case routed.subagentRead: return { subagent: originals.find(({ id }) => id === payload), body: "Read existing instructions." };
    case routed.subagentSkillPreview: {
      check(Object.keys(payload).length === 1 && ["file", "dir"].includes(payload.sourceKind), "Unexpected private Skill preview payload");
      previews.push(payload.sourceKind);
      return Promise.resolve(previewResponse).then((result) => {
        if (result?.skill) imported.set(result.skill.id, result.skill);
        return result;
      });
    }
    case routed.subagentCreate: saves.push(payload); return { subagent: applyImports({}, payload) };
    case routed.subagentUpdate: {
      saves.push(payload);
      const deferred = nextSave;
      nextSave = undefined;
      return Promise.resolve(deferred).then(() => {
        const index = originals.findIndex(({ id }) => id === payload.id);
        originals[index] = applyImports(originals[index], payload);
        return { subagent: originals[index] };
      });
    }
    case routed.composerCommands:
      if (!["session-a", "session-b"].includes(payload?.sessionId) || payload.mode !== undefined || payload.skillsOnly !== true) throw new Error("Unexpected Skill source context");
      return { commands: skills };
    case routed.mcpList:
      if (payload.projectPath !== projectPath || payload.catalogOnly !== true) throw new Error("Unexpected MCP catalog query");
      return payload.level === "project"
        ? { servers: [server("project-server", "Project server"), server("shadow", "Shadowed server", false)], statuses: [] }
        : { servers: [server("global", "Global server"), server("global-shadow", "Shadowed server"), server("locked", "Needs authorization")], statuses: [{ serverId: "locked", authRequired: true }] };
    case routed.pluginList: {
      const plugins = [
        { id: "review-plugin", name: "Review plugin", description: "Reviewer", status: "ready", enabled: true },
        { id: "disabled-plugin", name: "Disabled", status: "disabled", enabled: false },
      ];
      const deferred = nextPlugins;
      nextPlugins = undefined;
      return deferred ? deferred.then((result) => ({ plugins: result ?? plugins })) : { plugins };
    }
    default: throw new Error("Unexpected IPC: " + channel);
  }
}
window.piDesktop = { platform: "win32", on() { return () => {}; }, async invoke(channel, payload) {
  if ([routed.composerCommands, routed.mcpList, routed.pluginList].includes(channel)) {
    catalogCalls.set(channel, (catalogCalls.get(channel) ?? 0) + 1);
  }
  return { ok: true, data: await invokeFixture(channel, payload) };
} };
useAppStore.setState({ workspace: { path: projectPath }, sessions: [{ id: "session-a", source: "local" }], activeSessionId: "session-a" });
const t = (key, values) => i18n.t("extensions.subagents." + key, values);
const ext = (key, values) => t("extensionLoading." + key, values);
const doc = document;
const rootNode = createRoot(doc.getElementById("root"));
const frame = () => new Promise(requestAnimationFrame);
async function until(find, message) {
  const deadline = performance.now() + 5_000;
  do {
    const result = find();
    if (result) return result;
    // Hidden Electron windows may produce only one animation frame per second.
    await new Promise((resolve) => setTimeout(resolve, 10));
  } while (performance.now() < deadline);
  throw new Error(message);
}
function check(value, message) { if (!value) throw new Error(message); }
const visible = (node) => !node.closest("[hidden]");
const byLabel = (label) => [...doc.querySelectorAll("button")].find((node) => visible(node) && node.getAttribute("aria-label") === label);
const named = (text, selector = "button") => [...doc.querySelectorAll(selector)].find((node) => visible(node) && node.textContent.trim() === text);
const dialog = () => doc.querySelector("[role=dialog]");
const title = () => doc.getElementById("subagent-sheet-title");
const panel = () => doc.querySelector('[role=tabpanel]:not([hidden])');
const tab = (kind, count) => named(ext("tabCount", { name: ext(kind), count }), '[role=tab]');
const rows = () => [...panel().querySelectorAll("li")];
const autoInclude = () => panel().querySelector('[role=switch][aria-label="' + ext("includeAll") + '"]');
const autoEnabled = () => autoInclude()?.getAttribute("aria-checked") === "true";
const selectedCount = (count) => panel().querySelector("[aria-live]")?.textContent === ext("selected", { count });
const checkbox = (text) => [...panel().querySelectorAll("label")].find((node) => node.textContent.trim() === text)?.querySelector("input");
const search = () => panel().querySelector("input[type=search]");
const click = (node) => {
  check(node && !node.disabled, "Could not click the requested control");
  flushSync(() => node.click());
};
function change(node, value) {
  check(node, "Missing field");
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), "value").set;
  flushSync(() => { setter.call(node, value); node.dispatchEvent(new Event("input", { bubbles: true })); });
}
async function edit(record) {
  click(await until(() => byLabel(t("rowActions", { name: record.name })), "Editor action did not load"));
  await until(() => title()?.textContent === t("editTitle"), "Edit sheet did not open");
}
async function save() {
  const expected = saves.length + 1;
  click(named(i18n.t("common.save")));
  await until(() => saves.length === expected && !dialog(), "Save did not close the editor");
  return saves.at(-1);
}
async function selectMode(mode) {
  click(byLabel(ext("mode")));
  click(await until(() => named(ext("modeLabel." + mode), "[role=option]"), "Mode menu did not open"));
}
const configure = () => click(named(ext("configure")));
const done = () => click(named(ext("done")));
const cancel = () => click(named(i18n.t("common.cancel")));
const importTrigger = () => named(i18n.t("settings.importSkill"));
async function requestImport(sourceKind, result, twice = false) {
  previewResponse = result;
  const expected = previews.length + 1;
  click(await until(importTrigger, "The Skill import trigger did not render"));
  const label = i18n.t(sourceKind === "file" ? "settings.importSkillFile" : "settings.importSkillDir");
  const option = await until(() => named(label, "[role=menuitem]"), "The import menu did not open");
  flushSync(() => { option.click(); if (twice) option.click(); });
  await until(() => previews.length === expected, "The preview was not invoked exactly once");
  check(previews.at(-1) === sourceKind, "Import did not use the chosen source kind");
}
const skillRows = (name) => rows().filter((row) => row.querySelector(".ext-subagent-extension-item-name")?.textContent === name);
const privateRow = (name) => skillRows(name).find((row) => row.textContent.includes(ext("privateSkill")));
const checkedRow = (row) => row?.querySelector("input")?.checked;

window.subagentExtensionProbe = async () => {
  flushSync(() => rootNode.render(React.createElement(AgentSubagentsPage)));
  await edit(old);
  configure();
  const initialDialog = dialog();
  check(doc.activeElement === title(), "The second-page title did not receive focus");
  check(getComputedStyle(title()).outlineStyle === "none", "The noninteractive title shows a focus ring");
  await selectMode("all");
  click(named(i18n.t("common.cancel")));
  check(dialog() === initialDialog && doc.activeElement === named(ext("configure")), "Cancel did not return to the same editor and restore focus");
  configure();
  done();
  check(!Object.hasOwn(await save(), "extensionLoading"), "Editing a legacy file added an extension field");

  await edit(custom);
  change(dialog().querySelector("textarea[aria-label='" + t("body") + "']"), "Keep the unsaved instructions.");
  configure();
  await until(() => tab("skills", 251) && tab("mcp", 2) && tab("plugins", 1), "Scoped tab counts did not load");
  check(rows().length === 8 && rows()[0].textContent.includes("Review plugin contribution"), "Expected a paginated Skill catalog including plugin contributions");
  check(autoInclude() && !autoEnabled(), "The fixed selection needs a visible, unchecked auto-include switch");
  const controls = checkbox(ext("selectMatches")).closest(".ext-subagent-extension-controls");
  check(controls.contains(autoInclude()) && controls.contains(checkbox(ext("selectedOnly"))), "The switch and both checkboxes must stay on the same row");
  const mixed = checkbox(ext("selectMatches"));
  check(!mixed.checked && mixed.indeterminate, "Expected a mixed bulk selection");
  const checked = rows().find((row) => row.querySelector("input:checked"))?.querySelector("input");
  check(checked, "Expected a selected row");
  const bounds = (element) => element.getBoundingClientRect();
  const switchBounds = bounds(autoInclude());
  const selectedOnlyBounds = bounds(checkbox(ext("selectedOnly")));
  check(autoInclude().previousElementSibling.textContent === ext("includeAll") && switchBounds.left > selectedOnlyBounds.right
    && Math.abs((switchBounds.top + switchBounds.bottom) / 2 - (selectedOnlyBounds.top + selectedOnlyBounds.bottom) / 2) < 1,
  "The visible automatic switch label and control must stay on the right on the same row");
  const dimensions = () => [bounds(dialog()).height, bounds(panel().querySelector(".ext-subagent-extension-pagination")).top, bounds(named(ext("done"))).top];
  const baseline = dimensions();
  function checkGeometry(state) {
    check(dimensions().every((value, index) => Math.abs(value - baseline[index]) < 1), "Unstable dialog or footer: " + state + JSON.stringify([baseline, dimensions()]));
    check(rows().every(row => Math.abs(bounds(row).height - 48) < 1), "Uneven row heights: " + state);
    check(panel().scrollWidth <= panel().clientWidth, "Horizontal overflow: " + state);
  }
  checkGeometry("long skill description");
  const first = rows()[0];
  const name = first.querySelector(".ext-subagent-extension-item-name");
  const description = first.querySelector(".ext-subagent-extension-muted");
  for (const line of [name, description]) {
    check(line.scrollWidth > line.clientWidth && getComputedStyle(line).textOverflow === "ellipsis"
      && getComputedStyle(line).whiteSpace === "nowrap" && getComputedStyle(line).overflow === "hidden",
      "Long names and descriptions must both be ellipsized on one line");
  }
  check(first.title.includes(description.textContent) && first.title.includes(name.textContent), "Hover must reveal the complete name and description");
  check(bounds(description).top >= bounds(name).bottom - 1, "Description must stay below the name");
  const original = dialog().querySelector(".ext-tool-opt input");
  for (const theme of ["dark", "light"]) {
    doc.documentElement.dataset.theme = theme;
    for (const input of [mixed, checked, checkbox(ext("selectedOnly"))]) {
      check(getComputedStyle(input).appearance === getComputedStyle(original).appearance && Math.abs(bounds(input).width - 14) < 1,
        "Picker checkboxes should use compact native marks in " + theme);
    }
    check(getComputedStyle(rows()[1]).borderBlockStartStyle === "solid", "Missing list divider in " + theme);
  }
  change(search(), "nothing-matches-this");
  checkGeometry("no results");
  change(search(), "review documents");
  click(checkbox(ext("selectedOnly")));
  check(rows().length === 1 && rows()[0].textContent.includes("Skill 000"), "Selected-only did not hide unchecked results");
  click(checkbox(ext("selectMatches")));
  check(checkbox(ext("selectMatches")).disabled && rows().length === 0, "Selected-only bulk action enabled hidden selections");
  click(checkbox(ext("selectedOnly")));
  click(checkbox(ext("selectMatches")));
  click(named(ext("next")));
  check(rows().length === 8 && rows().every(row => row.querySelector("input").checked), "Select all did not include the second page");
  const pageTwoFirstRow = rows()[0].textContent;

  click(tab("mcp", 2));
  check(!importTrigger(), "MCP showed the private Skill import action");
  checkGeometry("two servers without descriptions");
  check(autoInclude()?.disabled && !autoEnabled() && !panel().querySelector("[aria-live]"), "Off should preserve a fixed selection without an actionable switch or count");
  check(rows().map((row) => row.textContent).every((text) => !/Shadowed|authorization/.test(text)), "Inactive or unauthorized MCP servers leaked into the catalog");
  await selectMode("follow");
  check(rows().every(row => !row.querySelector("input").checked), "Changing MCP mode reset the explicit empty selection");
  click(tab("plugins", 1));
  check(!importTrigger(), "Plugins showed the private Skill import action");
  checkGeometry("one plugin");
  await selectMode("all");
  click(tab("skills", 251));
  check(search().value === "review documents" && rows()[0].textContent === pageTwoFirstRow, "Tab switch lost search or page state");
  change(search(), "missing/skill");
  check(rows().length === 1 && rows()[0].textContent.includes(ext("unavailable")) && rows()[0].querySelector("input").checked,
    "The unavailable saved selection did not survive the bulk change");
  click(autoInclude());
  check(autoEnabled() && rows()[0].querySelector("input").checked, "Enabling automatic inclusion lost the unavailable selected ID");
  click(autoInclude());
  check(!autoEnabled() && rows()[0].querySelector("input").checked, "Freezing the selection lost the unavailable selected ID");
  done();
  const saved = await save();
  check(saved.body === "Keep the unsaved instructions." && Object.keys(saved.extensionLoading).length === 3, "Saved draft lost unrelated editor fields");
  const selected = new Set(saved.extensionLoading.skills.include);
  check(selected.size === 19 && selected.has("review-plugin/check") && selected.has("missing/skill") && selected.has("skill-016"), "Saved Skills did not use exact IDs or include all matches");
  check(saved.extensionLoading.mcp.mode === "follow" && saved.extensionLoading.mcp.include.length === 0, "Explicit empty MCP selection was lost");
  check(saved.extensionLoading.plugins.mode === "all" && !Object.hasOwn(saved.extensionLoading.plugins, "include"), "Implicit all Plugin selection was not preserved");

  await edit(single);
  configure();
  await until(() => tab("skills", 251) && tab("mcp", 2) && tab("plugins", 1), "Single-selection catalogs did not load");
  const skillsTab = tab("skills", 251);
  const serverTab = tab("mcp", 2);
  const pluginsTab = tab("plugins", 1);
  const assertActiveTab = (active) => {
    check(doc.activeElement === active && active.getAttribute("aria-controls") === panel().id, "Tab arrow navigation failed to move focus and activate the panel");
    check([skillsTab, serverTab, pluginsTab].every(node => node.tabIndex === (node === active ? 0 : -1)
      && node.getAttribute("aria-selected") === String(node === active)), "Tabs must expose a single roving tab stop and selected tab");
  };
  const press = (key) => flushSync(() => doc.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));
  skillsTab.focus();
  assertActiveTab(skillsTab);
  press("ArrowRight");
  assertActiveTab(serverTab);
  press("End");
  assertActiveTab(pluginsTab);
  press("ArrowRight");
  assertActiveTab(skillsTab);
  press("ArrowLeft");
  assertActiveTab(pluginsTab);
  press("Home");
  assertActiveTab(skillsTab);
  change(search(), "review documents");
  click(named(ext("next")));
  check(selectedCount(1) && !rows().some(row => row.querySelector("input").checked), "Single selection should be off-page");
  click(autoInclude());
  check(autoEnabled() && selectedCount(1) && !rows().some(row => row.querySelector("input").checked), "Enabling automatic inclusion changed the selected IDs on a filtered later page");
  click(named(i18n.t("common.cancel")));
  configure();
  await until(() => tab("skills", 251), "Canceled selection did not reopen");
  check(!autoEnabled() && selectedCount(1), "Cancel adopted the unsaved switch state");
  change(search(), "review documents");
  click(named(ext("next")));
  click(autoInclude());
  click(await until(() => tab("mcp", 2), "MCP catalog did not reopen"));
  check(autoEnabled() && selectedCount(1), "Changing Skill settings affected the automatic MCP category");
  click(autoInclude());
  check(!autoEnabled() && selectedCount(1), "Freezing discarded the existing MCP selection");
  click(autoInclude());
  click(checkbox(ext("selectMatches")));
  check(autoEnabled() && selectedCount(2), "Bulk selection changed the automatic mode");
  click(checkbox("Global server"));
  check(autoEnabled() && selectedCount(1), "Manual selection changed the automatic mode");
  done();
  const automatic = (await save()).extensionLoading;
  check(!Object.hasOwn(automatic.skills, "include") && automatic.skills.exclude.length === 250
    && !automatic.skills.exclude.includes("skill-000") && automatic.skills.exclude.includes("skill-249"), "The automatic save did not exclude all unselected IDs outside the current search and page");
  check(automatic.mcp.exclude.length === 2 && automatic.mcp.exclude.includes("absent-server") && automatic.mcp.exclude.includes("global"), "MCP switch and bulk edits discarded an unavailable exclusion");

  skills.push({ kind: "skill", skillId: "future-1", title: "Future 1", description: "Future addition" });
  await edit(single);
  configure();
  await until(() => tab("skills", 252), "The first future skill did not load on reopen");
  check(autoEnabled() && selectedCount(2) && rows()[0].textContent.includes("Future 1") && rows()[0].querySelector("input").checked,
    "An automatic selection did not keep the original selected ID and include the future skill");
  change(search(), "Future 1");
  click(autoInclude());
  check(!autoEnabled() && selectedCount(2), "Freezing the current selection changed visible or out-of-filter picks");
  done();
  const frozen = (await save()).extensionLoading.skills;
  check(!Object.hasOwn(frozen, "exclude") && frozen.include.length === 2 && frozen.include.includes("future-1") && frozen.include.includes("skill-000"), "Frozen selection was not saved as an exact whitelist");

  skills.push({ kind: "skill", skillId: "future-2", title: "Future 2", description: "Future addition" });
  const failingPlugins = deferPlugins();
  await edit(single);
  configure();
  await until(() => tab("skills", 253) && tab("mcp", 2), "Ready catalogs were blocked by a pending category");
  check(!autoEnabled() && selectedCount(2) && rows()[1].textContent.includes("Future 2") && !rows()[1].querySelector("input").checked,
    "A frozen selection included a future skill after reopen");
  click(named(ext("plugins"), "[role=tab]"));
  await selectMode("follow");
  check(autoInclude()?.disabled && autoEnabled() && checkbox(ext("selectMatches")).disabled, "Pending catalog actions must be non-mutating");
  failingPlugins.reject(new Error("Fixture catalogs are temporarily unavailable"));
  await until(() => panel().querySelector('[role=alert]'), "The catalog failure was not shown");
  check(autoInclude()?.disabled && checkbox(ext("selectMatches")).disabled, "A failed catalog permitted bulk edits or a switch change");
  const beforeRetry = new Map(catalogCalls);
  const retryPlugins = deferPlugins();
  click(named(i18n.t("errors.action.retry")));
  check(autoInclude()?.disabled && checkbox(ext("selectMatches")).disabled && !panel().querySelector('[role=alert]'), "Retry failed to reset only the failing category to pending");
  check(tab("skills", 253) && tab("mcp", 2), "Retry cleared another category's results");
  retryPlugins.resolve();
  await until(() => tab("plugins", 1), "Retry did not recover the failed catalog");
  check(catalogCalls.get(routed.pluginList) === beforeRetry.get(routed.pluginList) + 1
    && [routed.composerCommands, routed.mcpList].every(channel => catalogCalls.get(channel) === beforeRetry.get(channel)), "Retry requested more than the failed catalog");
  check(!autoInclude().disabled && autoEnabled() && selectedCount(1), "Recovered catalog did not restore its original automatic selection");
  const stalePlugins = deferPlugins();
  flushSync(() => useAppStore.setState({ sessions: [{ id: "session-a", source: "local" }, { id: "session-b", source: "local" }], activeSessionId: "session-b" }));
  await until(() => tab("mcp", 2) && autoInclude().disabled, "A new context did not request fresh catalogs");
  flushSync(() => useAppStore.setState({ activeSessionId: "session-a" }));
  await until(() => tab("plugins", 1), "Returning to the original context did not load the current Plugin catalog");
  stalePlugins.resolve([]);
  await frame();
  await frame();
  check(tab("plugins", 1) && selectedCount(1), "A late catalog response replaced a newer context's data");
  click(named(i18n.t("common.cancel")));
  click(named(i18n.t("common.cancel")));

  for (const [inherit, expected] of [[false, "off"], [true, "follow"]]) {
    click(named(t("add")));
    change(dialog().querySelector('input[placeholder="' + t("namePlaceholder") + '"]'), inherit ? "Inherit" : "Read only");
    change(dialog().querySelector('textarea[placeholder="' + t("descriptionPlaceholder") + '"]'), "Review documents");
    if (inherit) {
      const grant = [...dialog().querySelectorAll("label")].find((node) => node.textContent.trim() === t("toolsInherit"));
      click(grant.querySelector("input"));
    }
    configure();
    await until(() => tab("skills", 253) && tab("mcp", 2) && tab("plugins", 1), "New subagent catalogs did not load");
    for (const [kind, count] of [["skills", 253], ["mcp", 2], ["plugins", 1]]) {
      click(tab(kind, count));
      check(autoEnabled() && autoInclude().disabled === !inherit && rows().every(row => row.querySelector("input:checked")), "A new subagent did not default to selecting every item automatically");
      check(inherit ? selectedCount(count) : !panel().querySelector("[aria-live]"), "New subagent count did not respect loading mode");
    }
    done();
    const created = await save();
    check(Object.values(created.extensionLoading).length === 3 && Object.values(created.extensionLoading).every((rule) => rule.mode === expected && !Object.hasOwn(rule, "include") && !Object.hasOwn(rule, "exclude")),
      "New subagent defaults did not respect explicit tool inheritance");
  }
  check(byLabel(t("edit"))?.disabled, "Built-in edit is no longer locked");

  await edit(privateOwner);
  configure();
  check(importTrigger(), "The Skill import trigger did not render");
  await until(() => tab("skills", 254), "The saved private skill did not enter the role catalog");
  check(bounds(importTrigger()).left >= bounds(search()).right && rows().length === 8 && rows().every(row => Math.abs(bounds(row).height - 48) < 1),
    "The private Skill picker did not retain the search row and eight 48px results");
  change(search(), "Skill 000");
  const firstPrivate = privateSkill("new-file");
  const preview = pendingResponse();
  await requestImport("file", preview.promise, true);
  check(importTrigger().getAttribute("aria-disabled") === "true" && named(ext("done")).disabled, "Preview must block duplicate imports and Done without blocking Cancel");
  preview.resolve({ skill: firstPrivate });
  await until(() => tab("skills", 255) && selectedCount(3), "A private import did not select just one new item");
  check(search().value === "Skill 000", "Import reset the active search");
  check(skillRows("Skill 000").length === 2 && skillRows("Skill 000").every(checkedRow) && !autoEnabled(),
    "Same-name public and private skills must stay distinct and selected without changing automatic inclusion");
  check(privateRow("Skill 000")?.textContent.includes(ext("privateSkillPending")), "Private skill is not marked as unsaved");
  click(privateRow("Skill 000").querySelector("input"));
  check(selectedCount(2) && skillRows("Skill 000").filter(checkedRow).length === 1, "Changing the private row toggled a same-name public skill");
  click(privateRow("Skill 000").querySelector("input"));
  done();
  configure();
  await until(() => tab("skills", 255), "Done did not carry the preview to the outer draft");
  const canceledDir = privateSkill("canceled-dir", "Canceled folder preview");
  await requestImport("dir", { skill: canceledDir });
  await until(() => tab("skills", 256), "The directory preview did not enter the draft");
  cancel();
  configure();
  await until(() => tab("skills", 255), "Secondary cancel changed the accepted draft");
  await requestImport("dir", { canceled: true });
  await until(() => importTrigger().getAttribute("aria-disabled") !== "true", "Canceling the native picker left import disabled");
  check(tab("skills", 255) && !panel().querySelector('[role=alert]'), "Canceling the native picker changed the draft or showed an error");
  const badPreview = pendingResponse();
  await requestImport("file", badPreview.promise);
  badPreview.reject(new Error("fixture raw preview failure"));
  await until(() => panel().querySelector('[role=alert]')?.textContent === ext("privateSkillImportError"), "Preview failure did not show a localized alert");
  check(!panel().textContent.includes("fixture raw preview failure") && tab("skills", 255), "Preview failure exposed raw details or changed the draft");
  for (const [id, name] of [["duplicate-saved", kept.name.toUpperCase()], ["duplicate-pending", firstPrivate.name.toUpperCase()]]) {
    await requestImport("file", { skill: privateSkill(id, name) });
    await until(() => panel().querySelector('[role=alert]')?.textContent === ext("privateSkillDuplicate"), "An already-used private Skill name was not rejected case-insensitively");
    check(tab("skills", 255) && selectedCount(3), "A conflicting preview changed the existing draft");
  }
  const latePreview = pendingResponse();
  await requestImport("file", latePreview.promise);
  cancel();
  configure();
  await until(() => tab("skills", 255), "Reopening during preview did not restore the accepted draft");
  latePreview.resolve({ skill: privateSkill("late", "Late preview") });
  await frame();
  await frame();
  check(tab("skills", 255), "A closed page's preview updated a new draft");
  done();
  const failingSave = pendingResponse();
  nextSave = failingSave.promise;
  const attempted = saves.length + 1;
  const saveButton = named(i18n.t("common.save"));
  flushSync(() => { saveButton.click(); saveButton.click(); });
  await until(() => saves.length === attempted, "Save submitted more than once");
  check(dialog() && !named(ext("configure")).matches(":enabled"), "A pending save allowed editing the Skill draft");
  failingSave.reject(new Error("fixture save failure"));
  await until(() => named(i18n.t("common.save"))?.matches(":enabled"), "Could not retry a failed save");
  configure();
  await until(() => tab("skills", 255), "Save failure lost the private preview");
  change(search(), "Skill 000");
  check(checkedRow(privateRow("Skill 000")), "Save failure lost the imported selection");
  const discard = privateRow("Skill 000").querySelector("button");
  check(discard, "An expired preview cannot be discarded without losing the entire editor draft");
  click(discard);
  check(tab("skills", 254) && selectedCount(2) && skillRows("Skill 000").length === 1 && !autoEnabled(),
    "Discard must forget the preview ID without touching the public namesake or automatic inclusion");
  const renewed = privateSkill("renewed-file");
  await requestImport("file", { skill: renewed });
  await until(() => tab("skills", 255) && selectedCount(3), "Could not reselect an expired preview");
  done();
  const savedPrivate = await save();
  check(JSON.stringify(savedPrivate.privateSkillImports) === JSON.stringify([renewed.id])
    && !Object.hasOwn(savedPrivate, "privateSkills") && !savedPrivate.extensionLoading.mcp,
    "The save should contain only this draft's new preview IDs and no new MCP rule");
  check(new Set(savedPrivate.extensionLoading.skills.include).size === 3
    && ["skill-000", kept.id, renewed.id].every(id => savedPrivate.extensionLoading.skills.include.includes(id)),
    "Saving a fixed selection changed unrelated public or private choices");
  await edit(privateOwner);
  configure();
  await until(() => tab("skills", 255), "Saved private skills did not reload");
  change(search(), "Skill 000");
  check(checkedRow(privateRow("Skill 000")) && !privateRow("Skill 000").textContent.includes(ext("privateSkillPending")), "Saved private skill still looks like a preview");
  await requestImport("dir", { skill: canceledDir });
  await until(() => tab("skills", 256), "Canceled outer draft did not start with an import");
  done();
  cancel();
  await edit(privateOwner);
  configure();
  await until(() => tab("skills", 255), "Outer cancel leaked a private preview");
  done();
  check(!Object.hasOwn(await save(), "privateSkillImports"), "An unrelated edit resubmitted saved private skills or canceled previews");

  await edit(old);
  configure();
  await until(() => tab("skills", 253), "Legacy role saw another role's private skills");
  await requestImport("dir", { skill: canceledDir });
  await until(() => tab("skills", 254), "Legacy preview did not load");
  done();
  configure();
  await until(() => tab("skills", 254), "Legacy preview did not survive reopening");
  click(privateRow(canceledDir.name).querySelector("button"));
  done();
  const untouched = await save();
  check(!untouched.privateSkillImports && !untouched.extensionLoading, "Discarding a preview opted a legacy role into extension loading");
  await edit(old);
  configure();
  await until(() => tab("skills", 253), "Discarded legacy preview returned");
  const offPrivate = privateSkill("off", "Disabled private skill");
  await requestImport("dir", { skill: offPrivate });
  await until(() => tab("skills", 254) && panel().textContent.includes(ext("privateSkillEnableHint")), "An Off import did not explain that Skill loading must be enabled");
  check(checkedRow(privateRow(offPrivate.name)) && autoEnabled() && autoInclude().disabled,
    "An Off import should remember the new selection while keeping Skill loading off");
  done();
  const savedOff = await save();
  check(savedOff.extensionLoading?.skills?.mode === "off" && Object.keys(savedOff.extensionLoading).length === 1
    && savedOff.privateSkillImports?.[0] === offPrivate.id, "Legacy import did not set exactly the displayed Skill mode");

  await edit(inherited);
  configure();
  await until(() => tab("skills", 253) && autoEnabled() && selectedCount(253), "The inherited legacy rule did not display as automatic");
  const contextPreview = pendingResponse();
  await requestImport("file", contextPreview.promise);
  flushSync(() => useAppStore.setState({ activeSessionId: "session-b" }));
  await until(() => tab("skills", 253) && named(ext("done")).matches(":enabled"), "A context switch left the old preview blocking the picker");
  const inheritedPrivate = privateSkill("legacy-auto", "Inherited private skill");
  await requestImport("dir", { skill: inheritedPrivate });
  await until(() => tab("skills", 254) && selectedCount(254), "New context could not import with automatic inclusion");
  contextPreview.resolve({ skill: privateSkill("old-context", "Stale context preview") });
  await frame();
  check(tab("skills", 254) && autoEnabled() && checkedRow(privateRow(inheritedPrivate.name)), "An old context changed the new selection");
  done();
  const inheritedSave = await save();
  check(JSON.stringify(inheritedSave.extensionLoading) === JSON.stringify({ skills: { mode: "auto" } })
    && JSON.stringify(inheritedSave.privateSkillImports) === JSON.stringify([inheritedPrivate.id]),
    "Inherited legacy import changed the displayed loading mode or saved the stale preview");

  click(named(t("add")));
  change(dialog().querySelector('input[placeholder="' + t("namePlaceholder") + '"]'), "New private role");
  change(dialog().querySelector('textarea[placeholder="' + t("descriptionPlaceholder") + '"]'), "New private role instructions");
  configure();
  await until(() => tab("skills", 253), "New role saw another role's private skills");
  const newPrivate = privateSkill("new-role", "New role's skill");
  await requestImport("file", { skill: newPrivate });
  await until(() => tab("skills", 254) && checkedRow(privateRow(newPrivate.name)), "A new role could not select an imported Skill");
  await selectMode("auto");
  await until(() => !panel().textContent.includes(ext("privateSkillEnableHint")), "The Off hint was not cleared on enable");
  done();
  const createdPrivate = await save();
  check(createdPrivate.extensionLoading.skills.mode === "auto" && createdPrivate.privateSkillImports?.[0] === newPrivate.id,
    "New role did not submit its own import");
  flushSync(() => rootNode.unmount());
  return true;
};
`;

test("custom subagent extensions round-trip through the settings sheet", {
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
}, async () => {
  const temp = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? join(root, "apps/desktop"), ".subagent-extensions-ui-"));
  try {
    const desktopModules = join(root, "apps/desktop/node_modules");
    await build({
      stdin: { contents: fixture, resolveDir: join(root, "scripts/e2e"), loader: "tsx" },
      outfile: join(temp, "renderer.js"), bundle: true, platform: "browser", format: "esm", jsx: "automatic",
      define: { "process.env.NODE_ENV": '"production"' },
      alias: {
        "@pi-desktop/i18n": join(root, "packages/i18n/src"),
        "@pi-desktop/shared": join(root, "packages/shared/src"),
        ...Object.fromEntries(["react", "react-dom", "i18next", "react-i18next"].map((name) => [name, join(desktopModules, name)])),
      },
      nodePaths: [desktopModules],
      loader: { ".woff2": "file" },
    });
    await writeFile(join(temp, "index.html"), '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="renderer.css"><div id="root"></div><script type="module" src="renderer.js"></script>');
    await writeFile(join(temp, "main.cjs"), `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 950, height: 760,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  win.webContents.on("console-message", (event) => console.error(event.message));
  try {
    await win.loadFile(path.join(__dirname, "index.html"));
    console.log("EXTENSION_PROBE " + await win.webContents.executeJavaScript("window.subagentExtensionProbe()"));
    app.exit(0);
  } catch (error) { console.error(error?.stack ?? error); app.exit(1); }
});`);
    const env = { ...process.env, TMP: temp, TEMP: temp, TMPDIR: temp };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(resolveElectronBinary(root).electronBinary, [join(temp, "main.cjs")], { env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => { output += chunk; });
    }
    const timer = setTimeout(() => child.kill("SIGKILL"), 45_000);
    let code;
    try {
      code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
    } finally { clearTimeout(timer); }
    assert.equal(code, 0, output.slice(-6000));
    assert.match(output, /EXTENSION_PROBE true/);
  } finally { await rm(temp, { recursive: true, force: true }); }
});
