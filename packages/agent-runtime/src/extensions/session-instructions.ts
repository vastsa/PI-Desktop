import type { TrustedExtensionRunner } from "./runner.js";

export function hasOpaqueCachePrefixHooks(runner?: TrustedExtensionRunner): boolean {
  return runner !== undefined && (runner.hasHandlers("before_agent_start") || runner.hasHandlers("context") ||
    runner.hasHandlers("before_provider_headers") || runner.hasHandlers("before_provider_request"));
}

export class SessionInstructions {
  private readonly sections = new Map<string, string>();

  get(mode: string) {
    const text = this.sections.get(mode);
    return text ? [text] : [];
  }

  async load(runner: TrustedExtensionRunner, mode: string, cancelled: () => boolean) {
    if (!runner.hasHandlers("session_instructions") || this.sections.has(mode)) return false;
    const result = await runner.emit<{ text?: string }>("session_instructions", { type: "session_instructions", mode },
      (previous, next) => {
        if (typeof next.text !== "string" || !next.text.trim()) return previous ?? {};
        const text = [previous?.text, next.text.trim()].filter(Boolean).join("\n\n");
        return Buffer.byteLength(text) <= 4096 ? { text } : previous ?? {};
      });
    if (cancelled()) return false;
    this.sections.set(mode, result?.text ?? "");
    return Boolean(result?.text);
  }
}
