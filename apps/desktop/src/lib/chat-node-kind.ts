/**
 * Node classification shared by the composer draft chips and the transcript
 * chips (D693, #2978). Both surfaces must colour and badge one reference the
 * same way, so the extension tables, the MIME fallbacks and the extension
 * monogram live here once instead of drifting apart per surface.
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
  | "task"
  | "fold";

/** What either surface knows about a referenced node. */
export type ChatNodeInput = {
  /**
   * Reference kind the draft model stores ("file", "image", "directory",
   * "session", "agent", "skill"). The transcript has no directory or plugin
   * reference kind, so every field but the name is optional.
   */
  kind?: string;
  name: string;
  mimeType?: string;
  plugin?: { kind?: string };
};

const CODE_FILE_PATTERN =
  /\.(cjs|css|go|html?|java|js|json|jsx|kt|mjs|php|py|rb|rs|sh|sql|svelte|swift|toml|ts|tsx|vue|ya?ml)$/i;

export function localFileLabel(name: string, bytes: number): string {
  const unit = Math.min(3, Math.floor(Math.log2(Math.max(1, bytes)) / 10));
  const size = bytes / 1024 ** unit;
  return `${name} · ${Number(size.toFixed(1))} ${["B", "KiB", "MiB", "GiB"][unit]}`;
}
const ARCHIVE_FILE_PATTERN = /\.(7z|bz2|gz|jar|rar|tar|zip)$/i;
const SHEET_FILE_PATTERN = /\.(csv|ods|xls|xlsx)$/i;
const AUDIO_FILE_PATTERN = /\.(flac|m4a|mp3|ogg|wav)$/i;
const VIDEO_FILE_PATTERN = /\.(avi|mkv|m4v|mov|mp4|webm)$/i;
// SVG has no image extension: a name-only `.svg` reference stays a file node,
// as the transcript has always drawn it. An attachment that carries an
// `image/svg+xml` MIME type still classifies through that MIME, like the draft.
const IMAGE_FILE_PATTERN = /\.(avif|bmp|gif|heic|jpe?g|png|tiff?|webp)$/i;

/** Names that decide their own family, ahead of extension and MIME. */
function namedKind(kind: string, plugin: ChatNodeInput["plugin"]): ChatNodeKind | null {
  if (plugin?.kind === "mark") return "plugin";
  if (plugin?.kind === "fold") return "fold";
  if (kind === "session") return "session";
  if (kind === "agent" || kind === "skill" || kind === "task") return kind;
  if (kind === "directory") return "dir";
  return null;
}

/**
 * The node family a reference belongs to. Position does not change it: a
 * positioned code file (`editor.ts (320:470)`) is still a code file, so the
 * chip's hue and badge describe what the node is rather than how it opens.
 *
 * The transcript knows less than the draft: a plain `@path` reference arrives
 * as a leaf name with no attachment kind and no MIME type, so every family the
 * name alone can decide (image extensions included) is decided here. Only a
 * name no extension can classify relies on an attachment's MIME type.
 */
export function chatNodeKind({ kind, name, mimeType, plugin }: ChatNodeInput): ChatNodeKind {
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
  if (CODE_FILE_PATTERN.test(name) || /javascript|typescript|json|python/i.test(mime)) {
    return "code";
  }
  if (ARCHIVE_FILE_PATTERN.test(name) || /zip|compressed|tar$/i.test(mime)) return "archive";
  if (SHEET_FILE_PATTERN.test(name) || /csv|spreadsheet/i.test(mime)) return "sheet";
  if (AUDIO_FILE_PATTERN.test(name) || mime.startsWith("audio/")) return "audio";
  if (VIDEO_FILE_PATTERN.test(name) || mime.startsWith("video/")) return "video";
  return "file";
}

/**
 * The extension monogram a file chip wears instead of a glyph: `TS`, `MD`,
 * `ZIP`. Only files carry one — a skill, an agent, a session or a plugin mark
 * is named by identity, not by extension. Three letters of a one-to-four-letter
 * extension read as the file type (`.xlsx` -> `XLS`); a longer extension would
 * lose too much in the badge, so the family glyph stays.
 */
export function chatNodeMonogram(kind: ChatNodeKind, name: string): string | null {
  if (kind !== "code" && kind !== "archive" && kind !== "sheet" && kind !== "file") return null;
  const extension = /\.([A-Za-z0-9]{1,4})$/.exec(name)?.[1];
  return extension ? extension.slice(0, 3).toUpperCase() : null;
}
