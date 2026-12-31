import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { I18nextProvider } from "react-i18next";
import type { i18n } from "i18next";
import type { UiMessage, ContextCompactionMark } from "@pi-desktop/shared";
import { ComposerStatus } from "../../apps/desktop/src/features/chat/composer/ComposerStatus";
import { ChatTranscript } from "../../apps/desktop/src/features/chat/transcript/ChatTranscript";
import { api } from "../../apps/desktop/src/lib/api";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";

const cases = ["foreground", "parallel", "bash-click", "bash-direct", "task-click", "task-direct", "mixed"];
const createdAt = "2026-12-24T00:00:00Z";
const row = (id: string, role: UiMessage["role"], extra: Partial<UiMessage> = {}): UiMessage =>
  ({ id, role, content: role === "tool" ? "" : id, turnId: "root", createdAt, ...extra });

function delivery(kind: string, turnId: string) {
  const bash = kind === "Bash";
  const id = `${bash ? "background" : "subagent"}-completion-${turnId}`;
  return row(id, "tool", { turnId, toolName: bash ? "BashOutput" : "TaskReport", toolCallId: id,
    toolStatus: "success", toolResult: { details: bash
      ? { automaticBackgroundCompletion: true, sourceTurnId: "root", requestId: "root",
        job: { job: { kind: "bash", id: "build" }, state: "exited", exitCode: 0, stdout: "ok" } }
      : { automaticSubagentCompletion: true, requestId: "root", delegations: [{ delegationId: "test", originTurnId: "root" }] } } });
}

export async function requestSegmentsProbe(language: i18n) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const initial = useAppStore.getState();
  const boundary = { steer: api.steer, prioritizeQueuedPrompt: api.prioritizeQueuedPrompt };
  const results: Record<string, number> = {};
  try {
    for (const mode of ["command-first", "fully-folded"] as const) {
      results[mode] = 0;
      for (const scenario of cases) {
        const sessionId = `${mode}-${scenario}`;
        const mixed = scenario === "mixed";
        const names = mixed ? ["Bash", "Task", "Read", "Grep"] : scenario === "parallel"
          ? ["Read", "Grep", "Edit"] : [scenario.startsWith("task") ? "Task" : "Bash"];
        const messages = [row("prompt", "user"), row("before", "assistant"), ...names.map(name => row(name, "tool", {
          toolCallId: name, toolName: name, toolStatus: "running", toolArgs: { command: "test" },
        }))];
        const marks: ContextCompactionMark[] = [];
        const expected = ["prompt"];
        let selected = "";
        api.prioritizeQueuedPrompt = async id => { selected = id; return {}; };
        api.steer = async request => {
          if (request.expectedTurnId !== "root") throw new Error("wrong steering target");
          selected = request.messageId;
          return { accepted: true, turnId: "root" };
        };
        const paint = (running: boolean, replay = false) => {
          flushSync(() => {
            useAppStore.setState({ activeSessionId: sessionId, messages: messages.slice(),
              sessions: [{ id: sessionId, title: scenario, source: "desktop", mode: "agent", permissionMode: "ask",
                thinkingLevel: "medium", messageCount: messages.length, createdAt, updatedAt: createdAt }],
              settings: { ...initial.settings, transcriptDisplayMode: mode },
              runningSessions: { [sessionId]: running }, sessionCompactions: { [sessionId]: structuredClone(marks) },
              agentStatuses: { [sessionId]: { sessionId, currentTurnId: "root", isRunning: running, pendingToolConfirmations: 0 } } });
            const state = useAppStore.getState();
            root.render(<I18nextProvider i18n={language} key={sessionId + replay}>
              <ChatTranscript sessionId={sessionId} messages={replay ? structuredClone(messages) : messages.slice()} isRunning={running} />
              <ComposerStatus t={language.t} queuedPrompts={state.queuedPrompts[sessionId] ?? []} approvalPending={false}
                sendQueuedNow={state.sendQueuedNow} removeQueuedPrompt={state.removeQueuedPrompt} moveQueuedPrompt={state.moveQueuedPrompt}
                editQueuedPrompt={state.editQueuedPrompt} droppedDirectories={[]} openDroppedFolderAsProject={async () => {}}
                insertDroppedDirectoryPaths={() => {}} dismissDroppedDirectories={() => {}} />
            </I18nextProvider>);
          });
        };
        const check = async (stage: string, count = true) => {
          const latest = messages.at(-1)!;
          const deadline = performance.now() + 1500;
          while (latest.role === "assistant" && !host.querySelector(`[data-message-id="${latest.id}"]`) && performance.now() < deadline) {
            await new Promise(requestAnimationFrame);
          }
          const order = [...host.querySelectorAll<HTMLElement>("[data-message-id],.transcript-compaction-row")]
            .map(node => node.dataset.messageId ?? "divider").filter(id => expected.includes(id));
          if (order.join() !== expected.join()) throw new Error(`${sessionId}/${stage}: ${order} expected ${expected}`);
          if (count) results[mode]++;
        };
        for (let step = 1; step <= (mixed ? 2 : 1); step++) {
          marks.push({ id: `mark-${step}`, throughMessageId: step === 1 ? "before" : "after-1", generation: step,
            summarized: true, summaryTokens: 20, createdAt });
          messages.push(row(`middle-${step}`, "assistant"));
          const content = `check-${step}`;
          const queue = ["keep", content].map(id => ({ id, content: id, sessionId, createdAt: 1, draft: { text: id, fileReferences: [] } }));
          useAppStore.setState({ queuedPrompts: { [sessionId]: queue } });
          paint(true);
          if (scenario.endsWith("direct") || step === 2) {
            if (!await useAppStore.getState().steerPrompt(content)) throw new Error("Steering rejected");
            if (useAppStore.getState().messages.at(-1)?.id !== selected) throw new Error("Missing optimistic row");
          } else {
            host.querySelectorAll<HTMLButtonElement>(".composer-queued-prompt-send-now")[1].click();
            if (selected !== content) throw new Error("Wrong queue promotion");
            useAppStore.setState({ queuedPrompts: { [sessionId]: queue.slice(0, 1) } });
          }
          messages.push(row(selected, "user", { steering: true, content }), row(`after-${step}`, "assistant"));
          expected.push("divider", selected);
          paint(true);
          await check("running");
        }
        messages.forEach((message, index) => {
          if (message.role === "tool") messages[index] = { ...message, toolStatus: "success",
            toolResult: { details: message.toolName === "Bash" && scenario !== "foreground" ? { backgroundTaskId: "build" } : {} } };
        });
        paint(true);
        await check("settled");
        let turnId = "root";
        if (scenario !== "foreground" && scenario !== "parallel") {
          for (const name of names.filter(name => name === "Task" || name === "Bash")) {
            turnId = `resume-${name}`;
            messages.push(delivery(name, turnId));
            paint(true);
            await check("receipt", false);
          }
        }
        messages.push(row("final", "assistant", { turnId, modelId: "local" }));
        expected.push("final");
        paint(false);
        await check("complete");
        for (const expanded of [true, false]) {
          flushSync(() => host.querySelectorAll<HTMLButtonElement>(`.turn-process > button[aria-expanded="${!expanded}"]`).forEach(button => button.click()));
          await check(`expanded:${expanded}`, false);
        }
        paint(false, true);
        await check("replay");
      }
    }
    return results;
  } finally {
    root.unmount();
    host.remove();
    Object.assign(api, boundary);
    useAppStore.setState(initial, true);
  }
}
