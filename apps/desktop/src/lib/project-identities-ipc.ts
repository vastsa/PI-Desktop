import { IPC } from "@pi-desktop/shared";
import { invoke } from "./api";

/**
 * Renderer API for the sidebar project-identity IPC (`pi-desktop/project/
 * identities`). Kept in a domain module so `api.ts` does not grow past its
 * size budget; the sidebar is the only consumer.
 */
export function resolveProjectIdentities(rawPaths: string[]) {
  return invoke<{ identities: Record<string, { id: number; path: string } | null> }>(
    IPC.invoke.projectIdentities,
    { rawPaths },
  );
}
