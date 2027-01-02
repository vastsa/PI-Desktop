/**
 * The composer's completion list: the host's own `/` commands and `@` files
 * (`useComposerAutocomplete`) followed by the group of the plugin owning the
 * typed symbol (`composerTrigger`, `docs/plugin-plan/ui/composer/`), and
 * what accepting a row does to the draft.
 *
 * A plugin trigger only answers the user's typing: it is off while an IME
 * composes (the list freezes like the host's), while the input is blocked,
 * and whenever the draft is not the text the user last typed, so a program's
 * write never opens it. A provider that throws, rejects or takes too long
 * collapses only its own group.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";
import { useTranslation } from "react-i18next";
import { api } from "../../../../lib/api";
import {
  useComposerAutocomplete,
  type AutocompleteItem,
  type FileLoad,
} from "../../../../hooks/use-composer-autocomplete";
import { slotRegistry } from "../../../../plugins/renderer-slots/registry";
import { demandKey } from "../../../../plugins/renderer-slots/demand";
import { PLUGIN_COMPOSER_TRIGGERS } from "@pi-desktop/plugin-sdk";
import { useAppStore } from "../../../../stores/app-store";
import { createFileReference, isImageFilePath, nextChipToken } from "../editor";
import type { ComposerFileReference } from "../model";
import { placePluginMark } from "../plugins/plugin-marks";
import {
  askPluginTrigger,
  detectPluginTrigger,
  type PluginTriggerMatch,
  type PluginTriggerRow,
} from "../plugins/plugin-triggers";

export type PluginCompletionItem = {
  kind: "plugin";
  pluginId: string;
  /** The plugin's display name, the group's heading. */
  pluginName: string;
  row: PluginTriggerRow;
};

export type CompletionItem = AutocompleteItem | PluginCompletionItem;

export type CompletionController = {
  open: boolean;
  /** The host's mode, or `plugin` when only a plugin's group is listed. */
  mode: "slash" | "file" | "plugin" | null;
  items: CompletionItem[];
  hasItems: boolean;
  highlight: number;
  setHighlight: (index: number) => void;
  truncated: boolean;
  fileLoad?: Omit<FileLoad, "loadMore"> & { loadMore: (advance?: boolean) => void };
  noWorkspace: boolean;
  close: () => void;
};

type PluginAnswer = { key: string; rows: PluginTriggerRow[] | null };

const NO_ITEMS: AutocompleteItem[] = [];

