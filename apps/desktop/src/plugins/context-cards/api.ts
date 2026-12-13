import { IPC, type ContextCardActionRequest, type ContextCardGroup } from "@pi-desktop/shared";
import { invoke } from "../../lib/api";

export type { ContextCardGroup } from "@pi-desktop/shared";

export function readContextCards(sessionId: string): Promise<ContextCardGroup[]> {
  return invoke<ContextCardGroup[]>(IPC.invoke.pluginContextCardsRead, sessionId);
}

export function runContextCardAction(sessionId: string, group: ContextCardGroup, itemId?: string): Promise<void> {
  const request: ContextCardActionRequest = {
    sessionId, pluginId: group.pluginId, id: group.id, generation: group.generation,
    ...(itemId !== undefined && { itemId }),
  };
  return invoke<void>(IPC.invoke.pluginContextCardAction, request);
}
