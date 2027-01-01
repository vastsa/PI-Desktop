import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs } from "@pi-desktop/i18n";
import type { AppError, UiMessage } from "@pi-desktop/shared";
import { assistantErrorMessage } from "../../apps/desktop/src/stores/helpers/store-helpers";
import { AssistantErrorMessage } from "../../apps/desktop/src/features/chat/transcript/shared";

declare global { var certificateUiProbe: (baseline: boolean, clientRestriction?: boolean, longError?: AppError | null) => Promise<unknown>; }
const assert = (value: unknown, message: string) => { if (!value) throw new Error(message); };
globalThis.certificateUiProbe = async (baseline, clientRestriction = false, longError) => {
  const i18n = createInstance();
  await i18n.init({ lng: "zh-CN", resources: { "zh-CN": { translation: catalogs["zh-CN"] } }, interpolation: { escapeValue: false } });
  const container = document.createElement("main");
  container.style.cssText = "max-width:900px;margin:60px auto;padding:24px";
  document.body.append(container);
  const root = createRoot(container);
  if (clientRestriction) {
    const raw = 'Meta API error (403): {"code":"client_attestation_denied","message":"Use the official client."}';
    const renderRestriction = (message: string, metadata: Record<string, unknown>, restricted: boolean) => {
      const failure: UiMessage = {
        id: "client-restriction-error", role: "assistant", content: "", createdAt: "2026-09-20T00:00:00Z",
        providerId: "fixture-provider", modelId: "fixture-model", status: "error", isError: true,
        error: { code: "PROVIDER_UNAUTHORIZED", message, retriable: false, details: metadata },
      };
      flushSync(() => root.render(<I18nextProvider i18n={i18n}><AssistantErrorMessage message={failure} /></I18nextProvider>));
      const expected = !baseline && restricted ? "errors.providerClientRestriction" : "errors.PROVIDER_UNAUTHORIZED";
      assert(container.querySelector("strong")?.textContent === i18n.t(expected), `incorrect hint: ${message}`);
      assert(container.querySelector("code")?.textContent?.includes("PROVIDER_UNAUTHORIZED"), "canonical code disappeared");
      assert(container.querySelector("pre")?.textContent === message, "raw detail changed");
    };
    renderRestriction("403 Forbidden", { providerStatus: 403 }, false);
    renderRestriction('403 {"message":"client_attestation_denied"}', { providerStatus: 403 }, false);
    renderRestriction("Access denied", { providerStatus: 403, providerCode: "client_attestation_denied" }, true);
    renderRestriction(raw, { providerStatus: 403 }, true);
    if (longError) {
      assert(longError.code === "PROVIDER_UNAUTHORIZED" && !longError.retriable, "classifier changed terminal semantics");
      assert(longError.message.length === 601 && longError.message.endsWith("…"), "bounded error detail changed");
      const row = assistantErrorMessage(longError);
      flushSync(() => root.render(<I18nextProvider i18n={i18n}><AssistantErrorMessage message={row} /></I18nextProvider>));
      const expected = baseline ? "errors.PROVIDER_UNAUTHORIZED" : "errors.providerClientRestriction";
      assert(container.querySelector("strong")?.textContent === i18n.t(expected), "incorrect long-body hint");
      assert(container.querySelector("pre")?.textContent === longError.message, "bounded details changed");
      assert(container.querySelector("code")?.textContent?.includes("PROVIDER_UNAUTHORIZED"), "canonical code disappeared");
      const actions = Array.from(container.querySelectorAll("button"), (button) => button.textContent?.trim());
      assert(actions.includes(i18n.t("errors.action.continue")), "manual Continue disappeared");
      assert(actions.includes(i18n.t("errors.action.openSettings")), "Settings disappeared");
      assert(!actions.includes(i18n.t("errors.action.retry")), "automatic retry UI was added");
    }
    return { ok: true, baseline, clientRestriction, cases: longError ? 5 : 4 };
  }
  const render = (code: string) => {
    const message: UiMessage = {
      id: "certificate-error", role: "assistant", content: "", createdAt: "2026-09-20T00:00:00Z",
      providerId: "fixture-provider", modelId: "fixture-model", status: "error", isError: true,
      error: { code: "NETWORK_ERROR", message: "Connection error.", retriable: false,
        details: { networkCode: code } },
    };
    flushSync(() => root.render(<I18nextProvider i18n={i18n}><AssistantErrorMessage message={message} /></I18nextProvider>));
  };
  for (const code of ["SELF_SIGNED_CERT_IN_CHAIN", "CERT_HAS_EXPIRED", "ERR_TLS_CERT_ALTNAME_INVALID", "EPROTO", "ENOTFOUND"]) {
    render(code);
    const certificate = !baseline && !["EPROTO", "ENOTFOUND"].includes(code);
    assert(container.querySelector("strong")?.textContent === i18n.t(certificate ? "errors.providerCertificate" : "errors.NETWORK_ERROR"), `${code}: wrong summary`);
    assert(container.querySelector("code")?.textContent?.includes(code), "errno disappeared");
  }
  render("SELF_SIGNED_CERT_IN_CHAIN");
  const disclosure = container.querySelector<HTMLButtonElement>("button[aria-expanded]");
  assert(disclosure, "missing details control");
  flushSync(() => disclosure?.click());
  assert(disclosure?.getAttribute("aria-expanded") === "false", "details did not close");
  flushSync(() => disclosure?.click());
  assert(disclosure?.getAttribute("aria-expanded") === "true", "details did not reopen");
  assert(container.textContent?.includes("Connection error."), "raw details lost");
  return { ok: true, baseline, cases: 5, detailsToggle: true };
};
