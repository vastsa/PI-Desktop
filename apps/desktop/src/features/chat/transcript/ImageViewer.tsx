import { useChatNativeFilesAllowed, useChatSessionCapability } from "../../../hooks/use-chat-session-capability";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { IconChevronLeft, IconChevronRight, IconClose, IconDownload, IconExternal, IconFolder, IconGlobe, IconMinus, IconPlus } from "../../../components/icons";
import { Button, TooltipButton } from "../../../components/ui";
import { useBlockingOverlay } from "../../../lib/blocking-overlay";
import { portalToBody } from "../../../lib/portal-visibility";
import { useImagePreviewPan } from "../composer/hooks/useImagePreviewPan";
import { CopyGeneratedImageButton, useCopyGeneratedImage, useImageContextMenu } from "./CopyGeneratedImageButton";
import { useImageViewerSource, type ImageViewerItem } from "./ImageViewerThumbnail";

/** Room the floating controls keep clear around a fitted image. */
const TOOLBAR_SPACE = 64;
const FOOTER_SPACE = 76;
const SIDE_SPACE = 32;
const STEP_SPACE = 76;

/**
 * Lightbox shared by generated images and transcript images: the image floats
 * over the dimmed conversation, and a click anywhere outside it closes the
 * viewer. A local item is read through the bounded host image reader and
 * offers copy, download, reveal, and the side panel; a remote item is only
 * displayed, so it offers the browser instead.
 */
