import { ErrorCodes } from "@pi-desktop/shared";
import type { TFunction } from "i18next";

export function localizeProjectGroupError(error: unknown, t: TFunction): unknown {
  const details = error && typeof error === "object" && "details" in error ? error.details : null;
  if (
    details && typeof details === "object" && "ownerName" in details &&
    typeof details.ownerName === "string"
  ) {
    return new Error(t("project.primaryFolderInUse", { name: details.ownerName }));
  }
  return error;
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
