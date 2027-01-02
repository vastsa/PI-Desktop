/** Projects, their memory and instructions for the owner's devices. */
import { RacpError } from "@pi-desktop/agent-host";
import type { RacpAdminAccess } from "@pi-desktop/racp";
import { IPC } from "@pi-desktop/shared";
import type { Scrub } from "./login-mailbox";

type Invoke = <T>(channel: string, ...args: unknown[]) => Promise<T>;

/** A repository address may carry a token, which Git repeats when it fails. */
const credentialsOf = (url: string): string[] => {
  const user = /^[a-z][a-z0-9+.-]*:\/\/([^/@]+)@/i.exec(url.trim())?.[1];
  return user ? [user, ...user.split(":")].filter((part) => part.length >= 4) : [];
};

export function createProjectOperations({ invoke, scrub }: { invoke: Invoke; scrub: Scrub }) {
  return {
    "projectGroup/create": (input) => invoke(IPC.invoke.projectGroupCreate, input),
    "projectGroup/rename": (input) => invoke(IPC.invoke.projectGroupRename, input),
    "projectGroup/update": (input) => invoke(IPC.invoke.projectGroupUpdate, input),
    "projectGroup/memoryGet": (input) => invoke(IPC.invoke.projectGroupMemoryGet, input),
    "projectGroup/memorySave": (input) => invoke(IPC.invoke.projectGroupMemorySave, input),
    "projectGroup/instructionsGet": (input) => invoke(IPC.invoke.projectGroupInstructionsGet, input),
    "projectGroup/instructionsSave": (input) => invoke(IPC.invoke.projectGroupInstructionsSave, input),
    "project/memoryGet": (input) => invoke(IPC.invoke.projectMemoryGet, input),
    "project/memorySave": (input) => invoke(IPC.invoke.projectMemorySave, input),
    "project/remove": (input) => invoke(IPC.invoke.projectRemove, input),
    "project/clone": async (input) => {
      try {
        return await invoke<{ path: string; name: string }>(IPC.invoke.projectCloneCheckout, input);
      } catch (error) {
        const { code, message } = error as RacpError;
        throw new RacpError(code ?? "INTERNAL", scrub(message ?? "the clone failed", credentialsOf(input.url)));
      }
    },
  } satisfies RacpAdminAccess;
}
