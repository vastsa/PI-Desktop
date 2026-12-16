import { memo, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import type { ThemedToken } from "shiki";
import { useHighlightedTokens } from "../../hooks/use-highlighted-tokens";
import { Textarea } from "../../components/ui";
import { modeYamlCompletions, type ModeYamlCompletions } from "./mode-yaml-completion";

type Suggestion = { source: string; caret: number; matches: ModeYamlCompletions; active: number };

// Only color: changing token font metrics would desynchronize the overlay and caret.
const YamlLine = memo(function YamlLine({ tokens }: { tokens: ThemedToken[] }) {
  return tokens.map((token, index) => <span key={index} style={{ color: token.color }}>{token.content}</span>);
});

export function ModeYamlEditor({ value, label, disabled, describedBy, invalid, complete, onChange, onBlur }: {
  value: string;
  label: string;
  disabled: boolean;
  describedBy: string | undefined;
  invalid: boolean;
  complete: boolean;
  onChange: (value: string) => void;
  onBlur: () => void;
}) {
  const { t } = useTranslation();
  const listId = useId();
  const container = useRef<HTMLDivElement>(null);
  const mirror = useRef<HTMLSpanElement>(null);
  const popup = useRef<HTMLUListElement>(null);
  const measure = useRef<HTMLSpanElement>(null);
  const restoreCaret = useRef<number | null>(null);
  const [suggestion, setSuggestion] = useState<Suggestion | null>(null);
  const current = !disabled && complete && suggestion?.source === value ? suggestion : null;
  const tokens = useHighlightedTokens(value.replace(/\r\n?/g, "\n"), "yaml");

  function align() {
    const editor = container.current?.querySelector("textarea");
    if (!editor) return;
    if (mirror.current) mirror.current.style.transform = `translate(${-editor.scrollLeft}px, ${-editor.scrollTop}px)`;
    if (!current || !popup.current || !measure.current) return;
    const before = current.source.slice(0, current.caret);
    const line = before.lastIndexOf("\n");
    const metrics = getComputedStyle(editor);
    const height = Number.parseFloat(metrics.lineHeight);
    const x = Number.parseFloat(metrics.paddingLeft) + measure.current.offsetWidth - editor.scrollLeft;
    const y = Number.parseFloat(metrics.paddingTop) + height * (before.slice(0, line + 1).match(/\n/g)?.length ?? 0) - editor.scrollTop;
    const list = popup.current;
    list.style.visibility = y + height <= 0 || y >= editor.clientHeight ? "hidden" : "visible";
    list.style.left = `${Math.max(0, Math.min(x, editor.clientWidth - list.offsetWidth))}px`;
    list.style.top = `${y + height + list.offsetHeight <= editor.clientHeight || y < list.offsetHeight ? y + height : y - list.offsetHeight}px`;
  }

  useLayoutEffect(() => {
    if (restoreCaret.current !== null) {
      container.current?.querySelector("textarea")?.setSelectionRange(restoreCaret.current, restoreCaret.current);
      restoreCaret.current = null;
    }
    align();
  });

  function accept(index: number) {
    if (!current) return;
    const option = current.matches.options[index];
    if (!option) return;
    const { from, to } = current.matches;
    const editor = container.current?.querySelector("textarea");
    if (editor && editor.ownerDocument.activeElement === editor) {
      // Keep the replacement in Chromium's native undo stack (as with Composer insertions).
      editor.setSelectionRange(from, to);
      if (editor.ownerDocument.execCommand("insertText", false, option.insert)) return;
    }
    setSuggestion(null);
    restoreCaret.current = from + option.insert.length;
    onChange(value.slice(0, from) + option.insert + value.slice(to));
  }

  function keyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (!current || event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key !== "Escape" && popup.current?.style.visibility === "hidden") return;
    switch (event.key) {
      case "ArrowDown": case "ArrowUp":
        event.preventDefault();
        setSuggestion({ ...current, active: (current.active + (event.key === "ArrowDown" ? 1 : -1) + current.matches.options.length) % current.matches.options.length });
        break;
      case "Enter":
        event.preventDefault();
        accept(current.active);
        break;
      case "Escape":
        event.preventDefault();
        setSuggestion(null);
        break;
    }
  }

  return (
    <div ref={container} className="mode-yaml-editor" data-highlighted={!!tokens}>
      {tokens && <pre aria-hidden="true" className="mode-yaml-mirror">
        <span ref={mirror}>
          {tokens.map((line, index) => <span key={index}>{index > 0 && "\n"}<YamlLine tokens={line} /></span>)}
        </span>
      </pre>}
      <Textarea
        className="mode-yaml-field modes-settings-source"
        value={value}
        dir="ltr"
        wrap="off"
        aria-label={label}
        aria-invalid={invalid || undefined}
        aria-describedby={describedBy}
        aria-autocomplete={complete ? "list" : undefined}
        aria-controls={current ? listId : undefined}
        aria-activedescendant={current ? `${listId}-${current.active}` : undefined}
        disabled={disabled}
        onCompositionStart={() => setSuggestion(null)}
        onScroll={align}
        onKeyDown={keyDown}
        onSelect={(event) => {
          const editor = event.currentTarget;
          if (current && (current.caret !== editor.selectionStart || editor.selectionStart !== editor.selectionEnd)) setSuggestion(null);
        }}
        onChange={(event) => {
          const editor = event.currentTarget;
          const source = editor.value;
          const caret = editor.selectionStart;
          const native = event.nativeEvent;
          const eligible = complete && editor.selectionEnd === caret && (!(native instanceof InputEvent) || (!native.isComposing && native.inputType !== "insertFromPaste" && !native.inputType.startsWith("history")));
          const matches = eligible ? modeYamlCompletions(source, caret) : null;
          setSuggestion(matches ? { source, caret, matches, active: 0 } : null);
          onChange(source);
        }}
        onBlur={() => { setSuggestion(null); onBlur(); }}
      />
      {current && <>
        <span ref={measure} aria-hidden="true" className="mode-yaml-measure">{value.slice(value.lastIndexOf("\n", current.caret - 1) + 1, current.caret)}</span>
        <ul ref={popup} id={listId} className="mode-yaml-completions" role="listbox" aria-label={t("modes.editor.completions")}>
          {current.matches.options.map(({ label: name }, index) => (
            <li key={name} id={`${listId}-${index}`} role="option" aria-selected={current.active === index}
              onPointerDown={(event) => { if (event.button === 0) event.preventDefault(); }}
              onClick={() => accept(index)}>
              {name}
            </li>
          ))}
        </ul>
      </>}
    </div>
  );
}
