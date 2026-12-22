import type { CommandItem, ComposerCommand } from "@pi-desktop/shared";

/**
 * Single source of truth for first-party commands: the palette search list
 * and the composer "/" menu aliases both derive from it (D123, spec 04 §7).
 */
export type BuiltinCommandDef = CommandItem & {
  /** Composer slash alias, unique across the merged command namespace. */
  slash: string;
  /** Concise description shown in the composer `/` menu. */
  description: string;
};

export const BUILTIN_COMMANDS: BuiltinCommandDef[] = [
  {
    id: "builtin.task.plan",
    title: "Plan",
    category: "Task",
    description: "Draft and review a step-by-step plan before executing",
    keywords: ["plan", "planning", "task", "steps"],
    source: "builtin",
    slash: "plan",
  },
  {
    id: "builtin.task.goal",
    title: "Goal",
    category: "Task",
    description: "Run an autonomous multi-round goal toward clear criteria",
    keywords: ["goal", "objective", "autonomous", "task"],
    source: "builtin",
    slash: "goal",
  },
  {
    id: "builtin.session.new",
    title: "New session",
    category: "Session",
    description: "Start a fresh unsent task draft in this workspace",
    keywords: ["new", "chat", "task", "session"],
    source: "builtin",
    slash: "new",
  },
  {
    id: "builtin.agent.compact",
    title: "Compact conversation context",
    category: "Session",
    description: "Summarize conversation history to free up context",
    keywords: ["compact", "context", "tokens", "summarize"],
    source: "builtin",
    slash: "compact",
  },
  {
    id: "builtin.session.fast",
    title: "Toggle Fast inference",
    category: "Session",
    description: "Toggle lower-latency fast inference for this session",
    keywords: ["fast", "speed", "priority", "service tier"],
    source: "builtin",
    slash: "fast",
  },
  {
    id: "builtin.session.ultrafast",
    title: "Toggle Ultrafast inference",
    category: "Session",
    description: "Toggle OpenAI's ultrafast service tier for this session",
    keywords: ["ultrafast", "fast", "speed", "service tier"],
    source: "builtin",
    slash: "ultrafast",
  },
];

/** Palette-shaped items (no slash/description fields leak into the palette contract). */
export function builtinPaletteItems(): CommandItem[] {
  return BUILTIN_COMMANDS.map(({ slash: _slash, description: _description, ...item }) => item);
}

/** Composer "/" menu entries for the builtin group. */
export function builtinComposerCommands(): ComposerCommand[] {
  return BUILTIN_COMMANDS.map((def) => ({
    name: def.slash,
    kind: "builtin",
    title: def.title,
    description: def.description,
    id: def.id,
  }));
}
