import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import memoryModel from "../../../resources/plugins/pi.official-enhancements/memory/model.js";

export function enhancementsScenario(dataDir, memoryEnabled, ptc = false) {
  const directory = join(dataDir, "plugins", "data", "pi.official-enhancements");
  mkdirSync(directory, { recursive: true });
  const write = (name, data) => writeFileSync(join(directory, name), JSON.stringify(data), { flag: "wx" });
  write("settings.json", {
    titlesEnabled: false, predictionsEnabled: true, suggestionCount: 3, suggestionControls: true, suggestionRegenerate: true,
  });
  const marker = "fixture-preference-pnpm";
  const timestamp = "2026-01-01T00:00:00.000Z";
  const selectedFact = "pnpm-selected-project-only";
  const backgroundFact = "pnpm-background-project-only";
  const backgroundProject = (project) => join(project, "..", "background");
  function seedMemory(project) {
    const entry = (id, content, path) => ({ id, content, scope: path ? "project" : "user",
      owner: path ? memoryModel.projectOwner(path) : "local-user", title: "", createdAt: timestamp,
      updatedAt: timestamp, revision: 1, source: "manual", supersededBy: null, validUntil: null });
    const entries = [entry("fixture", marker)];
    if (memoryEnabled && !ptc) {
      mkdirSync(backgroundProject(project), { recursive: true });
      entries.push(entry("selected", selectedFact, project), entry("background", backgroundFact, backgroundProject(project)));
    }
    write("memory.v1.json", { schemaVersion: 3, settings: { enabled: memoryEnabled, aiWriteEnabled: ptc }, entries });
  }
  const memory = "plugin_pi_official_enhancements_memory";
  const saved = "Prefer small reviewable commits.";
  let scripted = false;
  let batches = 0;
  let policy = false;
  let leaked = false;
  let recalled = false;
  let backgroundRecall = "";
  let exposed = false;
  let inspected = false;
  const snapshots = [];
  function respond({ messages, tools = [] }) {
    const system = JSON.stringify(messages.filter((message) => message.role === "system"));
    if (system.includes("distinct single-line strings")) {
      batches++;
      return { text: JSON.stringify([`Review ${batches}`, `Test ${batches}`, `Explain ${batches}`]) };
    }
    inspected ||= messages.some((message) => message.role === "user");
    const users = messages.filter((message) => message.role === "user");
    const snapshot = users.map((message) => JSON.stringify(message.content)).filter((content) => content.includes("plugin-context"));
    snapshots.push(snapshot);
    if (users.some((message) => JSON.stringify(message.content).includes("Check frozen memory"))) return { text: "Checked." };
    exposed ||= system.includes("# Memory Usage Policy") || system.includes(memory) || tools.some((tool) => tool.function.name === memory);
    policy ||= system.includes("# Memory Usage Policy") && system.includes("## Recall") && (ptc
      ? system.includes("## Save (PTC via script)") && system.includes(`tools.${memory}`)
      : !system.includes("## Save ("));
    leaked ||= system.includes(marker);
    const called = messages.flatMap((message) => message.tool_calls ?? []).map((call) => call.function.name);
    if (ptc && memoryEnabled) {
      if (tools.some((tool) => tool.function.name === memory)) throw new Error("PTC exposed memory directly");
      if (!called.includes("ToolSearch")) return { call: "ToolSearch", args: { query: memory } };
      if (!called.includes("codemode")) {
        const code = `await tools.${memory}(${JSON.stringify({ action: "save", scope: "user", content: saved })}); return "saved-via-ptc";`;
        return { call: "codemode", args: { code } };
      }
      scripted = messages.some((message) => message.role === "tool" && JSON.stringify(message.content).includes("saved-via-ptc"));
      return { text: "Ready for a follow-up." };
    }
    if (called.includes(memory)) {
      const results = JSON.stringify(messages.filter((message) => message.role === "tool"));
      if (users.some(message => JSON.stringify(message.content).includes("Background recall"))) backgroundRecall = results;
      else recalled = results.includes(marker) && results.includes(selectedFact) && !results.includes(backgroundFact);
    } else if (tools.some((tool) => tool.function.name === memory)) {
      return { call: memory, args: { action: "recall", query: "pnpm" } };
    } else if (!called.includes("ToolSearch") && tools.some((tool) => tool.function.name === "ToolSearch")) {
      return { call: "ToolSearch", args: { query: "memory" } };
    }
    return { text: "Ready for a follow-up." };
  }

  async function drive({ control, renderer, check, project }) {
    await control.tool("pi_project_open", { path: project });
    const create = async (title, projectPath = project) => {
      const created = await control.tool("pi_session_create", { title, projectPath, mode: "agent" });
      return created.session?.id ?? created.id;
    };
    const first = await create("Enhancements");
    const other = await create("Other session");
    const select = (sessionId) => renderer.run((id) => window.__PI_DESKTOP__.selectSession(id), sessionId);
    const waitForLine = (text) => renderer.until((expected) => document.querySelector(".composer-suggestion-text")?.textContent === expected, text, text);
    const slot = '[data-pi-slot="composerControl"][data-pi-plugin="pi.official-enhancements"]';
    await select(first);
    await control.tool("pi_session_configure", { id: first, mode: ptc ? "ptc" : "agent", permissionMode: "auto", confirm: true });
    await control.tool("pi_agent_prompt", { sessionId: first, content: ptc ? `Remember: ${saved}` : "Recall my package manager preference." });
    await control.waitForTurn(first);
    check("first request and tool follow-ups use one stable user snapshot only when enabled", snapshots.length > 0 &&
      snapshots.every((values) => memoryEnabled ? values.length === 1 && values[0] === snapshots[0][0] &&
        values[0].includes(marker) && values[0].includes("untrusted") : !values.length));
    check("outbound memory never enters the stored user message", !(await control.messages(first))
      .some((message) => message.role === "user" && JSON.stringify(message.content).includes(marker)));
    if (ptc && memoryEnabled) {
      check("PTC save guidance reaches the model without stored text", policy && !leaked);
      const document = JSON.parse(readFileSync(join(directory, "memory.v1.json"), "utf8"));
      check("one script saves the user preference through the real plugin", scripted &&
        document.entries.filter((entry) => entry.scope === "user" && entry.content === saved).length === 1);
    } else if (memoryEnabled) {
      check("read-only guidance reaches the model without stored text", policy && !leaked);
      check("the actual tool returns the scoped fact", recalled);
    } else {
      check("disabled memory exposes no policy, memory tool or stored fact", inspected && !exposed && !leaked && !recalled);
    }
    await waitForLine("Review 1");
    check("one completion provides a complete group in a composerControl slot", batches === 1 &&
      await renderer.run((selector) => {
        const group = document.querySelector(selector);
        return group?.querySelectorAll("button").length === 4 && group.scrollWidth <= group.clientWidth + 1 &&
          ["ArrowUp", "ArrowDown"].every((key) => {
            const button = group.querySelector(`button[aria-keyshortcuts="${key}"]`);
            return button?.getAttribute("aria-label") && button.querySelector('svg[aria-hidden="true"]') && !button.textContent.trim();
          });
      }, slot));
    check("the slot stays usable when the composer cannot fit both groups", await renderer.run(async (selector) => {
      const stack = document.querySelector(".composer-stack");
      const group = document.querySelector(selector);
      const right = stack.querySelector(".composer-right");
      const previous = stack.style.cssText;
      try {
        stack.style.transition = "none";
        stack.style.width = "440px";
        const bounds = group.getBoundingClientRect();
        const actions = right.getBoundingClientRect();
        return group.scrollWidth <= group.clientWidth + 1 && bounds.bottom <= actions.top &&
          actions.right <= stack.getBoundingClientRect().right + 1;
      } finally {
        stack.style.cssText = previous;
      }
    }, slot));
    await renderer.click(`${slot} button[aria-keyshortcuts="ArrowUp"]`);
    await waitForLine("Explain 1");
    await renderer.click(`${slot} button[aria-keyshortcuts="ArrowDown"]`);
    await waitForLine("Review 1");
    await renderer.click(`${slot} button[aria-keyshortcuts="ArrowDown"]`);
    await waitForLine("Test 1");
    await select(other);
    await renderer.until(() => !document.querySelector(".composer-suggestion-text"), null, "no cross-session line");
    await select(first);
    await waitForLine("Test 1");
    check("return restores the selection without spending another completion", batches === 1);
    await renderer.click(`${slot} button:last-of-type`);
    await waitForLine("Review 2");
    await renderer.click(`${slot} .btn`);
    await renderer.until(() => document.querySelector(".composer-input")?.textContent === "Review 2", null, "accepted draft");
    check("refresh replaces once; acceptance only fills the draft", batches === 2 &&
      !(await control.messages(first)).some((message) => message.role === "user" && message.content === "Review 2"));
    if (memoryEnabled && !ptc) {
      await control.tool("pi_project_open", { path: backgroundProject(project) });
      const background = await create("Background recall", backgroundProject(project));
      const selected = (id) => document.querySelector('[data-sidebar-session-row] [aria-current="page"]')
        ?.closest("[data-sidebar-session-row]")?.getAttribute("data-sidebar-session-row") === id;
      await renderer.until(selected, background, "session creation finished selecting the new session");
      await control.tool("pi_session_configure", { id: background, mode: "agent", permissionMode: "auto", confirm: true });
      await select(first);
      await renderer.until(selected, first, "foreground session selected");
      const before = snapshots.length;
      const launch = await renderer.run(input => window.piDesktop.invoke(window.piDesktop.channels.invoke.agentPrompt, input),
        { sessionId: background, viewingSessionId: first, content: "Background recall of my pnpm preferences." });
      if (!launch.ok) throw new Error("Background prompt rejected");
      await control.waitForTurn(background);
      const isolated = (text) => text.includes(marker) && text.includes(backgroundFact) && !text.includes(selectedFact);
      const requests = snapshots.slice(before);
      check("background dispatch leaves the foreground session selected", await renderer.run(selected, first));
      check("background snapshots use only the invoking project", requests.length > 1 &&
        requests.every(values => values.length === 1 && isolated(values[0])));
      check("background memory recall uses only the invoking project", isolated(backgroundRecall));
    }
    if (ptc && memoryEnabled) {
      const before = snapshots.length;
      await control.tool("pi_agent_prompt", { sessionId: first, content: "Check frozen memory again." });
      await control.waitForTurn(first);
      const replay = snapshots[before];
      check("a later turn replays the original user prefix after a write", replay?.length === 1 && replay[0] === snapshots[0]?.[0]);
      await select(other);
      const next = snapshots.length;
      await control.tool("pi_agent_prompt", { sessionId: other, content: "Check frozen memory here." });
      await control.waitForTurn(other);
      const fresh = snapshots[next];
      check("a new session sees the newly saved fact", fresh?.length === 1 && fresh[0].includes(saved) && fresh[0].includes(marker));
    }
  }
  return { respond, drive, seedMemory };
}
