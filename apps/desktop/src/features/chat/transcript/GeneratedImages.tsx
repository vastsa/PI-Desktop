import { useCallback, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { UiMessage } from "@pi-desktop/shared";
import { useOpenChatFileRef } from "../../../hooks/use-preview-target";
import { api } from "../../../lib/api";
import { useReferencedImageDataUrl } from "../../../lib/use-referenced-image-data-url";
import { toolResultPayload } from "../../../lib/tool-presentation";
import { useSlotSessionId } from "../../../plugins/renderer-slots/use-slots";
import { useAppStore } from "../../../stores/app-store";
import { Button, TooltipButton } from "../../../components/ui";
import { IconDownload } from "../../../components/icons";
import { CopyGeneratedImageButton, useGeneratedImageContextMenu } from "./CopyGeneratedImageButton";
import { ImageViewer } from "./ImageViewer";
import { ImageViewerThumbnail, type LocalImageViewerItem } from "./ImageViewerThumbnail";
import { generatedImageDownloadName } from "./generated-image-download";

type GeneratedImageRef = { path: string; mimeType?: string; index: number };

export function hasToolImages(message: UiMessage): boolean {
  return message.toolName === "GenerateImages" ||
    (message.role === "tool" && message.attachments?.some((image) => image.kind === "image") === true);
}

/** A generated file opens in the side panel by path and reveals without completion. */
function useGeneratedImageViewerItem() {
  const { t } = useTranslation();
  const paneSessionId = useSlotSessionId();
  const sessionId = useAppStore((state) => paneSessionId || state.activeSessionId);
  const openFile = useOpenChatFileRef();
  return useCallback((image: GeneratedImageRef): LocalImageViewerItem => ({
    kind: "local",
    key: image.path,
    label: t("settings.generatedImage", { index: image.index + 1 }),
    thumbnailText: String(image.index + 1),
    path: image.path,
    mimeType: image.mimeType,
    downloadName: (dataUrl) => generatedImageDownloadName(dataUrl, image.index),
    openInSidePanel: () => void openFile(image.path),
    reveal: () => {
      void api.fsReveal(image.path, sessionId).catch(() => {
        useAppStore.getState().showToast(t("settings.imageRevealFailed"), { variant: "error" });
      });
    },
  }), [openFile, sessionId, t]);
}

function ImageResult({
  path,
  index,
  mimeType,
  onOpen,
}: {
  path: string;
  index: number;
  mimeType?: string;
  onOpen: (trigger: HTMLButtonElement) => void;
}) {
  const { t } = useTranslation();
  const dataUrl = useReferencedImageDataUrl(path, mimeType);
  const downloadName = generatedImageDownloadName(dataUrl, index);
  const imageMenu = useGeneratedImageContextMenu(dataUrl, index);
  return (
    <figure className="generated-image-card">
      <TooltipButton
        type="button"
        className="generated-image-preview"
        onClick={(event) => onOpen(event.currentTarget)}
        onContextMenu={imageMenu.onContextMenu}
        tooltip={t("settings.generatedImage", { index: index + 1 })}
      >
        {dataUrl ? (
          <img src={dataUrl} alt={t("settings.generatedImage", { index: index + 1 })} />
        ) : (
          <span>{t("settings.imagePreviewUnavailable")}</span>
        )}
      </TooltipButton>
      <figcaption className="generated-image-actions">
        {downloadName && dataUrl ? <CopyGeneratedImageButton dataUrl={dataUrl} /> : null}
        {downloadName && dataUrl ? (
          <a href={dataUrl} download={downloadName} aria-label={t("settings.downloadGeneratedImage")} title={t("settings.downloadGeneratedImage")}>
            <IconDownload size={18} />
          </a>
        ) : null}
      </figcaption>
      {imageMenu.menu}
    </figure>
  );
}

export function GeneratedImages({ message }: { message: UiMessage }) {
  const { t } = useTranslation();
  const [viewerIndex, setViewerIndex] = useState<number | null>(null);
  const [selectedImageIndex, setSelectedImageIndex] = useState(0);
  const focusReturnRef = useRef<HTMLElement | null>(null);
  const viewerItem = useGeneratedImageViewerItem();
  if (!hasToolImages(message)) return null;
  const payload = toolResultPayload(message);
  const record =
    payload && typeof payload === "object" ? (payload as Record<string, unknown>) : null;
  const results =
    record?.kind === "generated-images" && Array.isArray(record.results) ? record.results : [];
  const images: GeneratedImageRef[] = results.flatMap((raw, index) => {
    if (!raw || typeof raw !== "object") return [];
    const item = raw as Record<string, unknown>;
    return item.status === "succeeded" && typeof item.path === "string"
      ? [{ path: item.path, index, mimeType: typeof item.mimeType === "string" ? item.mimeType : undefined }]
      : [];
  });
  for (const attachment of message.attachments ?? []) {
    if (attachment.kind === "image" && !images.some((item) => item.path === attachment.ref)) {
      images.push({ path: attachment.ref, mimeType: attachment.mimeType, index: images.length });
    }
  }
  const items = images.map(viewerItem);
  const selectedPosition = Math.min(selectedImageIndex, Math.max(0, images.length - 1));
  const selectedImage = images[selectedPosition];
  const needsSetup =
    record?.kind === "image-generation-error" &&
    [
      "IMAGE_NOT_CONFIGURED",
      "IMAGE_MODEL_UNAVAILABLE",
      "IMAGE_AUTH_FAILED",
      "IMAGE_AUTH_UNSUPPORTED",
    ].includes(String(record.errorCode));
  return (
    <div className="generated-images" aria-label={t("settings.imageModel")}>
      {needsSetup ? (
        <div>
          <p>{t("settings.imageModelSetupHint")}</p>
          <Button
            variant="ghost"
            onClick={() => {
              const state = useAppStore.getState();
              state.setSettingsTab("agent");
              state.setSettingsAnchor("settings.imageModel");
            }}
          >
            {t("settings.configureImageModel")}
          </Button>
        </div>
      ) : null}
      {selectedImage ? (
        <div className={`generated-image-set${images.length > 1 ? " is-multiple" : ""}`}>
          <ImageResult
            path={selectedImage.path}
            index={selectedImage.index}
            mimeType={selectedImage.mimeType}
            onOpen={(trigger) => {
              focusReturnRef.current = trigger;
              setViewerIndex(selectedPosition);
            }}
          />
          {images.length > 1 ? (
            <nav className="generated-image-thumbnails" aria-label={t("chat.imagePreview.title")}>
              {images.map((image, position) => (
                <ImageViewerThumbnail
                  key={`${image.index}:${image.path}`}
                  item={items[position]}
                  selected={position === selectedPosition}
                  onSelect={() => setSelectedImageIndex(position)}
                  className="generated-image-thumb"
                />
              ))}
            </nav>
          ) : null}
        </div>
      ) : null}
      {results.map((raw, index) => {
        if (!raw || typeof raw !== "object") return null;
        const item = raw as Record<string, unknown>;
        return item.status === "succeeded" && typeof item.path === "string" ? null : (
          <p key={index} role="status">
            {t("settings.imageGenerationFailed", { index: index + 1 })}{" "}
            {typeof item.errorCode === "string" ? item.errorCode : ""}
          </p>
        );
      })}
      {viewerIndex !== null && images[viewerIndex] ? (
        <ImageViewer
          items={items}
          showThumbnails
          selectedIndex={viewerIndex}
          onSelect={(index) => {
            setViewerIndex(index);
            setSelectedImageIndex(index);
          }}
          onClose={() => setViewerIndex(null)}
          focusReturnRef={focusReturnRef}
        />
      ) : null}
    </div>
  );
}
