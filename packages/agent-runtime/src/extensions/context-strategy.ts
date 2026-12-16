import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { isDeepStrictEqual } from "node:util";
import type { HandlerLifecycle } from "./handler-lifecycle.js";
import { TRUSTED_EXTENSION_HANDLER_TIMEOUT_MS, type TrustedExtensionDiagnosticKind } from "./types.js";
import type { SessionStorage } from "./session-storage.js";
import { wireCallId } from "../tool-call-dedupe.js";

type SessionRow = { id: string; parentId: string | null; message: AgentMessage };

export interface ExtensionSessionBridge {
  getSessionEntries?(): readonly SessionRow[];
  sessionStorage?(extensionId: string, signal: AbortSignal): SessionStorage;
}

export function sessionReader(bridge: ExtensionSessionBridge & { sessionId: string; cwd: string }) {
  const rows = () => bridge.getSessionEntries?.() ?? [];
  function copy(row: SessionRow) {
    return {
      type: "message" as const, id: row.id, parentId: row.parentId,
      timestamp: new Date(row.message.timestamp).toISOString(), message: structuredClone(row.message),
    };
  }
  return {
    getEntries: () => rows().map(copy),
    getBranch: (leafId?: string) => {
      const entries = rows();
      return (leafId === undefined ? entries : entries.slice(0, entries.findIndex(row => row.id === leafId) + 1)).map(copy);
    },
    getEntry: (id: string) => {
      const entry = rows().find(row => row.id === id);
      return entry && copy(entry);
    },
    getLeafId: () => rows().at(-1)?.id ?? null,
    getSessionFile: () => undefined,
    getSessionId: () => bridge.sessionId,
    getCwd: () => bridge.cwd,
  };
}

type Strategy = { id: string; transform: (messages: AgentMessage[], ctx: unknown) => unknown };
type Owner = { strategy: Strategy; extensionId: string; context: () => unknown };
type Report = (extensionId: string, kind: TrustedExtensionDiagnosticKind, message: string, member: string) => void;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function validInputBlock(block: unknown): boolean {
  if (!isRecord(block)) return false;
  if (block.type === "text") return typeof block.text === "string";
  return block.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string";
}

function validAssistantBlock(block: unknown, pending: Map<string, string>): boolean {
  if (!isRecord(block)) return false;
  switch (block.type) {
    case "text": return typeof block.text === "string";
    case "thinking": return typeof block.thinking === "string";
    case "hostedSearch":
      if (typeof block.blockId !== "string") return false;
      if (block.phase === "server_tool_use") return typeof block.name === "string" && isRecord(block.input);
      if (block.phase === "web_search_tool_result") return isRecord(block.wire);
      return block.phase === "web_search_call" && (block.wire === undefined || isRecord(block.wire));
    case "toolCall":
      if (typeof block.id !== "string" || !block.id || pending.has(wireCallId(block.id)) ||
          typeof block.name !== "string" || !block.name || !isRecord(block.arguments)) return false;
      pending.set(wireCallId(block.id), block.name);
      return true;
    default: return false;
  }
}

// A projection cannot supply new tool declarations or split a tool transaction.
// Open calls are keyed by the id the provider validates: two composite ids that
// share a wire id would collide on the wire (D620).
function validProjection(input: AgentMessage[], messages: unknown): messages is AgentMessage[] {
  if (!Array.isArray(messages) || !messages.length) return false;
  const systems = input.filter(message => message.role === "system");
  let system = 0;
  const pending = new Map<string, string>();
  for (const message of messages) {
    if (!message || !Number.isFinite(message.timestamp)) return false;
    if (message.role === "system") {
      if (!isDeepStrictEqual(message, systems[system++])) return false;
      continue;
    }
    if (message.role === "toolResult") {
      if (!Array.isArray(message.content) || !message.content.every(validInputBlock) ||
          typeof message.isError !== "boolean" || typeof message.toolCallId !== "string") return false;
      const id = wireCallId(message.toolCallId);
      if (!pending.has(id) || pending.get(id) !== message.toolName) return false;
      pending.delete(id);
      continue;
    }
    if (pending.size) return false;
    if (message.role === "assistant") {
      if (!Array.isArray(message.content) || !isRecord(message.usage) || typeof message.api !== "string" ||
          typeof message.provider !== "string" || typeof message.model !== "string" ||
          typeof message.stopReason !== "string") return false;
      for (const block of message.content) {
        if (!validAssistantBlock(block, pending)) return false;
      }
    } else if (message.role === "user") {
      if (typeof message.content !== "string" &&
          (!Array.isArray(message.content) || !message.content.every(validInputBlock))) return false;
    } else if (!input.some(original => original.role === message.role && isDeepStrictEqual(message, original))) {
      return false;
    }
  }
  return !pending.size && system === systems.length;
}

/** A failed factory must never claim a session; commit only after it returns. */
export class ContextStrategies {
  private owner?: Owner;
  private lifecycle: HandlerLifecycle;
  private report: Report;
  // Explicit fields: desktop tests load this file through Node's strip-only TypeScript.
  constructor(lifecycle: HandlerLifecycle, report: Report) {
    this.lifecycle = lifecycle;
    this.report = report;
  }

  get id() { return this.owner?.strategy.id; }

  registration(extensionId: string, context: () => unknown) {
    let candidate: Strategy | undefined;
    const scope = this.lifecycle.operationSignal;
    return {
      register: (value: Partial<Strategy> | undefined) => {
        scope.throwIfAborted();
        if (this.owner || candidate || typeof value?.id !== "string" || !/^[\w.-]{1,128}$/.test(value.id) || typeof value.transform !== "function") {
          this.report(extensionId, "rejected_registration", this.owner || candidate ? "A context strategy is already registered" : "Expected a strategy id and transform()", "registerContextStrategy");
          return false;
        }
        candidate = { id: value.id, transform: value.transform.bind(value) };
        return true;
      },
      commit: () => { if (candidate) this.owner = { strategy: candidate, extensionId, context }; },
    };
  }

  async transform(messages: AgentMessage[]): Promise<AgentMessage[] | undefined> {
    const owner = this.owner;
    if (!owner) return;
    const signal = this.lifecycle.signal;
    try {
      const result = await this.lifecycle.run(
        () => owner.strategy.transform(structuredClone(messages), owner.context()),
        signal, TRUSTED_EXTENSION_HANDLER_TIMEOUT_MS,
      );
      if (signal.aborted || owner !== this.owner) return;
      const output: unknown = structuredClone(result);
      if (output && typeof output === "object" && "messages" in output && validProjection(messages, output.messages)) {
        return output.messages;
      }
      throw new Error("Invalid context projection");
    } catch (error) {
      if (signal.aborted || owner !== this.owner) return;
      const timeout = error instanceof Error && /^handler exceeded \d+ms$/.test(error.message);
      this.owner = undefined;
      this.report(owner.extensionId, timeout ? "handler_timeout" : "handler_error",
        "Context strategy failed; reverting to native context management", "registerContextStrategy");
      return undefined;
    }
  }
}
