import type { ImageApi, ImageModel, Models } from "@earendil-works/pi-ai";
import * as openrouterChatImages from "@earendil-works/pi-ai/api/openrouter-chat-images";
import * as openrouterImages from "@earendil-works/pi-ai/api/openrouter-images";
import { createAccountModels, type RuntimeProviderConfig } from "../provider-binding.js";
import { CODEX_IMAGE_VENDOR_KEY } from "@pi-desktop/shared";
import {
  OPENAI_IMAGES_API,
  codexImagesBaseUrl,
  openAIImagesAdapter,
} from "./openai-images.js";
import { imageError, type ImageDownloadOptions } from "./download.js";

export type ImageEndpoint = {
  baseUrl: string;
  modelId: string;
  apiKey?: string;
  headers?: Record<string, string>;
  providerId?: string;
  vendorKey?: string;
  authKind?: string;
  resolveAuth?: RuntimeProviderConfig["resolveAuth"];
  /** Effective typed model from the host's shared Pi account registry. */
  nativeModel?: ImageModel<ImageApi>;
};
export type ImageBinding = { models: Models; model: ImageModel<ImageApi>; accountId?: string; codexImages?: boolean };

/**
 * OpenRouter serves image models on two routes, and Pi's catalog names the one
 * each model uses: chat completions (`openrouter-chat-images`) or
 * `POST /images` (`openrouter-images`, Pi 1.8+).
 */
const OPENROUTER_IMAGE_ADAPTERS = {
  "openrouter-chat-images": openrouterChatImages,
  "openrouter-images": openrouterImages,
} as const;
type OpenRouterImageApi = keyof typeof OPENROUTER_IMAGE_ADAPTERS;

function isOpenRouterImageApi(api: string | undefined): api is OpenRouterImageApi {
  return api !== undefined && Object.hasOwn(OPENROUTER_IMAGE_ADAPTERS, api);
}

/**
 * Whether this endpoint is a signed-in Codex (ChatGPT) account.
 *
 * Such an account serves image generation and editing on the vendor's Codex
 * routes with the same OAuth access token its chat traffic uses. Its image
 * models live outside the shared model catalog, so the catalog is not consulted
 * and the OpenAI Images wire format is used on both routes.
 */
function isCodexImageEndpoint(endpoint: ImageEndpoint): boolean {
  return endpoint.authKind === "oauth" &&
    endpoint.vendorKey?.trim() === CODEX_IMAGE_VENDOR_KEY;
}

/** An explicitly marked legacy image binding is an operation override, not chat capability inference. */
export function createImageBinding(endpoint: ImageEndpoint, downloads: ImageDownloadOptions = {}): ImageBinding {
  const providerId = endpoint.vendorKey?.trim() || endpoint.providerId || "pi-desktop-images";
  const codexImages = isCodexImageEndpoint(endpoint);
  const known = codexImages ? undefined : endpoint.nativeModel;
  if (known && (known.type !== "image" || known.id !== endpoint.modelId || !isOpenRouterImageApi(known.api) && known.api !== OPENAI_IMAGES_API))
    throw imageError("IMAGE_MODEL_UNAVAILABLE");
  // An uncatalogued OpenRouter model keeps the chat completions route.
  const openRouterApi: OpenRouterImageApi | undefined = known && isOpenRouterImageApi(known.api)
    ? known.api
    : providerId === "openrouter" ? "openrouter-chat-images" : undefined;
  // OAuth must have an actual image operation, not an invented entitlement:
  // OpenRouter's native one, or the Codex routes behind the account's token.
  const oauthImageApi = codexImages
    ? !!endpoint.resolveAuth
    : isOpenRouterImageApi(known?.api) && !!endpoint.resolveAuth;
  if (endpoint.authKind === "oauth" && !oauthImageApi)
    throw imageError("IMAGE_AUTH_UNSUPPORTED");
  const model: ImageModel<ImageApi> = {
    ...(known ?? {
      type: "image", name: endpoint.modelId, input: ["text", "image"], output: ["image", "text"],
      // NaN denotes unavailable prices; never expose a fabricated zero cost.
      cost: { input: NaN, output: NaN, cacheRead: NaN, cacheWrite: NaN },
    }),
    id: endpoint.modelId, provider: providerId,
    api: openRouterApi ?? OPENAI_IMAGES_API,
    baseUrl: codexImages ? codexImagesBaseUrl(endpoint.baseUrl) : endpoint.baseUrl,
    headers: endpoint.headers,
  };
  const models = createAccountModels({
    id: endpoint.providerId ?? providerId, vendorKey: endpoint.vendorKey,
    name: providerId, modelId: model.id, baseUrl: model.baseUrl,
    apiKey: endpoint.apiKey ?? "", authKind: endpoint.authKind ?? (endpoint.apiKey ? "api_key" : "none"),
    resolveAuth: endpoint.resolveAuth, supportsReasoning: false, supportedThinkingLevels: [],
  }, {
    models: [model],
    images: {
      [model.api]: openRouterApi
        ? OPENROUTER_IMAGE_ADAPTERS[openRouterApi]
        : openAIImagesAdapter(downloads, codexImages ? "codex-json" : "multipart"),
    },
  });
  return { models, model, accountId: endpoint.providerId, codexImages };
}
