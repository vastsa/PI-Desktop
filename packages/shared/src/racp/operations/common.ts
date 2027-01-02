import Type from "typebox";

export const strict = { additionalProperties: false } as const;
export const Id = Type.String({ minLength: 1 });
export const SessionIdParams = Type.Object({ sessionId: Id });
export const EmptyParams = Type.Object({});
export const OkResult = Type.Object({ ok: Type.Boolean() });
/** A result whose shape is owned by a shared TypeScript type rather than a schema. */
export const typed = <T>() => Type.Unsafe<T>({});
