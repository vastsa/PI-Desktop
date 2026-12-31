import type Type from "typebox";

import type { RacpRole } from "../core.js";

export type RacpOperationRole = RacpRole | "authenticated";

/**
 * How a repeated request behaves (spec §6.2.2): `key` deduplicates on the
 * idempotency key, `natural` has no further effect when repeated, and `none`
 * is a read or high-frequency input.
 */
export type RacpIdempotency = "key" | "natural" | "none";

export type RacpOperationDefinition<
  Params extends Type.TSchema = Type.TSchema,
  Result extends Type.TSchema = Type.TSchema,
> = {
  role: RacpOperationRole;
  idempotency: RacpIdempotency;
  params: Params;
  result: Result;
};

/** One operation: the single source for its types, validation, docs and client method. */
export function defineOperation<Params extends Type.TSchema, Result extends Type.TSchema>(
  definition: RacpOperationDefinition<Params, Result>,
): RacpOperationDefinition<Params, Result> {
  return definition;
}
