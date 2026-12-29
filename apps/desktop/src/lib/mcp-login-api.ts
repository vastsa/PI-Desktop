/** The MCP sign-in event stream in the shape of a vendor sign-in, plus the step of pasting the final address. */
import type { AgentCapabilityQuery, OAuthLoginEvent } from "@pi-desktop/shared";
import type { api } from "./api";
import type { OAuthLoginApi } from "./oauth-login-session";

export type McpLoginCopy = { paste: string; again: string };
type McpLoginSource = Pick<typeof api, "onMcpOAuth" | "startMcpOAuth" | "respondMcpOAuth" | "cancelMcpOAuth">;

export function mcpLoginApi(source: McpLoginSource, query: Partial<AgentCapabilityQuery>, copy: McpLoginCopy): OAuthLoginApi {
  const listeners = new Set<(event: OAuthLoginEvent) => void>();
  const send = (event: OAuthLoginEvent) => { for (const listener of listeners) listener(event); };
  let asked = 0;
  const ask = (loginId: string, vendorId: string, message: string) =>
    send({ loginId, vendorId, kind: "prompt", request: { promptId: `paste-${++asked}`, type: "manual_code", message, placeholder: "http://127.0.0.1/callback?code=…" } });
  let vendor = "";
  return {
    onOauthLogin(listener) {
      listeners.add(listener);
      const off = source.onMcpOAuth((event) => {
        const base = { loginId: event.loginId, vendorId: event.serverId };
        if (event.kind === "done") listener({ ...base, kind: "done", providerId: event.serverId });
        else if (event.kind === "error") listener({ ...base, kind: "error", message: event.message });
        else {
          const { serverId: _serverId, ...rest } = event;
          listener({ ...rest, ...base });
          if (event.kind === "authUrl") ask(event.loginId, event.serverId, copy.paste);
        }
      });
      return () => { listeners.delete(listener); off(); };
    },
    startOauthLogin: (id) => { vendor = id; return source.startMcpOAuth(id, query); },
    async respondOauthLogin({ loginId, value }) {
      const result = await source.respondMcpOAuth({ loginId, url: value ?? "" });
      if (!result.ok) ask(loginId, vendor, copy.again);
      return result;
    },
    cancelOauthLogin: (loginId) => source.cancelMcpOAuth({ loginId }),
  };
}
