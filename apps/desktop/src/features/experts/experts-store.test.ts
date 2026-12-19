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
import { useExpertsStore } from "./experts-store";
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

describe("useExpertsStore (D2, D6, D8)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useExpertsStore.setState({
      catalog: [],
      catalogProjectPath: null,
      resolutions: {},
      confirmationsBySession: {},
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
});
