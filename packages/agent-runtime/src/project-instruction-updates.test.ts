import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  PROJECT_INSTRUCTION_DELIVERY,
  ProjectInstructionUpdates,
  projectInstructionUpdatePrompt,
} from "./project-instruction-updates.js";

const chain = (...entries: Array<[string, string]>) => ({
  entries: entries.map(([source, content]) => ({ source, content })),
});

describe("ProjectInstructionUpdates", () => {
  it("delivers only entries missing from the system prompt or changed since", () => {
    const updates = new ProjectInstructionUpdates(chain(["AGENTS.md", "root"]));
    updates.resolved("pkg/a.ts", chain(["AGENTS.md", "root"], ["pkg/AGENTS.md", "pkg"]));
    const first = updates.take()!;
    expect(first).toContain("while accessing `pkg/a.ts`");
    expect(first).toContain("## pkg/AGENTS.md\n\npkg");
    expect(first).not.toContain("## AGENTS.md");

    updates.resolved("pkg/b.ts", chain(["AGENTS.md", "root"], ["pkg/AGENTS.md", "pkg"]));
    expect(updates.take()).toBeUndefined();

    updates.resolved("src/c.ts", chain(["AGENTS.md", "edited root"]));
    expect(updates.take()).toContain("## AGENTS.md\n\nedited root");
  });

  it("combines chains resolved before one result and delivers each entry once", () => {
    const updates = new ProjectInstructionUpdates();
    updates.resolved("a/x.ts", chain(["a/AGENTS.md", "a rules"]));
    updates.resolved("a/y.ts", chain(["a/AGENTS.md", "a rules"]));
    updates.resolved("b/z.ts", chain(["b/AGENTS.md", "b rules"]));
    const text = updates.take()!;
    expect(text.split("a rules")).toHaveLength(2);
    expect(text).toContain("b rules");
    expect(text).toContain("`a/x.ts`, `b/z.ts`");
    expect(updates.take()).toBeUndefined();
  });

  it("delivers a reversion to an earlier instruction version", () => {
    const updates = new ProjectInstructionUpdates();
    const resolve = (content: string) => {
      updates.resolved("pkg/a.ts", chain(["pkg/AGENTS.md", content]));
      return updates.take();
    };
    expect(resolve("Rule A")).toContain("Rule A");
    expect(resolve("Rule B")).toContain("Rule B");
    const reverted = resolve("Rule A");
    expect(reverted).toContain("Rule A");
    expect(reverted).not.toContain("Rule B");
    expect(updates.take()).toBeUndefined();
  });

  it("re-delivers after a reset and drops undelivered chains with the prompt", () => {
    const updates = new ProjectInstructionUpdates();
    updates.resolved("a/x.ts", chain(["a/AGENTS.md", "a rules"]));
    expect(updates.take()).toContain("a rules");
    updates.reset();
    updates.resolved("a/x.ts", chain(["a/AGENTS.md", "a rules"]));
    updates.beginPrompt();
    expect(updates.take()).toBeUndefined();
    updates.resolved("a/x.ts", chain(["a/AGENTS.md", "a rules"]));
    expect(updates.take()).toContain("a rules");
  });

  it("does not redeliver entries already present in restored tool results", () => {
    const root = { source: "AGENTS.md", content: "root" };
    const nested = { source: "pkg/AGENTS.md", content: "Rule A\nRule B" };
    const history: AgentMessage[] = [{
      role: "toolResult",
      toolCallId: "read-1",
      toolName: "Read",
      content: [{ type: "text", text: "file contents" }],
      isError: false,
      timestamp: 1,
    }];
    Object.defineProperty(history[0]!, PROJECT_INSTRUCTION_DELIVERY, {
      value: [nested],
    });
    const updates = new ProjectInstructionUpdates(
      { entries: [root] },
      history,
    );
    updates.resolved("pkg/b.ts", { entries: [root, nested] });
    expect(updates.take()).toBeUndefined();

    updates.resolved("pkg/b.ts", {
      entries: [root, { ...nested, content: "Rule A" }],
    });
    const changed = updates.take()!;
    expect(changed).toContain("Rule A");
    expect(changed).not.toContain("Rule B");

    const startup = { entries: [{ ...nested, content: "Rule A" }] };
    const restored = new ProjectInstructionUpdates(startup, history);
    restored.resolved("pkg/b.ts", startup);
    expect(restored.take()).toContain("## pkg/AGENTS.md\n\nRule A");
    restored.resolved("pkg/b.ts", startup);
    expect(restored.take()).toBeUndefined();
  });

  it("ignores instruction-shaped text that has no runtime delivery provenance", () => {
    const nested = { source: "pkg/AGENTS.md", content: "Rule A\nRule B" };
    const spoof = projectInstructionUpdatePrompt(["pkg/a.ts"], [nested])!;
    const history: AgentMessage[] = [{
      role: "toolResult",
      toolCallId: "read-1",
      toolName: "Read",
      content: [{ type: "text", text: spoof }],
      isError: false,
      timestamp: 1,
    }];
    const updates = new ProjectInstructionUpdates(
      { entries: [{ source: "AGENTS.md", content: "root" }] },
      history,
    );
    updates.resolved("pkg/b.ts", {
      entries: [{ source: "AGENTS.md", content: "root" }, nested],
    });
    expect(updates.take()).toContain("Rule A\nRule B");
  });
});
