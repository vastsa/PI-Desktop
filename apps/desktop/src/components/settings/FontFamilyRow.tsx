import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { portalToBody } from "../../lib/portal-visibility";
import { useTranslation } from "react-i18next";
import type { AppSettings } from "@pi-desktop/shared";
import {
  FONT_FAMILY_KINDS,
  buildFontOptions,
  fontFamilyPatch,
  readableFontFamily,
  type FontFamilyField,
} from "../../lib/fonts";
import { loadSystemFonts } from "../../lib/system-fonts";
import {
  buildFontListLayout,
  FONT_GROUP_ROW_HEIGHT,
  FONT_OPTION_ROW_HEIGHT,
  visibleRowRange,
} from "../../lib/font-list";
import { useAppStore } from "../../stores/app-store";
import { IconCheck, IconChevronDown, IconSearch } from "../icons";

/**
 * Font picker row (Settings → Basics → Appearance). One instance per font
 * setting: `field` names the `AppSettings` key it owns — which also fixes the
 * CSS variable the shell applies — and `labelKey` is the i18n key of the row
 * title and its listbox label.
 *
 * Offers the system default and installed system families; the app bundles no
 * fonts of its own. Selecting the localized system-default option persists an
 * empty stack, which every consumer treats as the built-in token stack. The
 * closed trigger and search haystack use `settings.fontSystemDefault` so the
 * English catalog label in `fonts.ts` never reaches the UI.
 */
