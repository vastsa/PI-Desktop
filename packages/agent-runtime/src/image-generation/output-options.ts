import type { ImagesOptions } from "@earendil-works/pi-ai";
import type { ImageGenerationItem } from "@pi-desktop/shared";
import type { ImageBinding } from "./binding.js";
import { imageError } from "./download.js";

/** Called only on normalized items. Pi's size option is a tier, not a pixel pair. */
export function imageRequestOptions(binding: ImageBinding, item: ImageGenerationItem): ImagesOptions {
  const { prompt: _prompt, images: _images, count: _count, resolution, aspect_ratio, ...fields } = item;
  const { api, id } = binding.model;
  const chat = api === "openrouter-chat-images";
  const router = chat || api === "openrouter-images";
  const gpt = /^(?:openai\/)?gpt-image-2(?:[.-]|$)/i.test(id);
  if (gpt && fields.size && fields.size !== "auto") {
    const [w, h] = fields.size.split("x").map(Number);
    if (w % 16 || h % 16 || Math.max(w, h) > 3840 || Math.max(w, h) > 3 * Math.min(w, h) ||
        w * h < 655360 || w * h > 8294400) throw imageError("IMAGE_UNSUPPORTED_SIZE");
  }
  if ((!router && (resolution || aspect_ratio)) || (gpt && resolution) || (chat && fields.size && fields.size !== "auto"))
    throw imageError("IMAGE_UNSUPPORTED_SIZE");
  if (binding.codexImages && (fields.quality === "max" || fields.quality === "xhigh"))
    throw imageError("IMAGE_UNSUPPORTED_QUALITY");
  if ((binding.codexImages || chat) && fields.output_format) throw imageError("IMAGE_UNSUPPORTED_FORMAT");
  if (chat && fields.background) throw imageError("IMAGE_UNSUPPORTED_BACKGROUND");
  if (router && fields.size === "auto") delete fields.size;

  const options: ImagesOptions = {};
  if (resolution) options.size = resolution;
  if (aspect_ratio) options.aspectRatio = aspect_ratio;
  if (Object.keys(fields).length) {
    options.onPayload = payload => {
      if (!payload || typeof payload !== "object") throw imageError("IMAGE_INVALID_REQUEST");
      if (!chat) return { ...payload, ...fields };
      const config = "image_config" in payload && typeof payload.image_config === "object" ? payload.image_config : {};
      return { ...payload, image_config: { ...config, ...fields } };
    };
  }
  return options;
}
