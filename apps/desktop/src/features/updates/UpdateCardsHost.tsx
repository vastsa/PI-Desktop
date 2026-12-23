import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { api } from "../../lib/api";
import { useAppStore } from "../../stores/app-store";
import { useAppDialogLayer } from "../app/app-dialog-layer";
import { useStartupGuideRequest } from "../startup/startup-guide-request";
import {
  nextUpdateCardRelease,
  RELEASE_UPDATE_CARDS,
  resolveUpdateCards,
  updateCardRequestTarget,
} from "./update-card-content";
import { safeExternalUrl, type UpdateCardLink, updateCardsShown } from "./update-card-model";
import { loadUpdateCardsRecord, saveUpdateCardsRecord } from "./update-card-preferences";
import { useUpdateCardsRequest } from "./update-cards-request";
import { UpdateCardsStack } from "./UpdateCardsStack";

/**
 * Owns the release update cards.
 *
 * Lifecycle: at launch the newest release whose cards were never shown is
 * displayed once and recorded as seen; Settings → About can open any shipped
 * release again (see update-card-content). The cards are a dialog — a scrim
 * blocks the shell — but the app dialog layer still wins: while the startup
 * guide or Settings is up the cards are unmounted here (the index lives in this
 * component) and they come back on the same card afterwards.
 *
 * Only the shown release *id* is state: the copy is resolved per render, so a
 * locale switch re-labels the same stack instead of resurrecting old strings,
 * and a release that loses its content simply closes. Every effect that can
 * open the stack is guarded (a ref for the launch decision, a cleared request
 * for a replay), so no state write can feed another.
 */
export function UpdateCardsHost({ active }: { active: boolean }) {
  const { i18n } = useTranslation();
  // Settings and the startup guide own the screen while they are up: the cards
  // wait (unmounted, index kept here) and come back on the same card after.
  const dialogOpen = useAppDialogLayer((state) => state.dialogOpen);
  const suppressed = useStartupGuideRequest((state) => state.suppressed);
  const requested = useUpdateCardsRequest((state) => state.requested);
  const clearRequest = useUpdateCardsRequest((state) => state.clear);
  const setSettingsTab = useAppStore((state) => state.setSettingsTab);
  const setSettingsAnchor = useAppStore((state) => state.setSettingsAnchor);
  const setPage = useAppStore((state) => state.setPage);
  const openPluginPage = useAppStore((state) => state.openPluginPage);

  const language = i18n.resolvedLanguage ?? i18n.language;
  const [shownId, setShownId] = useState<string | null>(null);
  const [index, setIndex] = useState(0);
  const decided = useRef(false);
  const recordedIds = useRef(new Set<string>());

  const shown = useMemo(
    () => (shownId ? resolveUpdateCards({ id: shownId }, language) : null),
    [shownId, language],
  );

  // Once per launch: the newest release nobody has seen yet. Automation and
  // capture first, then the ref guard, so no re-render can re-open the stack.
  useEffect(() => {
    if (!active || decided.current) return;
    decided.current = true;
    if (suppressed || window.__PI_CAPTURE__) return;
    const next = nextUpdateCardRelease(
      RELEASE_UPDATE_CARDS,
      loadUpdateCardsRecord().shownIds,
      language,
    );
    if (!next) return;
    setIndex(0);
    setShownId(next.id);
  }, [active, language, suppressed]);

  // Settings → About asks for one release. The request is cleared before it is
  // resolved, so an id without content ends here instead of looping.
  useEffect(() => {
    if (!requested) return;
    clearRequest();
    const next = updateCardRequestTarget(requested, language);
    if (!next) return;
    setIndex(0);
    setShownId(next.id);
  }, [requested, clearRequest, language]);

  // Automation may arrive after the decision: close what is up without
  // recording it as seen.
  useEffect(() => {
    if (suppressed) setShownId(null);
  }, [suppressed]);

  const visible = shown !== null && active && !dialogOpen;

  useEffect(() => {
    if (!visible || !shown || recordedIds.current.has(shown.id)) return;
    recordedIds.current.add(shown.id);
    saveUpdateCardsRecord(
      updateCardsShown({ id: shown.id, cards: shown.copy.cards }, loadUpdateCardsRecord()),
    );
  }, [visible, shown]);

  const close = useCallback(() => setShownId(null), []);

  const runAction = useCallback(
    (target: UpdateCardLink) => {
      switch (target.kind) {
        case "settings":
          // Settings is a modal: the stack hides behind it and comes back.
          setSettingsTab(target.tab);
          if (target.anchor) setSettingsAnchor(target.anchor);
          return;
        case "page":
          setPage(target.page);
          setShownId(null);
          return;
        case "plugin":
          openPluginPage(target.ref);
          setShownId(null);
          return;
        case "external": {
          const url = safeExternalUrl(target.url);
          if (url) void api.browserOpenExternal(url).catch(() => undefined);
          return;
        }
      }
    },
    [openPluginPage, setPage, setSettingsAnchor, setSettingsTab],
  );

  if (!shown || !active || dialogOpen) return null;

  return (
    <UpdateCardsStack
      cards={shown.copy.cards}
      preview={shown.copy.preview}
      index={index}
      onIndexChange={setIndex}
      onClose={close}
      onAction={runAction}
    />
  );
}
