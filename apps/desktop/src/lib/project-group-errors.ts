import { ErrorCodes } from "@pi-desktop/shared";
import type { TFunction } from "i18next";

export function localizeProjectGroupError(error: unknown, t: TFunction): unknown {
  const details = error && typeof error === "object" && "details" in error ? error.details : null;
  if (!details || typeof details !== "object") return error;
  const ownerName = "ownerName" in details ? details.ownerName : null;
  if (typeof ownerName !== "string") return error;
  // A folder keeps its chats with the project that owns it, so the message
  // names that project and the reason picks the matching remedy.
  if ("reason" in details && details.reason === "INDEPENDENT_OWNER") {
    return new Error(t("project.secondaryFolderIndependentOwner", { name: ownerName }));
  }
  if ("reason" in details && details.reason === "SECONDARY_WITHOUT_OWNER") {
    return new Error(t("project.secondaryFolderNeedsPrimaryOwner", { name: ownerName }));
  }
  if ("reason" in details && details.reason === "SHARED_ROOT_IN_USE") {
    return new Error(t("project.sharedRootStillOwnsChats", { name: ownerName }));
  }
  return new Error(t("project.primaryFolderInUse", { name: ownerName }));
}

/**
 * A refusal that only reports running work: a conflict without an owner or a
 * shared-folder detail is the busy case the delete dialog answers by stopping
 * the listed sessions, while every other conflict names what must change first.
 */
export function isBusyProjectDeleteError(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("code" in error) || error.code !== ErrorCodes.CONFLICT) {
    return false;
  }
  const details = "details" in error ? error.details : null;
  if (!details || typeof details !== "object") return true;
  return !("ownerName" in details) && !("reason" in details);
}

export function localizeProjectDeleteError(error: unknown, t: TFunction): unknown {
  if (!error || typeof error !== "object" || !("code" in error) || error.code !== ErrorCodes.CONFLICT) {
    return error;
  }
  const localized = localizeProjectGroupError(error, t);
  if (localized !== error) return localized;
  const details = "details" in error ? error.details : null;
  if (details && typeof details === "object" && "reason" in details && details.reason === "SHARED_ROOT") {
    return new Error(t("project.deleteSharedRoot"));
  }
  return new Error(t("project.deleteRunningBlocked"));
}
