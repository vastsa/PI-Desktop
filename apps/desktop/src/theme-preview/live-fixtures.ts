import type { ComposerCommand, FsIndexResult, ProviderPublic, SessionSummary, SubagentDefinition, UiMessage } from "@pi-desktop/shared";

function model(id: string, alias: string, contextWindow: number, maxTokens: number): ProviderPublic["models"][number] {
  return { id, alias, contextWindow, maxTokens, thinkingLevels: ["low", "medium", "high"], defaultThinkingLevel: "medium" };
}

export const provider: ProviderPublic = {
  id: "preview", name: "Preview", type: "custom", vendorKey: "preview", protocol: "openai-completions",
  createdAt: "2025-01-01T12:00:00Z", updatedAt: "2025-01-01T12:00:00Z",
  enabled: true, authKind: "none", hasSecret: false, supportsReasoning: true,
  supportedThinkingLevels: ["low", "medium", "high"],
  models: [
    model("studio-code", "Studio Code", 128000, 8192),
    model("studio-fast", "Studio Fast", 64000, 4096),
    model("studio-vision", "Studio Vision", 256000, 16384),
  ],
};
export const localProvider: ProviderPublic = {
  ...provider, id: "local-preview", vendorKey: "local-preview", name: "Local",
  models: [model("atlas-mini", "Atlas Mini", 32000, 4096)],
};
export const previewAgents: SubagentDefinition[] = [
  { name: "reviewer", description: "Review the changes and check keyboard access", tools: [], prompt: "", source: "builtin" },
  { name: "designer", description: "Compare palettes and layout", tools: [], prompt: "", source: "builtin" },
];
export const previewCommands: ComposerCommand[] = [
  { kind: "skill", name: "palette", title: "Palette", skillId: "palette", description: "Check the theme palette" },
];
export const previewIndex: FsIndexResult = {
  entries: [{ kind: "dir", path: "src" }, { kind: "file", path: "src/palette.ts" }, { kind: "file", path: "README.md" }],
  truncated: false,
};
export const projectPath = "/preview/atlas";
export type Thread = { id: string; title: string; messages: UiMessage[] };
export type Fixtures = {
  project: string;
  sessions: Thread[];
  notification: string;
  dialog: string;
};
export function summary(thread: Thread, index: number): SessionSummary {
  const timestamp = new Date(Date.now() - index * 3600000).toISOString();
  return { id: thread.id, title: thread.title, messageCount: thread.messages.length, projectPath,
    modelId: provider.models[0].id, providerId: provider.id, mode: "agent", thinkingLevel: "medium",
    permissionMode: "inherit", updatedAt: timestamp, createdAt: timestamp, supportsReasoning: true,
    supportedThinkingLevels: provider.supportedThinkingLevels };
}

export function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
export function text(value: unknown, fallback = "", limit = 256) {
  return typeof value === "string" ? value.slice(0, limit) : fallback;
}
function identifier(value: unknown, fallback: string, seen: Set<string>) {
  let id = typeof value === "string" && /^[a-zA-Z0-9-]{1,64}$/.test(value) && !(value in Object.prototype) ? value : fallback;
  let suffix = 0;
  while (seen.has(id)) id = `${fallback}-${++suffix}`;
  seen.add(id);
  return id;
}

// Only project display data and plain text fields cross the frame boundary. In
// particular, never hydrate arbitrary UiMessage attachments or plugin payloads.
export function message(input: unknown, id: string): UiMessage {
  const row = record(input);
  const role = row.role === "user" || row.role === "tool" ? row.role : "assistant";
  const content = text(row.content, "", 8192);
  const base = { id, role, content, createdAt: new Date().toISOString() } satisfies UiMessage;
  if (role === "assistant") return { ...base, thinking: text(row.thinking, "", 2048) || undefined,
    providerId: provider.id, modelId: provider.models[0].id,
    usage: { inputTokens: 23200, outputTokens: 480, totalTokens: 23680 } };
  if (role === "user") return base;
  const status = row.toolStatus ?? row.status;
  const toolStatus = status === "running" || status === "error" || status === "denied" ? status : "success";
  const toolName = text(row.toolName ?? row.name, "bash", 48);
  const args = record(row.toolArgs);
  const toolArgs = toolName === "bash" ? { command: text(row.command ?? args.command, "npm test") }
    : { path: text(row.path ?? args.path, "src/palette.ts") };
  return { ...base, toolName, toolStatus, toolArgs,
    toolResult: { details: { stdout: content }, content: [{ type: "text", text: content }] } };
}

