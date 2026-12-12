import { IPC, PROJECT_IDENTITY_MAX_INPUTS } from "@pi-desktop/shared";
import { invoke } from "./api";

type IdentityMap = Record<string, { id: number; path: string } | null>;

/**
 * Renderer API for the sidebar project-identity IPC (`pi-desktop/project/
 * identities`). Kept in a domain module so `api.ts` does not grow past its
 * size budget; the sidebar is the only consumer.
 *
 * The Main handler refuses any request carrying more than
 * `PROJECT_IDENTITY_MAX_INPUTS` paths whole (`LIMIT_EXCEEDED`, #2664 review),
 * so the renderer batches input sets into sequential requests of at most the
 * cap and merges the identity maps — every input still resolves, an alias
 * beyond the first request included, without asking the handler to lift its
 * bound.
 */
export async function resolveProjectIdentities(rawPaths: string[]) {
  const inputs = Array.isArray(rawPaths) ? rawPaths : [];
  if (inputs.length <= PROJECT_IDENTITY_MAX_INPUTS) {
    return invoke<{ identities: IdentityMap }>(IPC.invoke.projectIdentities, { rawPaths: inputs });
  }
  const identities: IdentityMap = {};
  for (let i = 0; i < inputs.length; i += PROJECT_IDENTITY_MAX_INPUTS) {
    const { identities: chunk } = await invoke<{ identities: IdentityMap }>(
      IPC.invoke.projectIdentities,
      { rawPaths: inputs.slice(i, i + PROJECT_IDENTITY_MAX_INPUTS) },
    );
    Object.assign(identities, chunk);
  }
  return { identities };
}
