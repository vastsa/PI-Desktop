import React from "react";
import { createRoot } from "react-dom/client";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { IPC } from "@pi-desktop/shared";
import { catalogs } from "@pi-desktop/i18n";
import { remoteEn } from "../../apps/desktop/src/locales/remote";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";
import { PlanHistoryCard } from "../../apps/desktop/src/features/chat/transcript/PlanHistoryCard";
import { WorkPanel } from "../../apps/desktop/src/components/workpanel/WorkPanel";

const session = {
  id: "remote:fixture:plan",
  source: "remote",
  remoteHostKey: "fixture",
  remoteHostLabel: "Fixture Host",
  remoteProjectId: "project",
  remoteWorkspaceLabel: "Project",
  title: "Remote Plan",
  messageCount: 1,
  mode: "plan",
  permissionMode: "ask",
  thinkingLevel: "inherit",
  capabilities: {
    canPrompt: true,
    canStop: true,
    canRefresh: true,
    canReadWorkspace: true,
    canConfigureModel: false,
    canAttach: false,
    canSteer: false,
    canEditMessages: false,
    canUseLocalTools: false,
    canUseTerminal: false,
  },
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};

const proposal = {
  id: "proposal",
  sessionId: session.id,
  turnId: "turn",
  toolCallId: "submit-plan",
  version: 1,
  kind: "plan",
  title: "Remote Plan",
  markdown: "# Remote Plan Artifact\n\nThe plan is readable before approval.",
  question: "Approve?",
  status: "pending",
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  artifact: {
    relativePath: ".pi/plan/remote.md",
    sha256: "0".repeat(64),
    sizeBytes: 64,
  },
};

const message = {
  id: "tool-submit-plan",
  role: "tool",
  content: "submitted",
  toolName: "SubmitPlan",
  toolCallId: "submit-plan",
  toolStatus: "success",
  planHistory: { proposal, superseded: false },
  toolResult: { details: { proposal } },
};

const calls = [];
window.piDesktop = {
  platform: "linux",
  on() {
    return () => {};
  },
  async invoke(channel, input) {
    calls.push({ channel, input });
    if (channel === IPC.invoke.fsList) {
      return {
        ok: true,
        data: {
          entries: [{ name: "remote.md", kind: "file", size: 64 }],
        },
      };
    }
    if (channel === IPC.invoke.fsRead) {
      return {
        ok: true,
        data: {
          kind: "text",
          content:
            input.path === ".pi/plan/remote.md"
              ? "# Remote Plan Artifact\n\nThe plan is readable before approval."
              : "unexpected remote file",
          size: 64,
        },
      };
    }
    return { ok: true, data: {} };
  },
};

function Fixture() {
  const workPanelOpen = useAppStore((state) => state.workPanelOpen);
  return (
    <div>
      <PlanHistoryCard message={message} proposal={proposal} />
      {workPanelOpen ? <WorkPanel containerWidth={1000} /> : null}
    </div>
  );
}

function until(predicate, messageText) {
  if (predicate()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const observer = new MutationObserver(() => {
      if (!predicate()) return;
      observer.disconnect();
      clearTimeout(timer);
      resolve();
    });
    const timer = setTimeout(() => {
      observer.disconnect();
      reject(new Error(messageText));
    }, 5000);
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      characterData: true,
    });
  });
}

function artifactButton() {
  return document.querySelector(".plan-history-artifact");
}

globalThis.remotePlanArtifactProbe = async () => {
  await i18n.use(initReactI18next).init({
    lng: "en",
    fallbackLng: "en",
    resources: { en: { remote: remoteEn, translation: catalogs.en } },
    interpolation: { escapeValue: false },
  });
  useAppStore.setState({
    sessions: [session],
    activeSessionId: session.id,
    retainedSessionIds: [session.id],
    messages: [message],
    retainedTranscripts: { [session.id]: [message] },
    workPanelOpen: false,
    workPanelTabs: [],
    activeWorkPanelTabId: null,
    workPanelContexts: {},
    workPanelFileRequest: null,
    workPanelWidth: 480,
    workspace: { path: "/local/private", name: "Local only" },
    pluginViews: [],
  });
  const root = createRoot(document.getElementById("root"));
  root.render(<Fixture />);
  await until(() => artifactButton(), "remote Plan card did not render");
  const button = artifactButton();
  if (button.disabled) throw new Error("remote Plan artifact button is disabled");
  button.click();
  await until(
    () => document.querySelector('[data-remote-file-path=".pi/plan/remote.md"] h1'),
    "remote Plan artifact did not render in the work panel",
  );
  const preview = document.querySelector('[data-remote-file-path=".pi/plan/remote.md"]');
  if (!preview.textContent.includes("The plan is readable before approval.")) {
    throw new Error("remote Plan Markdown did not render");
  }
  if (preview.textContent.includes(remoteEn.emptyFiles)) {
    throw new Error("remote Plan preview also rendered the empty-directory state");
  }
  const read = calls.find((call) => call.channel === IPC.invoke.fsRead);
  if (!read || read.input.sessionId !== session.id || read.input.path !== ".pi/plan/remote.md") {
    throw new Error(`remote Plan read was not session-scoped: ${JSON.stringify(read)}`);
  }
  if (calls.some((call) => [IPC.invoke.fsOpen, IPC.invoke.fsReveal, IPC.invoke.fsResolveRef].includes(call.channel))) {
    throw new Error("remote Plan preview invoked a local file action");
  }

  useAppStore.setState({
    sessions: [{ ...session, capabilities: { ...session.capabilities, canReadWorkspace: false } }],
    workPanelOpen: false,
    workPanelFileRequest: null,
  });
  await until(() => artifactButton()?.disabled, "unreadable remote Plan button stayed enabled");
  root.unmount();
  return {
    ok: true,
    scenarios: [
      "remote Plan button enabled",
      "work panel opened",
      "session-scoped remote read",
      "read-only Markdown rendered",
      "unreadable capability disabled",
    ],
  };
};
