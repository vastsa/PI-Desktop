import Type from "typebox";

import type { ProjectMemory, ProjectMemoryEntry } from "../../types/filesystem.js";
import type { ProjectGroupRecord } from "../../types/workspace.js";
import { Id, strict, typed } from "./common.js";
import { defineOperation } from "./define.js";

const Path = Type.String({ minLength: 1, maxLength: 4096 });
const Name = Type.String({ minLength: 1, maxLength: 200 });
const Folders = Type.Array(Path, { minItems: 1, maxItems: 100 });
const Content = Type.String({ maxLength: 1_000_000 });
const Entries = Type.Array(Type.Unsafe<ProjectMemoryEntry>({ type: "object" }), { maxItems: 2000 });
const ByGroup = Type.Object({ groupId: Id }, strict);
const ByPath = Type.Object({ projectPath: Path }, strict);
const Group = typed<{ group: ProjectGroupRecord }>();
const Memory = typed<{ memory: ProjectMemory }>();
const read = { role: "owner", idempotency: "none" } as const;
const write = { role: "owner", idempotency: "natural" } as const;
const create = { role: "owner", idempotency: "key" } as const;

/** Projects and what every conversation in one is told, for the owner. Folders come from `project/browse`. */
export const projectOperations = {
  "projectGroup/create": defineOperation({ ...create, params: Type.Object({ name: Name, folders: Folders }, strict), result: Group }),
  "projectGroup/rename": defineOperation({ ...write, params: Type.Object({ groupId: Id, name: Name }, strict), result: Group }),
  "projectGroup/update": defineOperation({
    ...write, params: Type.Object({ groupId: Id, name: Name, folders: Folders, primary: Type.Optional(Path) }, strict), result: Group,
  }),
  "projectGroup/memoryGet": defineOperation({ ...read, params: ByGroup, result: Memory }),
  "projectGroup/memorySave": defineOperation({ ...write, params: Type.Object({ groupId: Id, entries: Entries }, strict), result: Memory }),
  "projectGroup/instructionsGet": defineOperation({ ...read, params: ByGroup, result: typed<{ content: string }>() }),
  "projectGroup/instructionsSave": defineOperation({ ...write, params: Type.Object({ groupId: Id, content: Content }, strict), result: typed<{ content: string }>() }),
  "project/memoryGet": defineOperation({ ...read, params: ByPath, result: Memory }),
  "project/memorySave": defineOperation({ ...write, params: Type.Object({ projectPath: Path, entries: Entries }, strict), result: Memory }),
  /** Deletes the record and its conversations; the folder stays. Refused while one of them runs. */
  "project/remove": defineOperation({
    ...write, params: Type.Object({ path: Path, deleteGroup: Type.Optional(Type.Boolean()) }, strict),
    result: typed<{ removed: boolean; sessionsRemoved: number; removedPaths?: string[] }>(),
  }),
  /** Clones into a new folder of `parentPath`; `projectGroup/create` then makes it a project. */
  "project/clone": defineOperation({ ...create, params: Type.Object({ url: Type.String({ minLength: 1, maxLength: 4096 }), parentPath: Path }, strict), result: typed<{ path: string; name: string }>() }),
};
