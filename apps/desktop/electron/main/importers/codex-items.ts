import type { MessageUsage } from "@pi-desktop/shared";
import { type CodexObject, iso, number, object, string } from "./codex-source";
import type { ImportedSourceImage, ImportedUiMessage } from "./types";

export interface CodexTurnContext {
  modelId?: string;
  reasoningEffort?: string;
  usage?: MessageUsage;
}

export type CodexItemMessage = Pick<ImportedUiMessage, "id" | "createdAt" | "turnId" | "sourceItemId">;

const IMAGE_DATA = /^data:image\/(?:png|jpe?g|gif|webp);base64,[a-z0-9+/]+={0,2}$/i;

function inlineImage(url: unknown): ImportedSourceImage | undefined {
  const data = string(url);
  return data && IMAGE_DATA.test(data)
    ? { dataUrl: data.replace(/^data:image\/jpg;/i, "data:image/jpeg;") }
    : undefined;
}

function sourceImage(part: CodexObject): ImportedSourceImage | undefined {
  if (["input_image", "image"].includes(String(part.type))) {
    const url = string(part.url ?? part.image_url) ?? string(object(part.image_url)?.url);
    const data = typeof part.data === "string" && typeof part.mimeType === "string"
      ? `data:${part.mimeType};base64,${part.data}` : undefined;
    const image = inlineImage(url ?? data);
    if (image) return image;
  }
  if (["localImage", "local_image", "input_image"].includes(String(part.type))) {
    const imagePath = string(part.path);
    if (imagePath && !imagePath.includes("\0") && !imagePath.includes("://")) {
      return { path: imagePath };
    }
  }
  return undefined;
}

function generatedImage(value: unknown): ImportedSourceImage | undefined {
  const image = inlineImage(value);
  if (image) return image;
  const data = string(value);
  if (!data) return undefined;
  const mimeType = data.startsWith("iVBORw0KGgo") ? "image/png"
    : data.startsWith("/9j/") ? "image/jpeg"
    : data.startsWith("R0lGOD") ? "image/gif"
    : data.startsWith("UklGR") ? "image/webp" : undefined;
  return mimeType ? inlineImage(`data:${mimeType};base64,${data}`) : undefined;
}

function contentText(contents: unknown): string {
  if (typeof contents === "string") return contents;
  if (!Array.isArray(contents)) return "";
  return contents
    .map((part) => typeof part === "string" ? part : string(object(part)?.text))
    .filter((text): text is string => text !== undefined)
    .join("\n");
}

function sourceImages(contents: unknown): ImportedSourceImage[] {
  if (!Array.isArray(contents)) return [];
  return contents.flatMap((part) => {
    const data = object(part);
    const image = data && sourceImage(data);
    return image ? [image] : [];
  });
}

function toolMedia(result: unknown) {
  const record = object(result);
  const parts: unknown = Array.isArray(result) ? result : record?.content;
  if (!Array.isArray(parts)) return { result, images: [] };
  const images: ImportedSourceImage[] = [];
  const content = parts.map((part) => {
    const item = object(part);
    if (!item) return part;
    const image = sourceImage(item);
    if (!image) return part;
    images.push(image);
    return { type: item.type, mimeType: item.mimeType };
  });
  return { result: record ? { ...record, content } : content, images };
}

export function legacySyntheticText(text: string): boolean {
  // Rollouts include model-facing preambles as synthetic response items.
  return [
    "# AGENTS.md", "# Context from my IDE setup", "# In app browser:",
    "# Browser comments:", "# Files mentioned by the user:", "# Diff comments:",
    "# Selected text:", "# Review findings:", "You are Codex", "<environment",
    "<user_instructions", "<permissions instructions", "<collaboration_mode",
  ].some((prefix) => text.trimStart().startsWith(prefix));
}

export function userText(item: CodexObject): string | undefined {
  if (item.type === "user_message") return string(item.message);
  if (item.type === "userMessage" || (item.type === "message" && item.role === "user")) {
    return string(contentText(item.content));
  }
  return undefined;
}

