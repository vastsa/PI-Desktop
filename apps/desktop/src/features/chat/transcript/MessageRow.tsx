import {
  memo,
  useMemo,
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import type { UiMessage } from "@pi-desktop/shared";
import { splitComposerDirectoryPrompt, splitInlineContent } from "@pi-desktop/shared";
import { DirectoryReferenceCard } from "../DirectoryReferenceCard";
import { useOpenChatFileRef } from "../../../hooks/use-preview-target";
import { sessionAllows } from "../../../lib/remote-session-safety";
import { useHasMessageEntries, useSlotSessionId } from "../../../plugins/renderer-slots/use-slots";
import { useAppStore } from "../../../stores/app-store";
import { useExpertsStore } from "../../experts/experts-store";
import { Markdown } from "../../../components/Markdown";
import {
  IconBookOpen,
  IconBot,
  IconPencil,
  IconTrash,
} from "../../../components/icons";
import { TooltipButton } from "../../../components/ui";
import { userMessageMenuItems } from "./menu-items";
import { ActionSlotSide } from "./ActionBarSlots";
import { slotMessage } from "../../../plugins/renderer-slots/slot-message";
import { SessionMessageOrigin } from "./SessionMessageOrigin";
import {
  CopyButton,
  FileRefChip,
  LinkifiedText,
  MessageAttachmentImage,
  MessageTimestamp,
} from "./shared";
import {
  useChatTextActions,
  useTranscriptMenu,
} from "./TranscriptMenu";
import { getExtraMessageAttachments } from "./extra-attachments";
import { splitChatText } from "../../../lib/chat-links";
import { directionAttr } from "../../../lib/text-direction";
import { cachedSkillTitle } from "../../../lib/composer-command-source";
import { CollapsibleUserText } from "./CollapsibleUserText";
import { TranscriptImageGallery } from "./transcript-image-gallery";
import { ResendConfirmDialog } from "./ResendConfirmDialog";

const USER_PREVIEW_LIMIT = 1024;

function prefixEnd(text: string, limit: number) {
  return limit > 0 && /[\uD800-\uDBFF]/.test(text[limit - 1]) &&
    /[\uDC00-\uDFFF]/.test(text[limit]) ? limit - 1 : limit;
}

type RenderRange = (start: number, end: number, cutoff?: number) => ReactNode;

// Keep paragraph direction and absolute offsets from the original. The
// disclosure mounts only one branch, so a folded row skips later paragraphs.
function UserParagraphs({ text, limit, renderRange }: {
  text: string;
  limit: number;
  renderRange: RenderRange;
}) {
  const parts = [];
  const paragraphs = /[^\n]*(?:\n+|$)/g;
  while (paragraphs.lastIndex < limit) {
    const start = paragraphs.lastIndex;
    const paragraph = paragraphs.exec(text)?.[0];
    if (!paragraph) break;
    parts.push(
      <span key={start} dir={directionAttr(paragraph)} style={{ display: "block", textAlign: "start" }}>
        {renderRange(start, paragraphs.lastIndex)}
      </span>,
    );
  }
  return <>{parts}</>;
}

/**
 * The typed form of a Skill or `@agent` invocation (ADR 0346): each validated
 * mention is a chip, and the text around it stays text.
 */
function invocationChips(message: UiMessage, skillTitle: (id: string) => string) {
  const command = message.command ?? "";
  const mentions = [
    ...(message.skillMentions ?? []).map((mention) => ({ ...mention, sigil: "/", title: mention.id, agent: false })),
    ...(message.agentMentions ?? []).map((mention) => ({ ...mention, sigil: "@", title: `@${mention.name}`, agent: true })),
  ].sort((a, b) => a.start - b.start);
  let cursor = 0;
  for (const mention of mentions) {
    if (
      !Number.isInteger(mention.start) ||
      !Number.isInteger(mention.end) ||
      mention.start < cursor ||
      mention.end > command.length ||
      !command.slice(mention.start, mention.end).startsWith(mention.sigil)
    ) {
      // Invalid offsets fall back to the same bounded plain text path.
      return [];
    }
    cursor = mention.end;
  }
  return mentions.map(mention => {
    const label = mention.agent ? mention.title.slice(1) : skillTitle(mention.title);
    // A resolved label can be longer than its source. A shorter label
    // must still respect the original source limit.
    const extra = Math.max(0, label.length - (mention.end - mention.start));
    return { ...mention, label, extra };
  });
}

function MentionInvocationText({ command, chips, renderRange, limit }: {
  command: string;
  chips: ReturnType<typeof invocationChips>;
  renderRange: RenderRange;
  limit?: number;
}) {
  const parts: ReactNode[] = [];
  let cursor = 0;
  let cutoff = limit ?? command.length;
  for (const mention of chips) {
    if (mention.start >= cutoff) break;
    if (mention.start > cursor) parts.push(renderRange(cursor, mention.start, cutoff));
    const visible = limit === undefined ? mention.label
      : mention.label.slice(0, prefixEnd(mention.label, cutoff - mention.start));
    parts.push(
      <span
        key={`mention-${mention.start}`}
        className="composer-chip"
        data-kind={mention.agent ? "agent" : "skill"}
        title={mention.title}
      >
        <span className="composer-chip-icon" aria-hidden>
          {mention.agent ? <IconBot size={13} /> : <IconBookOpen size={13} />}
        </span>
        <span className="composer-chip-name">{visible}</span>
      </span>,
    );
    cursor = mention.end;
    if (limit !== undefined) cutoff = prefixEnd(command, Math.max(0, cutoff - mention.extra));
  }
  if (cursor < command.length) {
    parts.push(renderRange(cursor, command.length, cutoff));
  }
  return <>{parts}</>;
}

export const MessageRow = memo(function MessageRow({
  message,
  isRunning,
}: {
  message: UiMessage;
  isRunning: boolean;
}) {
  const { t } = useTranslation();
  const openTranscriptMenu = useTranscriptMenu();
  const { copyText, selectText } = useChatTextActions();
  const prepareUserMessageEdit = useAppStore((s) => s.prepareUserMessageEdit);
  const editUserMessage = useAppStore((s) => s.editUserMessage);
  const deleteMessage = useAppStore((s) => s.deleteMessage);
  const paneSessionId = useSlotSessionId();
  const unavailable = useExpertsStore((state) => state.resolutions[paneSessionId]?.status === "unavailable");
  const session = useAppStore((s) => s.sessions.find((item) => item.id === paneSessionId));
  const canEditMessages = sessionAllows(session ?? (paneSessionId.startsWith("remote:") ? { id: paneSessionId } : undefined), "canEditMessages");
  const isUser = message.role === "user";
  const isSessionMessage = Boolean(message.sessionMessage);
  const editableUserMessage = isUser && !isSessionMessage && canEditMessages;
  const localWorkspaceRoot = useAppStore((s) => s.workspace?.path);
  const workspaceRoot = sessionAllows(session, "canUseLocalTools") ? localWorkspaceRoot : undefined;
  const openFileRef = useOpenChatFileRef();
  // userAction belongs to user cards; other rows keep a plugin-free bar.
  const hasUserActions = useHasMessageEntries("userAction");
  const slotUser = isUser && hasUserActions ? slotMessage("user", message) : undefined;
  // Slash prompts are stored expanded; editing works on the typed form so the
  // resent turn re-expands the template (D123).
  const editSeed =
    (editableUserMessage && message.command) || (message.content || "");
  const [editing, setEditing] = useState(false);
  const [loadingEdit, setLoadingEdit] = useState(false);
  const editRequest = useRef<AbortController | null>(null);
  useEffect(() => () => editRequest.current?.abort(), []);
  const [editValue, setEditValue] = useState(editSeed);
  const [retryingEdit, setRetryingEdit] = useState(false);
  const [confirmingEdit, setConfirmingEdit] = useState(false);
  const copyLabel = t("chat.copy");
  const editLabel = t("chat.editMessage");
  const deleteLabel = t("chat.deleteMessage");
  // Runtime chunks are already progressive. Rendering that source directly
  // avoids a second per-frame state loop while Markdown memoizes stable blocks.
  const displayed = message.content || "";
  const directories = useMemo(
    () => isUser ? splitComposerDirectoryPrompt(displayed) : { text: displayed, paths: [] },
    [isUser, displayed],
  );
  const folderSessionId = sessionAllows(session ?? { id: paneSessionId }, "canUseLocalTools")
    ? paneSessionId : undefined;
  const hasAnswer = Boolean((message.content || "").trim());
  const invocation = editableUserMessage && (message.skillMentions?.length || message.agentMentions?.length)
    ? message.command : undefined;
  const body = invocation || directories.text;
  const extraAttachments = useMemo(() => {
    return getExtraMessageAttachments(
      invocation || displayed,
      message.attachments,
      workspaceRoot,
    );
  }, [message.attachments, invocation, displayed, workspaceRoot]);
  // The user's own order: an image chip the draft named inline renders between
  // the text runs it sat between, exactly where the Composer showed it.
  const userContentParts = useMemo(
    () => splitInlineContent(body, message.attachments ?? []).parts,
    [message.attachments, body],
  );
  // #2388: a Persian/Arabic paragraph opening with an English word must keep
  // its RTL base direction; direction follows the majority strong script, not
  // the first strong character.
  const userTextDirection = useMemo(
    () => directionAttr(body),
    [body],
  );
  const renderContentPart = (
    part: (typeof userContentParts)[number],
    index: number,
    keyPrefix: string,
  ) => part.kind === "text" ? (
    <LinkifiedText
      key={`${keyPrefix}-${index}`}
      text={part.text}
      attachments={message.attachments}
      sourceOffset={part.start}
    />
  ) : part.attachment.kind === "file" ? (
    <FileRefChip
      key={`${keyPrefix}-${index}`}
      attachment={part.attachment}
      name={part.attachment.name}
      path={part.attachment.ref}
      kind="file"
      mimeType={part.attachment.mimeType}
      line={part.attachment.lineRange?.start}
      onOpen={openFileRef}
    />
  ) : (
    <MessageAttachmentImage
      key={`${keyPrefix}-${index}`}
      attachment={part.attachment}
      onOpenFile={openFileRef}
      inline
    />
  );
  const displayText = editableUserMessage && message.command ? message.command : directories.text;
  const chips = invocation ? invocationChips(message, id =>
    cachedSkillTitle(localWorkspaceRoot ?? "", session?.mode ?? "agent", id, session?.id) || id,
  ) : [];
  const needsPreview = displayText.length + chips.reduce((sum, chip) => sum + chip.extra, 0) > USER_PREVIEW_LIMIT;
  const renderBody = (limit?: number) => {
    const renderRange: RenderRange = (start, end, cutoff = limit ?? body.length) => userContentParts.map((part, index) => {
      const from = Math.max(start, part.start);
      const to = Math.min(end, part.end);
      if (from >= to || from >= cutoff) return null;
      if (part.kind === "attachment") {
        return part.end <= cutoff ? renderContentPart(part, index, `inline-${start}`) : null;
      }
      const text = part.text.slice(from - part.start, to - part.start);
      if (to <= cutoff) {
        return renderContentPart({ ...part, start: from, end: to, text }, index, `inline-${start}`);
      }
      // Scan the intact run. Re-parsing a clipped URL or quoted file path
      // could silently turn it into a different, clickable destination.
      let offset = from;
      let safeEnd = from;
      for (const segment of splitChatText(text, workspaceRoot)) {
        offset += segment.text.length;
        if (offset > cutoff) break;
        if (segment.kind === "target") safeEnd = offset;
      }
      return (
        <span key={`inline-${start}-${index}`}>
          {safeEnd > from ? (
            <LinkifiedText text={body.slice(from, safeEnd)} attachments={message.attachments} sourceOffset={from} />
          ) : null}
          <span data-source-start={safeEnd} data-source-end={cutoff}>{body.slice(safeEnd, cutoff)}</span>
        </span>
      );
    });
    if (invocation) {
      return (
        <MentionInvocationText command={invocation} chips={chips} limit={limit} renderRange={renderRange} />
      );
    }
    if (editableUserMessage && message.command) {
      return (
        <>
          <code
            className="chat-command-chip"
            data-source-start={0}
            data-source-end={message.content.length}
            title={directories.text}
          >
            {message.command.slice(0, limit)}
          </code>
          {userContentParts
            .filter((part) => part.kind === "attachment")
            .map((part, index) => renderContentPart(part, index, "inline"))}
        </>
      );
    }
    return <UserParagraphs text={directories.text} limit={limit ?? directories.text.length} renderRange={renderRange} />;
  };
  // An attachment the body does not already name inline continues the body
  // text instead of taking a line of its own above it.
  const attachmentChips = extraAttachments.length ? (
    <span
      className="message-attachments"
      role="list"
      aria-label={t("chat.messageAttachments")}
    >
      {extraAttachments.map((attachment) =>
        attachment.kind === "image" ? (
          <MessageAttachmentImage
            key={`${attachment.ref}:${attachment.name}`}
            attachment={attachment}
            onOpenFile={openFileRef}
          />
        ) : (
          <span key={`${attachment.ref}:${attachment.name}`} role="listitem">
            <FileRefChip
              attachment={attachment}
              name={attachment.name}
              path={attachment.ref}
              kind={attachment.kind}
              mimeType={attachment.mimeType}
              onOpen={openFileRef}
            />
          </span>
        ),
      )}
    </span>
  ) : null;
  const beginEdit = async () => {
    if (!editableUserMessage || unavailable || isRunning || loadingEdit) return;
    const request = new AbortController();
    editRequest.current?.abort();
    editRequest.current = request;
    setLoadingEdit(true);
    // Subscribe synchronously: React can batch A→B→A into a single render.
    const unsubscribe = useAppStore.subscribe((state, previous) => {
      if (state.activeSessionId !== previous.activeSessionId ||
        state.selectingSessionId !== previous.selectingSessionId) request.abort();
    });
    request.signal.addEventListener("abort", () => {
      unsubscribe();
      if (editRequest.current === request) setLoadingEdit(false);
    }, { once: true });
    try {
      const full = await prepareUserMessageEdit(message.id, request.signal);
      if (!full || request.signal.aborted || editRequest.current !== request) return;
      setEditValue(full.command || full.content || "");
      setEditing(true);
    } finally {
      unsubscribe();
      if (editRequest.current === request) {
        editRequest.current = null;
        setLoadingEdit(false);
      }
    }
  };
  const cancelEdit = () => {
    setEditValue(editSeed);
    setEditing(false);
  };
  const requestRetryEdit = () => {
    const next = editValue.trim();
    if (!editableUserMessage || unavailable || retryingEdit || (!next && !message.attachments?.length)) return;
    setConfirmingEdit(true);
  };
  const confirmRetryEdit = async () => {
    const next = editValue.trim();
    if (!editableUserMessage || unavailable || retryingEdit || (!next && !message.attachments?.length)) {
      setConfirmingEdit(false);
      return;
    }
    setConfirmingEdit(false);
    setRetryingEdit(true);
    const saved = await editUserMessage(message.id, next, message.attachments);
    setRetryingEdit(false);
    if (saved) setEditing(false);
  };
  /*
    The pointer path to the actions the hover row already offers. Only a human
    turn is owned here: an assistant answer belongs to its turn, so this row
    must not answer for one — it would offer Copy without the Regenerate and
    Branch items that live on the turn.
  */
  const onContextMenu = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (!isUser) return;
    openTranscriptMenu(event, {
      label: t("chat.messageMenu"),
      items: userMessageMenuItems({
        t,
        text: editing ? editValue : message.content || "",
        selectTarget: event.currentTarget.querySelector<HTMLElement>(
          editing ? ".message-edit-input" : ".message-bubble",
        ),
        editable: editableUserMessage && !editing && !loadingEdit,
        running: isRunning,
        actions: { copyText, selectText },
        onEdit: unavailable ? undefined : () => void beginEdit(),
        onDelete: () => void deleteMessage(message.id),
      }),
    });
  };
  return (
    <>
      <div
      className={`message-row ${isSessionMessage ? "session-message" : isUser ? "user" : message.role}`}
      data-minimap-id={message.id}
      data-message-id={message.id}
      data-row-role={isSessionMessage ? undefined : "user"}
      onContextMenu={onContextMenu}
      role="article"
      aria-label={isSessionMessage ? t("sessionCollaboration.agentMessage") : isUser ? t("chat.userMessage") : t("chat.assistantMessage")}
    >
      <div className="message-col">
        {message.sessionMessage ? <SessionMessageOrigin origin={message.sessionMessage} /> : null}
        {isUser || displayed ? (
          <div className="message-bubble">
            {editing && editableUserMessage ? (
              <form
                className="message-edit"
                aria-busy={retryingEdit || undefined}
                onSubmit={(event) => {
                  event.preventDefault();
                  requestRetryEdit();
                }}
              >
                <textarea
                  className="message-edit-input selectable"
                  value={editValue}
                  rows={Math.min(12, Math.max(3, editValue.split("\n").length))}
                  aria-label={editLabel}
                  autoFocus
                  spellCheck={false}
                  autoCorrect="off"
                  autoCapitalize="off"
                  disabled={retryingEdit}
                  onChange={(event) => setEditValue(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                    if (event.key === "Escape") {
                      cancelEdit();
                    } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                      event.preventDefault();
                      requestRetryEdit();
                    }
                  }}
                />
                <div className="message-edit-actions">
                  <button
                    type="button"
                    className="icon-btn message-edit-cancel"
                    disabled={retryingEdit}
                    onClick={cancelEdit}
                  >
                    {t("chat.cancelEdit")}
                  </button>
                  <button
                    type="submit"
                    className="send-btn message-edit-submit"
                    disabled={unavailable || retryingEdit || (!editValue.trim() && !message.attachments?.length)}
                  >
                    {retryingEdit ? t("chat.retryingEdit") : t("chat.retryEdit")}
                  </button>
                </div>
              </form>
            ) : isUser ? (
              <TranscriptImageGallery>
                {directories.paths.length ? (
                  <div className="directory-reference-list">
                    {directories.paths.map((path, index) => (
                      <DirectoryReferenceCard key={`${index}:${path}`} path={path} sessionId={folderSessionId} />
                    ))}
                  </div>
                ) : null}
                {directories.text || message.command ? (
                  <CollapsibleUserText
                    messageId={message.id}
                    dir={userTextDirection}
                    preview={needsPreview
                      ? <>{renderBody(prefixEnd(displayText, USER_PREVIEW_LIMIT))}{attachmentChips}</>
                      : undefined}
                  >
                    {renderBody()}
                    {attachmentChips}
                  </CollapsibleUserText>
                ) : attachmentChips}
              </TranscriptImageGallery>
            ) : (
              <div className="prose-chat">
                <TranscriptImageGallery><Markdown source={displayed} /></TranscriptImageGallery>
              </div>
            )}
          </div>
        ) : null}
        {!editing && hasAnswer ? (
          <div className="message-actions">
            <MessageTimestamp createdAt={message.createdAt} />
            {slotUser && <ActionSlotSide slot="userAction" side="left" message={slotUser} hasAttachments={Boolean(message.attachments?.length)} />}
            {hasAnswer ? <CopyButton text={message.content} label={copyLabel} /> : null}
            {editableUserMessage && !unavailable ? (
              <TooltipButton
                className="copy-btn icon"
                tooltip={editLabel}
                ariaLabel={editLabel}
                disabled={isRunning || loadingEdit}
                onClick={() => void beginEdit()}
              >
                <IconPencil size={13} />
              </TooltipButton>
            ) : null}
            {editableUserMessage ? (
              <TooltipButton
                className="copy-btn icon danger"
                tooltip={deleteLabel}
                ariaLabel={deleteLabel}
                disabled={isRunning}
                onClick={() => void deleteMessage(message.id)}
              >
                <IconTrash size={13} />
              </TooltipButton>
            ) : null}
            {slotUser && <ActionSlotSide slot="userAction" side="right" message={slotUser} hasAttachments={Boolean(message.attachments?.length)} />}
          </div>
        ) : null}
      </div>
    </div>
      <ResendConfirmDialog
        open={confirmingEdit}
        busy={retryingEdit}
        onConfirm={() => void confirmRetryEdit()}
        onCancel={() => setConfirmingEdit(false)}
      />
    </>
  );
});
