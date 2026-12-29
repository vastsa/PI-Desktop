/**
 * Deterministic OpenAI-compatible Chat Completions stub for the real-machine
 * Session Experts E2E (`scripts/e2e-session-experts.mjs`).
 *
 * Records every request (messages, tools, system prompt) so assertions can
 * inspect direct tool visibility, PTC sandbox projection, role isolation, and
 * hidden Expert revision messages inside the same turn.
 */
import { createServer } from "node:http";

export const TOOLS = {
  rustV1Scan: "expert_example_rust_auditor_rust_reviewer_v1_legacy_scan",
  rustV2Scan: "expert_example_rust_auditor_rust_reviewer_v2_strict_scan",
  rustV2Ffi: "expert_example_rust_auditor_rust_reviewer_v2_ffi_inspector",
  cargoCheck: "expert_example_rust_auditor_cargo_release_cargo_crate_check",
  releaseChangelog: "expert_example_release_guard_release_checklist_check_changelog",
};

function textOf(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("\n");
  }
  return "";
}

function inspectTurn(messages) {
  const userIndices = [];
  for (let i = 0; i < messages.length; i += 1) {
    if (messages[i]?.role === "user") userIndices.push(i);
  }
  // Hidden Expert revision feedback is sent as a follow-up user message tagged `[Expert ... Check ...]`.
  let rootUserIdx = -1;
  let revisionCount = 0;
  for (let i = userIndices.length - 1; i >= 0; i -= 1) {
    const idx = userIndices[i];
    const txt = textOf(messages[idx]?.content);
    if (txt.includes("[Expert ") || txt.includes("Expert \"") || txt.includes("requires including")) {
      revisionCount += 1;
      continue;
    }
    rootUserIdx = idx;
    break;
  }
  const prompt = rootUserIdx >= 0 ? textOf(messages[rootUserIdx]?.content) : "";
  const afterRoot = rootUserIdx >= 0 ? messages.slice(rootUserIdx + 1) : messages;
  const calledTools = afterRoot
    .flatMap((m) => m?.tool_calls ?? [])
    .map((tc) => tc?.function?.name)
    .filter(Boolean);
  const toolOutputs = afterRoot
    .filter((m) => m?.role === "tool")
    .map((m) => textOf(m?.content));
  return {
    prompt,
    revisionCount,
    calledTools,
    calledSet: new Set(calledTools),
    toolOutputs,
  };
}

