/**
 * The resident memory policy, contributed to the system prompt.
 *
 * This module is declared as `contributes.agentExtensions` and loaded by the
 * Agent sidecar, which is the only place a plugin can reach the system prompt:
 * `before_agent_start` may return a replacement prompt, and the host chains it
 * with every other extension's answer before the first provider request of a
 * turn. The alternative — the `contributes.skills` catalog line the plugin also
 * carries — is indexed once when the plugin loads, so it cannot follow a switch
 * the user flips in the panel afterwards.
 *
 * Two rules shape what this file does:
 *
 * - it appends a fixed, versioned paragraph and nothing else. No memory content
 *   is read here. Recall exists so untrusted text arrives as a tool result, and
 *   a policy that quoted a memory would put that text in the system prompt,
 *   which is the one place it must never reach;
 * - it asks the data directory whether memory is switched on, every turn. The
 *   host publishes that directory to the environment and the sidecar inherits
 *   it; the plugin process rewrites the file whenever the switch changes, and a
 *   missing or unreadable file means "off", so a stale prompt cannot outlive the
 *   setting that produced it.
 *
 * The policy text itself comes from `memory/prompts.js` through `build.mjs`
 * (`agent/memory-policy.md`), so the guidance the tool carries, the skill body
 * and this paragraph cannot describe three different plugins.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

const PLUGIN_ID = "pi.official-enhancements";
const STATE_FILE = "memory-policy.json";

/** The paragraph to append, or an empty string when the build did not emit it. */
const POLICY = (() => {
  try {
    return readFileSync(new URL("./memory-policy.md", import.meta.url), "utf8").trim();
  } catch {
    return "";
  }
})();

/**
 * Whether the user's memory switch is on.
 *
 * Only the switch is read. The file holds nothing else, so this cannot fail
 * open: any problem — no environment, no directory, truncation, bad JSON — is
 * answered as "off", which withdraws the paragraph.
 */
function policyEnabled() {
  const root = process.env.PI_DESKTOP_DATA_DIR;
  if (!root) return false;
  try {
    const state = JSON.parse(readFileSync(join(root, "plugins", "data", PLUGIN_ID, STATE_FILE), "utf8"));
    return state?.enabled === true;
  } catch {
    return false;
  }
}

export default function memoryPolicy(pi) {
  if (typeof pi?.on !== "function") return;
  pi.on("before_agent_start", (event) => {
    if (!POLICY) return undefined;
    const systemPrompt = event?.systemPrompt;
    if (typeof systemPrompt !== "string" || !systemPrompt.trim()) return undefined;
    if (!policyEnabled()) return undefined;
    // The host starts every turn from the base prompt, so this normally appends
    // exactly once. The check keeps a chained or replayed call from doubling it.
    if (systemPrompt.includes(POLICY)) return undefined;
    return { systemPrompt: `${systemPrompt}\n\n${POLICY}` };
  });
}
