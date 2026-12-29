import { useEffect, useRef } from "react";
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

  useEffect(() => {
    if (!ac.open) return;
    listRef.current
      ?.querySelector(`[data-ac-index="${ac.highlight}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [ac.open, ac.highlight, ac.filePage?.page]);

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
              ? `pl:${item.pluginId}:${index}`
              : `p:${item.entry.path}`,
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
        title={item.entry.path}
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
  let lastGroup: string | null = null;
  // Files carry a heading only beside an Agents group (ADR 0346); a plain
  // `@` file list stays as it was.
  const hasAgents = ac.items.some((item) => item.kind === "agent");
  ac.items.forEach((item, index) => {
    if ((item.kind === "agent" || (item.kind === "path" && hasAgents)) && lastGroup !== item.kind) {
      lastGroup = item.kind;
      rows.push(
        <div key={`g:${item.kind}`} className="composer-model-group-label">
          {t(item.kind === "agent" ? "chat.mentionGroupAgents" : "chat.mentionGroupFiles")}
        </div>,
      );
    } else if (item.kind === "command") {
      const group = commandVisualGroup(item.command);
      if (group !== lastGroup) {
        lastGroup = group;
        rows.push(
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
      rows.push(
        <div key={`g:${lastGroup}`} className="composer-model-group-label">
          {item.pluginName}
        </div>,
      );
    }
    rows.push(renderRow(item, index));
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
      <div className="composer-ac-list" ref={listRef}>
        {rows.length > 0 ? (
          rows
        ) : (
          <div className="composer-model-empty">{t(emptyKey)}</div>
        )}
      </div>
      {ac.filePage ? (
        <div className="composer-ac-footer">
          <Button type="button" variant="ghost" size="sm" tabIndex={-1}
            data-file-page="previous" aria-keyshortcuts="PageUp" disabled={!ac.filePage.hasPrevious}
            title={`${t("chat.filePagePrevious")} (PageUp)`}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => ac.filePage?.move("previous")}>
            {t("chat.filePagePrevious")}
          </Button>
          <span aria-live="polite">{t("chat.filePagePosition", { page: ac.filePage.page, total: ac.filePage.totalPages })}</span>
          <Button type="button" variant="ghost" size="sm" tabIndex={-1}
            data-file-page="next" aria-keyshortcuts="PageDown" disabled={!ac.filePage.hasNext}
            title={`${t("chat.filePageNext")} (PageDown)`}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => ac.filePage?.move("next")}>
            {t("chat.filePageNext")}
          </Button>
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
