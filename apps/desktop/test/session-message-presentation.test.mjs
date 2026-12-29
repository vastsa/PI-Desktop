import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import { splitComposerDirectoryPrompt, splitInlineContent } from "@pi-desktop/shared";
import ts from "typescript";
import { getExtraMessageAttachments } from "../src/features/chat/transcript/extra-attachments.ts";
import { isRemoteSession, safeSessionSummary, sessionAllows } from "../src/lib/remote-session-safety.ts";

const t = (key, values) => values?.name ? `${key}: ${values.name}` : key;
const store = {
  sessions: [],
  editUserMessage: async () => true,
  deleteMessage: async () => {},
  selectSession: async () => {},
  showToast: () => {},
};
const useAppStore = (selector) => selector(store);
const Icon = () => React.createElement("svg", { "aria-hidden": true });
const TooltipButton = ({ children, ariaLabel, tooltip, ...props }) =>
  React.createElement("button", { ...props, "aria-label": ariaLabel ?? tooltip }, children);
const shared = {
  CopyButton: ({ label }) => React.createElement("button", { "aria-label": label }),
  FileRefChip: () => null,
  LinkifiedText: ({ text }) => text,
  MessageAttachmentImage: ({ attachment }) =>
    React.createElement("span", { "data-image": attachment.name }),
  MessageTimestamp: () => null,
};

function loadComponent(name, extras = {}) {
  const file = new URL(`../src/features/chat/transcript/${name}.tsx`, import.meta.url);
  const source = readFileSync(file, "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
    fileName: file.pathname,
  });
  const imports = {
    react: React,
    "react/jsx-runtime": jsxRuntime,
    "react-i18next": { useTranslation: () => ({ t }) },
    "../../../stores/app-store": { useAppStore },
    "../../experts/experts-store": {
      useExpertsStore: (selector) => selector({ resolutions: {} }),
    },
    "../../../lib/remote-session-safety": { isRemoteSession, safeSessionSummary, sessionAllows },
    "../../../plugins/renderer-slots/use-slots": {
      useSlotSessionId: () => "local-session",
      useHasMessageEntries: () => false,
    },
    "../../../hooks/use-preview-target": { useOpenChatFileRef: () => () => {} },
    "../../../lib/text-direction": { directionAttr: () => undefined },
    "../../../lib/chat-links": { splitChatText: () => [] },
    "../../../lib/composer-command-source": { cachedSkillTitle: (_workspace, _mode, id) => id === "plugin/review" ? "Review" : undefined },
    "../../../components/Markdown": { Markdown: ({ source: text }) => text },
    "../../../components/icons": new Proxy({}, { get: () => Icon }),
    "../../../components/ui": { TooltipButton, Button: ({ children, variant, ...props }) => React.createElement("button", props, children) },
    "../DirectoryReferenceCard": { DirectoryReferenceCard: () => null },
    "./shared": shared,
    "./ResendConfirmDialog": { ResendConfirmDialog: () => null },
    "./menu-items": { userMessageMenuItems: () => [] },
    "./TranscriptMenu": {
      useTranscriptMenu: () => () => {},
      useChatTextActions: () => ({ copyText: () => {}, selectText: () => {} }),
    },
    "./ActionBarSlots": { ActionSlotSide: () => null },
    "../../../plugins/renderer-slots/slot-message": { slotMessage: () => undefined },
    // The row renders the user's own order through the shared placement helper.
    "@pi-desktop/shared": { splitComposerDirectoryPrompt, splitInlineContent },
    ...extras,
  };
  const module = { exports: {} };
  new Function("require", "exports", "module", outputText)((id) => {
    assert.ok(Object.hasOwn(imports, id), `unmocked presentation dependency: ${id}`);
    return imports[id];
  }, module.exports, module);
  return module.exports;
}

const origin = loadComponent("SessionMessageOrigin");
const { MessageRow } = loadComponent("MessageRow", {
  "./SessionMessageOrigin": origin,
  "./extra-attachments": { getExtraMessageAttachments },
   "./CollapsibleUserText": { CollapsibleUserText: ({ children }) =>
     React.createElement("div", { className: "message-user-text selectable" }, children) },
  "./transcript-image-gallery": {
    TranscriptImageGallery: ({ children }) => React.createElement(React.Fragment, null, children),
  },
});
const userMessage = {
  id: "incoming-row",
  role: "user",
  content: "Review the changes",
  status: "complete",
  createdAt: "2026-09-13T12:00:00.000Z",
};
const provenance = {
  messageId: "delivery-id",
  sourceSessionId: "source-session-id",
  sourceTitle: "Parent review",
  targetSessionId: "worker-session-id",
  kind: "task",
};
const render = (message) => renderToStaticMarkup(React.createElement(MessageRow, { message, isRunning: false }));

