import { useRef, useState } from "react";

export function useSessionDeleteProgress(deleteSession: (id: string) => Promise<void>) {
  const inFlight = useRef(new Set<string>());
  const [deletingSessionIds, setDeletingSessionIds] = useState<ReadonlySet<string>>(new Set());

  const deleteWithProgress = async (ids: readonly string[], reportError?: (error: unknown) => void) => {
    const queued = ids.filter((id) => !inFlight.current.has(id));
    if (!queued.length) return [];
    for (const id of queued) inFlight.current.add(id);
    setDeletingSessionIds(new Set(inFlight.current));
    const deleted: string[] = [];
    try {
      for (const id of queued) {
        try {
          await deleteSession(id);
          deleted.push(id);
        } catch (error) {
          if (!reportError) throw error;
          reportError(error);
        }
      }
      return deleted;
    } finally {
      for (const id of queued) inFlight.current.delete(id);
      setDeletingSessionIds(new Set(inFlight.current));
    }
  };

  return { deletingSessionIds, deleteWithProgress };
}