export function readTurnContext(payload: CodexObject): CodexTurnContext {
  const modelId = string(payload.model) ?? string(object(payload.model)?.id);
  const reasoningEffort = string(payload.effort ?? payload.reasoning_effort);
  return {
    ...(modelId ? { modelId } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
  };
}

export function readTurnUsage(payload: CodexObject): MessageUsage | undefined {
  const info = object(payload.info);
  const usage = object(info?.last_token_usage);
  if (!usage) return undefined;
  const inputTokens = number(usage.input_tokens);
  const outputTokens = number(usage.output_tokens);
  if (inputTokens === undefined || outputTokens === undefined) return undefined;
  // Codex counts cache reads inside input_tokens; PI-Desktop stores them separately.
  const cached = number(usage.cached_input_tokens);
  const cacheReadTokens = cached === undefined ? undefined : Math.min(Math.max(0, cached), inputTokens);
  const contextWindowTokens = number(info?.model_context_window);
  return {
    inputTokens: inputTokens - (cacheReadTokens ?? 0),
    outputTokens,
    totalTokens: number(usage.total_tokens) ?? inputTokens + outputTokens,
    cacheReadTokens,
    reasoningTokens: number(usage.reasoning_output_tokens),
    ...(contextWindowTokens && contextWindowTokens > 0 ? { contextWindowTokens } : {}),
  };
}

function textMessage(
  base: CodexItemMessage,
  role: "user" | "assistant",
  text: string,
  images: ImportedSourceImage[] = [],
): ImportedUiMessage | undefined {
  if (!text.trim() && images.length === 0) return undefined;
  return {
    ...base,
    role,
    content: text,
    status: role === "assistant" ? "complete" : undefined,
    sourceImages: images.length ? images : undefined,
  };
}

export function toolMessage(
  base: CodexItemMessage,
  name: string,
  args: unknown,
  result: unknown,
  state?: unknown,
  callId: string = base.id,
): ImportedUiMessage {
  const toolStatus = state === "denied" ? "denied"
    : state === "failed" || state === "error" || state === "declined" ||
        state === "interrupted" || state === "cancelled" || state === "inProgress" ||
        state === "in_progress" ? "error" : "success";
  return {
    ...base,
    role: "tool",
    content: typeof result === "string" ? result : result === undefined ? "" : JSON.stringify(result),
    status: "complete",
    toolName: name,
    toolCallId: callId,
    toolStatus,
    toolArgs: args,
    toolResult: result,
    isError: toolStatus !== "success",
  };
}

export function convertCodexItem(
  item: CodexObject,
  base: CodexItemMessage,
  legacy: boolean,
): ImportedUiMessage | undefined {
  switch (item.type) {
    case "userMessage":
    case "agentMessage":
    case "user_message":
    case "agent_message":
    case "message":
    case "plan": {
      const role = item.type === "userMessage" || item.type === "user_message" ? "user"
        : item.type === "message" ? item.role : "assistant";
      if (role !== "user" && role !== "assistant") return undefined;
      const text = contentText(item.content ?? item.text ?? item.message);
      if (legacy && role === "user" && legacySyntheticText(text)) return undefined;
      return textMessage(base, role, text, sourceImages(item.content));
    }
    case "reasoning":
    case "agent_reasoning": {
      // Only human-readable text is allowed here. Provider-encrypted state
      // and opaque replay signatures never leave the Codex source.
      const thinking = [...new Set([contentText(item.summary), contentText(item.content ?? item.text)])]
        .filter((text) => text.trim()).join("\n\n");
      return thinking
        ? { ...base, role: "assistant", content: "", thinking, thinkingDisplayOnly: true, status: "complete" }
        : undefined;
    }
    case "commandExecution": {
      const message = toolMessage(base, "bash", {
        command: item.command,
        cwd: item.cwd,
        exitCode: item.exitCode,
      }, item.aggregatedOutput, item.status);
      return { ...message, toolDurationMs: number(item.durationMs) };
    }
    case "fileChange":
      return toolMessage(base, item.type, undefined, item.changes, item.status);
    case "webSearch":
    case "web_search_call":
      return toolMessage(base, "webSearch", { query: item.query, action: item.action }, item.results, item.status);
    case "mcpToolCall":
    case "dynamicToolCall": {
      const { result, images } = toolMedia(item.result ?? item.contentItems ?? item.error);
      return {
        ...toolMessage(
          base,
          [string(item.server), string(item.tool)].filter(Boolean).join("__") || item.type,
          item.arguments,
          result,
          item.error != null || object(item.result)?.isError === true || item.success === false
            ? "error" : item.status,
        ),
        toolDurationMs: number(item.durationMs),
        sourceImages: images.length ? images : undefined,
      };
    }
    case "imageView":
    case "image_view":
    case "imageGeneration": {
      const image = generatedImage(item.result) ??
        sourceImage({ type: "localImage", path: item.savedPath ?? item.path });
      return {
        ...toolMessage(base, item.type, { prompt: item.revisedPrompt, path: item.path }, item.failure, item.status),
        sourceImages: image ? [image] : undefined,
      };
    }
    case "collabAgentToolCall":
      return toolMessage(base, string(item.tool) ?? item.type, {
        prompt: item.prompt,
        receiverThreadIds: item.receiverThreadIds,
      }, item.agentsStates, item.status);
    case "enteredReviewMode":
    case "exitedReviewMode":
      return textMessage(base, "assistant", contentText(item.review));
    default:
      return undefined;
  }
}

export function enrichCodexMessages(
  messages: ImportedUiMessage[],
  turns: ReadonlyMap<string, CodexTurnContext>,
  defaults: CodexTurnContext & { providerId?: string },
): ImportedUiMessage[] {
  const lastAnswerByTurn = new Map<string, number>();
  for (const [index, message] of messages.entries()) {
    if (message.role === "assistant" && message.content && message.turnId) {
      lastAnswerByTurn.set(message.turnId, index);
    }
  }
  return messages.map((message, index) => {
    if (message.role !== "assistant") return message;
    const turn = turns.get(message.turnId ?? "");
    return {
      ...message,
      modelId: turn?.modelId ?? defaults.modelId,
      providerId: defaults.providerId,
      reasoningEffort: turn?.reasoningEffort ?? defaults.reasoningEffort,
      usage: lastAnswerByTurn.get(message.turnId ?? "") === index ? turn?.usage : undefined,
    };
  });
}

export function itemTime(value: unknown, fallback: string): string {
  return iso(value, fallback) ?? fallback;
}