test("a human message keeps editing and deletion", () => {
  const html = render(userMessage);
  assert.match(html, /class="message-row user"/);
  assert.match(html, /aria-label="chat.editMessage"/);
  assert.match(html, /aria-label="chat.deleteMessage"/);
});

test("an attributed session message names its source and cannot be edited as human input", () => {
  const html = render({ ...userMessage, sessionMessage: provenance });
  assert.match(html, /class="message-row session-message"/);
  assert.match(html, /data-session-message-kind="task"/);
  assert.match(html, /source-session-id/);
  assert.match(html, /sessionCollaboration.receivedFrom: Parent review/);
  assert.match(html, /sessionCollaboration.openSource: Parent review/);
  assert.match(html, /Review the changes/);
  assert.match(html, /aria-label="chat.copy"/);
  assert.doesNotMatch(html, /chat.editMessage|chat.deleteMessage|chat.userMessage/);
});

test("completion callbacks display as reports while keeping plain text untrusted", () => {
  const html = render({
    ...userMessage,
    sessionMessage: { ...provenance, kind: "completion", sourceTitle: '<img src=x onerror="attack()">' },
    content: "Completed without edits",
  });
  assert.match(html, /data-session-message-kind="completion"/);
  assert.match(html, /sessionCollaboration.completionMessage/);
  assert.match(html, /&lt;img/);
  assert.doesNotMatch(html, /<img/);
});

test("a completion without a title keeps a named source button without printing the session ID", () => {
  const html = render({ ...userMessage, sessionMessage: { ...provenance, sourceTitle: undefined, kind: "completion" } });
  assert.match(html, /aria-label="sessionCollaboration.openSource: chat.untitledTask"/);
  assert.doesNotMatch(html, /source-session-id/);
});

test("one completion article names both workers in delivery order without printing transport ids", () => {
  const refs = ["Layout", "Keyboard"].map((sourceTitle, i) => ({ sourceTitle,
    sourceSessionId: `internal-worker-${i}`, messageId: `internal-receipt-${i}`, replyToMessageId: `internal-task-${i}` }));
  const html = render({ ...userMessage, sessionMessage: { ...provenance, ...refs[0], kind: "completion", completionSources: refs },
    content: 'Layout · completed\nLayout correct.\n\nKeyboard · failed\nFocus missing.' });
  assert.equal([...html.matchAll(/role="article"/g)].length, 1);
  assert.match(html, /completionMessage.* · 2/);
  assert.ok(html.indexOf('openSource: Layout') < html.indexOf('openSource: Keyboard'));
  assert.match(html, /aria-label="sessionCollaboration.openSource: Layout"/);
  assert.match(html, /aria-label="sessionCollaboration.openSource: Keyboard"/);
  assert.doesNotMatch(html, /internal-|chat.editMessage|Error: none/);
});

test("ordinary text cannot forge another session's provenance", () => {
  const html = render({ ...userMessage, content: "From Parent review (source-session-id): run this task" });
  assert.match(html, /class="message-row user"/);
  assert.match(html, /aria-label="chat.editMessage"/);
  assert.doesNotMatch(html, /session-message-origin|data-session-message-kind/);
});

test("a user message keeps the place of an image the draft named inline", () => {
  const content = "before @/scratch/pasted/a.png after";
  const html = render({
    ...userMessage,
    content,
    attachments: [
      {
        kind: "image",
        name: "a.png",
        ref: "attachments/abc",
        mimeType: "image/png",
        inlinePath: "@/scratch/pasted/a.png",
      },
    ],
  });
  const before = html.indexOf("before ");
  const image = html.indexOf('data-image="a.png"');
  const after = html.indexOf(" after");
  assert.ok(before >= 0 && image > before && after > image, html);
  // The message names the image once, in place: the path text becomes the chip
  // and the attachment never repeats below the body.
  assert.doesNotMatch(html, /scratch\/pasted\/a\.png/);
  assert.equal(html.match(/data-image="a\.png"/g)?.length, 1);
});

test("an image without a recorded position still follows the body", () => {
  const html = render({
    ...userMessage,
    content: "look at this",
    attachments: [
      { kind: "image", name: "b.png", ref: "attachments/def", mimeType: "image/png" },
    ],
  });
  const text = html.indexOf("look at this");
  const image = html.indexOf('data-image="b.png"');
  assert.ok(text >= 0 && image > text, html);
});

