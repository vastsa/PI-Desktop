import { stat } from "node:fs/promises";
import { isAbsolute, normalize } from "node:path";
import { stripWinLongPrefix } from "../path-utils";
import type { ImportedAttachmentWarnings } from "./imported-images";
import { importedSessionId, type ExternalSessionSummary, type ExternalSource, type ImportedSession } from "./types";

type ImportCode = "INVALID_SELECTION" | "PROJECT_PATH_UNAVAILABLE" | "IMPORT_FAILED" | "ATTACHMENTS_PARTIAL" |
  "ARCHIVE_FLAG_UNAVAILABLE";
type BatchEntry = {
  source?: ExternalSource;
  externalId?: string;
  sessionId?: string;
  status: "imported" | "skipped" | "failed";
  code?: ImportCode;
  missingAttachments?: number;
  attachmentWarnings?: ImportedAttachmentWarnings;
};

type Scan = () => Promise<{
  sessions: ExternalSessionSummary[];
  truncated: Partial<Record<ExternalSource, number>>;
}>;
type Save = (session: ImportedSession) => Promise<boolean | { imported: boolean; sessionId?: string }>;
type Dependencies = {
  dataDir: string;
  scan: Scan;
  existingSessions?: () => Promise<ReadonlySet<string>>;
  convert: (candidate: ExternalSessionSummary) => Promise<ImportedSession>;
  prepareAttachments?: (dataDir: string, session: ImportedSession, codexRoot?: string) => Promise<ImportedAttachmentWarnings>;
  archiveImported?: (sessionId: string) => void;
};

function selectionKey(value: unknown): string | null {
  if (typeof value !== "object" || value === null) return null;
  const source = Reflect.get(value, "source");
  const id = Reflect.get(value, "externalId");
  return typeof source === "string" && typeof id === "string" && id.length > 0
    ? `${source}:${id}`
    : null;
}

async function existingDirectory(value: unknown): Promise<string | null> {
  if (typeof value !== "string" || !value.trim() || !isAbsolute(value)) return null;
  const path = stripWinLongPrefix(normalize(value));
  try {
    if ((await stat(path)).isDirectory()) return path;
  } catch {
    // Removed folders do not block access to the transcript.
  }
  return null;
}

export function createSessionImportService(deps: Dependencies) {
  let catalog = new Map<string, ExternalSessionSummary>();
  let pending = Promise.resolve();
  return {
    async scan() {
      const result = await deps.scan();
      catalog = new Map(result.sessions.map((session) => [selectionKey(session)!, session]));
      const sessions = result.sessions.map(({
        source, externalId, title, projectPath, projectLabel, archived, createdAt, updatedAt, model, messageCount,
      }) => ({ source, externalId, title, projectPath, projectLabel, archived, createdAt, updatedAt, model, messageCount }));
      return {
        sessions,
        ...(Object.keys(result.truncated).length ? { truncated: result.truncated } : {}),
      };
    },
    run(selections: unknown, save: Save) {
      const snapshot = catalog;
      const batch = pending.then(async () => {
        const entries: BatchEntry[] = [];
        let existing: ReadonlySet<string> | undefined;
        try {
          existing = await deps.existingSessions?.();
        } catch {
          // A failed preflight leaves the native save as the authority for duplicates.
        }
        const processed = new Map<string, string>();
        for (const selection of Array.isArray(selections) ? selections : []) {
          const key = selectionKey(selection);
          const source = key ? snapshot.get(key) : undefined;
          if (!source) {
            entries.push({ status: "failed", code: "INVALID_SELECTION" });
            continue;
          }
          const origin = { source: source.source, externalId: source.externalId };
          const override = Reflect.get(selection, "targetProjectPath");
          const folder = override === undefined ? source.projectPath : override;
          try {
            const projectPath = source.source === "codex" || override !== undefined
              ? await existingDirectory(folder)
              : source.projectPath;
            if (override !== undefined && override !== null && !projectPath) {
              entries.push({ ...origin, status: "failed", code: "PROJECT_PATH_UNAVAILABLE" });
              continue;
            }
            const sessionId = importedSessionId(source.source, source.externalId);
            // Only the Host can tell whether a previously imported Codex chat
            // has a new suffix or needs a branch. Other importers stay one-shot.
            const previous = processed.get(sessionId);
            if (previous || (source.source !== "codex" && existing?.has(sessionId))) {
              entries.push({ ...origin, sessionId: previous ?? sessionId, status: "skipped" });
              continue;
            }
            const converted = await deps.convert(source);
            const attachmentWarnings = await deps.prepareAttachments?.(deps.dataDir, converted, source.codexSource?.root);
            // Staging reads from the source project. The folder selection only
            // changes where the saved session belongs in PI-Desktop.
            converted.session.projectPath = projectPath;
            const missingAttachments = attachmentWarnings
              ? attachmentWarnings.missing + attachmentWarnings.unsupported + attachmentWarnings.unreadable
              : 0;
            const result = await save(converted);
            const imported = typeof result === "boolean" ? result : result.imported;
            const target = typeof result === "boolean" ? converted.session.id : result.sessionId ?? converted.session.id;
            processed.set(sessionId, target);
            let code: ImportCode | undefined = folder && !projectPath
              ? "PROJECT_PATH_UNAVAILABLE"
              : missingAttachments ? "ATTACHMENTS_PARTIAL" : undefined;
            if (imported && source.archived) {
              try {
                deps.archiveImported?.(target);
              } catch {
                code = "ARCHIVE_FLAG_UNAVAILABLE";
              }
            }
            entries.push({
              ...origin,
              sessionId: target,
              status: imported ? "imported" : "skipped",
              ...(code ? { code } : {}),
              ...(missingAttachments ? { missingAttachments, attachmentWarnings } : {}),
            });
          } catch {
            entries.push({ ...origin, status: "failed", code: "IMPORT_FAILED" });
          }
        }
        return {
          imported: entries.filter((entry) => entry.status === "imported").length,
          skipped: entries.filter((entry) => entry.status === "skipped").length,
          failed: entries.filter((entry) => entry.status === "failed").length,
          entries,
        };
      });
      pending = batch.then(() => undefined, () => undefined);
      return batch;
    },
  };
}
