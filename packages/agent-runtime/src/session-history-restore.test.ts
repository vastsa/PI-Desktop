import { describe, expect, it, vi } from "vitest";
import type { ContextCompactionRecord, UiMessage } from "@pi-desktop/shared";
import { restoreSessionHistory } from "./session-history-restore.js";
import { DesktopAgentRuntime } from "./runtime.js";

const date = "2026-11-26T00:00:00Z";
const row = (id: string, role: UiMessage["role"] = "assistant"): UiMessage => ({ id, role, content: `text-${id}`, createdAt: date, status: "complete" });
const checkpoint: ContextCompactionRecord = { id: "cp", summary: "Durable summary", throughMessageId: "boundary", retainedTail: [], tokensBefore: 1000, createdAt: date };
const attachmentContext = { supportsVision: false };

describe("lossless active context restore", () => {
  it("keeps the checkpoint and all pages, shrinking an oversized frame without dropping rows", async () => {
    const calls: Record<string, unknown>[] = [];
    const cursor = { position: 3, generation: "snapshot" };
    const host = { async call<T>(method: string, params: Record<string, unknown>): Promise<T> {
      expect(method).toBe("session.restoreContext");
      calls.push(params);
      if (calls.length === 1) throw Object.assign(new Error("Response too large"), { errorCode: "LIMIT_EXCEEDED" });
      return { session: params.cursor
        ? { messages: [row("last"), row("current", "user")], nextCursor: null, readBytes: 1024 }
        : { messages: [row("boundary"), row("recent")], compaction: checkpoint, nextCursor: cursor, readBytes: 1024 }
      } as T;
    } };
    const restored = await restoreSessionHistory(host, "session", { currentPrompt: "new", userMessageId: "current", attachmentContext });
    expect(calls.map(call => call.messageLimit)).toEqual([32, 16, 16]);
    expect(calls[2].cursor).toEqual(cursor);
    expect(calls.every(call => Array.isArray(call.excludeMessageIds) && call.excludeMessageIds.includes("current"))).toBe(true);
    expect(restored).toEqual({ history: [row("boundary"), row("recent"), row("last")], compaction: checkpoint });
  });

  it("sends the summary, retained tail and same-ID current prompt exactly once", async () => {
    const current = row("boundary", "user");
    const tail = "retained user text";
    const compaction = { ...checkpoint, retainedTail: [{ role: "user", content: tail, timestamp: 1 }] };
    const restored = await restoreSessionHistory({ async call<T>(_method: string, params: Record<string, unknown>): Promise<T> {
      expect(params.excludeMessageIds).toEqual([current.id]);
      return { session: params.cursor
        ? { messages: [row("recent")], excludedCheckpointAnchor: 0, readBytes: 10 }
        : { messages: [row("old")], compaction, nextCursor: { position: 1, generation: "snapshot" }, readBytes: 10 },
      } as T;
    } }, "session", { currentPrompt: current.content, userMessageId: current.id, attachmentContext });
    expect(restored.checkpointAnchorIndex).toBe(1);
    expect(restored.history.map(message => message.id)).toEqual(["old", "recent"]);
    const bodies: string[] = [];
    vi.stubGlobal("fetch", async (_url: unknown, init?: RequestInit) => {
      bodies.push(String(init?.body));
      return new Response('data: {"choices":[{"index":0,"delta":{"content":"Done"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
        headers: { "content-type": "text/event-stream" },
      });
    });
    const runtime = new DesktopAgentRuntime({
      ...restored, sessionId: "session", mode: "agent", thinkingLevel: "off",
      provider: { id: "fixture", name: "Fixture", modelId: "fixture", apiKey: "fixture", apiStyle: "chat_completions",
        baseUrl: "https://fixture.invalid/v1", supportsReasoning: false, supportedThinkingLevels: ["off"] },
      commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
      host: { async call<T>(method: string): Promise<T> {
        if (method === "tools.fileBatchCapabilities") return { version: 1, supported: false } as T;
        if (method === "session.appendMessage") return undefined as T;
        throw new Error(`Unexpected Host call: ${method}`);
      } },
      onEvent: () => {},
    });
    try {
      await runtime.prompt(current.content, current.id);
      expect(bodies).toHaveLength(1);
      for (const text of [compaction.summary, tail, row("recent").content, current.content]) {
        expect(bodies[0]?.split(text)).toHaveLength(2);
      }
      expect(bodies[0]).not.toContain(row("old").content);
    } finally {
      try { await runtime.dispose(); } finally { vi.unstubAllGlobals(); }
    }
  });

  it("fails a repeated or changed cursor without returning partial history", async () => {
    for (const nextCursor of [{ position: 1, generation: "original" }, { position: 2, generation: "changed" }]) {
      const host = { async call<T>(_method: string, params: Record<string, unknown>): Promise<T> {
        return { session: { messages: [row("first")], readBytes: 10,
          nextCursor: params.cursor ? nextCursor : { position: 1, generation: "original" },
        } } as T;
      } };
      await expect(restoreSessionHistory(host, "session", { attachmentContext })).rejects.toMatchObject({ errorCode: "INTERNAL" });
    }
  });

  it("distinguishes empty, missing, corrupt and malformed history", async () => {
    const restore = <T>(session: T) => restoreSessionHistory({ async call<R>(): Promise<R> {
      return { session } as R;
    } }, "s", { attachmentContext });
    await expect(restore({ messages: [], readBytes: 0, nextCursor: null })).resolves.toEqual({ history: [] });
    await expect(restore(null)).rejects.toMatchObject({ errorCode: "SESSION_NOT_FOUND" });
    await expect(restore({ messages: [] })).rejects.toMatchObject({ errorCode: "INTERNAL" });
    await expect(restoreSessionHistory({ async call<T>(): Promise<T> { throw new Error("Corrupt transcript"); } }, "s", { attachmentContext })).rejects.toThrow("Corrupt transcript");
  });
});
