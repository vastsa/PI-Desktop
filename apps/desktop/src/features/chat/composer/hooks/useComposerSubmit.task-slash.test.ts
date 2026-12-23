import { describe, expect, it, vi } from "vitest";
import { HOME_DRAFT_KEY, draftKeyForSession } from "../../../../lib/composer-draft-cache";

vi.mock("../../../../hooks/use-composer-autocomplete", () => ({
  resolveComposerCommand: vi.fn(async (name: string) => {
    if (name === "plan") {
      return {
        status: "found",
        command: { id: "builtin.task.plan", name: "plan", kind: "builtin" },
      };
    }
    if (name === "goal") {
      return {
        status: "found",
        command: { id: "builtin.task.goal", name: "goal", kind: "builtin" },
      };
    }
    return { status: "not_found" };
  }),
}));

vi.mock("../../../../lib/commands", () => ({
  runExtensionCommand: vi.fn(),
  runPaletteCommand: vi.fn(),
}));

import { useComposerSubmit } from "./useComposerSubmit";

describe("useComposerSubmit task slash commands with body", () => {
  it.each([true, false])("uses adopted paths for /goal history or retry (accepted=%s)", async accepted => {
    const value = "/goal check \uE001";
    const file = { kind: "file" as const, token: "\uE001", path: "pi-draft:file", name: "note.txt" };
    const saved = { ...file, path: "/scratch/new/note.txt" };
    const restoreDraftForKey = vi.fn();
    const recordHistory = vi.fn();
    const controller = useComposerSubmit({
      value, draftKey: HOME_DRAFT_KEY, activeSessionId: undefined, modelReady: true,
      sendBlocked: false, invalidateComposerTransforms: vi.fn(), pasting: false,
      activeFileReferences: [{ ...file, id: "file", sessionId: "" }],
      t: ((key: string) => key) as never,
      sendPrompt: async (_content, snapshot, _session, onAccepted) => {
        if (!snapshot) throw new Error("missing task draft");
        snapshot.fileReferences = [snapshot.fileReferences[0], saved];
        if (accepted) onAccepted?.("new");
        return accepted;
      },
      steerPrompt: vi.fn(async () => true), sendQueuedNow: vi.fn(async () => undefined),
      queuedPrompts: [], showToast: vi.fn(), recordHistory,
      draft: {
        ref: { current: null }, draftSnapshot: text => ({ text, fileReferences: [file] }),
        draftRevision: () => 1, clearDraftForKey: vi.fn(), restoreDraftForKey,
      },
    });
    await controller.submit();
    const snapshot = { text: value, fileReferences: [saved] };
    if (accepted) expect(recordHistory).toHaveBeenCalledWith(snapshot, "new");
    else expect(restoreDraftForKey).toHaveBeenCalledWith(HOME_DRAFT_KEY, snapshot);
  });

  it("clears the session draft using the pre-strip submittedDraft rather than taskSnapshot", async () => {
    const rawInput = "/plan 重构登录流程";
    const clearDraftForKey = vi.fn();
    const sendPrompt = vi.fn(async (_content, _draft, _sid, onAccepted?: (id: string) => void) => {
      onAccepted?.("sess-1");
      return true;
    });

    const controller = useComposerSubmit({
      value: rawInput,
      draftKey: draftKeyForSession("sess-1"),
      activeSessionId: "sess-1",
      modelReady: true,
      sendBlocked: false,
      invalidateComposerTransforms: vi.fn(),
      pasting: false,
      activeFileReferences: [],
      t: ((key: string) => key) as never,
      sendPrompt,
      steerPrompt: vi.fn(async () => true),
      sendQueuedNow: vi.fn(async () => undefined),
      queuedPrompts: [],
      showToast: vi.fn(),
      draft: {
        ref: { current: null },
        draftSnapshot: (text: string) => ({ text: text.trim(), fileReferences: [] }),
        draftRevision: () => 7,
        clearDraftForKey,
        restoreDraftForKey: vi.fn(),
      },
    });

    await controller.submit(false);

    expect(sendPrompt).toHaveBeenCalledTimes(1);
    expect(sendPrompt.mock.calls[0]?.[0]).toBe("重构登录流程");
    expect(sendPrompt.mock.calls[0]?.[1]).toMatchObject({
      text: "重构登录流程",
      fileReferences: [{ kind: "task", path: "plan" }],
    });

    expect(clearDraftForKey).toHaveBeenCalledWith(
      draftKeyForSession("sess-1"),
      7,
      { text: rawInput, fileReferences: [] },
    );
  });

  it("clears both HOME_DRAFT_KEY and the materialized session draft on /goal with body", async () => {
    const rawInput = "/goal 完成发布检查";
    const clearDraftForKey = vi.fn();
    const sendPrompt = vi.fn(async (_content, _draft, _sid, onAccepted?: (id: string) => void) => {
      onAccepted?.("sess-new");
      return true;
    });

    const controller = useComposerSubmit({
      value: rawInput,
      draftKey: HOME_DRAFT_KEY,
      activeSessionId: undefined,
      modelReady: true,
      sendBlocked: false,
      invalidateComposerTransforms: vi.fn(),
      pasting: false,
      activeFileReferences: [],
      t: ((key: string) => key) as never,
      sendPrompt,
      steerPrompt: vi.fn(async () => true),
      sendQueuedNow: vi.fn(async () => undefined),
      queuedPrompts: [],
      showToast: vi.fn(),
      draft: {
        ref: { current: null },
        draftSnapshot: (text: string) => ({ text: text.trim(), fileReferences: [] }),
        draftRevision: () => 3,
        clearDraftForKey,
        restoreDraftForKey: vi.fn(),
      },
    });

    await controller.submit(false);

    expect(sendPrompt).toHaveBeenCalledTimes(1);
    expect(sendPrompt.mock.calls[0]?.[0]).toBe("完成发布检查");
    expect(sendPrompt.mock.calls[0]?.[1]).toMatchObject({
      text: "完成发布检查",
      fileReferences: [{ kind: "task", path: "goal" }],
    });

    expect(clearDraftForKey).toHaveBeenNthCalledWith(
      1,
      HOME_DRAFT_KEY,
      3,
      { text: rawInput, fileReferences: [] },
    );
    expect(clearDraftForKey).toHaveBeenNthCalledWith(
      2,
      draftKeyForSession("sess-new"),
    );
  });
});
