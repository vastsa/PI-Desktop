/** Compact label for a live local file whose size is already known. */
export function localFileLabel(name: string, bytes: number): string {
  const unit = Math.min(
    3,
    Math.floor(Math.log2(Math.max(1, bytes)) / 10),
  );
  const size = bytes / 1024 ** unit;
  return `${name} · ${Number(size.toFixed(1))} ${["B", "KiB", "MiB", "GiB"][unit]}`;
}
