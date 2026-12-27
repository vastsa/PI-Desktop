import { explicitSessionTargets, serializeInlineComposerFileReferences } from "@pi-desktop/shared";
import type { ComposerDraftSnapshot } from "./composer-smart-stop";

/** Recompute on every send, including retries and edits. Plugin payloads are not draft text. */
export function referenceInputFor(draft?: ComposerDraftSnapshot) {
  if (!draft) return {};
  const text = serializeInlineComposerFileReferences(draft.text, draft.fileReferences.filter(ref => !ref.plugin));
  const targets = explicitSessionTargets(text);
  return targets.length ? { composerInputTargets: targets } : {};
}
