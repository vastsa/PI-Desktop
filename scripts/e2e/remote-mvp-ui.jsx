import React from "react";
import { createRoot } from "react-dom/client";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { IPC } from "@pi-desktop/shared";
import { loadRendererResources } from "../../apps/desktop/src/lib/renderer-catalogs";
import { applyAppLanguage } from "../../apps/desktop/src/lib/renderer-language";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";
import { RemoteHostSessions } from "../../apps/desktop/src/components/settings/RemoteHostSessions";
import { AgentSkillsPage } from "../../apps/desktop/src/components/settings/AgentSkillsPage";
import { RemoteHostsPage } from "../../apps/desktop/src/components/settings/RemoteHostsPage";
import { ChatSurface } from "../../apps/desktop/src/components/ChatSurface";
import { ensureLiveSubagentsSubscribed } from "../../apps/desktop/src/features/chat/subagents/live-subagents-store";
import { catalogs } from "@pi-desktop/i18n";
import { api } from "../../apps/desktop/src/lib/api";
import { subscribeRemoteInteractions } from "../../apps/desktop/src/lib/remote-interactions";

const host = { hostKey: "fixture", label: "Test Host", transport: "ssh", connected: true };
const capabilities = { canPrompt: true, canStop: true, canRefresh: true, canReadWorkspace: true, canConfigureModel: false, canAttach: false, canSteer: false, canEditMessages: false, canUseLocalTools: false, canUseTerminal: false };
const session = { id: "remote:fixture:one", source: "remote", remoteHostKey: "fixture", remoteHostLabel: "Test Host", remoteWorkspaceLabel: "Project", title: "Test session", messageCount: 0, mode: "agent", permissionMode: "ask", thinkingLevel: "inherit", capabilities, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const provider = { id: "fixture-provider", name: "Fixture provider", enabled: true, type: "native", vendorKey: "openai", protocol: "openai", authKind: "api_key", hasSecret: true, hasOauth: false, models: [{ id: "fixture-model" }] };
const calls = [];
const listeners = new Map();
let reconnects = 0;
const remoteGroup = { name: "SSH fixture", primaryPath: "remote-project:fixture", remote: { hostKey: "fixture", path: "/srv/remote" } };
const otherGroup = { name: "Second host", primaryPath: "remote-project:second", remote: { hostKey: "second", path: "/srv/remote" } };
const lateList = Promise.withResolvers();
let skillAttempts = 0;
let otherAttempts = 0;
window.piDesktop = {
  platform: "linux",
  on(channel, listener) {
    const group = listeners.get(channel) ?? new Set();
    group.add(listener); listeners.set(channel, group);
    return () => { group.delete(listener); if (!group.size) listeners.delete(channel); };
  },
  async invoke(channel, input) {
    calls.push({ channel, input });
    let data = {};
    if (channel === IPC.invoke.projectGroupList) data = { groups: [remoteGroup, otherGroup] };
    else if (channel === IPC.invoke.skillList) {
      if (input.level === "global") data = { skills: [{ id: "global", name: "Global fixture", enabled: true }] };
      else if (input.projectPath === remoteGroup.primaryPath) {
        if (++skillAttempts === 1) return { ok: false, error: { message: "REMOTE_SKILLS_UNSUPPORTED" } };
        if (skillAttempts === 3) await lateList.promise;
        data = { skills: [{ id: "remote", name: "SSH skill", enabled: true }] };
      } else if (input.projectPath === otherGroup.primaryPath) {
        data = { skills: ++otherAttempts === 1 ? [] : [{ id: "remote", name: "Second skill", enabled: true }] };
      } else data = { skills: [{ id: "local", name: "Local fixture", enabled: true }] };
    }
    else if (channel === IPC.invoke.remoteHostList) data = { hosts: [host] };
    else if (channel === IPC.invoke.remoteHostPair) data = { host: { ...host, hostKey: "paired-fixture", label: input.label, url: input.url, transport: "direct" } };
    else if (channel === IPC.invoke.remoteHostProjects) data = { projects: [] };
    else if (channel === IPC.invoke.remoteHostSessions) data = { sessions: [session] };
    else if (channel === IPC.invoke.remoteHostSyncProviders) data = { imported: [{ sourceId: provider.id, providerId: "remote-provider" }], skipped: [], defaultSet: true };
    else if (channel === IPC.invoke.remoteHostRegisterProject) data = { project: { id: "project", label: "Project" } };
    else if (channel === IPC.invoke.remoteHostCreateSession) data = { session };
    else if (channel === IPC.invoke.sessionGet) data = { session: { ...session, messages: [] } };
    else if (channel === IPC.invoke.agentPrompt) {
      queueMicrotask(() => useAppStore.setState({ isRunning: false, runningSessions: {}, messages: [{ id: "remote-u1", role: "user", content: input.content, createdAt: Date.now() }] }));
      data = { accepted: true };
    }
    else if (channel === IPC.invoke.plansPending) data = { plans: [] };
    else if (channel === IPC.invoke.remoteHostReconnect) {
      if (++reconnects === 1) return { ok: false, error: { message: "Fixture reconnect failure", code: "AGENT_UNAVAILABLE" } };
      data = { host };
    }
    return { ok: true, data };
  },
};
function assert(condition, message) { if (!condition) throw new Error(message); }
function until(predicate, message) {
  if (predicate()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const observer = new MutationObserver(() => {
      if (!predicate()) return;
      observer.disconnect(); clearTimeout(timer); resolve();
    });
    const timer = setTimeout(() => { observer.disconnect(); reject(new Error(message)); }, 5000);
    observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
  });
}
function button(text) { return [...document.querySelectorAll("button")].find(node => node.textContent.trim() === text); }
function input(label) { return [...document.querySelectorAll("input, textarea")].find(node => node.getAttribute("aria-label") === label); }
function checkbox(text) { return [...document.querySelectorAll("label")].find(node => node.textContent.includes(text))?.querySelector('input[type="checkbox"]'); }
function type(node, value) {
  const proto = node instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value").set.call(node, value);
  node.dispatchEvent(new Event("input", { bubbles: true }));
}
function emit(payload) { for (const listener of listeners.get(IPC.event.remoteInteractions) ?? []) listener(payload); }
function waitForFocus(target, message) {
  if (document.activeElement === target) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let frame = 0;
    const cleanup = () => {
      document.removeEventListener("focusin", check);
      clearTimeout(timer);
      if (frame) cancelAnimationFrame(frame);
    };
    const finishIfFocused = () => {
      if (document.activeElement !== target) return false;
      cleanup();
      resolve();
      return true;
    };
    const check = () => {
      if (finishIfFocused()) return;
      frame = requestAnimationFrame(check);
    };
    const timer = setTimeout(() => {
      cleanup();
      const active = document.activeElement;
      reject(new Error(`${message}; active=${active?.outerHTML ?? "none"}; target=${target.outerHTML}; connected=${target.isConnected}; disabled=${target.disabled}`));
    }, 5000);
    document.addEventListener("focusin", check);
    frame = requestAnimationFrame(check);
  });
}
function Fixture() {
  const active = useAppStore(state => state.activeSessionId);
  const current = useAppStore(state => state.sessions.find(item => item.id === active));
  return current ? <ChatSurface /> : <RemoteHostSessions host={host} onClose={() => {}} />;
}

