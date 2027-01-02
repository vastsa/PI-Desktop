import type { ContextCompactionRecord, UiMessage } from "@pi-desktop/shared";
import { describe, expect, it, vi } from "vitest";

import { DesktopAgentRuntime } from "./runtime.js";

import {
  readArchivedChainRows,
  readArchivedSessionHistory as restoreSessionHistory,
  readArchivedTaskIndex,
  readArchivedTaskRows,
  readArchivedUserPrompts,
} from "./session-history-archive.js";

const createdAt = "2026-10-08T00:00:00Z";
const row = (id: string, role: UiMessage["role"] = "assistant", content = id): UiMessage => ({
  id, role, content, createdAt, status: "complete",
});
const checkpoint = (id: string, throughMessageId: string): ContextCompactionRecord => ({
  id, throughMessageId, createdAt, summary: `Résumé ${id} 🧭`, tokensBefore: 123,
});
const attachmentContext = { supportsVision: false };

type Request = { id: string; messageLimit: number; messageBefore?: number; messageRevision: string | null };

function historyHost(
  rows: UiMessage[],
  options: {
    maxPage?: number;
    maxBytes?: number;
    compaction?: ContextCompactionRecord;
    revision?: string;
    afterFirstPage?: () => void;
    onContinuation?: () => void;
  } = {},
) {
  const requests: Request[] = [];
  return {
    requests,
    async call<T>(method: string, request: Request): Promise<T> {
      expect(method).toBe("session.get");
      expect(request.id).toBe("session-1");
      expect(request.messageLimit).toBeGreaterThan(0);
      expect(request).not.toHaveProperty("contentLimit");
      requests.push(request);
      if (request.messageBefore === undefined) expect(request.messageRevision).toBeNull();
      else options.onContinuation?.();
      const messageEnd = Math.min(request.messageBefore ?? rows.length, rows.length);
      const messageStart = Math.max(0, messageEnd - Math.min(request.messageLimit, options.maxPage ?? Infinity));
      const selected = rows.slice(messageStart, messageEnd);
      if (Buffer.byteLength(JSON.stringify(selected)) > (options.maxBytes ?? Infinity)) {
        throw Object.assign(new Error("response is too large"), { data: { errorCode: "LIMIT_EXCEEDED" } });
      }
      // First appearance controls position and the latest payload wins, as in host-core.
      const messages = [...new Map(selected.map((message) => [message.id, message])).values()];
      const session = { messages, messageStart, messageEnd, hasMoreBefore: messageStart > 0,
        compaction: options.compaction, messageRevision: options.revision ?? "original" };
      if (requests.length === 1) options.afterFirstPage?.();
      return { session } as T;
    },
  };
}