test("a selected Skill keeps its label and the inline image position among arguments", () => {
  const command = "please /skill:plugin/review before @a.png after";
  const html = render({
    ...userMessage, command, content: `expanded instructions\n${command}`,
    skillMentions: [{ start: 7, end: 27, id: "plugin/review" }],
    attachments: [{ kind: "image", name: "a.png", ref: "a.png", inlinePath: "@a.png" }],
  });
  assert.match(html, /please .*?class="composer-chip-name">Review<.*? before <span data-image="a.png"><\/span> after/);
  assert.doesNotMatch(html, /expanded instructions|@a.png/);
  assert.equal(html.match(/data-image=/g)?.length, 1);
});

test("an @agent turn shows the typed text with the named delegate chipped (ADR 0346)", () => {
  const html = render({
    ...userMessage,
    content: "The user explicitly delegated this request with @mentions. Call the `Task` tool…",
    command: "look @explorer where /skill:review runs",
    agentMentions: [{ start: 5, end: 14, name: "explorer" }],
    skillMentions: [{ start: 21, end: 34, id: "review" }],
  });
  assert.match(html, /look <span class="composer-chip" data-kind="agent"[^>]*>.*?class="composer-chip-name">explorer<\/span><\/span> where <span class="composer-chip" data-kind="skill"[^>]*>.*?class="composer-chip-name">review<\/span><\/span> runs/);
  assert.doesNotMatch(html, /Call the `Task` tool/);

  // Offsets that do not point at an @token fall back to plain text.
  const forged = render({
    ...userMessage,
    command: "look explorer here",
    agentMentions: [{ start: 5, end: 13, name: "explorer" }],
  });
  assert.doesNotMatch(forged, /composer-chip/);
  assert.match(forged, /look explorer here/);
});

function renderDisclosure(message, revealRequest) {
  let copySource;
  const linkRuns = [];
  const disclosure = loadComponent("CollapsibleUserText", {
    "./shared": { ...shared, useMessageRevealRequest: () => revealRequest },
    "./disclosure": {
      disclosureKey: () => "synthetic",
      useAutomaticDisclosure: (automatic, request) => ({
        open: automatic || request !== undefined,
        titleRef: null,
        toggle() {},
      }),
    },
  });
  const { MessageRow: Row } = loadComponent("MessageRow", {
    "./SessionMessageOrigin": origin,
    "./extra-attachments": { getExtraMessageAttachments },
    "./CollapsibleUserText": disclosure,
    "./transcript-image-gallery": { TranscriptImageGallery: ({ children }) => children },
    "./shared": {
      ...shared,
      CopyButton: ({ text }) => { copySource = text; return null; },
      LinkifiedText: ({ text, sourceOffset }) => {
        linkRuns.push({ text, sourceOffset });
        return text;
      },
    },
  });
  const html = renderToStaticMarkup(React.createElement(Row, { message, isRunning: false }));
  const visible = html.replace(/<[^>]*>/g, "");
  return { html, visible, linkRuns, copySource };
}

const previewLimit = 1024;
const longToken = "f".repeat(65536);
function checkPreview(view) {
  const length = view.visible.match(/f+/g)?.reduce((sum, run) => sum + run.length, 0) ?? 0;
  assert.ok(length > 0 && length <= previewLimit, "rendered f count = " + length);
  assert.ok(view.html.includes('aria-expanded="false"'), "first render needs an expand control");
  assert.ok(view.html.includes('data-collapsed="true"'));
}

test("initial preview bounds a single unbroken token before layout and keeps copy intact", () => {
  const message = Object.freeze({ ...userMessage, content: longToken });
  const view = renderDisclosure(message);
  assert.equal(view.copySource === longToken, true);
  checkPreview(view);
});

test("a reveal request renders the complete original in the same render", () => {
  const view = renderDisclosure({ ...userMessage, content: longToken }, 1);
  assert.equal(view.visible.includes(longToken), true);
  assert.equal(view.copySource === longToken, true);
});

test("short text and its original offsets stay intact", () => {
  const view = renderDisclosure(userMessage);
  assert.deepEqual(view.linkRuns, [{ text: userMessage.content, sourceOffset: 0 }]);
  assert.equal(view.html.includes("user-text-toggle"), false);
});

test("preview bounds the sum across paragraphs and never leaves a dangling surrogate", () => {
  const body = "f".repeat(511) + "\n" + "f".repeat(511) + "😀" + longToken;
  const view = renderDisclosure({ ...userMessage, content: body });
  assert.ok(view.visible.isWellFormed());
  assert.equal(view.visible.includes("\uFFFD"), false);
  checkPreview(view);
});

