import type { ImportCandidate, ImportSelection } from "../../../lib/api";
import { projectNameOf } from "../../../lib/import-groups";

type CodexChatGroup = {
  id: string;
  name: string;
  projectPath: string | null;
  items: ImportCandidate[];
};

export function groupCodexChats(candidates: ImportCandidate[], noProject: string): CodexChatGroup[] {
  const groups = new Map<string, CodexChatGroup>();
  const ordered = candidates.filter((row) => row.source === "codex")
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  for (const row of ordered) {
    const id = JSON.stringify(row.projectPath ? ["path", row.projectPath] : ["label", row.projectLabel ?? null]);
    const group = groups.get(id);
    if (group) {
      group.items.push(row);
    } else {
      groups.set(id, {
        id,
        projectPath: row.projectPath,
        name: row.projectLabel || projectNameOf(row.projectPath) || noProject,
        items: [row],
      });
    }
  }
  return [...groups.values()];
}

export function visibleCodexChats(groups: CodexChatGroup[], query: string, includeArchive: boolean): CodexChatGroup[] {
  const needle = query.trim().toLowerCase();
  return groups.flatMap((group) => {
    const matchesGroup = [group.name, group.projectPath].some((value) => value?.toLowerCase().includes(needle));
    const items = group.items.filter((row) =>
      (includeArchive || !row.archived) &&
      (matchesGroup || row.title.toLowerCase().includes(needle) || row.projectLabel?.toLowerCase().includes(needle)),
    );
    return items.length ? [{ ...group, items }] : [];
  });
}

export function selectedCodexChatRequests(
  groups: CodexChatGroup[],
  selected: ReadonlySet<string>,
  destinations: Readonly<Record<string, string>>,
): ImportSelection[] {
  return groups.flatMap((group) => {
    const targetProjectPath = destinations[group.id]?.trim();
    return group.items.filter((row) => selected.has(row.externalId)).map((row) => ({
      source: row.source,
      externalId: row.externalId,
      ...(targetProjectPath ? { targetProjectPath } : {}),
    }));
  });
}
