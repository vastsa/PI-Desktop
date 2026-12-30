/** Desktop's prompt attachments: the shared preparation plus composer-only references. */
import type { AgentPromptAttachment } from "@pi-desktop/shared";
import { preparePromptAttachments as prepareShared, type PreparedPromptAttachment } from "@pi-desktop/host-runtime";
import { resolveComposerFileReference } from "./composer-file-references.ts";
import { fileLinePathInProject } from "./file-line-reference.ts";

export { MAX_INLINE_IMAGE_BYTES } from "@pi-desktop/shared";
export { appendPromptFallbackPaths, durableUserMessageId, type PreparedPromptAttachment } from "@pi-desktop/host-runtime";

export function preparePromptAttachments(
  dataRoot: string,
  sessionId: string,
  projectPath: string | undefined,
  attachments: readonly AgentPromptAttachment[],
  supportsVision: boolean,
  promptContent: string,
): Promise<PreparedPromptAttachment[]> {
  return prepareShared(dataRoot, sessionId, projectPath, attachments, supportsVision, promptContent, {
    isProjectFile: fileLinePathInProject,
    resolveReference: resolveComposerFileReference,
  });
}