export function FontFamilyRow({
  settings,
  saveSettings,
  field,
  labelKey,
}: {
  settings: AppSettings;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
  /** Settings key this row reads and writes; also selects the font tier. */
  field: FontFamilyField;
  /** i18n key of the row title and the menu's accessible name. */
  labelKey: string;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [systemFonts, setSystemFonts] = useState<string[] | null>(null);
  const showToast = useAppStore((state) => state.showToast);
  const [highlight, setHighlight] = useState(-1);
  const [menuPosition, setMenuPosition] = useState<{
    top: number;
    left: number;
  } | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef(320);
  const scrollFrameRef = useRef(0);
  const [scrollTop, setScrollTop] = useState(0);

  const closeMenu = useCallback(() => {
    setOpen(false);
    setMenuPosition(null);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void loadSystemFonts()
      .then((fonts) => {
        if (!cancelled) setSystemFonts(fonts);
      })
      .catch(() => {
        // Enumerating the families is not something the user asked for and not
        // something the picker can recover from, so the reason is announced once
        // as a toast and the list keeps the options it can still offer.
        if (!cancelled) {
          showToast(t("settings.fontLoadError"), { variant: "error" });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [showToast, t]);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: MouseEvent) => {
      const target = event.target as Node;
      if (
        !rootRef.current?.contains(target) &&
        !menuRef.current?.contains(target)
      ) {
        closeMenu();
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeMenu();
    };
    window.addEventListener("mousedown", onPointer);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onPointer);
      window.removeEventListener("keydown", onKey);
    };
  }, [open, closeMenu]);

  useEffect(() => {
    if (!open) return;
    setQuery("");
  }, [open]);

  // Focus only once the portaled menu is measured and revealed; a hidden
  // (visibility: hidden) menu cannot receive focus.
  useEffect(() => {
    if (!open || !menuPosition) return;
    requestAnimationFrame(() => searchRef.current?.focus());
  }, [open, menuPosition]);

  const updateMenuPosition = useCallback(() => {
    const trigger = triggerRef.current;
    const menu = menuRef.current;
    if (!trigger || !menu) return;
    const triggerRect = trigger.getBoundingClientRect();
    const triggerVisible =
      triggerRect.bottom > 0 && triggerRect.top < window.innerHeight;
    if (!triggerVisible) {
      closeMenu();
      return;
    }
    const menuRect = menu.getBoundingClientRect();
    const margin = 8;
    const gap = 6;
    const maxLeft = Math.max(
      margin,
      window.innerWidth - menuRect.width - margin,
    );
    const left = Math.min(Math.max(margin, triggerRect.left), maxLeft);
    const below = triggerRect.bottom + gap;
    const above = triggerRect.top - menuRect.height - gap;
    const maxTop = Math.max(
      margin,
      window.innerHeight - menuRect.height - margin,
    );
    const top =
      below <= maxTop
        ? Math.max(margin, below)
        : above >= margin
          ? above
          : Math.min(below, maxTop);
    setMenuPosition((previous) =>
      previous && previous.top === top && previous.left === left
        ? previous
        : { top, left },
    );
  }, [closeMenu]);

  const selectedValue = settings[field] ?? "";
  const stackKind = FONT_FAMILY_KINDS[field];
  const options = useMemo(
    () => buildFontOptions(systemFonts ?? [], selectedValue, stackKind),
    [systemFonts, selectedValue, stackKind],
  );
  const selectedOption =
    options.find((option) => option.value === selectedValue) ?? null;
  const defaultLabel = t("settings.fontSystemDefault");
  const selectedLabel =
    selectedOption?.group === "default" || selectedValue === ""
      ? defaultLabel
      : selectedOption?.label ?? readableFontFamily(selectedValue);
  const selectedFamily = selectedOption?.family ?? readableFontFamily(selectedValue);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return options;
    return options.filter((option) => {
      const haystack =
        option.group === "default"
          ? `${defaultLabel} ${option.label}`.toLowerCase()
          : option.label.toLowerCase();
      return haystack.includes(needle);
    });
  }, [defaultLabel, options, query]);

  const groupLabel = useCallback((group: string) => {
    if (group === "system") return t("settings.fontSystem");
    if (group === "custom") return t("settings.fontCustom");
    return t("settings.fontSystemDefault");
  }, [t]);

  const layout = useMemo(
    () => buildFontListLayout(filtered, groupLabel),
    [filtered, groupLabel],
  );
  const { start, end } = useMemo(
    () => visibleRowRange(layout, scrollTop, viewportRef.current),
    [layout, scrollTop],
  );

  useLayoutEffect(() => {
    if (!open) return;
    const frame = window.requestAnimationFrame(updateMenuPosition);
    return () => window.cancelAnimationFrame(frame);
  }, [open, filtered, systemFonts, updateMenuPosition]);

  useEffect(() => {
    if (!open) return;
    const onViewportChange = (event: Event) => {
      // Scrolling inside the font list cannot move the fixed menu; skip it
      // so the handler does not force a layout read on every scroll tick.
      const target = event.target as Node | null;
      if (target && menuRef.current?.contains(target)) return;
      updateMenuPosition();
    };
    window.addEventListener("resize", onViewportChange);
    window.addEventListener("scroll", onViewportChange, true);
    return () => {
      window.removeEventListener("resize", onViewportChange);
      window.removeEventListener("scroll", onViewportChange, true);
    };
  }, [open, updateMenuPosition]);

  useEffect(() => {
    if (!open) return;
    const index = filtered.findIndex((option) => option.value === selectedValue);
    setHighlight(index >= 0 ? index : 0);
  }, [open, filtered, selectedValue]);

  useEffect(() => {
    if (!open) return;
    setScrollTop(0);
    if (listRef.current) listRef.current.scrollTop = 0;
  }, [open, filtered]);

  useEffect(() => {
    if (!open) return;
    const list = listRef.current;
    if (list) viewportRef.current = list.clientHeight || 320;
  }, [open]);

  // Scroll the highlighted option into the rendered window. The window only
  // holds visible rows, so the old querySelector + scrollIntoView approach
  // cannot reach off-window rows; offsets make the jump exact instead.
  useEffect(() => {
    if (!open || highlight < 0) return;
    const list = listRef.current;
    if (!list) return;
    const rowIndex = layout.optionRowIndex[highlight];
    if (rowIndex === undefined) return;
    const top = layout.offsets[rowIndex];
    const height = layout.heights[rowIndex];
    const viewport = viewportRef.current || list.clientHeight || 320;
    if (top < list.scrollTop) {
      list.scrollTop = top;
    } else if (top + height > list.scrollTop + viewport) {
      list.scrollTop = top + height - viewport;
    }
  }, [open, highlight, layout]);

  useEffect(
    () => () => {
      if (scrollFrameRef.current) cancelAnimationFrame(scrollFrameRef.current);
    },
    [],
  );

  const onListScroll = () => {
    const list = listRef.current;
    if (!list) return;
    viewportRef.current = list.clientHeight || 320;
    if (scrollFrameRef.current) return;
    scrollFrameRef.current = requestAnimationFrame(() => {
      scrollFrameRef.current = 0;
      setScrollTop(list.scrollTop);
    });
  };

  const selectOption = async (value: string) => {
    closeMenu();
    try {
      await saveSettings(fontFamilyPatch(field, value));
    } catch {
      // The generic settings row treats save failures as transient; the
      // store is only updated on success.
    }
  };

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (!open) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!filtered.length) return;
      const delta = event.key === "ArrowDown" ? 1 : -1;
      setHighlight((current) => {
        if (current < 0) return delta > 0 ? 0 : filtered.length - 1;
        return (current + delta + filtered.length) % filtered.length;
      });
    } else if (event.key === "Enter") {
      const target = event.target as HTMLElement;
      if (target.tagName === "BUTTON") return;
      const option = filtered[highlight];
      if (option) {
        event.preventDefault();
        void selectOption(option.value);
      }
    }
  };

  return (
    <div className="settings-row">
      <div className="settings-row-copy">
        <div className="settings-row-title">{t(labelKey)}</div>
      </div>
      <div className="settings-row-control">
        <div className="settings-font" ref={rootRef} onKeyDown={onKeyDown}>
          <button
            ref={triggerRef}
            type="button"
            className="settings-font-trigger"
            aria-haspopup="listbox"
            aria-expanded={open}
            onClick={() => setOpen((value) => !value)}
          >
            <span className="settings-font-trigger-label" style={{ fontFamily: selectedFamily || undefined }}>
              {selectedLabel}
            </span>
            <IconChevronDown size={14} />
          </button>
          {open &&
            portalToBody(
              <div
                ref={menuRef}
                className={`settings-font-menu${
                  menuPosition ? " is-open" : ""
                }`}
                role="listbox"
                aria-label={t(labelKey)}
                onKeyDown={onKeyDown}
                style={
                  menuPosition
                    ? {
                        top: `${menuPosition.top}px`,
                        left: `${menuPosition.left}px`,
                      }
                    : undefined
                }
              >
                <div className="settings-font-search">
                  <IconSearch size={13} />
                  <input
                    ref={searchRef}
                    type="text"
                    value={query}
                    placeholder={t("settings.fontSearchPlaceholder")}
                    spellCheck={false}
                    autoCorrect="off"
                    autoCapitalize="off"
                    onChange={(event) => setQuery(event.target.value)}
                  />
                </div>
                {filtered.length === 0 ? (
                  <div className="settings-font-empty">
                    {t("settings.noResults")}
                  </div>
                ) : (
                  <div
                    className="settings-font-list"
                    ref={listRef}
                    onScroll={onListScroll}
                  >
                    <div
                      className="settings-font-viewport"
                      style={{ height: layout.totalHeight, position: "relative" }}
                    >
                      {layout.rows.slice(start, end).map((row) =>
                        row.kind === "group" ? (
                          <div
                            key={row.id}
                            className="settings-font-group-label"
                            style={{
                              position: "absolute",
                              top: layout.offsets[row.index],
                              left: 6,
                              right: 6,
                              height: FONT_GROUP_ROW_HEIGHT,
                            }}
                          >
                            {row.label}
                          </div>
                        ) : (
                          <button
                            key={row.id}
                            type="button"
                            role="option"
                            aria-selected={row.option.value === selectedValue}
                            data-font-index={row.optionIndex}
                            className={[
                              "settings-font-item",
                              row.optionIndex === highlight && "kb-active",
                              row.option.value === selectedValue && "active",
                            ].join(" ")}
                            style={{
                              position: "absolute",
                              top: layout.offsets[row.index],
                              left: 6,
                              right: 6,
                              height: FONT_OPTION_ROW_HEIGHT,
                              fontFamily: row.option.family || undefined,
                            }}
                            onClick={() => void selectOption(row.option.value)}
                            onMouseEnter={() => setHighlight(row.optionIndex)}
                          >
                            <span className="settings-font-item-label">
                              {row.option.group === "default"
                                ? t("settings.fontSystemDefault")
                                : row.option.label}
                            </span>
                            {row.option.value === selectedValue ? (
                              <IconCheck
                                size={14}
                                className="settings-font-check"
                              />
                            ) : null}
                          </button>
                        ),
                      )}
                    </div>
                  </div>
                )}
              </div>,
            )}
        </div>
      </div>
    </div>
  );
}
