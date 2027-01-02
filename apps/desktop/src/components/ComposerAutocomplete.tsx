import { useEffect, useLayoutEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import type { ComposerCommand } from "@pi-desktop/shared";
import type {
  CompletionController,
  CompletionItem,
} from "../features/chat/composer/hooks/useComposerCompletions";
import {
  IconBookOpen,
  IconBot,
  IconChevronRight,
  IconFileText,
  IconFolder,
  IconListChecks,
  IconNewSession,
  IconPanelRestore,
  IconPlug,
  IconSlash,
  IconSparkles,
  IconTarget,
  IconUltrafast,
  IconZap,
} from "./icons";
import { AnchoredMenu } from "./settings/AnchoredMenu";
import { Button } from "./ui";

/**
 * Composer autocomplete panel (D123–D125, spec 08 §11.8): full composer
 * width above the input, focus stays in the textarea — rows accept on
 * mousedown so the caret never leaves the draft.
 */

function Highlighted({
  text,
  ranges,
}: {
  text: string;
  ranges: Array<[number, number]>;
}) {
  if (ranges.length === 0) return <>{text}</>;
  const parts: React.ReactNode[] = [];
  let at = 0;
  for (const [start, end] of ranges) {
    if (start > at) parts.push(<span key={`t${at}`}>{text.slice(at, start)}</span>);
    parts.push(
      <span key={`h${start}`} className="composer-ac-hl">
        {text.slice(start, end)}
      </span>,
    );
    at = end;
  }
  if (at < text.length) parts.push(<span key={`t${at}`}>{text.slice(at)}</span>);
  return <>{parts}</>;
}

type SlashVisualGroup = "task" | ComposerCommand["kind"];

const GROUP_KEYS: Record<SlashVisualGroup, string> = {
  task: "chat.slashGroupTasks",
  template: "chat.slashGroupTemplates",
  builtin: "chat.slashGroupApp",
  plugin: "chat.slashGroupPlugins",
  extension: "chat.slashGroupExtensions",
  skill: "chat.slashGroupSkills",
  mcp: "chat.slashGroupMcp",
};

const BUILTIN_I18N: Record<string, { titleKey: string; descKey: string; tone?: string }> = {
  "builtin.task.plan": {
    titleKey: "chat.slashCmdPlanTitle",
    descKey: "chat.slashCmdPlanDesc",
    tone: "is-plan",
  },
  "builtin.task.goal": {
    titleKey: "chat.slashCmdGoalTitle",
    descKey: "chat.slashCmdGoalDesc",
    tone: "is-goal",
  },
  "builtin.session.new": {
    titleKey: "chat.slashCmdNewTitle",
    descKey: "chat.slashCmdNewDesc",
  },
  "builtin.agent.compact": {
    titleKey: "chat.slashCmdCompactTitle",
    descKey: "chat.slashCmdCompactDesc",
  },
  "builtin.session.fast": {
    titleKey: "chat.slashCmdFastTitle",
    descKey: "chat.slashCmdFastDesc",
    tone: "is-fast",
  },
  "builtin.session.ultrafast": {
    titleKey: "chat.slashCmdUltrafastTitle",
    descKey: "chat.slashCmdUltrafastDesc",
    tone: "is-fast",
  },
};

function commandVisualGroup(command: ComposerCommand): SlashVisualGroup {
  if (command.id === "builtin.task.plan" || command.id === "builtin.task.goal") {
    return "task";
  }
  return command.kind;
}

function CommandIcon({ command }: { command: ComposerCommand }) {
  if (command.id === "builtin.task.plan") return <IconListChecks size={14} />;
  if (command.id === "builtin.task.goal") return <IconTarget size={14} />;
  if (command.id === "builtin.session.new") return <IconNewSession size={14} />;
  if (command.id === "builtin.agent.compact") return <IconPanelRestore size={14} />;
  if (command.id === "builtin.session.fast") return <IconZap size={14} />;
  if (command.id === "builtin.session.ultrafast") return <IconUltrafast size={14} />;
  if (command.kind === "template") return <IconSlash size={14} />;
  if (command.kind === "skill") return <IconBookOpen size={14} />;
  if (command.kind === "plugin" || command.kind === "extension" || command.kind === "mcp") {
    return <IconPlug size={14} />;
  }
  return <IconSparkles size={14} />;
}

export function ComposerAutocomplete({
  anchorRef,
  ac,
  onAccept,
}: {
  anchorRef: React.RefObject<HTMLElement | null>;
  ac: CompletionController;
  onAccept: (index: number, browse?: boolean) => void;
}) {
  const { t } = useTranslation();
  const listRef = useRef<HTMLDivElement>(null);
  const tailRef = useRef<HTMLDivElement>(null);
  const tailStart = ac.fileLoad?.batched ? ac.fileLoad.insertAt : ac.items.length;
  const splitTail = tailStart < ac.items.length;
  const highlightInTail = splitTail && ac.highlight >= tailStart;

  const highlighted = ac.items[ac.highlight];
  // Both identity and index matter: another batch can move a selected
  // trailing action without changing which action is selected.
  const highlightKey = highlighted?.kind === "path" ? `p:${highlighted.entry.absolutePath ?? highlighted.entry.path}`
    : highlighted?.kind === "plugin" ? highlighted.row
    : ac.highlight;
  useLayoutEffect(() => {
    if (listRef.current) listRef.current.scrollTop = 0;
    if (tailRef.current) tailRef.current.scrollTop = 0;
  }, [ac.fileLoad?.revision]);
  useEffect(() => {
    if (!ac.open) return;
    const region = highlightInTail ? tailRef.current : listRef.current;
    region
      ?.querySelector(`[data-ac-index="${ac.highlight}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [ac.open, highlightKey, ac.highlight, highlightInTail, ac.fileLoad?.revision]);

  if (!ac.open) return null;

  const renderRow = (item: CompletionItem, index: number) => {
    const active = index === ac.highlight;
    const rowClass = `composer-plus-item composer-ac-item ${active ? "kb-active" : ""}`;
    const commonProps = {
      key:
        item.kind === "command"
          ? `c:${item.command.kind}:${item.command.name}`
          : item.kind === "agent"
            ? `a:${item.agent.name}`
            : item.kind === "plugin"
              ? `pl:${item.pluginId}:${splitTail ? index - tailStart : index}`
              : `p:${item.entry.absolutePath ?? item.entry.path}`,
      type: "button" as const,
      role: "option" as const,
      "aria-selected": active,
      "data-ac-index": index,
      className: rowClass,
      // Mousedown keeps focus in the textarea (input-retained overlay).
      onMouseDown: (e: React.MouseEvent) => {
        e.preventDefault();
        onAccept(index);
      },
      onMouseMove: () => ac.setHighlight(index),
    };
    if (item.kind === "command") {
      const builtinCopy = item.command.id ? BUILTIN_I18N[item.command.id] : undefined;
      const localizedTitle = builtinCopy ? t(builtinCopy.titleKey) : null;
      const description = builtinCopy ? t(builtinCopy.descKey) : item.command.description;
      return (
        <button
          {...commonProps}
          data-command-id={item.command.id ?? undefined}
          data-command-name={item.command.name}
        >
          <span className={`composer-ac-icon${builtinCopy?.tone ? ` ${builtinCopy.tone}` : ""}`}>
            <CommandIcon command={item.command} />
          </span>
          <span className="composer-ac-name">
            /<Highlighted text={item.command.name} ranges={item.match.ranges} />
          </span>
          {localizedTitle ? (
            <span className="composer-ac-label">{localizedTitle}</span>
          ) : (item.command.kind === "skill" || item.command.kind === "mcp") &&
            item.command.title !== item.command.name ? (
            <span className="composer-ac-hint">{item.command.title}</span>
          ) : null}
          {item.command.argumentHint ? (
            <span className="composer-ac-hint">{item.command.argumentHint}</span>
          ) : null}
          {description ? (
            <span className="composer-ac-desc">{description}</span>
          ) : null}
        </button>
      );
    }
    if (item.kind === "agent") {
      return (
        <button {...commonProps} aria-label={`@${item.agent.name}`} title={item.agent.description}>
          <span className="composer-ac-icon">
            <IconBot size={14} />
          </span>
          <span className="composer-ac-name">
            @<Highlighted text={item.agent.name} ranges={item.match.ranges} />
          </span>
          {item.agent.description ? (
            <span className="composer-ac-desc">{item.agent.description}</span>
          ) : null}
        </button>
      );
    }
    if (item.kind === "plugin") {
      return (
        <button {...commonProps} title={item.row.detail}>
          <span className="composer-ac-icon">
            <IconPlug size={14} />
          </span>
          <span className="composer-ac-name">{item.row.label}</span>
          {item.row.detail ? <span className="composer-ac-desc">{item.row.detail}</span> : null}
        </button>
      );
    }
    const isDir = item.entry.kind === "dir";
    const name = item.entry.path.split("/").pop() ?? item.entry.path;
    const displayName = `${name}${isDir ? "/" : ""}`;
    const option = (
      <button
        {...commonProps}
        aria-label={item.entry.path}
        title={item.entry.absolutePath ?? item.entry.path}
      >
        <span className="composer-ac-icon">
          {isDir ? <IconFolder size={14} /> : <IconFileText size={14} />}
        </span>
        <span className="composer-ac-name">{displayName}</span>
        <span className="composer-ac-path">{item.entry.path}</span>
      </button>
    );
    if (item.directoryAction !== "select-or-browse") return option;
    const browseLabel = t("chat.browseDirectory", { name: item.entry.path });
    return (
      <div key={commonProps.key} className="composer-ac-directory">
        {option}
        <Button type="button" variant="ghost" className="composer-ac-browse" tabIndex={-1}
          title={browseLabel} aria-label={browseLabel}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => onAccept(index, true)}>
          {t("chat.browseDirectoryKey")} <IconChevronRight size={14} />
        </Button>
      </div>
    );
  };

  const rows: React.ReactNode[] = [];
  const tailRows: React.ReactNode[] = [];
  let lastGroup: string | null = null;
  // Files carry a heading only beside an Agents group (ADR 0346); a plain
  // `@` file list stays as it was.
  const hasAgents = ac.items.some((item) => item.kind === "agent");
  ac.items.forEach((item, index) => {
    const regionRows = splitTail && index >= tailStart ? tailRows : rows;
    if ((item.kind === "agent" || (item.kind === "path" && hasAgents)) && lastGroup !== item.kind) {
      lastGroup = item.kind;
      regionRows.push(
        <div key={`g:${item.kind}`} className="composer-model-group-label">
          {t(item.kind === "agent" ? "chat.mentionGroupAgents" : "chat.mentionGroupFiles")}
        </div>,
      );
    } else if (item.kind === "command") {
      const group = commandVisualGroup(item.command);
      if (group !== lastGroup) {
        lastGroup = group;
        regionRows.push(
          <div
            key={`g:${group}`}
            className="composer-model-group-label"
            data-ac-group={group}
          >
            {t(GROUP_KEYS[group])}
          </div>,
        );
      }
    } else if (item.kind === "plugin" && lastGroup !== `plugin:${item.pluginId}`) {
      // A plugin's rows sit under its own name, after the host's.
      lastGroup = `plugin:${item.pluginId}`;
      regionRows.push(
        <div key={`g:${lastGroup}`} className="composer-model-group-label">
          {item.pluginName}
        </div>,
      );
    }
    regionRows.push(renderRow(item, index));
  });

  const emptyKey =
    ac.mode === "file"
      ? ac.noWorkspace
        ? "chat.fileNoWorkspace"
        : "chat.fileEmpty"
      : "chat.slashEmpty";

  return (
    <AnchoredMenu
      className="composer-autocomplete-anchor"
      open={ac.open}
      onClose={ac.close}
      anchorRef={anchorRef}
      menuClassName="composer-autocomplete"
      label={t(
        ac.mode === "file"
          ? "chat.fileMenu"
          : ac.mode === "plugin"
            ? "chat.pluginTriggerMenu"
            : "chat.slashMenu",
      )}
      role="listbox"
      side="top"
      matchAnchorWidth
      initialFocus="none"
      trigger={() => null}
    >
      <div className="composer-ac-list" ref={listRef} onScroll={(event) => {
        const list = event.currentTarget;
        if (ac.fileLoad?.hasMore && list.scrollHeight - list.scrollTop - list.clientHeight <= 64) {
          ac.fileLoad.loadMore();
        }
      }}>
        {rows.length > 0 ? (
          rows
        ) : (
          <div className="composer-model-empty">{t(emptyKey)}</div>
        )}
      </div>
      {splitTail ? (
        <div className="composer-ac-tail" ref={tailRef}>
          {tailRows}
        </div>
      ) : null}
      <div className="composer-ac-footer">
        <span>{t("chat.acHint")}</span>
        {ac.truncated ? (
          <span className="composer-ac-truncated">{t("chat.fileTruncated")}</span>
        ) : null}
      </div>
    </AnchoredMenu>
  );
}
