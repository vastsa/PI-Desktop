/**
 * Strict S-H2 schema validation for `beforeTurnFinish` check decisions returned
 * by untrusted Expert plugin workers. Rejects unknown actions, empty or
 * oversized strings (> 8 KiB), invalid/duplicate confirmation actions, and
 * unsafe `previewFilePath` values with `EXPERT_CHECK_FAILED`.
 */
import type {
  BeforeTurnFinishDecision,
  ExpertConfirmationAction,
  ExpertConfirmationSpec,
} from "@pi-desktop/shared";

const MAX_DECISION_TEXT_BYTES = 8 * 1024;
const MAX_CONFIRMATION_TITLE_CHARS = 256;
const MAX_CONFIRMATION_ACTIONS = 8;
const MAX_ACTION_ID_CHARS = 64;
const MAX_ACTION_LABEL_CHARS = 128;
const MAX_PREVIEW_PATH_BYTES = 1024;
const ALLOWED_ACTION_VARIANTS = new Set(["primary", "secondary", "danger"]);

function checkFailed(message: string): Error & { errorCode: string } {
  return Object.assign(new Error(message), { errorCode: "EXPERT_CHECK_FAILED" });
}

function validateTextField(
  value: unknown,
  field: string,
  opts: { required: boolean; maxBytes?: number; maxChars?: number },
): string | undefined {
  if (value === undefined) {
    if (opts.required) throw checkFailed(`Expert check decision missing required "${field}"`);
    return undefined;
  }
  if (typeof value !== "string") {
    throw checkFailed(`Expert check decision "${field}" must be a string`);
  }
  const trimmed = value.trim();
  if (opts.required && !trimmed) {
    throw checkFailed(`Expert check decision "${field}" must be non-empty`);
  }
  if (opts.maxChars !== undefined && trimmed.length > opts.maxChars) {
    throw checkFailed(`Expert check decision "${field}" exceeds ${opts.maxChars} chars`);
  }
  if (opts.maxBytes !== undefined && Buffer.byteLength(value, "utf8") > opts.maxBytes) {
    throw checkFailed(`Expert check decision "${field}" exceeds ${opts.maxBytes} bytes`);
  }
  return trimmed || undefined;
}

function validatePreviewFilePath(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw checkFailed('Expert check confirmation "previewFilePath" must be a string');
  }
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (
    trimmed.includes("\0") ||
    Buffer.byteLength(trimmed, "utf8") > MAX_PREVIEW_PATH_BYTES ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    /^[a-zA-Z]:/.test(trimmed) ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) ||
    trimmed.split(/[\\/]/).some((seg) => seg === "..")
  ) {
    throw checkFailed('Expert check confirmation "previewFilePath" must be a safe relative path');
  }
  return trimmed;
}