describe("cold session history restoration", () => {
  it("fixes the physical tail and preserves checkpoint boundaries, tool data and old delegation rows", async () => {
    const task: UiMessage = { ...row("task", "tool"), toolCallId: "chain-call", toolName: "Task", toolArgs: { task: "inspect" } };
    const delegate: UiMessage = { ...row("delegate"), parentToolCallId: "chain-call", agentName: "reviewer" };
    const carrier = row("carrier");
    const result: UiMessage = { ...row("tool", "tool", "旧結果 😉"), toolCallId: "read-call", toolName: "Read", toolResult: { text: "日本語 🧪" } };
    const original = row("repeated", "assistant", "old content");
    const latest = row("repeated", "assistant", "new content 😀");
    const prompt = row("current", "user", "continue");
    const previousPrompt = row("earlier", "user", prompt.content);
    const rows = [previousPrompt, original, task, delegate, carrier, result, latest, prompt];
    const active = checkpoint("checkpoint", carrier.id);
    const settings = {
      maxPage: 3,
      compaction: active,
      afterFirstPage() {
        rows.push(row("later"));
        settings.compaction = checkpoint("newer-checkpoint", "later");
      },
    };
    const host = historyHost(rows, settings);
    const restored = await restoreSessionHistory(host, "session-1", {
      attachmentContext, currentPrompt: prompt.content, userMessageId: prompt.id,
    });
    expect(restored).toEqual({ history: [previousPrompt, latest, task, delegate, carrier, result], compaction: active });
    expect(host.requests.map(({ messageBefore }) => messageBefore)).toEqual([undefined, 5, 2]);
    expect(host.requests.map(({ messageRevision }) => messageRevision)).toEqual([null, "original", "original"]);
  });

  it("sends the checkpoint, a tool pair split across pages, and the current prompt once on cold resume", async () => {
    const prompt = row("current-prompt", "user", "Continue with the file 🧭");
    const old = row("old-user", "user", "Work already covered by checkpoint");
    const carrier = row("carrier", "assistant", "Reading the file");
    const result: UiMessage = {
      ...row("result", "tool", "日本語の結果 🧪"), toolCallId: "read-call", toolName: "Read",
      toolArgs: { path: "fixture.txt" }, toolResult: { content: "日本語の結果 🧪" },
    };
    const compaction = checkpoint("active-checkpoint", carrier.id);
    const pages = historyHost([old, carrier, result, prompt], { maxPage: 2, compaction });
    const restored = await restoreSessionHistory(pages, "session-1", {
      attachmentContext, currentPrompt: prompt.content, userMessageId: prompt.id,
    });
    const requests: Array<Array<{ role: string; content?: unknown; tool_call_id?: string; tool_calls?: Array<{ id: string }> }>> = [];
    vi.stubGlobal("fetch", async (_url: unknown, init?: RequestInit) => {
      requests.push(JSON.parse(String(init?.body)).messages);
      return new Response(`data: ${JSON.stringify({ choices: [{ index: 0,
        delta: { content: "Cold request fixture accepted" }, finish_reason: "stop",
      }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    });
    const runtime = new DesktopAgentRuntime({
      ...restored,
      sessionId: "session-1", mode: "agent", thinkingLevel: "off",
      provider: {
        id: "fixture", name: "Fixture", modelId: "fixture", apiKey: "fixture",
        apiStyle: "chat_completions", baseUrl: "https://fixture.invalid/v1",
        supportsReasoning: false, supportedThinkingLevels: ["off"],
      },
      commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
      host: { async call<T>(method: string): Promise<T> {
        if (method === "tools.fileBatchCapabilities") return { version: 1, supported: false } as T;
        if (method === "session.appendMessage") return undefined as T;
        throw new Error(`Unexpected Host call: ${method}`);
      } },
      onEvent: () => {},
    });
    try {
      await runtime.prompt(prompt.content);
      expect(requests).toHaveLength(1);
      const messages = requests[0]!;
      const request = JSON.stringify(messages);
      expect(request).toContain(compaction.summary);
      expect(request).not.toContain(old.content);
      expect(request.split(prompt.content)).toHaveLength(2);
      const toolIndex = messages.findIndex((message) => message.role === "tool");
      expect(toolIndex).toBeGreaterThan(0);
      expect(messages[toolIndex]).toMatchObject({ tool_call_id: result.toolCallId });
      expect(JSON.stringify(messages[toolIndex])).toContain(result.content);
      expect(messages[toolIndex - 1]?.tool_calls).toEqual([expect.objectContaining({ id: result.toolCallId })]);
    } finally {
      try { await runtime.dispose(); } finally { vi.unstubAllGlobals(); }
    }
  });

  it("restores uncheckpointed Unicode history losslessly after reducing oversized pages", async () => {
    const rows = Array.from({ length: 30 }, (_, index) => row(`m${index}`, "assistant", "雪👋".repeat(90)));
    const host = historyHost(rows, { maxBytes: 2_000 });
    await expect(restoreSessionHistory(host, "session-1", { attachmentContext })).resolves.toEqual({ history: rows });
    expect(host.requests[1].messageLimit).toBeLessThan(host.requests[0].messageLimit);
    expect(host.requests.at(-1)?.messageBefore).toBeGreaterThan(0);
  });

  it("restores all archived task rows across pages above the former aggregate byte budget", async () => {
    const text = "界".repeat(350_000);
    const rows = Array.from({ length: 35 }, (_, index) => row(`task-${index}`, "user", `${index}:${text}`));
    const host = historyHost(rows, { maxPage: 8 });
    const restored = await readArchivedTaskRows(host, "session-1");
    expect(restored.map(message => message.id)).toEqual(rows.map(message => message.id));
    expect(restored[0]?.content).toBe(rows[0].content);
    expect(restored.at(-1)?.content).toBe(rows.at(-1)?.content);
  });

  it("explains a single unsendable page without retrying forever or returning partial context", async () => {
    const host = historyHost([row("m1", "assistant", "雪".repeat(1_000)), row("newest")], { maxBytes: 400 });
    await expect(restoreSessionHistory(host, "session-1", { attachmentContext })).rejects.toMatchObject({
      errorCode: "LIMIT_EXCEEDED", message: expect.stringMatching(/history.*single.message/i),
    });
    const singleReads = host.requests.filter(({ messageLimit }) => messageLimit === 1);
    expect(singleReads.map(({ messageBefore }) => messageBefore)).toEqual([undefined, 1]);
  });

  it("fails on a shortened history rather than skipping a cursor range", async () => {
    const rows = [row("m1"), row("m2"), row("m3")];
    const host = historyHost(rows, { maxPage: 1, afterFirstPage: () => { rows.length = 1; } });
    await expect(restoreSessionHistory(host, "session-1", { attachmentContext })).rejects.toMatchObject({ errorCode: "INTERNAL" });
  });

  it("rejects a same-length replacement between 32-row pages", async () => {
    const rows = Array.from({ length: 64 }, (_, index) => row(`row-${index}`, "user", "old"));
    const settings = { revision: "original", afterFirstPage() {
      rows.splice(0, rows.length, ...rows.map(message => ({ ...message, content: "new" })));
      settings.revision = "rewritten";
    } };
    const host = historyHost(rows, settings);
    await expect(readArchivedTaskRows(host, "session-1")).rejects.toMatchObject({ errorCode: "INTERNAL" });
    expect(host.requests.map(({ messageBefore, messageRevision }) => [messageBefore, messageRevision]))
      .toEqual([[undefined, null], [32, "original"]]);
  });

  it("restarts paging from the tail after a concurrent rewrite changes the window", async () => {
    const rows = Array.from({ length: 64 }, (_, index) => row(`row-${index}`, "user", "old"));
    const settings = {
      revision: "original",
      onContinuation() {
        if (settings.revision !== "original") return;
        // A settling parallel delegation rewrote a non-tail Task row between
        // pages, so host-core rejects the frozen window revision (#3111).
        rows.splice(0, rows.length, ...rows.map(message => ({ ...message, content: "new" })));
        settings.revision = "rewritten";
        throw Object.assign(new Error("transcript changed during history paging"), {
          errorCode: "SESSION_HISTORY_CHANGED",
          data: { errorCode: "SESSION_HISTORY_CHANGED" },
        });
      },
    };
    const host = historyHost(rows, settings);
    const restored = await readArchivedTaskRows(host, "session-1");
    expect(restored.map(message => message.id)).toEqual(rows.map(message => message.id));
    expect(restored.every(message => message.content === "new")).toBe(true);
    expect(host.requests.map(({ messageBefore, messageRevision }) => [messageBefore, messageRevision]))
      .toEqual([[undefined, null], [32, "original"], [undefined, null], [32, "rewritten"]]);
  });

  it("fails with the window-changed error after bounded restarts", async () => {
    const rows = Array.from({ length: 64 }, (_, index) => row(`row-${index}`, "user", `${index}`));
    const host = historyHost(rows, {
      onContinuation() {
        throw Object.assign(new Error("transcript changed during history paging"), {
          errorCode: "SESSION_HISTORY_CHANGED",
          data: { errorCode: "SESSION_HISTORY_CHANGED" },
        });
      },
    });
    await expect(readArchivedTaskRows(host, "session-1")).rejects.toMatchObject({
      errorCode: "SESSION_HISTORY_CHANGED",
    });
    // One tail plus one rejected continuation per attempt, three attempts.
    expect(host.requests).toHaveLength(6);
  });

  it("preserves the legacy tail exclusion without mistaking an automatic prompt for a user row", async () => {
    const last = row("latest-user", "user", "continue");
    const older = row("older-user", "user", last.content);
    await expect(restoreSessionHistory(historyHost([older, last]), "session-1", {
      attachmentContext, currentPrompt: last.content,
    })).resolves.toEqual({ history: [older] });
    await expect(restoreSessionHistory(historyHost([older, last]), "session-1", {
      attachmentContext, currentPrompt: last.content, hostStartedTurn: true,
    })).resolves.toEqual({ history: [older, last] });
  });

  it("drops redundant JSON-serialized content on archived child tool rows while preserving plain-text and non-equivalent rows", async () => {
    const structured = { content: [{ type: "text", text: "x".repeat(4096) }], details: { ok: true } };
    const reorderedJson = JSON.stringify({ details: { ok: true }, content: [{ text: "x".repeat(4096), type: "text" }] });
    const redundantRow: UiMessage = {
      ...row("child-redundant", "tool", JSON.stringify(structured)),
      toolCallId: "child-1",
      toolName: "Bash",
      parentToolCallId: "task-call-1",
      agentName: "worker",
      toolResult: structured,
    };
    const reorderedRow: UiMessage = {
      ...row("child-reordered", "tool", reorderedJson),
      toolCallId: "child-2",
      toolName: "Bash",
      parentToolCallId: "task-call-1",
      agentName: "worker",
      toolResult: structured,
    };
    const plainTextRow: UiMessage = {
      ...row("child-plain", "tool", "plain text summary"),
      toolCallId: "child-3",
      toolName: "Bash",
      parentToolCallId: "task-call-1",
      agentName: "worker",
      toolResult: structured,
    };
    const nonEquivalentRow: UiMessage = {
      ...row("child-diff", "tool", JSON.stringify({ content: [{ type: "text", text: "different" }] })),
      toolCallId: "child-4",
      toolName: "Bash",
      parentToolCallId: "task-call-1",
      agentName: "worker",
      toolResult: structured,
    };
    const topLevelTaskRow: UiMessage = {
      ...row("top-task", "tool", JSON.stringify(structured)),
      toolCallId: "task-call-1",
      toolName: "Task",
      toolResult: structured,
    };

    const host = historyHost([topLevelTaskRow, redundantRow, reorderedRow, plainTextRow, nonEquivalentRow]);
    const restored = await readArchivedTaskRows(host, "session-1");
    const byId = new Map(restored.map((message) => [message.id, message]));

    expect(byId.get("child-redundant")?.content).toBe("");
    expect(byId.get("child-redundant")?.toolResult).toEqual(structured);
    expect(byId.get("child-reordered")?.content).toBe("");
    expect(byId.get("child-reordered")?.toolResult).toEqual(structured);
    expect(byId.get("child-plain")?.content).toBe("plain text summary");
    expect(byId.get("child-diff")?.content).toBe(nonEquivalentRow.content);
    expect(byId.get("top-task")?.content).toBe(topLevelTaskRow.content);
    // Original persisted row objects are not mutated.
    expect(redundantRow.content).toBe(JSON.stringify(structured));
  });

  it("reads lightweight task index without retaining child toolResult bodies", async () => {
    const bigBody = "x".repeat(8_192);
    const readResult = { content: [{ type: "text", text: `line1\nline2\n${bigBody}` }] };
    const bashResult = { content: [{ type: "text", text: bigBody }] };
    const taskRow: UiMessage = {
      ...row("task-1", "tool", ""),
      toolCallId: "call-1",
      toolName: "Task",
      toolArgs: { agent: "fixer", task: "Inspect parser" },
      toolResult: { details: { delegationId: "del-1", status: "completed" } },
    };
    const readRow: UiMessage = {
      ...row("child-read", "tool", JSON.stringify(readResult)),
      toolCallId: "read-1",
      toolName: "Read",
      parentToolCallId: "call-1",
      agentName: "fixer",
      toolArgs: { path: "src/parser.ts" },
      toolResult: readResult,
    };
    const bashRow: UiMessage = {
      ...row("child-bash", "tool", JSON.stringify(bashResult)),
      toolCallId: "bash-1",
      toolName: "Bash",
      parentToolCallId: "call-1",
      agentName: "fixer",
      toolResult: bashResult,
    };
    const host = historyHost([row("u-1", "user", "hi"), taskRow, readRow, bashRow]);
    const index = await readArchivedTaskIndex(host, "session-1");

    expect(index.rows.map((m) => m.id)).toEqual(["task-1", "child-read"]);
    const projectedRead = index.rows.find((m) => m.id === "child-read");
    expect(projectedRead?.toolResult).toBeUndefined();
    expect(projectedRead?.content).toBe("");
    expect(index.readSummaries.get("child-read")).toEqual({ target: "src/parser.ts", lineCount: 3 });
    // Persisted host rows remain immutable.
    expect(readRow.toolResult).toBe(readResult);
  });

  it("reads only the selected chain rows and top-level user prompts on demand", async () => {
    const chainABody = { content: [{ type: "text", text: "chain-a-output" }] };
    const chainBBody = { content: [{ type: "text", text: "chain-b-huge-output" }] };
    const rows: UiMessage[] = [
      row("u-1", "user", "keep this exact quote"),
      { ...row("u-child", "user", "child prompt"), parentToolCallId: "call-a", agentName: "fixer" },
      {
        ...row("child-a", "tool", JSON.stringify(chainABody)),
        toolCallId: "bash-a",
        toolName: "Bash",
        parentToolCallId: "call-a",
        agentName: "fixer",
        toolResult: chainABody,
      },
      {
        ...row("child-a-plain", "tool", "plain fallback text"),
        toolCallId: "bash-a2",
        toolName: "Bash",
        parentToolCallId: "call-a",
        agentName: "fixer",
        toolResult: chainABody,
      },
      {
        ...row("child-b", "tool", JSON.stringify(chainBBody)),
        toolCallId: "bash-b",
        toolName: "Bash",
        parentToolCallId: "call-b",
        agentName: "explorer",
        toolResult: chainBBody,
      },
    ];
    const host = historyHost(rows);
    const chainARows = await readArchivedChainRows(host, "session-1", {
      toolCallIds: ["call-a"],
      agentName: "fixer",
      originalTask: "Fix A",
    });
    expect(chainARows.map((m) => m.id)).toEqual(["u-child", "child-a", "child-a-plain"]);
    expect(chainARows.find((m) => m.id === "child-a")?.content).toBe("");
    expect(chainARows.find((m) => m.id === "child-a-plain")?.content).toBe("plain fallback text");

    const userPrompts = await readArchivedUserPrompts(host, "session-1");
    expect(userPrompts.map((m) => m.id)).toEqual(["u-1"]);
  });
});
