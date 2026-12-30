import { clampThinkingLevel } from "@pi-desktop/agent-runtime";
import {
  THINKING_LEVELS,
  isSessionThinkingLevel,
  sessionThinkingMenuLevels,
  type LanThinking,
  type SessionThinkingLevel,
  type ThinkingLevel,
} from "@pi-desktop/shared";
import { LanError } from "./error.js";

/** The model a session's next turn runs, resolved by Desktop's provider catalog. */
export type LanThinkingTarget = {
  providerId: string;
  modelId: string;
  supportsReasoning: boolean;
  supportedThinkingLevels: readonly ThinkingLevel[];
  /** The binding's saved default; applies while the session has no model pin. */
  defaultThinkingLevel?: SessionThinkingLevel | null;
};
export type LanThinkingSession = { id: string; providerId?: string | null; modelId?: string | null; thinkingLevel?: string };
export type ReadThinkingTarget = (session: LanThinkingSession) => Promise<LanThinkingTarget | null>;

/** Desktop Composer's reasoning menu for the same effective capabilities. */
export function lanThinkingLevels(target: LanThinkingTarget): SessionThinkingLevel[] {
  const available = target.supportsReasoning
    ? THINKING_LEVELS.filter((level) => target.supportedThinkingLevels.includes(level))
    : [];
  return sessionThinkingMenuLevels(available);
}

/** The level the next turn applies, by the same rule as session launch. */
export function lanEffectiveThinkingLevel(session: LanThinkingSession, target: LanThinkingTarget): SessionThinkingLevel {
  const requested = (session.providerId === target.providerId ? session.thinkingLevel : undefined) ??
    target.defaultThinkingLevel;
  return clampThinkingLevel(target, isSessionThinkingLevel(requested) ? requested : "off");
}

export function lanThinkingView(session: LanThinkingSession, target: LanThinkingTarget, revision: string): LanThinking {
  return { level: lanEffectiveThinkingLevel(session, target), levels: lanThinkingLevels(target), revision };
}

export function parseLanThinkingChoice(body: Record<string, unknown>): { level: SessionThinkingLevel; revision: string } {
  const { level, revision } = body;
  if (Object.keys(body).length !== 2 || !isSessionThinkingLevel(level) ||
    typeof revision !== "string" || !/^[A-Za-z0-9_-]{12}$/.test(revision)) throw new LanError(400, "INVALID_ARGUMENT");
  return { level, revision };
}
