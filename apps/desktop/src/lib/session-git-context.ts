import { IPC } from "@pi-desktop/shared";
import { invoke } from "./api";

/** Bounded checkout metadata. No path or executable crosses the renderer boundary. */
export type SessionGitContext = {
  branch: string | null;
  head: string | null;
  commits: { hash: string; subject: string; author: string; date: string; body: string }[];
  truncated: boolean;
};

export type SessionContextFiles = {
  total: number;
  files: { id: string; path: string; root?: string; additions: number; deletions: number; snapshotIds: string[] }[];
};

export const readSessionContextFiles = (sessionId: string) =>
  invoke<SessionContextFiles>(IPC.invoke.sessionContextFiles, { sessionId });

export const readSessionGitContext = (sessionId: string) =>
  invoke<SessionGitContext | null>(IPC.invoke.sessionGitContext, { sessionId });
