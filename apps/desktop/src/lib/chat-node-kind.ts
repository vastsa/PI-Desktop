/**
 * Node classification shared by Composer draft chips and transcript chips.
 * Both surfaces colour and badge one reference the same way, so extension
 * tables, MIME fallbacks, and extension monograms live here once.
 */

/** Every node family a chip can belong to; the stylesheet maps each to one hue. */
export type ChatNodeKind =
  | "dir"
  | "image"
  | "code"
  | "archive"
  | "sheet"
  | "audio"
  | "video"
  | "file"
  | "session"
  | "plugin"
  | "agent"
  | "skill"
  | "fold";

export type ChatNodeInput = {
  kind?: string;
  name: string;
  mimeType?: string;
  plugin?: { kind?: string };
};

const CODE_FILE_PATTERN =
  /\.(cjs|css|go|html?|java|js|json|jsx|kt|mjs|php|py|rb|rs|sh|sql|svelte|swift|toml|ts|tsx|vue|ya?ml)$/i;
const ARCHIVE_FILE_PATTERN = /\.(7z|bz2|gz|jar|rar|tar|zip)$/i;
const SHEET_FILE_PATTERN = /\.(csv|ods|xls|xlsx)$/i;
const AUDIO_FILE_PATTERN = /\.(flac|m4a|mp3|ogg|wav)$/i;
const VIDEO_FILE_PATTERN = /\.(avi|mkv|m4v|mov|mp4|webm)$/i;
const IMAGE_FILE_PATTERN =
  /\.(avif|bmp|gif|heic|jpe?g|png|tiff?|webp)$/i;

function namedKind(
  kind: string,
  plugin: ChatNodeInput["plugin"],
): ChatNodeKind | null {
  if (plugin?.kind === "mark") return "plugin";
  if (plugin?.kind === "fold") return "fold";
  if (kind === "session") return "session";
  if (kind === "agent" || kind === "skill") return kind;
  if (kind === "directory") return "dir";
  return null;
}

/** The node family is what the reference is, never whether it has a line range. */
export function chatNodeKind({
  kind,
  name,
  mimeType,
  plugin,
}: ChatNodeInput): ChatNodeKind {
  const referenceKind = kind ?? "file";
  const named = namedKind(referenceKind, plugin);
  if (named) return named;
  const mime = (mimeType ?? "").toLowerCase();
  if (
    referenceKind === "image" ||
    mime.startsWith("image/") ||
    IMAGE_FILE_PATTERN.test(name)
  ) {
    return "image";
  }
  if (
    CODE_FILE_PATTERN.test(name) ||
    /javascript|typescript|json|python/i.test(mime)
  ) {
    return "code";
  }
  if (
    ARCHIVE_FILE_PATTERN.test(name) ||
    /zip|compressed|tar$/i.test(mime)
  ) {
    return "archive";
  }
  if (SHEET_FILE_PATTERN.test(name) || /csv|spreadsheet/i.test(mime)) {
    return "sheet";
  }
  if (AUDIO_FILE_PATTERN.test(name) || mime.startsWith("audio/")) {
    return "audio";
  }
  if (VIDEO_FILE_PATTERN.test(name) || mime.startsWith("video/")) {
    return "video";
  }
  return "file";
}

/**
 * A file node wears its extension instead of a family glyph. Identity nodes
 * and media keep the glyph because their type carries more meaning than the
 * filename suffix.
 */
export function chatNodeMonogram(
  kind: ChatNodeKind,
  name: string,
): string | null {
  if (
    kind !== "code" &&
    kind !== "archive" &&
    kind !== "sheet" &&
    kind !== "file"
  ) {
    return null;
  }
  const extension = /\.([A-Za-z0-9]{1,4})$/.exec(name)?.[1];
  return extension ? extension.slice(0, 3).toUpperCase() : null;
}
