import { Type } from "typebox";
import { IMAGE_OUTPUT_CHOICES, IMAGE_RATIO_PATTERN, IMAGE_SIZE_PATTERN } from "@pi-desktop/shared";

function choice(values: readonly string[], description: string) {
  return Type.Optional(Type.String({ enum: [...values], description }));
}

export const imageGenerationDescription =
  "Generate raster images using the image model configured in Settings > Models. items supports distinct prompts and count variants; at most 10 images total. Each image may incur a charge. Generate only the requested number, report partial failures, and do not retry without the user's request. Results contain local image paths; successful images already display in the conversation, so do not embed them as Markdown images. For edits, provide images as local paths from the session, attachments, or project. Use previous result paths to refine generated images; preserve originals.";
export const imageGenerationParameters = {
  items: Type.Array(
    Type.Object({
      prompt: Type.String({ minLength: 1, maxLength: 32000 }),
      images: Type.Optional(
        Type.Union([
          Type.Array(Type.String({ minLength: 1, maxLength: 4096 }), { maxItems: 4 }),
          Type.Null(),
        ]),
      ),
      size: Type.Optional(Type.String({ pattern: IMAGE_SIZE_PATTERN.source,
        description: "Requested WIDTHxHEIGHT in pixels, e.g. 2160x3840 for portrait 4K, or auto. Use instead of resolution/aspect_ratio. Verify actual output before claiming exact dimensions." })),
      quality: choice(IMAGE_OUTPUT_CHOICES.quality, "Model-dependent detail level, independent of pixel size. Codex supports up to high."),
      background: choice(IMAGE_OUTPUT_CHOICES.background, "Transparency requires PNG or WebP."),
      output_format: choice(IMAGE_OUTPUT_CHOICES.output_format, "OpenAI Images or OpenRouter Images output encoding; omit for Codex."),
      resolution: choice(IMAGE_OUTPUT_CHOICES.resolution, "OpenRouter resolution tier for supported models. For GPT Image use size instead."),
      aspect_ratio: Type.Optional(Type.String({ pattern: IMAGE_RATIO_PATTERN.source, description: "OpenRouter only, e.g. 9:16." })),
      count: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
    }),
    { minItems: 1, maxItems: 10 },
  ),
};
