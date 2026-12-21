/** Measure the colors Chromium applies, including translucent diff overlays. */
export function readSyntaxContrast(diff: Element) {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const paint = canvas.getContext("2d", { willReadFrequently: true });
  if (!paint) throw new Error("Canvas is required to measure diff contrast");
  const fill = (color: string) => {
    paint.fillStyle = color;
    paint.fillRect(0, 0, 1, 1);
  };
  const luminance = (pixels: Uint8ClampedArray) => {
    const [r, g, b, alpha] = pixels;
    if (alpha !== 255) throw new Error("Expected an opaque composite color in the Review fixture");
    const linear = (value: number) => {
      const x = value / 255;
      return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
  };
  const pixel = () => luminance(paint.getImageData(0, 0, 1, 1).data) + 0.05;
  const report: Record<string, { text: string; ratio: number }> = {};
  for (const kind of ["context", "add", "del"]) {
    let lowest: { text: string; ratio: number } | undefined;
    for (const row of diff.querySelectorAll(`.diff-line.${kind}`)) {
      const layers: string[] = [];
      for (let node: Element | null = row; node; node = node.parentElement) {
        layers.unshift(getComputedStyle(node).backgroundColor);
      }
      for (const token of row.querySelectorAll(".diff-line-text > span")) {
        const text = token.textContent?.trim();
        if (!text) continue;
        paint.clearRect(0, 0, 1, 1);
        layers.forEach(fill);
        const bg = pixel();
        fill(getComputedStyle(token).color);
        const fg = pixel();
        const ratio = Math.max(fg, bg) / Math.min(fg, bg);
        if (!lowest || ratio < lowest.ratio) lowest = { text, ratio };
      }
    }
    if (!lowest) throw new Error(`Expected highlighted ${kind} text`);
    report[kind] = lowest;
  }
  return report;
}
