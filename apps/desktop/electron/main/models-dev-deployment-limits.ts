import { canonicalEndpointUrl } from "@pi-desktop/shared";
import type { ModelsDevModel } from "./models-dev-catalog.ts";

const CODEX_BASE_URL = "https://chatgpt.com/backend-api";
// The Codex CLI and Pi 1.10 both default to this window on the ChatGPT route.
// https://github.com/openai/codex/blob/main/codex-rs/models-manager/models.json
const CODEX_ASTRA_CONTEXT_WINDOW = 272_000;

export function withCodexDeploymentLimits(
  target: { modelId: string; vendorKey?: string; baseUrl?: string },
  model: ModelsDevModel | undefined,
): ModelsDevModel | undefined {
  if (!model || target.modelId.trim().toLowerCase() !== "gpt-6.3-astra") return model;
  const endpoint = canonicalEndpointUrl(target.baseUrl);
  const nativeCodex = endpoint
    ? endpoint === CODEX_BASE_URL
    : target.vendorKey?.trim().toLowerCase() === "openai-codex";
  if (!nativeCodex) return model;
  const context = Math.min(model.limit.context ?? CODEX_ASTRA_CONTEXT_WINDOW, CODEX_ASTRA_CONTEXT_WINDOW);
  const input = Math.min(model.limit.input ?? context, context);
  return { ...model, limit: { ...model.limit, context, input } };
}
