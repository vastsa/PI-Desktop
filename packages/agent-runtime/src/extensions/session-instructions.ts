import { createHash } from "node:crypto";
import { relative } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { TrustedExtensionRunner } from "./runner.js";

export function hasOpaqueCachePrefixHooks(runner?: TrustedExtensionRunner): boolean {
  return runner !== undefined && (runner.hasHandlers("before_agent_start") || runner.hasHandlers("context") ||
    runner.hasHandlers("before_provider_headers") || runner.hasHandlers("before_provider_request"));
}

export const INSTRUCTION_PREFIX = "plugin-instructions:";
const MAX_BYTES = 4096;
type Source = ReturnType<TrustedExtensionRunner["instructionSources"]>[number];
type Scope = { sessionId: string; projectPath?: string; window: string; mode: string };
type Owner = { pluginId: string; runtimeId: string };
type Snapshot = { sections: Record<string, string>; labels: Map<string, string>; owners: Owner[] };

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32);
}

function groups(runner: TrustedExtensionRunner | undefined, scope: Scope) {
  const grouped = new Map<string, Source[]>();
  for (const source of runner?.instructionSources() ?? []) {
    const id = source.spec.pluginId ?? digest(source.spec.id);
    const entries = grouped.get(id) ?? [];
    entries.push(source);
    grouped.set(id, entries);
  }
  return [...grouped.keys()].sort().map(id => {
    const entries = grouped.get(id)!;
    const { pluginId, pluginRuntimeId } = entries[0]!.spec;
    const policy = entries.map(({ spec, revisions }) => [relative(spec.root, spec.entry), revisions]);
    const key = digest([scope.sessionId, scope.projectPath, scope.window, id, policy]);
    const prefix = `${INSTRUCTION_PREFIX}${id}:`;
    const mode = encodeURIComponent(scope.mode);
    const owner = pluginId && pluginRuntimeId ? { pluginId, runtimeId: pluginRuntimeId } : undefined;
    return { entries, owner, label: prefix + mode, name: `${prefix}${key}:${mode}` };
  });
}

function restoredValues(messages: readonly AgentMessage[]) {
  const values = new Map<string, string>();
  for (const message of messages) {
    if (message.role !== "system") continue;
    for (const [name, text] of Object.entries(message.sections ?? {})) {
      if (!name.startsWith(INSTRUCTION_PREFIX)) continue;
      if (typeof text === "string" && Buffer.byteLength(text) <= MAX_BYTES) values.set(name, text);
      else values.delete(name);
    }
  }
  return values;
}

export class SessionInstructions {
  private readonly snapshots = new Map<string, Snapshot>();
  private window?: string;
  private active?: Snapshot;

  get ready() { return this.window !== undefined; }
  get owners() { return this.active?.owners ?? []; }

  get(mode: string) {
    return this.snapshots.get(mode)?.sections;
  }

  async load(runner: TrustedExtensionRunner | undefined, scope: Scope, messages: readonly AgentMessage[], cancelled: () => boolean) {
    const cached = this.window === scope.window ? this.snapshots.get(scope.mode) : undefined;
    if (cached) {
      if (cancelled() || cached === this.active) return false;
      this.active = cached;
      return true;
    }
    const saved = restoredValues(messages);
    const snapshot: Snapshot = { sections: {}, labels: new Map(), owners: [] };
    let remaining = MAX_BYTES;
    for (const { entries, name, label, owner } of groups(runner, scope)) {
      let text = saved.get(name);
      if (text === undefined) {
        for (const entry of entries) {
          await entry.read(scope.mode, result => {
            if (!result || typeof result !== "object" || !("text" in result) || typeof result.text !== "string") return;
            const next = [text, result.text.trim()].filter(Boolean).join("\n\n");
            if (Buffer.byteLength(next) <= remaining) text = next;
          });
          if (cancelled()) return false;
        }
      }
      if (text !== undefined && Buffer.byteLength(text) <= remaining) {
        snapshot.sections[name] = text;
        snapshot.labels.set(name, label);
        if (owner) snapshot.owners.push(owner);
        if (text) remaining -= Buffer.byteLength(text) + 2;
      }
    }
    if (cancelled()) return false;
    if (this.window !== scope.window) this.snapshots.clear();
    this.window = scope.window;
    this.snapshots.set(scope.mode, snapshot);
    this.active = snapshot;
    return saved.size > 0 || snapshot.labels.size > 0;
  }

  project(messages: AgentMessage[]): AgentMessage[] {
    let result = messages;
    const labels = new Map(this.active?.labels);
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index]!;
      if (message.role !== "system" || !message.sections) continue;
      if (!Object.keys(message.sections).some(name => name.startsWith(INSTRUCTION_PREFIX))) continue;
      const sections: Record<string, string | null> = {};
      for (const [name, value] of Object.entries(message.sections)) {
        if (!name.startsWith(INSTRUCTION_PREFIX)) sections[name] = value;
        else {
          const label = labels.get(name);
          if (label && value === this.active?.sections[name]) sections[label] = value;
          labels.delete(name);
        }
      }
      if (result === messages) result = [...messages];
      result[index] = { ...message, sections };
    }
    return result;
  }
}