export async function startSessionExpertsStub() {
  const requests = [];
  let counter = 0;

  function decide(payload) {
    const messages = payload.messages ?? [];
    const directTools = (payload.tools ?? []).map((t) => t?.function?.name).filter(Boolean);
    const toolSet = new Set(directTools);
    const systemPrompt = messages
      .filter((m) => m?.role === "system")
      .map((m) => textOf(m.content))
      .join("\n");
    const state = inspectTurn(messages);
    requests.push({
      seq: requests.length + 1,
      prompt: state.prompt,
      revisionCount: state.revisionCount,
      directTools,
      systemPrompt,
      messageCount: messages.length,
    });

    const p = state.prompt;

    // 1. Rust Reviewer v2.0.0 in PTC mode: ToolSearch -> codemode -> revise -> accept
    if (p.includes("SCENARIO:RUST_V2_PTC")) {
      if (!state.calledSet.has("ToolSearch") && toolSet.has("ToolSearch")) {
        return { call: "ToolSearch", args: { query: TOOLS.rustV2Scan } };
      }
      if (!state.calledSet.has("codemode") && toolSet.has("codemode")) {
        return {
          call: "codemode",
          args: {
            code: `const res = await tools.${TOOLS.rustV2Scan}({ target: "src/lib.rs" }); return JSON.stringify(res);`,
          },
        };
      }
      if (state.revisionCount === 0) {
        return { text: "Initial PTC audit draft without verification marker." };
      }
      return { text: `Completed strict PTC audit. Tool output: ${state.toolOutputs.at(-1) ?? "ok"}. V2-VERIFIED` };
    }

    // 2. Rust Reviewer v2.0.0 declarative requestConfirmation (both approve and restart-interrupt)
    if (p.includes("SCENARIO:RUST_V2_CONFIRM")) {
      return { text: "Keeping FFI wrapper as requested. NEEDS-CONFIRM" };
    }

    // 3. Rust Reviewer v2.0.0 simple quick pass (verifies sibling plugin unaffected)
    if (p.includes("SCENARIO:RUST_V2_PING")) {
      return { text: "Rust Reviewer v2 still operational. V2-VERIFIED" };
    }

    // 4. Rust Reviewer v1.0.0 historical breaking-version coexistence (Agent-only)
    if (p.includes("SCENARIO:RUST_V1_LEGACY")) {
      if (!state.calledSet.has(TOOLS.rustV1Scan)) {
        if (toolSet.has(TOOLS.rustV1Scan)) return { call: TOOLS.rustV1Scan, args: { target: "src/lib.rs" } };
        if (toolSet.has("ToolSearch") && !state.calledSet.has("ToolSearch")) {
          return { call: "ToolSearch", args: { query: TOOLS.rustV1Scan } };
        }
      }
      if (state.revisionCount === 0) {
        return { text: "Legacy v1 scan complete (missing marker to test v1-stamp check)." };
      }
      return { text: `Legacy v1 scan output: ${state.toolOutputs.at(-1) ?? "ok"}. V1-AUDITED` };
    }

    // 5. Release Guard v1.2.0 (second concurrent plugin, Agent-only)
    if (p.includes("SCENARIO:RELEASE_V1_2")) {
      if (!state.calledSet.has(TOOLS.releaseChangelog)) {
        if (toolSet.has(TOOLS.releaseChangelog)) return { call: TOOLS.releaseChangelog, args: { release: "1.2.0" } };
        if (toolSet.has("ToolSearch") && !state.calledSet.has("ToolSearch")) {
          return { call: "ToolSearch", args: { query: TOOLS.releaseChangelog } };
        }
      }
      if (state.revisionCount === 0) {
        return { text: "Changelog inspected without final tag." };
      }
      return { text: `Release Guard v1.2.0 verified changelog: ${state.toolOutputs.at(-1) ?? "ok"}. RELEASE-OK` };
    }

    // 6. Release Guard v1.2.0 blocked verdict
    if (p.includes("SCENARIO:RELEASE_BLOCK")) {
      return { text: "Attempting emergency push during freeze. BLOCK-RELEASE" };
    }

    // 7. Release Guard v1.2.0 quick verify after re-enable
    if (p.includes("SCENARIO:RELEASE_PING")) {
      return { text: "Release Guard re-enabled and healthy. RELEASE-OK" };
    }

    // 8. Cargo Release v1.0.0 (before smooth upgrade)
    if (p.includes("SCENARIO:CARGO_V1")) {
      if (!state.calledSet.has(TOOLS.cargoCheck)) {
        if (toolSet.has(TOOLS.cargoCheck)) return { call: TOOLS.cargoCheck, args: { crate: "host-core" } };
        if (toolSet.has("ToolSearch") && !state.calledSet.has("ToolSearch")) {
          return { call: "ToolSearch", args: { query: TOOLS.cargoCheck } };
        }
      }
      return { text: `Cargo crate checked on v1: ${state.toolOutputs.at(-1) ?? "ok"}. CARGO-V1-OK` };
    }

    // 9. Cargo Release v2.0.0 (after smooth upgrade drops 1.0.0)
    if (p.includes("SCENARIO:CARGO_V2")) {
      if (!state.calledSet.has(TOOLS.cargoCheck)) {
        if (toolSet.has(TOOLS.cargoCheck)) return { call: TOOLS.cargoCheck, args: { crate: "host-core" } };
        if (toolSet.has("ToolSearch") && !state.calledSet.has("ToolSearch")) {
          return { call: "ToolSearch", args: { query: TOOLS.cargoCheck } };
        }
      }
      if (state.revisionCount === 0) {
        return { text: "Upgraded cargo check draft without v2 marker." };
      }
      return { text: `Cargo crate checked after smooth upgrade: ${state.toolOutputs.at(-1) ?? "ok"}. CARGO-V2-OK` };
    }

    return { text: `Default stub reply for: ${p}` };
  }

  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      if (!req.url?.endsWith("/chat/completions")) {
        res.writeHead(404);
        res.end("{}");
        return;
      }
      const payload = JSON.parse(body || "{}");
      const id = `chatcmpl-exp-${++counter}`;
      const base = { id, object: "chat.completion.chunk", created: 1, model: payload.model };
      const usage = { prompt_tokens: 40, completion_tokens: 15, total_tokens: 55 };
      const answer = decide(payload);
      const delta = answer.call
        ? {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: `call_exp_${counter}`,
                type: "function",
                function: { name: answer.call, arguments: JSON.stringify(answer.args) },
              },
            ],
          }
        : { role: "assistant", content: answer.text };
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      for (const chunk of [
        { ...base, choices: [{ index: 0, delta, finish_reason: null }] },
        {
          ...base,
          choices: [{ index: 0, delta: {}, finish_reason: answer.call ? "tool_calls" : "stop" }],
          usage,
        },
      ]) {
        res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      }
      res.end("data: [DONE]\n\n");
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  return {
    port: server.address().port,
    requests,
    clearRequests: () => {
      requests.length = 0;
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
