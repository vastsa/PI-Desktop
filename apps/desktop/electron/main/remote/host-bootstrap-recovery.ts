import { ErrorCodes } from "@pi-desktop/shared";

/** Only these SSH failures have a more specific remedy than a version mismatch. */
type RecoveryStep = "host-in-use" | "database-too-new" | "database-check-failed";

export function actionableBootstrapStep(error: unknown): RecoveryStep | undefined {
  if (!error || typeof error !== "object") return;
  const failure = error as { errorCode?: unknown; data?: { step?: unknown }; step?: unknown };
  if (failure.errorCode !== ErrorCodes.HOST_BOOTSTRAP_FAILED) return;
  const step = failure.data?.step ?? failure.step;
  if (step === "host-in-use" || step === "database-too-new" || step === "database-check-failed") return step;
}

export function bootstrapRecoveryError(step: RecoveryStep): Error {
  return Object.assign(new Error(`Remote Host bootstrap failed at ${step}`), {
    errorCode: ErrorCodes.HOST_BOOTSTRAP_FAILED, step, data: { step }, retriable: false,
  });
}
