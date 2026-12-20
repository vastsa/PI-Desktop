export type PluginArtifactVersion = {
  versionId: string;
  revision: number;
  turnId: string;
  turnNumber: number;
  source: "native" | "managed-output" | "declared";
  path: string;
  outcome: "completed" | "failed" | "stopped";
  createdAt: number;
  size: number;
  unavailable: "tooLarge" | "quotaExceeded" | "captureLimit" | null;
};

export type PluginArtifactsChanged = { sessionId: string; revision: number };
type Selection = { expectedSessionId: string };
type Version = Selection & { versionId: string };
type Unavailable = { unavailable: NonNullable<PluginArtifactVersion["unavailable"]> | "notFound" | "missingOrChanged" };

export interface PluginSessionArtifacts {
  list(input: Selection & { recentTurns?: number; beforeRevision?: number; limit?: number }): Promise<{
    items: PluginArtifactVersion[];
    turnCount: number;
    nextBeforeRevision: number | null;
  }>;
  preview(input: Version): Promise<{ base64: string } | Unavailable | { unavailable: "previewLimit" }>;
  reveal(input: Version): Promise<{ revealed: true } | Unavailable>;
  saveAs(input: Version): Promise<{ saved: boolean } | Unavailable | { unavailable: "exists" | "saveFailed" }>;
}