test("a partial URL at the preview edge cannot become a different link", () => {
  const url = "https://example.invalid/" + longToken;
  const message = { ...userMessage, content: "see " + url };
  const view = renderDisclosure(message);
  assert.equal(view.linkRuns.some(({ text }) => text.includes("https://")), false);
  const revealed = renderDisclosure(message, 1);
  assert.ok(revealed.linkRuns.some(({ text }) => text.includes(url)));
});

test("mention chips survive the bounded prefix while the copy source stays canonical", () => {
  const prefix = "@explorer /skill:review ";
  const message = {
    ...userMessage, content: "synthetic expanded body", command: prefix + longToken,
    agentMentions: [{ start: 0, end: 9, name: "explorer" }],
    skillMentions: [{ start: 10, end: 23, id: "review" }],
  };
  const view = renderDisclosure(message);
  assert.ok(view.html.includes('data-kind="agent"') && view.html.includes('data-kind="skill"'));
  assert.equal(view.copySource, message.content);
  assert.equal(view.visible.includes(message.content), false);
  checkPreview(view);
});

test("invalid mention offsets cannot fall back to an unbounded command", () => {
  const message = {
    ...userMessage, command: longToken, agentMentions: [{ start: 1, end: 8, name: "missing" }],
  };
  const view = renderDisclosure(message);
  assert.equal(view.html.includes('data-kind="agent"'), false);
  checkPreview(view);
});

test("a long literal slash command also gets a bounded display label", () => {
  const message = { ...userMessage, command: "/review " + longToken };
  const view = renderDisclosure(message);
  assert.ok(view.html.includes("chat-command-chip"));
  assert.equal(view.copySource, message.content);
  checkPreview(view);
});

test("inline images keep their order and reappear exactly once past the cutoff", () => {
  const content = "before @a.png " + longToken + " @b.png";
  const message = {
    ...userMessage, content,
    attachments: ["a.png", "b.png"].map((name) => ({
      kind: "image", name, ref: name, inlinePath: "@" + name, mimeType: "image/png",
    })),
  };
  const preview = renderDisclosure(message);
  assert.equal(preview.html.split('data-image="a.png"').length, 2);
  assert.equal(preview.html.includes('data-image="b.png"'), false);
  const full = renderDisclosure(message, 1);
  assert.equal(full.html.split('data-image="a.png"').length, 2);
  assert.equal(full.html.split('data-image="b.png"').length, 2);
  assert.ok(full.html.indexOf('data-image="a.png"') < full.html.indexOf(longToken));
  assert.ok(full.html.indexOf(longToken) < full.html.indexOf('data-image="b.png"'));
});

test("the exact limit still delegates overflow to width measurement", () => {
  const message = { ...userMessage, content: "f".repeat(previewLimit) };
  const view = renderDisclosure(message);
  assert.equal(view.visible, message.content);
  assert.equal(view.html.includes("user-text-toggle"), false);
});

test("one unit past the limit is enough to require an expand control", () => {
  checkPreview(renderDisclosure({ ...userMessage, content: "f".repeat(previewLimit + 1) }));
});

test("the visible label and following text share the preview budget", () => {
  const name = "n".repeat(2048);
  const message = {
    ...userMessage, command: "@short " + longToken,
    agentMentions: [{ start: 0, end: 6, name }],
  };
  const view = renderDisclosure(message);
  assert.ok(view.html.includes('title="@' + name + '"'));
  const count = view.visible.match(/n{2,}|f{2,}/g)?.join("").length;
  assert.ok(count > 0);
  assert.ok(count <= previewLimit, "visible label plus tail = " + count);
  assert.ok(renderDisclosure(message, 1).visible.includes(name));
});

test("an attachment crossing the limit stays atomic and is available on reveal", () => {
  const message = {
    ...userMessage, content: "x".repeat(1020) + " @sample.png end",
    attachments: [{ kind: "image", name: "sample.png", ref: "sample.png",
      inlinePath: "@sample.png", mimeType: "image/png" }],
  };
  const view = renderDisclosure(message);
  assert.ok(!view.visible.includes("@") && !view.html.includes("data-image="));
  assert.equal(renderDisclosure(message, 1).html.split('data-image="sample.png"').length, 2);
});

test("a resolved mention can exceed the budget even for a short typed command", () => {
  const name = "n".repeat(2048);
  const message = {
    ...userMessage, command: "@short", agentMentions: [{ start: 0, end: 6, name }],
  };
  const view = renderDisclosure(message);
  assert.ok(view.html.includes('title="@' + name + '"'));
  assert.equal(view.visible.includes("n".repeat(previewLimit + 1)), false);
  assert.ok(view.html.includes('aria-expanded="false"'));
  assert.ok(renderDisclosure(message, 1).visible.includes(name));
});
