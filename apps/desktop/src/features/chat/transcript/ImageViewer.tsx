import { useChatNativeFilesAllowed, useChatSessionCapability } from "../../../hooks/use-chat-session-capability";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { IconChevronLeft, IconChevronRight, IconClose, IconDownload, IconExternal, IconFolder, IconGlobe, IconMinus, IconPlus } from "../../../components/icons";
import { Button, TooltipButton } from "../../../components/ui";
import { useBlockingOverlay } from "../../../lib/blocking-overlay";
import { portalToBody } from "../../../lib/portal-visibility";
import { CopyGeneratedImageButton, useCopyGeneratedImage, useImageContextMenu } from "./CopyGeneratedImageButton";
import { ImageViewerThumbnail, useImageViewerSource, type ImageViewerItem } from "./ImageViewerThumbnail";

/**
 * Modal zoom viewer shared by generated images and transcript images. A local
 * item is read through the bounded host image reader and offers copy,
 * download, reveal, and the side panel; a remote item is only displayed, so it
 * offers the browser instead.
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
  const knownNaturalSizesRef = useRef(new Map<string, { width: number; height: number }>());
  const navigationRequestRef = useRef(0);
  const pendingIndexRef = useRef<number | null>(null);
  const [viewport, setViewport] = useState({ width: 0, height: 0 });
  const [natural, setNatural] = useState<{ src: string; width: number; height: number } | null>(null);
  const [manualZoom, setManualZoom] = useState<{ src: string; value: number } | null>(null);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const selected = items[selectedIndex];
  const src = useImageViewerSource(selected);
  const size = selected && src && failedSrc !== src
    ? knownNaturalSizesRef.current.get(selected.key) ?? (natural?.src === src ? natural : null)
    : null;
  const fit = size && viewport.width > 0 && viewport.height > 0
    ? Math.min(1, viewport.width / size.width, viewport.height / size.height)
    : 1;
  const zoom = manualZoom?.src === src ? manualZoom.value : fit;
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
      navigationRequestRef.current += 1;
      pendingIndexRef.current = null;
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

  const selectImage = async (nextIndex: number) => {
    if (nextIndex < 0 || nextIndex >= items.length) return;
    const request = ++navigationRequestRef.current;
    if (nextIndex === selectedIndex) {
      pendingIndexRef.current = null;
      return;
    }
    pendingIndexRef.current = nextIndex;
    // Index the thumbnails, not their images: one still loading has no <img>.
    const thumbnail = dialogRef.current
      ?.querySelectorAll(".generated-image-viewer-thumb")[nextIndex]
      ?.querySelector("img");
    if (thumbnail?.src) {
      try {
        await thumbnail.decode();
      } catch {
        // The viewer will show its existing unavailable state for unreadable images.
      }
      if (request !== navigationRequestRef.current) return;
      if (thumbnail.naturalWidth > 0 && thumbnail.naturalHeight > 0) {
        knownNaturalSizesRef.current.set(items[nextIndex].key, {
          width: thumbnail.naturalWidth,
          height: thumbnail.naturalHeight,
        });
      }
    }
    if (request === navigationRequestRef.current) {
      pendingIndexRef.current = null;
      onSelect(nextIndex);
    }
  };
  const move = (direction: number) => {
    void selectImage((pendingIndexRef.current ?? selectedIndex) + direction);
  };
  const closeViewer = () => {
    navigationRequestRef.current += 1;
    pendingIndexRef.current = null;
    onClose();
  };
  const changeZoom = (value: number) => {
    if (src) setManualZoom({ src, value: Math.min(4, Math.max(Math.min(0.1, fit), value)) });
  };
  if (!selected) return null;

  return portalToBody(
    <dialog
      ref={dialogRef}
      className="generated-image-viewer"
      aria-label={selected.label}
      onCancel={(event) => { event.preventDefault(); closeViewer(); }}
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
      <header className="generated-image-viewer-header">
        <TooltipButton type="button" autoFocus onClick={closeViewer} tooltip={t("common.close")}><IconClose size={18} /></TooltipButton>
        <strong>{selected.label}</strong>
        {copyStatus ? <span className="generated-image-viewer-status" role="status">
          {t(copyStatus.copied ? "chat.copied" : "chat.copyFailed")}
        </span> : null}
        <div className="generated-image-viewer-header-actions">
          {selected.kind === "remote" ? (
            <TooltipButton type="button" onClick={() => { closeViewer(); selected.openInBrowser(); }} tooltip={t("chat.imagePreview.openInBrowser")}><IconGlobe size={18} /></TooltipButton>
          ) : (
            <>
              <TooltipButton type="button" onClick={() => { closeViewer(); selected.openInSidePanel(); }} tooltip={t("chat.previewFile")}><IconExternal size={18} /></TooltipButton>
              {nativeFilesAllowed ? <TooltipButton type="button" onClick={() => { if (localToolsAllowed) selected.reveal(); }} tooltip={t("settings.revealGeneratedImage")}><IconFolder size={18} /></TooltipButton> : null}
              {localSrc && downloadName ? <CopyGeneratedImageButton dataUrl={localSrc} onCopied={reportCopy} /> : null}
              {localSrc && downloadName ? <a href={localSrc} download={downloadName} aria-label={t("settings.downloadGeneratedImage")} title={t("settings.downloadGeneratedImage")}><IconDownload size={18} /></a> : null}
            </>
          )}
        </div>
      </header>
      <div className="generated-image-viewer-body">
        {items.length > 1 ? <nav className="generated-image-viewer-thumbs" aria-label={t("chat.imagePreview.title")}>
          {items.map((item, index) => <ImageViewerThumbnail key={item.key} item={item} selected={index === selectedIndex} onSelect={() => void selectImage(index)} className="generated-image-viewer-thumb" />)}
        </nav> : null}
        <div className="generated-image-viewer-viewport" ref={viewportRef}>
          {src && failedSrc !== src ? <img
            src={src}
            alt={selected.label}
            draggable={false}
            onContextMenu={imageMenu.onContextMenu}
            data-sized={size ? "true" : undefined}
            style={size ? { width: size.width * zoom, height: size.height * zoom } : undefined}
            onLoad={(event) => {
              const { naturalWidth: width, naturalHeight: height } = event.currentTarget;
              if (width > 0 && height > 0) {
                knownNaturalSizesRef.current.set(selected.key, { width, height });
                setNatural({ src, width, height });
              }
            }}
            onError={() => setFailedSrc(src)}
          /> : <p role="status">{t("settings.imagePreviewUnavailable")}</p>}
        </div>
      </div>
      <footer className="generated-image-viewer-footer">
        {items.length > 1 ? <div className="generated-image-viewer-navigation">
          <TooltipButton type="button" disabled={selectedIndex === 0} onClick={() => move(-1)} tooltip={t("chat.imagePreview.previous")}><IconChevronLeft size={18} /></TooltipButton>
          <span role="status">{t("chat.imagePreview.position", { current: selectedIndex + 1, total: items.length })}</span>
          <TooltipButton type="button" disabled={selectedIndex === items.length - 1} onClick={() => move(1)} tooltip={t("chat.imagePreview.next")}><IconChevronRight size={18} /></TooltipButton>
        </div> : null}
        <div className="generated-image-viewer-zoom">
          <TooltipButton type="button" disabled={!size || zoom <= Math.min(0.1, fit)} onClick={() => changeZoom(zoom / 1.25)} tooltip={t("menu.zoomOut")}><IconMinus size={18} /></TooltipButton>
          <output>{Math.round(zoom * 100)}%</output>
          <TooltipButton type="button" disabled={!size || zoom >= 4} onClick={() => changeZoom(zoom * 1.25)} tooltip={t("menu.zoomIn")}><IconPlus size={18} /></TooltipButton>
          <Button type="button" variant="ghost" disabled={!size} onClick={() => setManualZoom(null)}>{t("chat.imagePreview.fit")}</Button>
        </div>
      </footer>
      {imageMenu.menu}
    </dialog>,
  );
}
