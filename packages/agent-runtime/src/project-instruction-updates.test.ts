import { describe, expect, it } from "vitest";
import { ProjectInstructionUpdates } from "./project-instruction-updates.js";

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

  it("re-delivers after a reset and drops undelivered chains with the prompt", () => {
    const updates = new ProjectInstructionUpdates();
    updates.resolved("a/x.ts", chain(["a/AGENTS.md", "a rules"]));
    expect(updates.take()).toContain("a rules");
    updates.reset();
    updates.resolved("a/x.ts", chain(["a/AGENTS.md", "a rules"]));
    updates.clearPending();
    expect(updates.take()).toBeUndefined();
    updates.resolved("a/x.ts", chain(["a/AGENTS.md", "a rules"]));
    expect(updates.take()).toContain("a rules");
  });
});
