import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./experts-api", () => ({
  expertsApi: {
    listLatest: vi.fn(),
    resolve: vi.fn(),
    resolveConfirmation: vi.fn(),
    listConfirmations: vi.fn(),
    enterPlan: vi.fn(),
    exitPlan: vi.fn(),
    startGoal: vi.fn(),
  },
}));

import { expertsApi } from "./experts-api";
import { mergeConfirmations, useExpertsStore } from "./experts-store";
import { isExpertRelevantPluginChange } from "./experts-sync";
import {
  resolveAllowedBaseModes,
  resolveSessionTaskSlotKind,
  selectVisibleExpertConfirmation,
} from "./useComposerExpertState";
import type { ExpertCatalogEntry, ExpertConfirmationRequest } from "@pi-desktop/shared";

const sampleExpert: ExpertCatalogEntry = {
  pluginId: "acme.rust",
  pluginName: "Acme Rust",
  expertId: "rust-reviewer",
  label: "Rust Reviewer",
  description: "Strict Rust expert",
  latestVersion: "2.0.0",
  versions: ["1.0.0", "2.0.0"],
  baseModes: { allowed: ["agent"], preferred: "agent" },
};

const ptcExpert: ExpertCatalogEntry = {
  pluginId: "acme.ptc",
  pluginName: "Acme PTC",
  expertId: "ptc-auditor",
  label: "PTC Auditor",
  description: "PTC-only expert",
  latestVersion: "1.0.0",
  versions: ["1.0.0"],
  baseModes: { allowed: ["ptc"], preferred: "ptc" },
};

