import Type from "typebox";
import * as Value from "typebox/value";

const path = Type.String({ minLength: 1, maxLength: 4096 });
const skillRoot = Type.String({
  minLength: 1, maxLength: 4096,
  pattern: String.raw`^(?!.*(?:^|[/\\])\.\.(?:[/\\]|$))[^\x00-\x1f\x7f-\x9f]+$`,
});
const id = Type.String({ pattern: "^[a-z0-9][a-z0-9-]{0,63}$" });
const strict = { additionalProperties: false } as const;

export const WorkspaceFilesRequestSchema = Type.Union([
  Type.Object({
    path,
    operation: Type.Union([Type.Literal("list"), Type.Literal("read"), Type.Literal("index"), Type.Literal("resolve"), Type.Literal("image"), Type.Literal("diff"), Type.Literal("instructions")]),
    ref: Type.Optional(Type.String({ maxLength: 4096 })),
    mimeType: Type.Optional(Type.String({ maxLength: 256 })),
  }, strict),
  Type.Object({ path: skillRoot, operation: Type.Literal("skills.list") }, strict),
  Type.Object({ path: skillRoot, operation: Type.Literal("skills.read"), id }, strict),
]);
export type WorkspaceFilesRequest = Type.Static<typeof WorkspaceFilesRequestSchema>;

const maxSkillBytes = 128 * 1024;
const metadata = Type.Object({
  id,
  name: Type.String({ pattern: String.raw`\S`, maxLength: 120 }),
  description: Type.Optional(Type.String({ maxLength: 400 })),
  path: Type.String({
    maxLength: 4096,
    pattern: String.raw`^\.agents/skills/(?!\.{1,2}/)[^/\\\x00-\x1f\x7f-\x9f]+(?:\.md|/SKILL\.md)$`,
  }),
  sizeBytes: Type.Integer({ minimum: 0, maximum: maxSkillBytes }),
}, strict);
export type WorkspaceSkillMetadata = Type.Static<typeof metadata>;
const list = Type.Object({ skills: Type.Array(metadata, { maxItems: 256 }) }, strict);
const read = Type.Union([
  Type.Object({ skill: metadata, body: Type.String({ maxLength: maxSkillBytes }) }, strict),
  Type.Object({ skill: Type.Null(), body: Type.Null() }, strict),
]);

const encoder = new TextEncoder();
export function isWorkspaceSkillList(value: unknown): value is Type.Static<typeof list> {
  if (!Value.Check(list, value)) return false;
  const { skills } = value;
  return skills.every(skill => encoder.encode(skill.path).length <= 4096)
    && new Set(skills.map(skill => skill.id)).size === skills.length
    && new Set(skills.map(skill => skill.path)).size === skills.length
    && encoder.encode(JSON.stringify(value)).length <= 768 * 1024;
}

export function isWorkspaceSkillRead(value: unknown): value is Type.Static<typeof read> {
  return Value.Check(read, value) && (value.body === null || (
    encoder.encode(value.skill.path).length <= 4096 && encoder.encode(value.body).length <= maxSkillBytes
  ));
}
