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

export type SessionCommitFiles = { files: { path: string; previousPath?: string; status: string; canLocate: boolean }[]; truncated: boolean };
export type SessionCommitDiff = { text: string; truncated: boolean };

export const readSessionGitHistory = (sessionId: string, head: string, offset: number) =>
  invoke<Pick<SessionGitContext, "commits" | "truncated">>(IPC.invoke.sessionGitHistory, { sessionId, head, offset });
export const readSessionCommit = (sessionId: string, head: string, hash: string) =>
  invoke<SessionCommitFiles>(IPC.invoke.sessionGitCommit, { sessionId, head, hash });
export const readSessionCommitDiff = (sessionId: string, head: string, hash: string, path: string) =>
  invoke<SessionCommitDiff>(IPC.invoke.sessionGitDiff, { sessionId, head, hash, path });

export const readSessionContextFiles = (sessionId: string) =>
  invoke<SessionContextFiles>(IPC.invoke.sessionContextFiles, { sessionId });

export const readSessionGitContext = (sessionId: string) =>
  invoke<SessionGitContext | null>(IPC.invoke.sessionGitContext, { sessionId });
