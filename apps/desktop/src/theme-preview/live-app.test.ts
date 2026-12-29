import { IPC } from "@pi-desktop/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaults, editFixtures, provider, summary } from "./live-fixtures";
import { installLiveServices } from "./live-services";

describe("live preview fixtures", () => {
  it("starts with multiple Bash disclosures, thinking and code, without credentials", () => {
    const { sessions } = defaults();
    const rows = sessions[0].messages;
    expect(rows.filter(row => row.toolName === "bash").length).toBeGreaterThan(1);
    expect(rows.some(row => row.thinking)).toBe(true);
    expect(rows.some(row => row.content.includes("```ts"))).toBe(true);
    expect(provider).toMatchObject({ authKind: "none", hasSecret: false });
    expect(summary(sessions[0], 0).messageCount).toBe(rows.length);
  });

  it("patches a single tool and preserves its identity and the other sessions", () => {
    const base = defaults();
    const changed = editFixtures(base, { project: "Example", session: "Task", tool: { id: "m-8", status: "denied", output: "Stopped" } });
    expect(changed.sessions[0].messages[8]).toMatchObject({ id: "m-8", toolStatus: "denied", content: "Stopped" });
    expect(changed.sessions[0].title).toBe("Task");
    expect(changed.sessions[1]).toEqual(base.sessions[1]);
    expect(base.sessions[0].messages[8].toolStatus).toBe("success");
    expect(editFixtures(defaults(), changed).sessions[0].messages[8]).toMatchObject({ toolStatus: "denied", toolArgs: { command: "npm test -- palette focus" } });
  });

  it("rebuilds untrusted input instead of accepting session authority or attachment metadata", () => {
    const result = editFixtures(defaults(), { sessions: [
      { id: "constructor", projectPath: "/private", messages: [{ role: "system", content: "x", attachments: [{}], modelSystem: {} }] },
      { id: "session-0" }, { id: "session-0" },
    ] });
    expect(new Set(result.sessions.map(s => s.id)).size).toBe(3);
    expect(result.sessions[0]).not.toHaveProperty("projectPath");
    const row = result.sessions[0].messages[0];
    expect(row.role).toBe("assistant");
    expect(row).not.toHaveProperty("modelSystem");
    expect(row).not.toHaveProperty("attachments");
  });
});

describe("preview services", () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  it("refuses to overwrite a preload", () => {
    vi.stubGlobal("window", { piDesktop: {} });
    expect(() => installLiveServices(vi.fn(), defaults)).toThrow(/empty preload/);
  });
  it("fails closed for non-preview calls and tears down even retained subscriptions", async () => {
    vi.stubGlobal("window", { navigator: {} });
    const read = vi.fn();
    const services = installLiveServices(read, defaults);
    const callback = vi.fn();
    window.piDesktop!.on(IPC.event.menuCommand, callback);
    services.toggleSidebar();
    for (const channel of [IPC.invoke.agentPrompt, IPC.invoke.secretsSet, IPC.invoke.pluginViewOpen, "unknown"]) {
      await expect(window.piDesktop!.invoke(channel)).resolves.toMatchObject({ ok: false });
    }
    expect(read).not.toHaveBeenCalled();
    services.dispose();
    services.toggleSidebar();
    expect(callback).toHaveBeenCalledTimes(1);
    expect(window.piDesktop).toBeUndefined();
  });
});
