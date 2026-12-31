/** MCP server sign-in for the owner's devices. */
import type { RacpAdminAccess } from "@pi-desktop/racp";
import { IPC, type McpOAuthLoginEvent } from "@pi-desktop/shared";
import { createLoginMailbox, type Scrub } from "./login-mailbox";

type Invoke = <T>(channel: string, ...args: unknown[]) => Promise<T>;

export function createMcpLogins({ invoke, scrub }: { invoke: Invoke; scrub: Scrub }) {
  const mailbox = createLoginMailbox<McpOAuthLoginEvent>(scrub);
  return {
    observe: mailbox.observe,
    operations: {
      "mcp/oauthStart": (input, { subject }) =>
        mailbox.start(subject, () => invoke<{ loginId: string }>(IPC.invoke.mcpOauthStart, { ...input, openBrowser: false })),
      "mcp/oauthEvents": async ({ loginId, after }, { subject }) => ({ events: mailbox.read(loginId, subject, after) }),
      "mcp/oauthRespond": async (input, { subject }) => {
        mailbox.answer(input.loginId, subject, input.url);
        return { ok: (await invoke<{ ok: boolean }>(IPC.invoke.mcpOauthRespond, input)).ok };
      },
      "mcp/oauthCancel": async ({ loginId }, { subject }) => {
        mailbox.answer(loginId, subject);
        return { ok: (await invoke<{ ok: boolean }>(IPC.invoke.mcpOauthCancel, { loginId })).ok };
      },
    } satisfies RacpAdminAccess,
  };
}