function makeConfirmation(
  overrides: Partial<ExpertConfirmationRequest> = {},
): ExpertConfirmationRequest {
  return {
    confirmationId: "c-1",
    sessionId: "s-1",
    turnId: "t-1",
    checkId: "perf",
    pluginId: "acme.rust",
    expertId: "rust-reviewer",
    expertLabel: "Rust Reviewer",
    expertVersion: "2.0.0",
    kind: "expert_confirmation",
    title: "Latency above target",
    summary: "230ms > 200ms",
    actions: [{ id: "accept", label: "Accept", variant: "primary" }],
    status: "pending",
    createdAt: "2026-12-18T00:00:00Z",
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("useExpertsStore (D2, D6, D8)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useExpertsStore.setState({
      catalog: [],
      catalogProjectPath: null,
      resolutions: {},
      confirmationsBySession: {},
      dismissedInterruptedBySession: {},
      draft: {
        active: false,
        scope: { kind: "temporary" },
        isolated: false,
        baseMode: "agent",
        selectedExpert: null,
      },
    });
  });

  it("manages pure in-memory New Task Draft across entry points without losing selection", () => {
    const store = useExpertsStore.getState();
    store.openDraft({ kind: "project", projectPath: "/proj/a" }, { defaultBaseMode: "ptc" });
    expect(useExpertsStore.getState().draft).toMatchObject({
      active: true,
      scope: { kind: "project", projectPath: "/proj/a" },
      baseMode: "ptc",
      isolated: false,
    });

    // Selecting an Expert restricted to `agent` automatically aligns Draft baseMode.
    store.setDraftExpert(sampleExpert);
    expect(useExpertsStore.getState().draft.baseMode).toBe("agent");
    expect(useExpertsStore.getState().draft.selectedExpert).toEqual({
      pluginId: "acme.rust",
      expertId: "rust-reviewer",
      boundVersion: "2.0.0",
    });

    // Leaving draft (e.g. clicking session1) keeps selected Expert & baseMode in memory.
    store.leaveDraft();
    expect(useExpertsStore.getState().draft.active).toBe(false);
    expect(useExpertsStore.getState().draft.selectedExpert?.expertId).toBe("rust-reviewer");

    // Re-opening New Task from Temporary entry point switches scope & clears isolated.
    store.setDraftIsolated(true);
    store.openDraft({ kind: "temporary" });
    expect(useExpertsStore.getState().draft).toMatchObject({
      active: true,
      scope: { kind: "temporary" },
      isolated: false,
    });
    expect(useExpertsStore.getState().draft.selectedExpert?.expertId).toBe("rust-reviewer");

    // First send atomically clears draft selection and resets to default baseMode.
    store.clearDraftAfterSend("ptc");
    expect(useExpertsStore.getState().draft).toMatchObject({
      active: false,
      selectedExpert: null,
      baseMode: "ptc",
    });
  });

  it("tracks pending, resolved, and interrupted Expert confirmations", () => {
    const store = useExpertsStore.getState();
    const pending: ExpertConfirmationRequest = {
      confirmationId: "c-1",
      sessionId: "s-1",
      turnId: "t-1",
      checkId: "perf",
      pluginId: "acme.rust",
      expertId: "rust-reviewer",
      expertLabel: "Rust Reviewer",
      expertVersion: "2.0.0",
      kind: "expert_confirmation",
      title: "Latency above target",
      summary: "230ms > 200ms",
      actions: [{ id: "accept", label: "Accept", variant: "primary" }],
      status: "pending",
      createdAt: "2026-12-18T00:00:00Z",
    };

    store.upsertConfirmation(pending);
    expect(useExpertsStore.getState().hasPendingConfirmation("s-1")).toBe(true);

    store.markConfirmationResolved("s-1", "c-1", "resolved", "accept", "Looks good");
    expect(useExpertsStore.getState().hasPendingConfirmation("s-1")).toBe(false);
    const updated = useExpertsStore.getState().confirmationsBySession["s-1"]?.[0];
    expect(updated?.status).toBe("resolved");
    expect(updated?.selectedActionId).toBe("accept");
    expect(updated?.note).toBe("Looks good");

    // Interrupted confirmations from restart never block Steer.
    store.upsertConfirmation({ ...pending, confirmationId: "c-2", status: "interrupted" });
    expect(useExpertsStore.getState().hasPendingConfirmation("s-1")).toBe(false);
  });

  it("loads latest catalog and read-only session resolution status", async () => {
    vi.mocked(expertsApi.listLatest).mockResolvedValue([sampleExpert]);
    vi.mocked(expertsApi.resolve).mockResolvedValue({
      status: "unavailable",
      pluginId: "acme.rust",
      expertId: "rust-reviewer",
      boundVersion: "1.0.0",
      reason: "plugin_disabled",
    });

    await useExpertsStore.getState().refreshCatalog("/proj/a");
    expect(useExpertsStore.getState().catalog).toHaveLength(1);

    const status = await useExpertsStore.getState().refreshSessionExpert("s-hist", {
      pluginId: "acme.rust",
      expertId: "rust-reviewer",
      boundVersion: "1.0.0",
    });
    expect(status?.status).toBe("unavailable");
    expect(useExpertsStore.getState().resolutions["s-hist"]?.status).toBe("unavailable");
  });

  it("discards out-of-order catalog responses and preserves catalog on transient failure", async () => {
    const first = deferred<ExpertCatalogEntry[]>();
    const second = deferred<ExpertCatalogEntry[]>();
    vi.mocked(expertsApi.listLatest)
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockRejectedValueOnce(new Error("transient IPC timeout"));

    const p1 = useExpertsStore.getState().refreshCatalog("/proj/a");
    const p2 = useExpertsStore.getState().refreshCatalog("/proj/b");

    // Newer call settles first, older stale call settles later and must be ignored.
    second.resolve([ptcExpert]);
    await p2;
    expect(useExpertsStore.getState().catalog).toEqual([ptcExpert]);
    expect(useExpertsStore.getState().catalogProjectPath).toBe("/proj/b");

    first.resolve([sampleExpert]);
    await p1;
    expect(useExpertsStore.getState().catalog).toEqual([ptcExpert]);
    expect(useExpertsStore.getState().catalogProjectPath).toBe("/proj/b");

    // Transient IPC error must NOT wipe existing catalog.
    await useExpertsStore.getState().refreshCatalog("/proj/b");
    expect(useExpertsStore.getState().catalog).toEqual([ptcExpert]);
  });

  it("preserves a scoped expert while browsing another project's history", async () => {
    const store = useExpertsStore.getState();
    const scope = { kind: "project", projectPath: "/proj/a" } as const;
    store.openDraft(scope);
    store.setDraftExpert(ptcExpert);
    store.leaveDraft();
    vi.mocked(expertsApi.listLatest).mockResolvedValueOnce([]).mockResolvedValueOnce([ptcExpert]);
    await store.refreshCatalog("/proj/b");
    expect(useExpertsStore.getState().catalog).toEqual([]);
    store.openDraft(scope);
    await store.refreshCatalog(scope.projectPath);
    expect(useExpertsStore.getState().draft.selectedExpert?.expertId).toBe(ptcExpert.expertId);
  });

  it("reconciles draft selectedExpert when catalog refresh removes or updates it", async () => {
    useExpertsStore.getState().openDraft({ kind: "project", projectPath: "/proj/a" });
    useExpertsStore.getState().setDraftExpert(sampleExpert);
    expect(useExpertsStore.getState().draft.selectedExpert?.boundVersion).toBe("2.0.0");

    // Updated latestVersion & allowed baseModes sync cleanly into the draft.
    const upgraded: ExpertCatalogEntry = {
      ...sampleExpert,
      latestVersion: "2.1.0",
      versions: ["1.0.0", "2.0.0", "2.1.0"],
      baseModes: { allowed: ["ptc"], preferred: "ptc" },
    };
    vi.mocked(expertsApi.listLatest).mockResolvedValueOnce([upgraded]);
    await useExpertsStore.getState().refreshCatalog("/proj/a");
    expect(useExpertsStore.getState().draft.selectedExpert?.boundVersion).toBe("2.1.0");
    expect(useExpertsStore.getState().draft.baseMode).toBe("ptc");

    // Plugin disabled/uninstalled while drafting -> clear dead draft selection.
    vi.mocked(expertsApi.listLatest).mockResolvedValueOnce([ptcExpert]);
    await useExpertsStore.getState().refreshCatalog("/proj/a");
    expect(useExpertsStore.getState().draft.selectedExpert).toBeNull();
  });

  it("merges confirmation snapshots without regressing terminal states or dropping live events, and rejects stale snapshots", async () => {
    const resolved = makeConfirmation({ confirmationId: "c-res", status: "resolved", selectedActionId: "accept" });
    const cancelled = makeConfirmation({ confirmationId: "c-can", status: "cancelled" });
    const interrupted = makeConfirmation({ confirmationId: "c-int", status: "interrupted" });
    const liveNew = makeConfirmation({ confirmationId: "c-live", status: "pending" });

    const merged = mergeConfirmations(
      [liveNew, resolved, cancelled, interrupted],
      [
        makeConfirmation({ confirmationId: "c-res", status: "pending" }),
        makeConfirmation({ confirmationId: "c-can", status: "pending" }),
        makeConfirmation({ confirmationId: "c-int", status: "pending" }),
        makeConfirmation({ confirmationId: "c-host", status: "interrupted" }),
      ],
    );

    expect(merged.map((c) => [c.confirmationId, c.status])).toEqual([
      ["c-live", "pending"],
      ["c-res", "resolved"],
      ["c-can", "cancelled"],
      ["c-int", "interrupted"],
      ["c-host", "interrupted"],
    ]);

    // Out-of-order refreshConfirmations snapshots are discarded by confirmSeqBySession.
    const slow = deferred<ExpertConfirmationRequest[]>();
    const fast = deferred<ExpertConfirmationRequest[]>();
    vi.mocked(expertsApi.listConfirmations)
      .mockReturnValueOnce(slow.promise)
      .mockReturnValueOnce(fast.promise);

    useExpertsStore.getState().upsertConfirmation(resolved);
    const pSlow = useExpertsStore.getState().refreshConfirmations("s-1");
    const pFast = useExpertsStore.getState().refreshConfirmations("s-1");

    fast.resolve([makeConfirmation({ confirmationId: "c-fast", status: "pending" })]);
    await pFast;
    expect(useExpertsStore.getState().confirmationsBySession["s-1"]?.map((c) => c.confirmationId)).toEqual([
      "c-res",
      "c-fast",
    ]);

    slow.resolve([makeConfirmation({ confirmationId: "c-stale", status: "pending" })]);
    await pSlow;
    expect(useExpertsStore.getState().confirmationsBySession["s-1"]?.map((c) => c.confirmationId)).toEqual([
      "c-res",
      "c-fast",
    ]);
  });

  it("prunes deleted sessions and discards their in-flight refreshes", async () => {
    const inFlight = deferred<ExpertConfirmationRequest[]>();
    vi.mocked(expertsApi.listConfirmations).mockReturnValueOnce(inFlight.promise);

    useExpertsStore.setState({
      resolutions: {
        "s-del": {
          status: "exact",
          pluginId: sampleExpert.pluginId,
          expertId: sampleExpert.expertId,
          version: "2.0.0",
          label: sampleExpert.label,
          baseModes: sampleExpert.baseModes,
        },
        "s-keep": null,
      },
      confirmationsBySession: {
        "s-del": [makeConfirmation({ sessionId: "s-del", status: "interrupted" })],
        "s-keep": [makeConfirmation({ sessionId: "s-keep", status: "pending" })],
      },
      dismissedInterruptedBySession: {
        "s-del": ["c-1"],
      },
    });

    const pendingRefresh = useExpertsStore.getState().refreshConfirmations("s-del");
    useExpertsStore.getState().pruneSession("s-del");

    expect("s-del" in useExpertsStore.getState().resolutions).toBe(false);
    expect("s-del" in useExpertsStore.getState().confirmationsBySession).toBe(false);
    expect("s-del" in useExpertsStore.getState().dismissedInterruptedBySession).toBe(false);
    expect("s-keep" in useExpertsStore.getState().resolutions).toBe(true);

    inFlight.resolve([makeConfirmation({ sessionId: "s-del", status: "pending" })]);
    await pendingRefresh;
    expect("s-del" in useExpertsStore.getState().confirmationsBySession).toBe(false);
  });

  it("governs interrupted confirmation visibility, dismissal, and turn-start auto-clear", () => {
    const interrupted = makeConfirmation({ confirmationId: "c-int", status: "interrupted" });
    const resolved = makeConfirmation({ confirmationId: "c-ok", status: "resolved" });
    const pending = makeConfirmation({ confirmationId: "c-pend", status: "pending" });

    // Surfaces interrupted when newest and not dismissed.
    expect(selectVisibleExpertConfirmation([interrupted, resolved], undefined)?.confirmationId).toBe("c-int");
    // Hidden when superseded by a newer resolved confirmation.
    expect(selectVisibleExpertConfirmation([resolved, interrupted], undefined)).toBeUndefined();
    // Pending always takes precedence over interrupted.
    expect(selectVisibleExpertConfirmation([interrupted, pending], ["c-int"])?.confirmationId).toBe("c-pend");

    // Store dismissal hides it; starting a new turn clears interrupted & dismissed state.
    useExpertsStore.getState().upsertConfirmation(interrupted);
    useExpertsStore.getState().dismissInterruptedConfirmation("s-1", "c-int");
    expect(
      selectVisibleExpertConfirmation(
        useExpertsStore.getState().confirmationsBySession["s-1"],
        useExpertsStore.getState().dismissedInterruptedBySession["s-1"],
      ),
    ).toBeUndefined();

    useExpertsStore.getState().clearInterruptedForSession("s-1");
    expect(useExpertsStore.getState().confirmationsBySession["s-1"]).toEqual([]);
    expect(useExpertsStore.getState().dismissedInterruptedBySession["s-1"]).toBeUndefined();
  });

  it("fails closed on allowedBaseModes while Expert resolution is missing or unavailable", () => {
    const bound = { pluginId: "acme.rust", expertId: "rust-reviewer", boundVersion: "2.0.0" };
    // Missing resolution -> falls back to catalog entry's baseModes.
    expect(
      resolveAllowedBaseModes({
        activeSession: { mode: "agent", expert: bound },
        resolution: undefined,
        draftBaseMode: "agent",
        catalog: [sampleExpert],
      }),
    ).toEqual({ allowed: ["agent"], preferred: "agent" });

    // Missing resolution & not in catalog -> fails closed to [activeBaseMode], never undefined.
    expect(
      resolveAllowedBaseModes({
        activeSession: { mode: "ptc", expert: bound },
        resolution: null,
        draftBaseMode: "agent",
        catalog: [],
      }),
    ).toEqual({ allowed: ["ptc"] });

    // Session without Expert -> unrestricted (undefined).
    expect(
      resolveAllowedBaseModes({
        activeSession: { mode: "agent", expert: null },
        resolution: null,
        draftBaseMode: "agent",
        catalog: [sampleExpert],
      }),
    ).toBeUndefined();
  });

  it("filters pluginChanged events strictly to expert-relevant reasons and resolves session task slots", () => {
    for (const reason of ["enable", "disable", "uninstall", "reload", "market.install", "market.applyUpdates", "hostRestart", "restore"]) {
      expect(isExpertRelevantPluginChange(reason)).toBe(true);
    }
    for (const noise of ["themes", "locale", "mcp", "skill", "subagent", "settings", "agentExtensions", undefined]) {
      expect(isExpertRelevantPluginChange(noise)).toBe(false);
    }
    expect(resolveSessionTaskSlotKind({ mode: "agent", task: { kind: "plan", phase: "writing" } }, null)).toBe("plan");
    expect(resolveSessionTaskSlotKind({ mode: "ptc", task: { kind: "goal", phase: "paused" } }, null)).toBe("goal");
    expect(resolveSessionTaskSlotKind({ mode: "agent", task: { kind: "goal", phase: "completed" } }, null)).toBeNull();
  });
});
