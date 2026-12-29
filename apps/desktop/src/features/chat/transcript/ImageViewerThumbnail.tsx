import { TooltipButton } from "../../../components/ui";
import { useReferencedImageDataUrl } from "../../../lib/use-referenced-image-data-url";

type ImageViewerItemBase = {
  /** Unique within one gallery; it also keys the viewer's natural-size cache. */
  key: string;
  /** Heading, accessible name, and thumbnail tooltip. */
  label: string;
  /** What a thumbnail shows until its image loads. */
  thumbnailText: string;
};

/**
 * A file the bounded host image reader can read. Its bytes reach the renderer
 * as a data URL, so the viewer can copy, download, and reveal it.
 */
export type LocalImageViewerItem = ImageViewerItemBase & {
  kind: "local";
  path: string;
  mimeType?: string;
  /** Name the shown bytes download under; null withholds copy and download. */
  downloadName: (dataUrl: string) => string | null;
  openInSidePanel: () => void;
  reveal: () => void;
};

/**
 * A remote image the renderer can display but not read: CSP `connect-src`
 * keeps its bytes out of reach, so the viewer offers zoom and the browser only.
 */
export type RemoteImageViewerItem = ImageViewerItemBase & {
  kind: "remote";
  url: string;
  openInBrowser: () => void;
};

export type ImageViewerItem = LocalImageViewerItem | RemoteImageViewerItem;

/** A data URL for a readable file, the URL itself for a remote image. */
export function useImageViewerSource(item: ImageViewerItem | undefined): string | null {
  const local = item?.kind === "local" ? item : null;
  const dataUrl = useReferencedImageDataUrl(local?.path, local?.mimeType);
  return item?.kind === "remote" ? item.url : dataUrl;
}

export function ImageViewerThumbnail({ item, selected, onSelect, className }: {
  item: ImageViewerItem;
  selected: boolean;
  onSelect: () => void;
  className: string;
}) {
  const src = useImageViewerSource(item);
  return (
    <TooltipButton
      type="button"
      className={className}
      tooltip={item.label}
      aria-current={selected ? "true" : undefined}
      onClick={onSelect}
    >
      {src ? <img src={src} alt="" /> : <span aria-hidden="true">{item.thumbnailText}</span>}
    </TooltipButton>
  );
}
