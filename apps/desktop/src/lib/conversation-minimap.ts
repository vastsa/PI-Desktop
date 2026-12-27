import { responsesAnswerText, type UiMessage } from "@pi-desktop/shared";
import { continuationSource } from "./continuation-source";
import { messageContentFacts } from "./transcript-summary";

export type ConversationMinimapMarker = {
  id: string;
  role: "user" | "assistant";
  preview: string;
};

export const CONVERSATION_MINIMAP_PREVIEW_MAX_CHARS = 280;

export function shouldRenderConversationMinimap({
  markerCount,
  overflows,
  hasEarlier,
}: {
  markerCount: number;
  overflows: boolean;
  hasEarlier: boolean;
}): boolean {
  return markerCount > 0 && (hasEarlier || (markerCount >= 2 && overflows));
}

export function mergeOutlineMessages(history: UiMessage[], live: UiMessage[]): UiMessage[] {
  if (!history.length) return live;
  if (!live.length) return history;
  const liveIds = new Set(live.map(message => message.id));
  const boundary = history.findIndex(message => liveIds.has(message.id));
  return [...(boundary < 0 ? history : history.slice(0, boundary)), ...live];
}

const previews = new WeakMap<UiMessage, string>();

function preview(message: UiMessage): string {
  const cached = previews.get(message);
  if (cached !== undefined) return cached;
  const text = message.role === "assistant" && message.providerReplay
    ? responsesAnswerText(message.content, message.providerReplay).trim()
    : message.command?.trim() || messageContentFacts(message).trimmedContent;
  const result = text.slice(0, CONVERSATION_MINIMAP_PREVIEW_MAX_CHARS);
  previews.set(message, result);
  return result;
}

type RequestPair = { prompt: UiMessage; answer?: UiMessage };

export function buildConversationMinimapMarkers(
  messages: UiMessage[],
): ConversationMinimapMarker[] {
  const requests: RequestPair[] = [];
  const owners = new Map<string, RequestPair>();
  let current: RequestPair | undefined;
  for (const message of messages) {
    if (message.parentToolCallId || message.nestedParentToolCallId || message.steering) continue;
    const turn = message.turnId;
    if (message.role === "user") {
      current = { prompt: message };
      requests.push(current);
      if (turn) owners.set(turn, current);
    } else if (message.role === "tool" && turn) {
      const source = continuationSource(message);
      if (source) {
        const root = owners.get(source.requestId);
        const direct = owners.get(source.sourceTurnId);
        current = root && direct && root !== direct ? undefined : root ?? direct;
        if (current) owners.set(turn, current);
      }
    } else if (message.role === "assistant") {
      const owner = turn ? owners.get(turn) ?? (!current?.prompt.turnId ? current : undefined) : current;
      if (!owner) continue;
      if (turn) owners.set(turn, owner);
      if (preview(message)) owner.answer = message;
    }
  }
  const markers: ConversationMinimapMarker[] = [];
  for (const { prompt, answer } of requests) {
    markers.push({ id: prompt.id, role: "user", preview: preview(prompt) });
    if (answer) markers.push({ id: answer.id, role: "assistant", preview: preview(answer) });
  }
  return markers;
}