function messages(rows: unknown[]) {
  const seen = new Set<string>();
  return rows.slice(0, 100).map((row, i) => message(row, identifier(record(row).id, `m-${i}`, seen)));
}
export function defaults(): Fixtures {
  return {
    project: "Atlas UI", notification: "All 24 tests passed", dialog: "Review the color palette",
    sessions: [
      { id: "palette", title: "Review the color palette", messages: messages([
        { role: "user", content: "Can you check the palette in our component library? Focus on keyboard navigation and dark mode." },
        { thinking: "I should compare the design tokens against the accessibility tests before changing the focus ring.", content: "I’ll check the token definitions and run the existing tests first." },
        { role: "tool", toolName: "read", content: "export const accent = '#5479da';" },
        { role: "tool", command: "npm test -- palette", toolStatus: "error", content: "FAIL  palette.test.ts\nExpected contrast ≥ 4.5; received 3.9\n23 passed, 1 failed" },
        { content: "The muted action fails on light surfaces. The dark variant passes.\n\n| Token | Light | Dark |\n| :--- | ---: | ---: |\n| Primary | 5.4 | 6.2 |\n| Muted | 3.9 | 4.8 |\n\nI’d adjust the light token without changing the dark palette." },
        { role: "user", content: "Update the token and verify the fix. Show me the final code." },
        { thinking: "Keep the change scoped to muted text and verify the focus style separately.", content: "I’ll update `src/palette.ts` and rerun both suites." },
        { role: "tool", toolName: "edit", content: "Updated the muted foreground token." },
        { role: "tool", command: "npm test -- palette focus", content: "PASS  palette.test.ts\nPASS  focus.test.ts\n\nTest Suites: 2 passed\nTests: 24 passed\nTime: 0.84s" },
        { role: "tool", command: "npm run typecheck", content: "> tsc --noEmit\nNo errors found." },
        { content: "### Palette updated\n\nThe muted label now reaches **4.8:1** contrast. All 24 checks passed.\n\n```ts\nexport const palette = {\n  accent: '#5479da',\n  muted: '#64748b',\n} as const;\n```\n\n- Keyboard focus remains visible.\n- Dark mode is unchanged." },
      ]) },
      ...["Navigation shortcuts", "Refactor theme tokens", "Release checklist"].map((title, index) => ({
        id: `task-${index}`, title, messages: messages([{ role: "user", content: title },
          { content: `## ${title}\n\n- Review the component library\n- Check both color schemes\n- Run the tests` }]),
      })),
    ],
  };
}

export function editFixtures(previous: Fixtures, input: unknown, activeId?: string): Fixtures {
  const patch = record(input);
  const seen = new Set<string>();
  const sessions = Array.isArray(patch.sessions) && patch.sessions.length
    ? patch.sessions.slice(0, 16).map((item, i) => {
      const row = record(item);
      const id = identifier(row.id, `session-${i}`, seen);
      return { id, title: text(row.title ?? item, `Session ${i + 1}`),
        messages: Array.isArray(row.messages) ? messages(row.messages) : previous.sessions.find(s => s.id === id)?.messages ?? [] };
    }) : previous.sessions.slice();
  const index = Math.max(0, sessions.findIndex(s => s.id === activeId));
  const current = sessions[index];
  let rows = Array.isArray(patch.messages) ? messages(patch.messages) : current.messages;
  if (patch.tool || patch.toolName || patch.toolStatus) {
    const update = record(patch.tool);
    const tool = rows.find(m => m.role === "tool" && (update.id ? m.id === update.id : m.toolName === "bash"));
    const replacement = message({ ...tool, role: "tool", toolName: update.toolName ?? update.name ?? patch.toolName ?? tool?.toolName,
      toolStatus: update.toolStatus ?? update.status ?? patch.toolStatus ?? tool?.toolStatus,
      content: update.content ?? update.output ?? tool?.content, command: update.command, path: update.path }, tool?.id ?? `tool-${rows.length}`);
    rows = tool ? rows.map(row => row === tool ? replacement : row) : [...rows, replacement];
  }
  sessions[index] = { ...current, title: text(patch.session ?? patch.title, current.title), messages: rows };
  return { sessions, project: text(patch.project, previous.project), notification: text(patch.notification, previous.notification), dialog: text(patch.dialog, previous.dialog) };
}
