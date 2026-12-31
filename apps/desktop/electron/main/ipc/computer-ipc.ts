/**
 * The computer-use channels the renderer may call (ADR 0342, ADR 0344).
 *
 * Deliberately short: read what the platform can do, ask the OS for the
 * permission, read the live grant, and stop it. There is no channel here that
 * mints a grant, enumerates windows, or dispatches input — the renderer must
 * never hold that authority — and every call comes from the trusted main window
 * or an owner's device, so a plugin view or the cursor overlay cannot reach
 * even these.
 */
import { IPC, type ComputerCapabilities, type ComputerGrantView } from "@pi-desktop/shared";
import { capturePermissionState } from "../computer-use/capture";
import { applicationAccessibility, openAccessibilitySettings } from "../computer-use/permission";
import type { HostProcess } from "../host-process";
import type { IpcRegistrar } from "./types";

export type ComputerIpcDependencies = {
  registrar: IpcRegistrar;
  getHost: () => Pick<HostProcess, "call"> | null;
  /** Push the grant to the indicator and close the overlay when it ends. */
  publishGrant: (grant: ComputerGrantView | null) => void;
};

function hostUnavailable(): never {
  throw Object.assign(new Error("Host unavailable."), { errorCode: "HOST_UNAVAILABLE" });
}

export function registerComputerIpc({ registrar, getHost, publishGrant }: ComputerIpcDependencies): void {
  registrar.handleMainWindow(IPC.invoke.computerCapabilities, async () => {
    const host = getHost();
    if (!host) hostUnavailable();
    const capabilities = await host.call<ComputerCapabilities>("computer.capabilities", {});
    // host-core cannot answer for the capture path: that one is Chromium's.
    return { ...applicationAccessibility(capabilities), capture: capturePermissionState() };
  });

  // Request trust for the app visible in System Settings. The Rust child's
  // trust remains a separate, authoritative check before native input.
  registrar.handleMainWindow(IPC.invoke.computerRequestPermission, async () => {
    const host = getHost();
    if (!host) hostUnavailable();
    const capabilities = await host.call<ComputerCapabilities>(
      "computer.capabilities",
      {},
    );
    const requested = capabilities.platform === "darwin" && capabilities.backend === "macos-ax"
      ? applicationAccessibility(capabilities, true)
      : await host.call<ComputerCapabilities>("computer.requestPermission", {});
    const view = { ...requested, capture: capturePermissionState() };
    await openAccessibilitySettings(view);
    return view;
  });

  registrar.handleMainWindow(IPC.invoke.computerGrantRevoke, async (request: unknown) => {
    const host = getHost();
    if (!host) hostUnavailable();
    const input = (request ?? {}) as Record<string, unknown>;
    const result = await host.call<{ revoked: boolean }>("computer.grantRevoke", {
      ...(typeof input.reason === "string" ? { reason: input.reason } : {}),
    });
    publishGrant(null);
    return result;
  });

  registrar.handleMainWindow(IPC.invoke.computerGrantDescribe, async () => {
    const host = getHost();
    if (!host) hostUnavailable();
    return host.call<{ grant: ComputerGrantView | null }>("computer.grantDescribe", {});
  });
}
