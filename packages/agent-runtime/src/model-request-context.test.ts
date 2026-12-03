import { describe, expect, it } from "vitest";
import type { AgentContext } from "@earendil-works/pi-agent-core";
import { prepareModelRequestContext, validateModelRequestContext } from "./model-request-context.js";
import { contextBudgetFor } from "./context-budget.js";
import { classifyAgentError } from "./agent-errors.js";

const context: AgentContext = { messages: [], tools: [] };
function fixture() {
  let tokens = 95;
  let compactions = 0;
  const setTokens = (value: number) => { tokens = value; };
  const budget = () => ({ ...contextBudgetFor({ contextWindow: 1000, maxTokens: 100 }, []), tokens, hardLimit: 100 });
  const preparation = {
    enabled: true, requested: false, budget,
    compact: async () => { compactions++; setTokens(95); return {}; },
  };
  const validation = { context, enabled: true, budget, prepare: (value: AgentContext) => value, remind: (value: AgentContext) => value };
  return { preparation, validation, setTokens, compactions: () => compactions };
}

describe("final selected-model context", () => {
  it("accepts a checkpoint that fits the hard budget without repeating soft-threshold compaction", async () => {
    const f = fixture();
    const outcome = await prepareModelRequestContext(f.preparation);
    expect(validateModelRequestContext({ ...f.validation, outcome })).toBe(context);
    expect(f.compactions()).toBe(1);
  });
  it("counts declarations, steering and the request-only reminder before the guard", () => {
    const f = fixture(); f.setTokens(80);
    f.validation.prepare = value => { f.setTokens(85); return value; };
    f.validation.remind = value => { f.setTokens(101); return value; };
    expect(() => validateModelRequestContext({ ...f.validation, enabled: false })).toThrow("CONTEXT_TOO_LARGE");
    expect(f.compactions()).toBe(0);
  });
  it.each(["failed", "throw", "oversized"])("compaction outcome %s is terminal and local", async kind => {
    const f = fixture();
    f.setTokens(101);
    const outcome = await prepareModelRequestContext({ ...f.preparation, compact: async () => {
      if (kind === "throw") throw new Error("fetch failed");
      return kind === "failed" ? { failureMessage: "checkpoint write failed" } : {};
    } });
    expect(() => validateModelRequestContext({ ...f.validation, outcome })).toThrow("CONTEXT_COMPACTION_FAILED");
    try {
      validateModelRequestContext({ ...f.validation, outcome });
    } catch (error) {
      expect(classifyAgentError(error)).toMatchObject({ code: "CONTEXT_COMPACTION_FAILED", retriable: false, details: { origin: "local" } });
    }
  });
  it("preserves the below-hard-limit courtesy-compaction fallback", async () => {
    const f = fixture();
    const outcome = await prepareModelRequestContext({ ...f.preparation, compact: async () => ({ failureMessage: "summary unavailable" }) });
    expect(validateModelRequestContext({ ...f.validation, outcome })).toBe(context);
  });
  it("preserves Stop while compaction is pending", async () => {
    const f = fixture(); const controller = new AbortController();
    const error = await prepareModelRequestContext({ ...f.preparation, signal: controller.signal,
      compact: async () => { controller.abort(); return {}; },
    }).catch((value: unknown) => value);
    expect(classifyAgentError(error)).toMatchObject({ code: "TURN_ABORTED", retriable: false });
  });
});
