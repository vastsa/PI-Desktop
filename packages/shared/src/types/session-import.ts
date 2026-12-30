/** Conversations of other coding tools found on this computer. */
export type ImportSource = "claude-code" | "opencode" | "codex" | "pi";

export interface ImportCandidate {
  source: ImportSource;
  externalId: string;
  title: string;
  projectPath: string | null;
  model: string | null;
  createdAt: string;
  updatedAt: string;
  /** null when the source file was too large to scan without sampling. */
  messageCount: number | null;
}

export interface ImportRunResult {
  imported: number;
  skipped: number;
  failed: number;
}
