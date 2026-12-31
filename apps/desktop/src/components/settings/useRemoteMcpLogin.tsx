/**
 * MCP sign-in on another device, shown in the vendor sign-in dialog. The server
 * sends the browser back to the computer, which this device cannot reach, so
 * the user pastes that last address instead.
 */
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { AgentCapabilityQuery, McpServerRecord } from "@pi-desktop/shared";
import { api } from "../../lib/api";
import { mcpLoginApi } from "../../lib/mcp-login-api";
import { beginOAuthLogin, type OAuthLoginSession } from "../../lib/oauth-login-session";
import { OAuthLoginDialog } from "./OAuthLoginDialog";

export function useRemoteMcpLogin(onDone: () => void) {
  const { t } = useTranslation();
  const [login, setLogin] = useState<{ server: McpServerRecord; session: OAuthLoginSession } | null>(null);
  useEffect(() => () => login?.session.dispose(), [login]);
  return {
    start(server: McpServerRecord, query: Partial<AgentCapabilityQuery>) {
      const copy = { paste: t("lan:web.pasteAddress"), again: t("lan:web.pasteAgain") };
      setLogin({ server, session: beginOAuthLogin({ vendorId: server.id, api: mcpLoginApi(api, query, copy) }) });
    },
    dialog: login ? (
      <OAuthLoginDialog
        vendor={{ vendorId: login.server.id, name: login.server.label || login.server.id, isSubscription: false, accounts: [] }}
        session={login.session}
        onDone={() => { setLogin(null); onDone(); }}
        onClose={() => setLogin(null)}
      />
    ) : null,
  };
}
