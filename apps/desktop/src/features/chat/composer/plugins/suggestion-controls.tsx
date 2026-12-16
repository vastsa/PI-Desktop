import { useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { IconChevronDown, IconChevronUp, IconRefresh } from "../../../../components/icons";
import { Button, TooltipButton } from "../../../../components/ui";
import { api } from "../../../../lib/api";
import { isUserGesture } from "../../../../plugins/renderer-host/composer-actions";
import { slotRegistry } from "../../../../plugins/renderer-slots/registry";
import { composerSuggestion } from "./suggestion-bridge";

const snapshot = () => composerSuggestion.get();
const subscribe = (listener: () => void) => composerSuggestion.subscribe(listener);

function SuggestionControls() {
  const { t } = useTranslation();
  const current = useSyncExternalStore(subscribe, snapshot, snapshot);
  if (!current?.controls) return null;
  const { controls, requestId, candidates } = current;
  const arrow = (delta: -1 | 1) => {
    if (candidates.length < 2) return null;
    const Icon = delta === -1 ? IconChevronUp : IconChevronDown;
    return (
      <TooltipButton
        type="button" className="composer-suggestion-nav-button"
        aria-keyshortcuts={delta === -1 ? "ArrowUp" : "ArrowDown"}
        tooltip={t(delta === -1 ? "chat.suggestionPrevious" : "chat.suggestionNext")}
        onClick={(event) => { if (isUserGesture(event.nativeEvent)) composerSuggestion.cycle(delta, current); }}
      >
        <Icon size={14} aria-hidden="true" />
      </TooltipButton>
    );
  };
  return (
    <div className="composer-suggestion-controls" onMouseDown={(event) => event.preventDefault()}>
      {controls.navigate && <>
        {arrow(-1)}
        <Button
          type="button" variant="ghost" size="sm" aria-label={t("chat.suggestionAccept")}
          onClick={(event) => { if (isUserGesture(event.nativeEvent)) composerSuggestion.accept(current); }}
        >
          {t("chat.suggestionAccept")}
        </Button>
        {arrow(1)}
      </>}
      {controls.regenerate && requestId && (
        <TooltipButton
          type="button" className="composer-suggestion-nav-button" tooltip={t("chat.suggestionRegenerate")}
          onClick={(event) => {
            if (isUserGesture(event.nativeEvent) && snapshot() === current) {
              void api.pluginComposerSuggestionResult({ action: "regenerate", requestId, shown: true });
            }
          }}
        >
          <IconRefresh size={14} aria-hidden="true" />
        </TooltipButton>
      )}
    </div>
  );
}

export function mountSuggestionControls(): () => void {
  let owner: string | undefined;
  let dispose: (() => void) | undefined;
  const sync = () => {
    const group = snapshot();
    const next = group?.controls?.navigate || group?.controls?.regenerate ? group.pluginId : undefined;
    if (owner === next) return;
    dispose?.();
    owner = next;
    dispose = next ? slotRegistry.register(next, {
      slot: "composerControl", positions: ["left"], component: SuggestionControls,
    }, []) : undefined;
  };
  const unsubscribe = subscribe(sync);
  sync();
  return () => { unsubscribe(); dispose?.(); };
}
