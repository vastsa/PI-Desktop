import {
  createContext,
  useContext,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
  type RefObject,
} from "react";
import { useTranslation } from "react-i18next";
import { useOpenChatFileRef, useRevealChatFileRef } from "../../../hooks/use-preview-target";
import { imageDownloadName } from "../../../lib/image-download-name";
import { openHttpUrl } from "../../../lib/open-http-url";
import { ReferencedImageScope } from "../../../lib/use-referenced-image-data-url";
import { ImageViewer } from "./ImageViewer";
import type { ImageViewerItem } from "./ImageViewerThumbnail";

/**
 * An image one transcript message shows, as the message spelled it: a file
 * reference the host image reader already loaded, or a remote URL.
 */
export type TranscriptImage =
  | { kind: "file"; path: string; baseDir?: string; mimeType?: string; alt?: string }
  | { kind: "url"; url: string; alt?: string };

type GalleryEntry = {
  image: RefObject<TranscriptImage | null>;
  element: RefObject<HTMLElement | null>;
};

type Gallery = {
  register: (id: string, entry: GalleryEntry) => () => void;
  open: (id: string) => void;
};

const GalleryContext = createContext<Gallery | null>(null);

/** Name a reader hears and the viewer heads with: the alt text, else the file name. */
export function transcriptImageLabel(image: TranscriptImage): string {
  return image.alt?.trim() || imageDownloadName(image.kind === "url" ? image.url : image.path);
}

/**
 * The viewable images of one message, in document order. Registration order
 * is not reliable once a streaming message grows, so the DOM decides.
 */
export function orderTranscriptImages(
  entries: Iterable<[string, GalleryEntry]>,
): Array<{ id: string; image: TranscriptImage; element: HTMLElement }> {
  return [...entries]
    .flatMap(([id, entry]) => {
      const element = entry.element.current;
      const image = entry.image.current;
      return element?.isConnected && image ? [{ id, image, element }] : [];
    })
    .sort((a, b) =>
      a.element.compareDocumentPosition(b.element) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1,
    );
}

/**
 * Scope of one transcript message's image gallery. A click on any of its
 * images opens the zoom viewer over all of them; the side panel and the
 * browser stay one action away inside the viewer.
 */
export function TranscriptImageGallery({ children }: { children: ReactNode }) {
  const entriesRef = useRef(new Map<string, GalleryEntry>());
  const focusReturnRef = useRef<HTMLElement | null>(null);
  const [viewer, setViewer] = useState<{ images: TranscriptImage[]; index: number } | null>(null);
  const openFileRef = useOpenChatFileRef();
  const revealFileRef = useRevealChatFileRef();
  const gallery = useMemo<Gallery>(() => ({
    register: (id, entry) => {
      entriesRef.current.set(id, entry);
      return () => {
        entriesRef.current.delete(id);
      };
    },
    open: (id) => {
      const shown = orderTranscriptImages(entriesRef.current);
      const index = shown.findIndex((entry) => entry.id === id);
      if (index < 0) return;
      const element = shown[index].element;
      focusReturnRef.current = element.matches("button, [tabindex]")
        ? element
        : element.querySelector<HTMLElement>("button") ?? element;
      // The gallery is the message as it stood when opened; later stream
      // chunks do not reshuffle the images under the user.
      setViewer({ images: shown.map((entry) => entry.image), index });
    },
  }), []);
  const items = viewer?.images.map((image, position): ImageViewerItem => {
    const base = {
      key: String(position),
      label: transcriptImageLabel(image),
      thumbnailText: String(position + 1),
    };
    if (image.kind === "url") {
      return { ...base, kind: "remote", url: image.url, openInBrowser: () => openHttpUrl(image.url) };
    }
    return {
      ...base,
      kind: "local",
      path: image.path,
      mimeType: image.mimeType,
      downloadName: () => imageDownloadName(image.path),
      openInSidePanel: () => openFileRef(image.path, image.baseDir, image.mimeType),
      reveal: () => revealFileRef(image.path, image.baseDir),
    };
  });
  return (
    <ReferencedImageScope>
      <GalleryContext.Provider value={gallery}>
        {children}
        {viewer && items ? (
          <ImageViewer
            items={items}
            selectedIndex={viewer.index}
            onSelect={(index) => setViewer((current) => current && { ...current, index })}
            onClose={() => setViewer(null)}
            focusReturnRef={focusReturnRef}
          />
        ) : null}
      </GalleryContext.Provider>
    </ReferencedImageScope>
  );
}

/**
 * Place an image in the enclosing message's gallery. Returns the opener, or
 * null outside a gallery or while the image is not viewable.
 */
export function useTranscriptImageEntry(
  image: TranscriptImage | null,
  elementRef: RefObject<HTMLElement | null>,
): (() => void) | null {
  const gallery = useContext(GalleryContext);
  const id = useId();
  const imageRef = useRef(image);
  useLayoutEffect(() => {
    imageRef.current = image;
  });
  const viewable = image !== null;
  useLayoutEffect(() => {
    if (!gallery || !viewable) return;
    return gallery.register(id, { image: imageRef, element: elementRef });
  }, [elementRef, gallery, id, viewable]);
  return gallery && image ? () => gallery.open(id) : null;
}

type ImageButtonProps = Pick<
  ComponentProps<"img">,
  "ref" | "role" | "tabIndex" | "title" | "aria-label" | "onClick" | "onKeyDown"
>;

/**
 * Props that make an inline `<img>` open the message's viewer by pointer or
 * keyboard. Outside a gallery the image keeps `fallback`, its direct action.
 */
export function useTranscriptImageButton(
  image: TranscriptImage | null,
  fallback: () => void,
): ImageButtonProps {
  const { t } = useTranslation();
  const elementRef = useRef<HTMLImageElement>(null);
  const open = useTranscriptImageEntry(image, elementRef);
  if (!image) return {};
  if (!open) return { onClick: fallback };
  return {
    ref: elementRef,
    role: "button",
    tabIndex: 0,
    title: t("chat.imagePreview.open"),
    "aria-label": transcriptImageLabel(image),
    onClick: (event) => {
      event.preventDefault();
      event.stopPropagation();
      open();
    },
    onKeyDown: (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      event.stopPropagation();
      open();
    },
  };
}