export function ImageViewer({ items, selectedIndex, onSelect, onClose, focusReturnRef }: {
  items: ImageViewerItem[];
  selectedIndex: number;
  onSelect: (index: number) => void;
  onClose: () => void;
  focusReturnRef: RefObject<HTMLElement | null>;
}) {
  const { t } = useTranslation();
  const nativeFilesAllowed = useChatNativeFilesAllowed();
  const localToolsAllowed = useChatSessionCapability("canUseLocalTools");
  const dialogRef = useRef<HTMLDialogElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const [viewport, setViewport] = useState({ width: 0, height: 0 });
  const [natural, setNatural] = useState<{ src: string; width: number; height: number } | null>(null);
  const [manualZoom, setManualZoom] = useState<{ src: string; value: number } | null>(null);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const selected = items[selectedIndex];
  const src = useImageViewerSource(selected);
  const size = src && failedSrc !== src && natural?.src === src ? natural : null;
  const sideSpace = items.length > 1 ? STEP_SPACE : SIDE_SPACE;
  const room = {
    width: Math.max(1, viewport.width - 2 * sideSpace),
    height: Math.max(1, viewport.height - TOOLBAR_SPACE - FOOTER_SPACE),
  };
  // Fit never upscales a small image.
  const fit = size && viewport.width > 0 && viewport.height > 0
    ? Math.min(1, room.width / size.width, room.height / size.height)
    : 1;
  const zoom = manualZoom?.src === src ? manualZoom.value : fit;
  const pannable = Boolean(size && (size.width * zoom > room.width || size.height * zoom > room.height));
  const pan = useImagePreviewPan(selected?.key ?? "", src ?? undefined, {
    x: size ? Math.max(0, (viewport.width + size.width * zoom) / 2 - Math.min(32, size.width * zoom / 2)) : 0,
    y: size ? Math.max(0, (viewport.height + size.height * zoom) / 2 - Math.min(32, size.height * zoom / 2)) : 0,
  });
  // Only bytes the host reader produced can be copied or saved.
  const localSrc = selected?.kind === "local" ? src : null;
  const downloadName = selected?.kind === "local" && localSrc ? selected.downloadName(localSrc) : null;
  // Toasts render below the modal top layer, so copy feedback stays in the viewer.
  const [copyStatus, setCopyStatus] = useState<{ id: number; copied: boolean } | null>(null);
  const reportCopy = useCallback((copied: boolean) => {
    setCopyStatus((current) => ({ id: (current?.id ?? 0) + 1, copied }));
  }, []);
  const copyImage = useCopyGeneratedImage(reportCopy);
  const imageMenu = useImageContextMenu(localSrc, {
    label: selected?.label ?? "",
    downloadName,
    container: dialogRef.current,
    onCopied: reportCopy,
  });
  useBlockingOverlay();

  useEffect(() => {
    if (!copyStatus) return;
    const timer = window.setTimeout(() => setCopyStatus(null), 2000);
    return () => window.clearTimeout(timer);
  }, [copyStatus]);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.showModal();
    return () => {
      dialog.close();
      focusReturnRef.current?.focus();
    };
  }, [focusReturnRef]);

  useLayoutEffect(() => {
    const element = viewportRef.current;
    if (!element) return;
    const resize = () => setViewport({ width: element.clientWidth, height: element.clientHeight });
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // A cached image may decode before React sees a load event.
  useEffect(() => {
    const image = imageRef.current;
    if (!src || !image) return;
    let current = true;
    void image.decode().then(() => {
      if (current && image.naturalWidth > 0) setNatural({ src, width: image.naturalWidth, height: image.naturalHeight });
    }, () => undefined);
    return () => { current = false; };
  }, [src]);

  const changeZoom = (value: number) => {
    if (src) setManualZoom({ src, value: Math.min(4, Math.max(Math.min(0.1, fit), value)) });
  };

  // Pinch (ctrl+wheel) zooms; a plain wheel pans a zoomed image.
  useEffect(() => {
    const element = viewportRef.current;
    if (!element) return;
    const wheel = (event: WheelEvent) => {
      if (!size) return;
      const unit = (page: number) => event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? page : 1;
      if (event.ctrlKey) {
        event.preventDefault();
        changeZoom(zoom * Math.exp(-event.deltaY * unit(element.clientHeight) / 300));
      } else if (pannable) {
        event.preventDefault();
        pan.moveBy(-event.deltaX * unit(element.clientWidth), -event.deltaY * unit(element.clientHeight));
      }
    };
    element.addEventListener("wheel", wheel, { passive: false });
    return () => element.removeEventListener("wheel", wheel);
  });

  const move = (direction: number) => {
    const next = selectedIndex + direction;
    if (next >= 0 && next < items.length) onSelect(next);
  };
  // Empty space around the image belongs to the backdrop: a click there closes.
  const dismiss = (event: MouseEvent<HTMLElement>) => {
    if (event.target === event.currentTarget) onClose();
  };
  if (!selected) return null;

  return portalToBody(
    <dialog
      ref={dialogRef}
      className="generated-image-viewer"
      aria-label={selected.label}
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onClick={dismiss}
      // The dialog renders in the top layer, but React still bubbles through
      // the transcript row that opened it; that row's menu would open hidden.
      onContextMenu={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
          event.preventDefault();
          move(event.key === "ArrowLeft" ? -1 : 1);
          return;
        }
        // Cmd/Ctrl+C copies the shown image unless the user selected text.
        if (
          (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey &&
          event.key.toLowerCase() === "c" && localSrc && downloadName &&
          !window.getSelection()?.toString()
        ) {
          event.preventDefault();
          void copyImage(localSrc);
        }
      }}
    >
      <div
        className="generated-image-viewer-viewport"
        ref={viewportRef}
        onClick={dismiss}
        onClickCapture={pan.onClickCapture}
        onPointerDownCapture={pan.onPointerDownCapture}
      >
        {src && failedSrc !== src ? <img
          ref={imageRef}
          key={src}
          src={src}
          alt={selected.label}
          draggable={false}
          onContextMenu={imageMenu.onContextMenu}
          {...(pannable ? pan.imageHandlers : {})}
          data-sized={size ? "true" : undefined}
          data-pannable={pannable || undefined}
          data-dragging={pan.dragging || undefined}
          style={{
            ...(size ? { width: size.width * zoom, height: size.height * zoom } : {
              maxWidth: room.width,
              maxHeight: room.height,
            }),
            transform: `translate(-50%, -50%) translate(${pan.offset.x}px, ${pan.offset.y}px)`,
          }}
          onLoad={(event) => {
            const { naturalWidth: width, naturalHeight: height } = event.currentTarget;
            if (width > 0 && height > 0) setNatural({ src, width, height });
          }}
          onError={() => setFailedSrc(src)}
        /> : <p className="generated-image-viewer-unavailable" role="status">{t("settings.imagePreviewUnavailable")}</p>}
      </div>
      <div className="generated-image-viewer-toolbar">
        {copyStatus ? <span className="generated-image-viewer-status" role="status">
          {t(copyStatus.copied ? "chat.copied" : "chat.copyFailed")}
        </span> : null}
        <div className="generated-image-viewer-actions">
          {selected.kind === "remote" ? (
            <TooltipButton type="button" onClick={() => { onClose(); selected.openInBrowser(); }} tooltip={t("chat.imagePreview.openInBrowser")}><IconGlobe size={18} /></TooltipButton>
          ) : (
            <>
              <TooltipButton type="button" onClick={() => { onClose(); selected.openInSidePanel(); }} tooltip={t("chat.previewFile")}><IconExternal size={18} /></TooltipButton>
              {nativeFilesAllowed ? <TooltipButton type="button" onClick={() => { if (localToolsAllowed) selected.reveal(); }} tooltip={t("settings.revealGeneratedImage")}><IconFolder size={18} /></TooltipButton> : null}
              {localSrc && downloadName ? <CopyGeneratedImageButton dataUrl={localSrc} onCopied={reportCopy} /> : null}
              {localSrc && downloadName ? <a href={localSrc} download={downloadName} aria-label={t("settings.downloadGeneratedImage")} title={t("settings.downloadGeneratedImage")}><IconDownload size={18} /></a> : null}
            </>
          )}
        </div>
        <TooltipButton type="button" autoFocus onClick={onClose} tooltip={t("common.close")}><IconClose size={18} /></TooltipButton>
      </div>
      {items.length > 1 ? <>
        <TooltipButton type="button" className="generated-image-viewer-step is-previous" disabled={selectedIndex === 0} onClick={() => move(-1)} tooltip={t("chat.imagePreview.previous")}><IconChevronLeft size={20} /></TooltipButton>
        <TooltipButton type="button" className="generated-image-viewer-step is-next" disabled={selectedIndex === items.length - 1} onClick={() => move(1)} tooltip={t("chat.imagePreview.next")}><IconChevronRight size={20} /></TooltipButton>
      </> : null}
      <div className="generated-image-viewer-footer">
        <div className="generated-image-viewer-caption">
          <strong>{selected.label}</strong>
          {items.length > 1 ? <span role="status">{t("chat.imagePreview.position", { current: selectedIndex + 1, total: items.length })}</span> : null}
        </div>
        <div className="generated-image-viewer-zoom">
          <TooltipButton type="button" disabled={!size || zoom <= Math.min(0.1, fit)} onClick={() => changeZoom(zoom / 1.25)} tooltip={t("menu.zoomOut")}><IconMinus size={16} /></TooltipButton>
          <output>{Math.round(zoom * 100)}%</output>
          <TooltipButton type="button" disabled={!size || zoom >= 4} onClick={() => changeZoom(zoom * 1.25)} tooltip={t("menu.zoomIn")}><IconPlus size={16} /></TooltipButton>
          <Button type="button" variant="ghost" disabled={!size} onClick={() => { setManualZoom(null); pan.reset(); }}>{t("chat.imagePreview.fit")}</Button>
        </div>
      </div>
      {imageMenu.menu}
    </dialog>,
  );
}
