import type { PluginRunInput, PluginRunControl } from "@pi-desktop/plugin-sdk";
import { THINKING_LEVELS } from "@pi-desktop/shared";

export function reject(code: string): never {
  throw Object.assign(new Error("agent.run: " + code), { code });
}
export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function valid(value: unknown): asserts value {
  if (!value) reject("INVALID_ARGUMENT");
}
function fields(value: unknown, allowed: string[]): asserts value is Record<string, unknown> {
  valid(record(value) && Object.keys(value).every(key => allowed.includes(key)));
}
function id(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_.-]{1,128}$/.test(value);
}
function names(value: unknown, limit: number): asserts value is string[] {
  valid(Array.isArray(value) && value.length <= limit && value.every(id) && new Set(value).size === value.length);
}
function messages(value: unknown) {
  valid(Array.isArray(value) && value.length > 0 && value.length <= 512);
  let remaining = 200000;
  return value.map((message: unknown) => {
    fields(message, ["role", "content"]);
    const { role, content } = message;
    valid(role === "user" || role === "assistant");
    valid(typeof content === "string" && content.trim().length > 0);
    remaining -= content.length;
    valid(remaining >= 0);
    return { role, content } as const;
  });
}
function parseSession(value: unknown) {
  if (value === undefined) return;
  fields(value, ["id", "projectId", "persist", "visible", "title"]);
  const { id: existing, projectId, persist, visible, title } = value;
  valid(existing === undefined || id(existing));
  valid(projectId === undefined || id(projectId));
  valid(persist === undefined || typeof persist === "boolean");
  valid(visible === undefined || typeof visible === "boolean");
  valid(title === undefined || (typeof title === "string" && title.trim() && title.length <= 200));
  if (existing) valid(persist !== false && title === undefined);
  if (visible || title) valid(existing || persist);
  return { id: existing, projectId, persist, visible, title };
}
function parseScope(value: unknown) {
  if (value === undefined) return;
  fields(value, ["readOnly", "paths", "targets"]);
  const { readOnly, paths, targets } = value;
  valid(readOnly === undefined || typeof readOnly === "boolean");
  if (paths !== undefined) valid(Array.isArray(paths) && paths.length > 0 && paths.length <= 32 && paths.every(p =>
    typeof p === "string" && p.length <= 1024 && !p.includes(":") && p.split(/[\\/]/).every(s => s && s !== ".." && s !== ".")));
  if (targets !== undefined) names(targets, 32);
  return { readOnly, paths, targets };
}
function parseContext(value: unknown) {
  if (value === undefined) return;
  fields(value, ["projectInstructions", "memory", "defaultPrompt", "skills"]);
  const { projectInstructions, memory, defaultPrompt, skills } = value;
  valid(projectInstructions === undefined || typeof projectInstructions === "boolean");
  valid(memory === undefined || typeof memory === "boolean");
  valid(defaultPrompt === undefined || typeof defaultPrompt === "boolean");
  if (skills !== undefined) names(skills, 16);
  return { projectInstructions, memory, defaultPrompt, skills };
}
export function parseRun(raw: unknown): PluginRunInput | PluginRunControl {
  valid(record(raw));
  const { action, runId } = raw;
  if (action !== undefined && action !== "start") {
    fields(raw, action === "send" ? ["action", "runId", "messages"] : ["action", "runId"]);
    valid(id(runId));
    if (action === "send") return { action, runId, messages: messages(raw.messages).map(row => {
      valid(row.role === "user");
      return { role: "user", content: row.content };
    }) };
    valid(action === "stop" || action === "pause" || action === "resume" || action === "status");
    return { action, runId };
  }
  fields(raw, ["action", "modelKey", "messages", "tools", "system", "cacheKey", "maxTurns", "timeoutMs", "keepTemporaryChat",
    "background", "agentId", "session", "scope", "context", "maxTokens", "thinkingLevel", "attachments", "mode", "permissionMode"]);
  const { modelKey, tools = [], system, cacheKey, maxTurns = 8, timeoutMs = 120000, keepTemporaryChat = false,
    agentId, background = false, maxTokens, thinkingLevel, attachments } = raw;
  valid(typeof modelKey === "string" && modelKey.length <= 512 && /^[^/\s]+\/\S+$/.test(modelKey));
  valid(typeof keepTemporaryChat === "boolean" && typeof background === "boolean");
  valid(typeof maxTurns === "number" && Number.isInteger(maxTurns) && maxTurns >= 1 && maxTurns <= 32);
  valid(typeof timeoutMs === "number" && Number.isInteger(timeoutMs) && timeoutMs >= 1 && timeoutMs <= 300000);
  valid(maxTokens === undefined || (typeof maxTokens === "number" && Number.isSafeInteger(maxTokens) && maxTokens > 0));
  valid(system === undefined || (typeof system === "string" && system.length <= 32768));
  valid(cacheKey === undefined || (typeof cacheKey === "string" && cacheKey.trim().length > 0 && cacheKey.length <= 256));
  valid(agentId === undefined || id(agentId));
  names(tools, 32);
  const level = THINKING_LEVELS.find(level => level === thinkingLevel);
  valid(thinkingLevel === undefined || level);
  const session = parseSession(raw.session);
  const scope = parseScope(raw.scope);
  const context = parseContext(raw.context);
  valid(!keepTemporaryChat || !session);
  valid(!(session?.id || session?.persist) || agentId);
  valid(!scope?.paths || session?.projectId || session?.id);
  valid(!(context?.projectInstructions || context?.memory || context?.skills?.length) ||
    (!scope?.paths && (session?.projectId || session?.id)));
  valid(raw.mode === undefined || raw.mode === "agent");
  valid(raw.permissionMode === undefined || raw.permissionMode === "readOnly" || raw.permissionMode === "acceptEdits");
  if (attachments !== undefined) valid(Array.isArray(attachments) && attachments.length <= 8);
  let bytes = 8 * 1024 * 1024;
  const images = attachments?.map((image: unknown) => {
    fields(image, ["mimeType", "data"]);
    const { mimeType, data } = image;
    valid(typeof mimeType === "string" && /^image\/(png|jpeg|webp|gif)$/.test(mimeType));
    valid(typeof data === "string" && data.length && (bytes -= data.length) >= 0 && /^[a-zA-Z0-9+/]+=*$/.test(data));
    return { mimeType, data };
  });
  return { modelKey, messages: messages(raw.messages), tools, system, cacheKey, maxTurns, timeoutMs, keepTemporaryChat,
    agentId, background, maxTokens, thinkingLevel: level, session, context, attachments: images,
    scope: raw.permissionMode === "readOnly" ? { ...scope, readOnly: true } : scope };
}