export function useComposerCompletions({
  value,
  cursor,
  composing,
  enabled,
  agentsEnabled = false,
  agentMode,
  referenceSessionId,
  fileReferencesRef,
  applyEditorDraft,
  handleInput,
  invalidateComposerTransforms,
  onActivateTaskChip,
}: {
  value: string;
  cursor: number;
  composing: boolean;
  enabled: boolean;
  /** Whether the `@` menu offers subagents (Agent mode only, ADR 0346). */
  agentsEnabled?: boolean;
  agentMode?: string;
  referenceSessionId: string;
  fileReferencesRef: RefObject<ComposerFileReference[]>;
  applyEditorDraft: (text: string, references: ComposerFileReference[], caret: number) => void;
  handleInput: (source: string, caret: number, composing?: boolean) => string;
  invalidateComposerTransforms: () => void;
  onActivateTaskChip?: (taskKind: "plan" | "goal", override: { value: string; cursor: number }) => void;
}) {
  const host = useComposerAutocomplete({ value, cursor, composing, enabled, agentsEnabled, agentMode });
  const { t } = useTranslation();
  const pendingFolder = useRef<{ path: string } | null>(null);
  useLayoutEffect(() => () => {
    pendingFolder.current = null;
  }, [host.fileScope, host.open, referenceSessionId, value, cursor, composing, enabled]);
  const triggers = useSyncExternalStore(
    slotRegistry.subscribeTriggers,
    slotRegistry.getTriggers,
    slotRegistry.getTriggers,
  );
  const plugins = useAppStore((state) => state.plugins);
  const { demand } = slotRegistry;
  const waiting = useSyncExternalStore(demand.subscribe, demand.getSnapshot, demand.getSnapshot);
  const symbols = useMemo(() => {
    const owned = new Set(triggers.map((entry) => entry.trigger));
    for (const symbol of PLUGIN_COMPOSER_TRIGGERS) {
      if (waiting.has(demandKey("composerTrigger", symbol))) owned.add(symbol);
    }
    return owned;
  }, [triggers, waiting]);
  const [typedValue, setTypedValue] = useState<string | null>(null);
  const [answer, setAnswer] = useState<PluginAnswer | null>(null);
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const [highlight, setHighlight] = useState(0);
  const frozenRef = useRef<PluginTriggerMatch | null>(null);

  const liveMatch = useMemo(
    () =>
      enabled && value === typedValue
        ? detectPluginTrigger(value, cursor, symbols)
        : null,
    [enabled, value, typedValue, cursor, symbols],
  );
  const match = composing ? frozenRef.current : liveMatch;
  useEffect(() => {
    if (!composing) frozenRef.current = liveMatch;
  }, [composing, liveMatch]);

  const entry = match ? triggers.find((candidate) => candidate.trigger === match.trigger) : undefined;
  const activate = enabled && !composing && !entry && match ? waiting.get(demandKey("composerTrigger", match.trigger)) : undefined;
  useEffect(() => { activate?.(); }, [activate]);
  const tokenKey = entry && match ? `${entry.sequence}:${referenceSessionId}:${match.tokenStart}` : null;
  const requestKey = tokenKey && match ? `${tokenKey}:${match.query}` : null;
  const dismissed = tokenKey !== null && tokenKey === dismissedKey;

  useEffect(() => {
    if (dismissedKey && tokenKey !== dismissedKey) setDismissedKey(null);
  }, [tokenKey, dismissedKey]);

  useEffect(() => {
    if (!entry || !match || !requestKey || dismissed) return;
    const request = new AbortController();
    void askPluginTrigger(
      (input, signal) => entry.items({ ...input, sessionId: referenceSessionId || undefined }, signal),
      match, entry.pluginId, undefined, request.signal,
    ).then((rows) => {
      if (!request.signal.aborted) setAnswer({ key: requestKey, rows });
    });
    return () => request.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- requestKey names entry and match
  }, [requestKey, dismissed]);

  const pluginItems = useMemo<PluginCompletionItem[]>(() => {
    if (!entry || dismissed || !answer || answer.key !== requestKey) return [];
    const pluginName =
      plugins.find((plugin) => plugin.id === entry.pluginId)?.name ?? entry.pluginId;
    return (answer.rows ?? []).map((row) => ({
      kind: "plugin",
      pluginId: entry.pluginId,
      pluginName,
      row,
    }));
  }, [entry, dismissed, answer, requestKey, plugins]);

  const hostItems = host.open ? host.items : NO_ITEMS;
  const items = useMemo<CompletionItem[]>(
    () => [...hostItems, ...pluginItems],
    [hostItems, pluginItems],
  );

  // A new query restarts keyboard navigation at the top hit.
  const itemsKey = `${host.mode}:${host.query}|${requestKey}`;
  useLayoutEffect(() => {
    setHighlight(0);
  }, [itemsKey, host.fileLoad?.revision]);

  const hostClose = host.close;
  const close = useCallback(() => {
    pendingFolder.current = null;
    hostClose();
    if (tokenKey) setDismissedKey(tokenKey);
  }, [hostClose, tokenKey]);

  const open = host.open || pluginItems.length > 0;
  const ac: CompletionController = {
    open,
    mode: host.mode ?? (open ? "plugin" : null),
    items,
    hasItems: items.length > 0,
    highlight: Math.min(highlight, Math.max(0, items.length - 1)),
    setHighlight,
    truncated: host.truncated,
    fileLoad: host.fileLoad && {
      ...host.fileLoad,
      loadMore: (advance = false) => {
        const count = host.fileLoad?.loadMore() ?? 0;
        if (!count || !host.fileLoad) return;
        const { insertAt } = host.fileLoad;
        // Keep an already-highlighted directory or plugin row selected when
        // new file matches are inserted immediately before it.
        if (advance) setHighlight(insertAt);
        else if (highlight >= insertAt) setHighlight(highlight + count);
      },
    },
    noWorkspace: host.noWorkspace,
    close,
  };

  const acceptCompletion = (index: number, browse = false) => {
    if (index >= hostItems.length) {
      pendingFolder.current = null;
      const item = pluginItems[index - hostItems.length];
      if (!item || !match) return;
      invalidateComposerTransforms();
      const text = value.slice(0, match.tokenStart) + value.slice(match.tokenEnd);
      const placed = placePluginMark(
        fileReferencesRef.current,
        text,
        { pluginId: item.pluginId, label: item.row.label, send: item.row.send },
        referenceSessionId,
      );
      const token = placed.token ?? "";
      applyEditorDraft(
        text.slice(0, match.tokenStart) + token + text.slice(match.tokenStart),
        placed.references,
        match.tokenStart + token.length,
      );
      return;
    }
    const result = host.accept(index, browse);
    if (!result) return;
    const path = result.directoryPath;
    if (path && pendingFolder.current?.path === path) return;
    pendingFolder.current = null;
    invalidateComposerTransforms();
    if (result.taskChip && onActivateTaskChip) {
      onActivateTaskChip(result.taskChip, { value: result.value, cursor: result.cursor });
      return;
    }
    if (path) {
      const references = fileReferencesRef.current;
      const request = { path };
      pendingFolder.current = request;
      void api.fsResolveRef(path, referenceSessionId || undefined, { allowDirectory: true })
        .catch(() => ({ match: null }))
        .then(({ match }) => {
          if (pendingFolder.current !== request) return;
          pendingFolder.current = null;
          if (references !== fileReferencesRef.current) return;
          const validDirectory = match && (result.directoryAbsolute
            ? match.root === "workspace" && match.target === "directory" && match.matchedBy === "exact-absolute"
            : match.root === "workspace" && match.target === "directory" && match.projectRoot?.primary !== false &&
              match.matchedBy === "exact-relative" && match.relativePath === path);
          if (!match || !validDirectory) {
            useAppStore.getState().showToast(t("chat.directoryUnavailable", { name: path }), { variant: "error" });
            return;
          }
          const exists = references.some(reference => reference.kind === "directory" && reference.path === match.absolutePath);
          const next = exists ? references : [...references,
            createFileReference(match.absolutePath, undefined, referenceSessionId, { kind: "directory" })];
          applyEditorDraft(result.value, next, result.cursor);
        });
      return;
    }
    const mention = result.mention;
    if (mention) {
      const token = nextChipToken();
      // Slash completion leaves the caret after an editable argument separator.
      const insert = mention.kind === "skill" ? `${token} ` : token;
      applyEditorDraft(
        result.value.slice(0, result.cursor) + insert + result.value.slice(result.cursor),
        [
          ...fileReferencesRef.current,
          createFileReference(mention.id, mention.label, referenceSessionId, { kind: mention.kind, token }),
        ],
        result.cursor + insert.length,
      );
      return;
    }
    // File accept strips the @ token (empty insert) and used to store a
    // token-less chip above the textarea. Inline chips only paint when a
    // sentinel is in the draft, so Enter looked like the reference vanished.
    const acceptedFileReference = result.fileReference;
    if (!acceptedFileReference) {
      applyEditorDraft(result.value, fileReferencesRef.current, result.cursor);
      return;
    }
    const token = nextChipToken();
    const nextText =
      result.value.slice(0, result.cursor) + token + result.value.slice(result.cursor);
    applyEditorDraft(
      nextText,
      [
        ...fileReferencesRef.current,
        createFileReference(
          acceptedFileReference.path,
          acceptedFileReference.name,
          referenceSessionId,
          {
            kind: isImageFilePath(acceptedFileReference.path) ? "image" : "file",
            token,
          },
        ),
      ],
      result.cursor + token.length,
    );
  };

  /** The draft's input handler, noting what the user typed. */
  const handleTypedInput = (source: string, caret: number, composing = false) => {
    setTypedValue(handleInput(source, caret, composing));
  };

  return { ac, acceptCompletion, handleInput: handleTypedInput };
}