globalThis.remoteMvpProbe = async () => {
  await i18n.use(initReactI18next).init({
    lng: "en",
    fallbackLng: "en",
    resources: await loadRendererResources("en"),
    interpolation: { escapeValue: false },
  });
  useAppStore.setState({ sessions: [], activeSessionId: undefined, selectingSessionId: undefined, messages: [], retainedSessionIds: [], retainedTranscripts: {}, sessionHistory: {}, sessionMeta: {}, runningSessions: {}, pendingPlans: {}, pendingPermissions: {}, pendingAsks: {}, planningStates: {}, providers: [provider], workspace: { path: "/local/private", name: "Local only" }, activeProjectPath: "/local/private", page: "settings", settings: { defaultMode: "agent" } });
  ensureLiveSubagentsSubscribed();
  const appListeners = new Map([...listeners].map(([channel, group]) => [channel, [...group]]));
  const assertUnmounted = surface => {
    assert(listeners.size === appListeners.size, `${surface} changed the subscribed channels`);
    for (const [channel, expected] of appListeners) {
      const actual = listeners.get(channel);
      assert(actual?.size === expected.length && expected.every(listener => actual.has(listener)),
        `${surface} changed the app listeners on ${channel}`);
    }
  };
  const unsubscribe = subscribeRemoteInteractions();
  const root = createRoot(document.getElementById("root"));
  root.render(<Fixture />);
  await until(() => button(`${session.title} · ${session.remoteWorkspaceLabel}`) && !document.querySelector('[aria-busy="true"]'), "history never loaded");
  for (const [locale, { remote }] of Object.entries(catalogs)) {
    await applyAppLanguage(locale);
    await until(() => button(remote.reconnect) && button(remote.refresh), `remote actions did not switch to ${locale}`);
    assert(!button(remote.sync) && !button(remote.create), "legacy history exposes remote model or project creation");
  }
  await applyAppLanguage("en");
  assert(!calls.some(call => call.channel === IPC.invoke.remoteHostProjects || call.channel === IPC.invoke.remoteHostSyncProviders), "history fetched project or model state");
  button(`${session.title} · ${session.remoteWorkspaceLabel}`).click();
  await until(() => document.querySelector(".chat-surface"), "existing session did not open");
  assert(useAppStore.getState().workspace.path === "/local/private", "remote selection changed local workspace");
  const editor = document.querySelector(".composer-input");
  editor.textContent = "Inspect remote project";
  editor.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: "Inspect remote project" }));
  const send = () => document.querySelector('[aria-label="' + catalogs.en.chat.send + '"]');
  await until(() => send() && !send().disabled, "prompt input did not enable send");
  send().click();
  await until(() => calls.some(call => call.channel === IPC.invoke.agentPrompt) && document.querySelector(".composer-input").textContent === "", "send did not finish");
  const permission = { sessionId: session.id, requestId: `${session.id}#racp-approval:one`, toolCallId: "", toolName: "Bash", argsPreview: null, reason: "Run fixture command", risk: "medium" };
  emit({ kind: "snapshot", sessionId: session.id, permissions: [permission], asks: [] });
  await until(() => button(catalogs.en.permission.allowOnce) && !button(catalogs.en.permission.allowOnce).disabled, "approval was not ready");
  assert(document.querySelector(".permission-card").textContent.includes(permission.reason), "approval summary is not visible");
  button(catalogs.en.permission.allowOnce).click();
  await until(() => !document.querySelector(".permission-card"), "approval card did not clear");
  assert(calls.some(call => call.channel === IPC.invoke.toolResolvePermission && call.input.decision === "allow-once"), "approval was not routed");
  emit({ kind: "snapshot", sessionId: session.id, permissions: [permission], asks: [] });
  await until(() => document.querySelector(".permission-card"), "recovery card was not restored");
  emit({ kind: "resolved", sessionId: session.id, requestKind: "permission", requestId: permission.requestId });
  await until(() => !document.querySelector(".permission-card"), "peer resolution left a stale card");
  let reconnectFailed = false;
  try { await api.reconnectRemoteHost(host.hostKey); } catch { reconnectFailed = true; }
  assert(reconnectFailed, "reconnect failure was not observable");
  await api.reconnectRemoteHost(host.hostKey);
  assert(reconnects === 2, "reconnect retry did not recover");
  assert(calls.filter(call => call.channel === IPC.invoke.agentPrompt).length === 1, "reconnect replayed a prompt");
  assert(!calls.some(call => [IPC.invoke.projectActivate, IPC.invoke.sessionConfigure].includes(call.channel)), "remote UI called a local workspace/model operation");
  root.unmount(); unsubscribe();
  assertUnmounted("remote chat");

  const settingsRoot = createRoot(document.getElementById("root"));
  settingsRoot.render(<RemoteHostsPage />);
  await until(() => document.querySelector(".settings-remote-host-list")?.getAttribute("aria-busy") === "false", "remote hosts did not load");
  const addActions = document.querySelector(".settings-remote-host-add-actions");
  const hostList = document.querySelector(".settings-remote-host-list");
  const sshAction = document.getElementById("remote-host-add-ssh");
  const pairAction = document.getElementById("remote-host-add-pair");
  const dialog = () => document.querySelector('.settings-remote-host-add-dialog[role="dialog"]');
  const sshPanel = () => dialog()?.querySelector("#remote-host-add-panel-ssh");
  const pairPanel = () => dialog()?.querySelector("#remote-host-add-panel-pair");
  const settingsLabels = () => catalogs[i18n.language].settings.remoteHosts;
  const inputFor = (panel, key) => [...(panel?.querySelectorAll("input") ?? [])]
    .find(field => field.getAttribute("aria-label") === settingsLabels()[key]);
  const cancelButton = panel => panel?.querySelector('.settings-remote-host-form-actions button[type="button"]');
  assert(addActions && hostList && sshAction && pairAction && !dialog(), "Add actions or initial inventory state are missing");
  assert(addActions.compareDocumentPosition(hostList) & Node.DOCUMENT_POSITION_FOLLOWING, "Add actions should precede the inventory");
  assert(sshAction.getAttribute("aria-haspopup") === "dialog" && pairAction.getAttribute("aria-haspopup") === "dialog", "Add actions are not dialog triggers");

  sshAction.click();
  await until(() => dialog() && sshPanel() && !sshPanel().hidden, "SSH action did not open its dialog form");
  assert(dialog().getAttribute("aria-modal") === "true", "SSH form is not modal");
  await waitForFocus(inputFor(sshPanel(), "fieldLabel"), "SSH dialog did not focus its first field");
  cancelButton(sshPanel()).click();
  await until(() => !dialog(), "Cancel did not close the SSH dialog");
  await waitForFocus(sshAction, "Closing SSH dialog did not restore trigger focus");

  pairAction.click();
  await until(() => dialog() && pairPanel() && !pairPanel().hidden, "Pair action did not open its dialog form");
  assert(sshPanel().hidden, "SSH form remained exposed in the Pair dialog");
  const pairLabel = () => inputFor(pairPanel(), "fieldLabel");
  const pairUrl = () => inputFor(pairPanel(), "fieldUrl");
  const pairToken = () => inputFor(pairPanel(), "fieldPairingToken");
  assert(pairLabel() && pairUrl() && pairToken(), "Pair form fields are missing");
  type(pairLabel(), "Fixture host");
  type(pairUrl(), "ws://127.0.0.1:4000");
  type(pairToken(), "ppt1.fixture-token");
  pairPanel().querySelector('button[type="submit"]').click();
  await until(() => !dialog() && calls.some(call => call.channel === IPC.invoke.remoteHostPair), "successful pairing did not close the dialog");
  await waitForFocus(pairAction, "Pair success did not restore trigger focus");
  await applyAppLanguage("zh-CN");
  const localizedPairAction = catalogs["zh-CN"].settings.remoteHosts.addPair;
  await until(
    () => pairAction.textContent.trim() === localizedPairAction,
    `Pair action did not localize in ${i18n.language}: ${pairAction.textContent.trim()}`,
  );
  assert(pairAction.getAttribute("aria-haspopup") === "dialog", "Pair action lost dialog semantics after locale change");

  pairAction.click();
  await until(() => dialog() && pairPanel() && !pairPanel().hidden, "Pair dialog did not reopen");
  assert(pairLabel().value === "", "Successful pairing retained the previous draft");
  type(pairLabel(), "Discarded draft");
  cancelButton(pairPanel()).click();
  await until(() => !dialog(), "Cancel did not close the Pair dialog");
  pairAction.click();
  await until(() => dialog() && pairPanel() && !pairPanel().hidden, "Pair dialog did not reopen after cancel");
  assert(pairLabel().value === "", "Cancel retained the Pair draft");
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  await until(() => !dialog(), "Escape did not close the Pair dialog");
  await waitForFocus(pairAction, "Escape did not restore Pair trigger focus");

  const passwordModeAction = () => [...(sshPanel()?.querySelectorAll("button") ?? [])]
    .find(action => action.textContent.trim() === settingsLabels().sshAuthPassword);
  const sshPasswordInput = () => inputFor(sshPanel(), "sshPassword");
  sshAction.click();
  await until(() => dialog() && sshPanel() && !sshPanel().hidden, "SSH dialog did not reopen");
  passwordModeAction().click();
  await until(() => sshPasswordInput(), "SSH password field did not appear");
  type(sshPasswordInput(), "temporary-fixture-password");
  cancelButton(sshPanel()).click();
  await until(() => !dialog(), "Cancel did not close the SSH password dialog");
  sshAction.click();
  await until(() => dialog() && sshPanel() && !sshPanel().hidden, "SSH password dialog did not reopen");
  passwordModeAction().click();
  await until(() => sshPasswordInput(), "SSH password field did not reopen");
  assert(sshPasswordInput().value === "", "Cancel retained the SSH password draft");
  type(sshPasswordInput(), "temporary-backdrop-password");
  const backdrop = document.querySelector(".settings-remote-host-add-overlay");
  for (const event of ["pointerdown", "pointerup", "click"]) {
    backdrop.dispatchEvent(new PointerEvent(event, { bubbles: true, pointerId: 1, isPrimary: true, button: 0 }));
  }
  await until(() => !dialog(), "Backdrop click did not close the dialog");
  await waitForFocus(sshAction, "Backdrop dismissal did not restore SSH trigger focus");
  sshAction.click();
  await until(() => dialog() && sshPanel() && !sshPanel().hidden, "SSH dialog did not reopen after backdrop dismissal");
  passwordModeAction().click();
  await until(() => sshPasswordInput(), "SSH password field did not reopen after backdrop dismissal");
  assert(sshPasswordInput().value === "", "Backdrop dismissal retained the SSH password draft");
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  await until(() => !dialog(), "Escape did not close the SSH dialog");
  await waitForFocus(sshAction, "Final Escape did not restore SSH trigger focus");
  settingsRoot.unmount();
  assertUnmounted("remote hosts page");
  await applyAppLanguage("en");
  const skillsRoot = createRoot(document.getElementById("root"));
  useAppStore.setState({ workspace: { path: "/local", name: "Local" } });
  skillsRoot.render(<AgentSkillsPage />);
  const row = name => [...document.querySelectorAll(".agent-capability-row")].find(item => item.textContent.includes(name));
  await until(() => row("Local fixture"), "local project not loaded");
  document.querySelector(".agent-capability-project-picker button").click();
  await until(() => button(remoteGroup.name), "SSH project missing from project picker");
  button(remoteGroup.name).click();
  await until(() => document.body.textContent.includes(i18n.t("settings.remoteSkillsUpgrade")), "missing Host upgrade guidance");
  assert(row("Global fixture") && !row("Local fixture"), "remote failure hid globals or retained local project rows");
  button(i18n.t("settings.remoteSkillsRetry")).click();
  await until(() => row("SSH skill"), "remote retry did not recover");
  assert(document.body.textContent.includes("/srv/remote/.agents/skills"), "remote directory not shown");
  assert(!row("SSH skill").querySelector("button") && row("Global fixture").querySelector("button"), "wrong row permissions");
  document.querySelectorAll(".agent-capability-segment-btn")[2].click();
  await until(() => !row("Global fixture"), "project filter not applied");
  assert(!button(i18n.t("settings.newSkill")) && !button(i18n.t("settings.importSkillFile")), "remote project offers local writes");
  button(i18n.t("settings.remoteSkillsRefresh")).click();
  await until(() => skillAttempts === 3 && !row("SSH skill"), "refresh did not enter loading state");
  document.querySelector(".agent-capability-project-picker button").click();
  await until(() => button(otherGroup.name), "second host missing");
  button(otherGroup.name).click();
  await until(() => document.body.textContent.includes(i18n.t("settings.skillsEmpty")), "missing remote empty state");
  lateList.resolve();
  button(i18n.t("settings.remoteSkillsRefresh")).click();
  await until(() => row("Second skill"), "second host did not refresh");
  assert(!row("SSH skill"), "late result crossed remote project boundaries");
  skillsRoot.unmount();
  assertUnmounted("skill page");
  return { ok: true, scenarios: ["remote skills read-only and retry", "remote actions in every locale", "history without model transfer", "open", "send", "approve", "peer resolution", "reconnect without replay", "local isolation", "Add actions precede inventory", "SSH and Pair dialog flows", "success and cancel clear drafts", "Escape and backdrop dismissal", "focus restoration", "cleanup"] };
};
