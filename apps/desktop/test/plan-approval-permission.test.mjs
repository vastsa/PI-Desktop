import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const require = createRequire(import.meta.url);
const source = path => readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");
const compile = text => ts.transpileModule(text, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText;

function harness(permissionMode, defaultPermissionMode = "ask", remembered = "ask", options = {}) {
  const preferences = { exports: {} };
  vm.runInNewContext(compile(source("lib/plan-approval-preferences.ts")), {
    exports: preferences.exports,
    localStorage: { getItem: () => remembered, setItem: () => {} },
  });
  const session = { id: "owner", mode: "agent", permissionMode };
  const resolutions = [];
  const state = {
    activeSessionId: "other",
    sessions: [session, { id: "other", permissionMode: "ask" }],
    settings: { defaultPermissionMode },
    resolvePlan: async resolution => {
      resolutions.push(resolution);
      if (options.onResolvePlan) return options.onResolvePlan(resolution);
      if (resolution.action === "approve") {
        session.mode = "agent";
        session.permissionMode = resolution.targetPermissionMode;
      }
    },
  };
  const store = selector => selector(state);
  store.getState = () => state;
  const hooks = [];
  let cursor = 0;
  const effects = [];
  const component = { exports: {} };
  vm.runInNewContext(compile(source("components/PlanApprovalBar.tsx")), {
    exports: component.exports,
    require: id => {
      if (id === "react") return {
        useState: initial => {
          const index = cursor++;
          if (!(index in hooks)) hooks[index] = typeof initial === "function" ? initial() : initial;
          return [hooks[index], value => { hooks[index] = value; }];
        },
        useRef: initial => {
          const index = cursor++;
          if (!(index in hooks)) hooks[index] = { current: initial };
          return hooks[index];
        },
        useEffect: effect => effects.push(effect),
      };
      if (id === "react-i18next") return { useTranslation: () => ({ t: key => key }) };
      if (id.endsWith("/app-store")) return { useAppStore: store };
      if (id.endsWith("/plan-approval-preferences")) return preferences.exports;
      if (id.endsWith("/plan-mode-state")) return { PLAN_APPROVAL_DEFAULT_MODE: "ask" };
      if (id === "react/jsx-runtime") return require(id);
      return {};
    },
  });
  let currentProposal = { id: "proposal", sessionId: session.id, turnId: "turn", toolCallId: "call", version: 1, kind: "plan", title: "Synthetic plan", status: "pending" };
  const render = (nextProposal = currentProposal) => {
    currentProposal = nextProposal;
    cursor = 0;
    return component.exports.PlanApprovalBar({ proposal: currentProposal });
  };
  const flushEffects = () => { effects.splice(0).forEach(effect => effect()); };
  return {
    session, resolutions, proposal: currentProposal, render, flushEffects,
    mount: () => { session.mode = "plan"; render(); flushEffects(); return render(); },
  };
}

function find(node, predicate) {
  if (!node) return;
  if (predicate(node)) return node;
  for (const child of [node.props?.children].flat()) {
    const match = find(child, predicate);
    if (match) return match;
  }
  // AnchoredMenu renders the approval button through its trigger callback.
  if (node.props?.trigger) return find(node.props.trigger(null), predicate);
}

test("Agent bypass survives Plan submission and approval in the owning session", async () => {
  const h = harness("auto");
  const tree = h.mount();
  const button = find(tree, node => node.props?.className === "plan-approval-approve-main");
  await button.props.onClick();
  assert.equal(h.resolutions[0].targetPermissionMode, "auto");
  assert.equal(button.props["aria-label"], "plan.approveAuto");
  assert.equal(h.session.mode, "agent");
  assert.equal(h.session.permissionMode, "auto");
});

test("approval follows session overrides and inherited settings, ignoring another session's remembered choice", async () => {
  for (const [permissionMode, globalMode, remembered, expected] of [
    ["ask", "auto", "auto", "ask"],
    ["accept-edits", "auto", "ask", "accept-edits"],
    ["inherit", "auto", "ask", "auto"],
    ["inherit", "accept-edits", "auto", "accept-edits"],
    ["inherit", "ask", "auto", "ask"],
    [undefined, undefined, "auto", "ask"],
  ]) {
    const h = harness(permissionMode, globalMode, remembered);
    const tree = h.mount();
    await find(tree, node => node.props?.className === "plan-approval-approve-main").props.onClick();
    assert.equal(h.resolutions[0].targetPermissionMode, expected);
    assert.equal(h.session.permissionMode, expected);
  }
});

test("an explicit approval choice still changes the execution permission", async () => {
  const h = harness("auto");
  const tree = h.mount();
  await find(tree, node => node.props?.["data-approval-mode"] === "ask").props.onClick();
  assert.equal(h.resolutions[0].targetPermissionMode, "ask");
  assert.equal(h.session.permissionMode, "ask");
});

test("reject does not send or change the session permission", async () => {
  const h = harness("auto");
  const tree = h.mount();
  await find(tree, node => node.props?.className === "plan-approval-reject").props.onClick();
  assert.equal(h.resolutions[0].action, "reject");
  assert.equal("targetPermissionMode" in h.resolutions[0], false);
  assert.equal(h.session.permissionMode, "auto");
  assert.equal(h.session.mode, "plan");
});

test("fileModified confirmation state is bound to proposal identity and drops on proposal switch or stale async response", async () => {
  let resolveSecond;
  let callIndex = 0;
  const h = harness("ask", "ask", "ask", {
    onResolvePlan: () => {
      callIndex += 1;
      if (callIndex === 1) {
        return {
          ok: false,
          fileModified: {
            relativePath: ".pi/plan/one.md",
            expectedSha256: "old-sha",
            currentSha256: "modified-sha-1",
          },
        };
      }
      if (callIndex === 2) {
        return new Promise(resolve => { resolveSecond = resolve; });
      }
      return { ok: true };
    },
  });

  const flushMicrotasks = () => new Promise(resolve => setImmediate(resolve));

  // 1. Trigger fileModified on proposal-1 -> banner renders with proposal-1's hash.
  let tree = h.mount();
  find(tree, node => node.props?.className === "plan-approval-approve-main").props.onClick();
  await flushMicrotasks();
  tree = h.render();
  assert.ok(find(tree, node => node.props?.["data-testid"] === "plan-file-modified-banner"));

  // 2. Switch to proposal-2 BEFORE effects even flush -> banner disappears immediately!
  const proposal2 = { ...h.proposal, id: "proposal-2", version: 2, title: "Second plan" };
  tree = h.render(proposal2);
  assert.equal(find(tree, node => node.props?.["data-testid"] === "plan-file-modified-banner"), undefined);
  h.flushEffects();

  // 3. Start an async approval on proposal-2, switch to proposal-3 while in-flight,
  //    then let proposal-2 return fileModified -> proposal-3 must NOT show proposal-2's banner.
  find(tree, node => node.props?.className === "plan-approval-approve-main").props.onClick();
  const proposal3 = { ...h.proposal, id: "proposal-3", version: 3, title: "Third plan" };
  tree = h.render(proposal3);
  h.flushEffects();
  resolveSecond({
    ok: false,
    fileModified: {
      relativePath: ".pi/plan/two.md",
      expectedSha256: "sha-2",
      currentSha256: "stale-sha-2",
    },
  });
  await flushMicrotasks();
  tree = h.render(proposal3);
  assert.equal(find(tree, node => node.props?.["data-testid"] === "plan-file-modified-banner"), undefined);

  // 4. Approving proposal-3 sends no stale acknowledgeModifiedSha256.
  find(tree, node => node.props?.className === "plan-approval-approve-main").props.onClick();
  await flushMicrotasks();
  const lastResolution = h.resolutions.at(-1);
  assert.equal(lastResolution.proposalId, "proposal-3");
  assert.equal("acknowledgeModifiedSha256" in lastResolution, false);
});