export function validateBeforeTurnFinishDecision(
  raw: unknown,
  checkId: string,
): BeforeTurnFinishDecision {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw checkFailed(`Expert check "${checkId}" returned invalid decision`);
  }
  const obj = raw as Record<string, unknown>;
  switch (obj.action) {
    case "accept": {
      const summary = validateTextField(obj.summary, "summary", {
        required: false,
        maxBytes: MAX_DECISION_TEXT_BYTES,
      });
      const evidence = validateTextField(obj.evidence, "evidence", {
        required: false,
        maxBytes: MAX_DECISION_TEXT_BYTES,
      });
      return {
        action: "accept",
        ...(summary !== undefined ? { summary } : {}),
        ...(evidence !== undefined ? { evidence } : {}),
      };
    }
    case "revise": {
      const message = validateTextField(obj.message, "message", {
        required: true,
        maxBytes: MAX_DECISION_TEXT_BYTES,
      })!;
      const reason = validateTextField(obj.reason, "reason", {
        required: false,
        maxBytes: MAX_DECISION_TEXT_BYTES,
      });
      const evidence = validateTextField(obj.evidence, "evidence", {
        required: false,
        maxBytes: MAX_DECISION_TEXT_BYTES,
      });
      return {
        action: "revise",
        message,
        ...(reason !== undefined ? { reason } : {}),
        ...(evidence !== undefined ? { evidence } : {}),
      };
    }
    case "blocked": {
      const reason = validateTextField(obj.reason, "reason", {
        required: true,
        maxBytes: MAX_DECISION_TEXT_BYTES,
      })!;
      const details = validateTextField(obj.details, "details", {
        required: false,
        maxBytes: MAX_DECISION_TEXT_BYTES,
      });
      return {
        action: "blocked",
        reason,
        ...(details !== undefined ? { details } : {}),
      };
    }
    case "requestConfirmation": {
      const confRaw = obj.confirmation;
      if (!confRaw || typeof confRaw !== "object" || Array.isArray(confRaw)) {
        throw checkFailed(`Expert check "${checkId}" missing confirmation specification`);
      }
      const conf = confRaw as Record<string, unknown>;
      const title = validateTextField(conf.title, "confirmation.title", {
        required: true,
        maxChars: MAX_CONFIRMATION_TITLE_CHARS,
      })!;
      const summary = validateTextField(conf.summary, "confirmation.summary", {
        required: true,
        maxBytes: MAX_DECISION_TEXT_BYTES,
      })!;
      const previewFilePath = validatePreviewFilePath(conf.previewFilePath);
      if (
        !Array.isArray(conf.actions) ||
        conf.actions.length === 0 ||
        conf.actions.length > MAX_CONFIRMATION_ACTIONS
      ) {
        throw checkFailed(
          `Expert check "${checkId}" confirmation.actions must have 1..=${MAX_CONFIRMATION_ACTIONS} entries`,
        );
      }
      const seenActionIds = new Set<string>();
      const actions: ExpertConfirmationAction[] = [];
      for (const rawAct of conf.actions) {
        if (!rawAct || typeof rawAct !== "object" || Array.isArray(rawAct)) {
          throw checkFailed(`Expert check "${checkId}" confirmation action must be an object`);
        }
        const act = rawAct as Record<string, unknown>;
        const id = validateTextField(act.id, "confirmation.actions[].id", {
          required: true,
          maxChars: MAX_ACTION_ID_CHARS,
        })!;
        if (id.includes("\0") || seenActionIds.has(id)) {
          throw checkFailed(
            `Expert check "${checkId}" confirmation action id "${id}" is invalid or duplicate`,
          );
        }
        seenActionIds.add(id);
        const label = validateTextField(act.label, "confirmation.actions[].label", {
          required: true,
          maxChars: MAX_ACTION_LABEL_CHARS,
        })!;
        let variant: ExpertConfirmationAction["variant"];
        if (act.variant !== undefined) {
          if (typeof act.variant !== "string" || !ALLOWED_ACTION_VARIANTS.has(act.variant)) {
            throw checkFailed(`Expert check "${checkId}" confirmation action has invalid variant`);
          }
          variant = act.variant as ExpertConfirmationAction["variant"];
        }
        let allowNote: boolean | undefined;
        if (act.allowNote !== undefined) {
          if (typeof act.allowNote !== "boolean") {
            throw checkFailed(`Expert check "${checkId}" confirmation action allowNote must be boolean`);
          }
          allowNote = act.allowNote;
        }
        actions.push({
          id,
          label,
          ...(variant !== undefined ? { variant } : {}),
          ...(allowNote !== undefined ? { allowNote } : {}),
        });
      }
      const confirmation: ExpertConfirmationSpec = {
        title,
        summary,
        ...(previewFilePath !== undefined ? { previewFilePath } : {}),
        actions,
      };
      return { action: "requestConfirmation", confirmation };
    }
    default:
      throw checkFailed(
        `Expert check "${checkId}" returned unsupported action "${String(obj.action)}"`,
      );
  }
}
