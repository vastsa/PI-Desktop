import type { DiffLine } from "@pi-desktop/shared";

type Rgb = readonly [number, number, number];
const rowKinds = ["context", "add", "del"] as const;
export type ReviewBackgrounds = Partial<Record<DiffLine["type"], Rgb>>;
const minimumContrast = 4.5;

function relativeLuminance([r, g, b]: Rgb): number {
  const linear = (channel: number) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

function contrast(foreground: Rgb, backgroundLuminance: number): number {
  const foregroundLuminance = relativeLuminance(foreground) + 0.05;
  return Math.max(foregroundLuminance, backgroundLuminance) / Math.min(foregroundLuminance, backgroundLuminance);
}

/** Preserve compliant Shiki colors; otherwise use the smallest mix toward black or white. */
export function accessibleReviewColor(color: string, background: Rgb): string {
  if (!/^#[0-9a-f]{6}$/i.test(color)) return color;
  const source: Rgb = [1, 3, 5].map(offset => Number.parseInt(color.slice(offset, offset + 2), 16)) as [number, number, number];
  const surface = relativeLuminance(background) + 0.05;
  if (contrast(source, surface) >= minimumContrast) return color;
  let best: { amount: number; rgb: Rgb } | undefined;
  for (const endpoint of [0, 255]) {
    const pole: Rgb = [endpoint, endpoint, endpoint];
    if (contrast(pole, surface) < minimumContrast) continue;
    // Leave room for subpixel compositing / sRGB rounding at the threshold.
    const target = Math.min(4.55, contrast(pole, surface));
    let lo = 0;
    let hi = 1;
    let safe = pole;
    const mix = (channel: number, amount: number) => Math.round(channel + (endpoint - channel) * amount);
    for (let i = 0; i < 12; i += 1) {
      const t = (lo + hi) / 2;
      const candidate: Rgb = [mix(source[0], t), mix(source[1], t), mix(source[2], t)];
      if (contrast(candidate, surface) >= target) { hi = t; safe = candidate; }
      else lo = t;
    }
    if (!best || hi < best.amount) best = { amount: hi, rgb: safe };
  }
  return best ? "#" + best.rgb.map(channel => channel.toString(16).padStart(2, "0")).join("") : color;
}

export function sameReviewBackgrounds(a: ReviewBackgrounds, b: ReviewBackgrounds): boolean {
  return rowKinds.every(kind => a[kind]?.join(",") === b[kind]?.join(","));
}

/** Sample solid CSS layers, including the translucent added/deleted row tint. */
export function readReviewBackgrounds(hunk: HTMLElement): ReviewBackgrounds {
  const canvas = hunk.ownerDocument.createElement("canvas");
  canvas.width = canvas.height = 1;
  const paint = canvas.getContext("2d", { willReadFrequently: true });
  if (!paint) return {};
  const fill = (color: string) => {
    paint.fillStyle = color;
    paint.fillRect(0, 0, 1, 1);
  };
  const layers: string[] = [];
  for (let element: HTMLElement | null = hunk; element; element = element.parentElement) {
    layers.unshift(getComputedStyle(element).backgroundColor);
  }
  const backgrounds: ReviewBackgrounds = {};
  for (const kind of rowKinds) {
    const row = hunk.querySelector(`:scope > .diff-line.${kind}`);
    if (!row) continue;
    paint.clearRect(0, 0, 1, 1);
    layers.forEach(fill);
    fill(getComputedStyle(row).backgroundColor);
    const [r, g, b, alpha] = paint.getImageData(0, 0, 1, 1).data;
    if (alpha === 255) backgrounds[kind] = [r, g, b];
  }
  return backgrounds;
}
