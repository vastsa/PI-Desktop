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
    const label = `${INSTRUCTION_PREFIX}${id}:`;
    const prefix = `${label}${key}:`;
    const owner = pluginId && pluginRuntimeId ? { pluginId, runtimeId: pluginRuntimeId } : undefined;
    return { entries, owner, label, prefix, name: prefix + encodeURIComponent(scope.mode) };
  });
}

function restoredValues(messages: readonly AgentMessage[]) {
  const values = new Map<string, string>();
  for (const message of messages) {
    if (message.role !== "system") continue;
    for (const [name, text] of Object.entries(message.sections ?? {})) {
      if (name.startsWith(INSTRUCTION_PREFIX) && typeof text === "string" && Buffer.byteLength(text) <= MAX_BYTES) {
        values.set(name, text);
      }
    }
  }
  return values;
}

export class SessionInstructions {
  private readonly snapshots = new Map<string, Record<string, string>>();
  private window?: string;
  private labels = new Map<string, string>();
  owners: Owner[] = [];

  get ready() { return this.window !== undefined; }

  get(mode: string) {
    return this.snapshots.get(mode);
  }

  async load(runner: TrustedExtensionRunner | undefined, scope: Scope, messages: readonly AgentMessage[], cancelled: () => boolean) {
    if (this.window === scope.window && this.snapshots.has(scope.mode)) return false;
    const providers = groups(runner, scope);
    const saved = restoredValues(messages);
    const sections: Record<string, string> = {};
    let remaining = MAX_BYTES;
    for (const { entries, name } of providers) {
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
        sections[name] = text;
        if (text) remaining -= Buffer.byteLength(text) + 2;
      }
    }
    if (cancelled()) return false;
    if (this.window !== scope.window) this.snapshots.clear();
    this.window = scope.window;
    this.snapshots.set(scope.mode, sections);
    const names = [...saved.keys(), ...Object.keys(sections)];
    const contributing = providers.filter(provider => names.some(name => name.startsWith(provider.prefix)));
    this.labels = new Map(contributing.map(provider => [provider.prefix, provider.label]));
    this.owners = contributing.flatMap(provider => provider.owner ?? []);
    return names.length > 0;
  }

  project(messages: AgentMessage[]): AgentMessage[] {
    let result = messages;
    for (const [index, message] of messages.entries()) {
      if (message.role !== "system" || !message.sections) continue;
      if (!Object.keys(message.sections).some(name => name.startsWith(INSTRUCTION_PREFIX))) continue;
      const sections: Record<string, string | null> = {};
      for (const [name, value] of Object.entries(message.sections)) {
        if (!name.startsWith(INSTRUCTION_PREFIX)) sections[name] = value;
        else {
          const split = name.lastIndexOf(":") + 1;
          const label = this.labels.get(name.slice(0, split));
          if (label) sections[label + name.slice(split)] = value;
        }
      }
      if (result === messages) result = [...messages];
      result[index] = { ...message, sections };
    }
    return result;
  }
}
