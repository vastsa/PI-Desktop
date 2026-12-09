import { useCallback, useEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import {
  IconArrowUpRight,
  IconChevronDown,
  IconChevronUp,
  IconClose,
} from "../../components/icons";
import { useModalDialog } from "../../lib/use-modal-dialog";
import type { UpdateCardLocaleCopy } from "./update-card-content";
import type { UpdateCard, UpdateCardLink } from "./update-card-model";
import { updateCardNav } from "./update-card-model";
import { UpdateCardPreview } from "./UpdateCardPreviews";

/**
 * The release update card group.
 *
 * It is a dialog over the app: a scrim blocks the shell underneath, Tab stays
 * inside, and native plugin views are hidden while it is up. It is not a task
 * dialog though — the two rail buttons walk the stack, and the down button only
 * becomes Close on the last card, so a stack cannot be retired before it was
 * read. `Escape` follows the same gate.
 *
 * Cards swap in place: the card frame, its rail and the scrim never move, and
 * only the content column fades to the next card.
 */
export function UpdateCardsStack({
  cards,
  preview,
  index,
  onIndexChange,
  onClose,
  onAction,
}: {
  cards: readonly UpdateCard[];
  preview: UpdateCardLocaleCopy["preview"];
  index: number;
  onIndexChange: (index: number) => void;
  onClose: () => void;
  onAction: (target: UpdateCardLink) => void;
}) {
  const { t } = useTranslation();
  const sectionRef = useRef<HTMLElement>(null);
  const nav = updateCardNav(index, cards.length);
  const card = cards[nav.index];
  const [state, setState] = useState("");

  // Modal behaviour (focus in, Tab inside, native views hidden beneath). Escape
  // is deliberately left to the rail gate below, so no `onClose` is passed.
  useModalDialog(sectionRef);

  // The rail reports the state the preview is in; a new card resets it.
  useEffect(() => {
    setState("");
  }, [card?.id]);

  const goUp = useCallback(() => {
    if (!nav.canGoUp) return;
    onIndexChange(nav.index - 1);
  }, [nav.canGoUp, nav.index, onIndexChange]);

  const advance = useCallback(() => {
    if (nav.canClose) {
      onClose();
      return;
    }
    if (!nav.canGoDown) return;
    onIndexChange(nav.index + 1);
  }, [nav.canClose, nav.canGoDown, nav.index, onClose, onIndexChange]);

  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLElement>) => {
      if (event.key === "ArrowUp") {
        event.preventDefault();
        goUp();
      } else if (event.key === "ArrowDown") {
        event.preventDefault();
        advance();
      } else if (event.key === "Escape" && nav.canClose) {
        event.preventDefault();
        onClose();
      }
    },
    [advance, goUp, nav.canClose, onClose],
  );

  if (!card) return null;

  const credit = card.credit;
  const footHint = nav.canClose
    ? t("updateCards.ready")
    : t("updateCards.remaining", { cards: nav.remaining });

  return (
    <div className="update-cards-layer">
      <div className="update-cards-scrim" aria-hidden />
      <section
        ref={sectionRef}
        className="update-cards"
        role="dialog"
        aria-modal="true"
        aria-label={t("updateCards.region")}
        tabIndex={-1}
        onKeyDown={onKeyDown}
      >
        <article className="update-card">
          <div className="update-card-main" key={card.id}>
            <div className={`update-card-stage${card.roomy ? " is-roomy" : ""}`}>
              {state ? <span className="update-card-state">{state}</span> : null}
              <UpdateCardPreview kind={card.preview} preview={preview} onState={setState} />
            </div>
            <div className="update-card-copy">
              <span className="update-card-tag">{card.tag}</span>
              <h2 className="update-card-title">{card.title}</h2>
              {card.paragraphs.map((paragraph) => (
                <p className="update-card-paragraph" key={paragraph}>
                  {paragraph}
                </p>
              ))}
              {credit ? (
                <p className="update-card-credit">
                  <span>{t("updateCards.creditPrefix")}</span>
                  <button
                    type="button"
                    className="update-card-credit-link"
                    onClick={() => onAction({ kind: "external", url: credit.authorUrl })}
                  >
                    {credit.author}
                  </button>
                  <span>{t("updateCards.creditSuffix")}</span>
                  <button
                    type="button"
                    className="update-card-credit-link"
                    onClick={() => onAction({ kind: "external", url: credit.url })}
                  >
                    {credit.label}
                  </button>
                  {credit.note ? <span>· {credit.note}</span> : null}
                </p>
              ) : null}
            </div>
            <div className="update-card-foot">
              <span className="update-card-foot-hint">{footHint}</span>
              {card.action ? (
                <button
                  type="button"
                  className="update-card-action"
                  onClick={() => onAction(card.action!.target)}
                >
                  {card.action.label}
                  <IconArrowUpRight size={12} aria-hidden />
                </button>
              ) : null}
            </div>
          </div>

          <div className="update-card-rail">
            <div className="update-card-nav">
              <button
                type="button"
                className="update-card-nav-btn"
                disabled={!nav.canGoUp}
                aria-disabled={!nav.canGoUp}
                aria-label={t("updateCards.previous")}
                onClick={goUp}
              >
                <IconChevronUp size={13} />
              </button>
              <button
                type="button"
                className={`update-card-nav-btn${nav.canClose ? " is-close" : ""}`}
                aria-label={nav.canClose ? t("updateCards.close") : t("updateCards.next")}
                onClick={advance}
              >
                {nav.canClose ? <IconClose size={13} /> : <IconChevronDown size={13} />}
              </button>
            </div>
            <div className="update-card-segments" aria-hidden>
              {cards.map((entry, position) => (
                <span
                  key={entry.id}
                  className={`update-card-segment${position === nav.index ? " is-current" : ""}`}
                />
              ))}
            </div>
            <div className="update-card-count">
              {nav.index + 1}/{nav.count}
            </div>
          </div>
        </article>

        <p className="sr-only" aria-live="polite">
          {t("updateCards.position", {
            current: nav.index + 1,
            total: nav.count,
            title: card.title,
          })}
        </p>
      </section>
    </div>
  );
}
