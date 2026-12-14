import { ErrorCodes } from "@pi-desktop/shared";
import type { TFunction } from "i18next";

export function localizeProjectGroupError(error: unknown, t: TFunction): unknown {
  const details = error && typeof error === "object" && "details" in error ? error.details : null;
  if (!details || typeof details !== "object") return error;
  const ownerName = "ownerName" in details ? details.ownerName : null;
  if (typeof ownerName !== "string") return error;
  // An independent project keeps its chats; the folder is refused instead of
  // being taken over, so the message names no primary-folder remedy.
  if ("reason" in details && details.reason === "INDEPENDENT_OWNER") {
    return new Error(t("project.secondaryFolderIndependentOwner", { name: ownerName }));
  }
  return new Error(t("project.primaryFolderInUse", { name: ownerName }));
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
