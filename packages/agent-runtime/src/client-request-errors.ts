/** An adapter refusing how the request or provider binding was configured,
 * e.g. "Custom fetch is not supported by the Google Generative AI adapter"
 * (issue #1072) or invalid Google thinking level mappings. */
export const UNSUPPORTED_ADAPTER_OPTION_PATTERN =
  /is not supported by the .{0,60}adapter|\b(?:unsupported google thinking level mapping|vertex ai requires a (?:project id|location)|invalid azure openai base url|azure openai base url is required|has no api implementation for|no api provider registered for api)\b/i;

export const TYPE_ERR_PREFIX = /^TypeError:/i;

const JS_ERRORS = [TypeError, RangeError, ReferenceError, URIError, EvalError] as const;

// Matches deterministic JS runtime errors even when wrapped by SDKs such as
// "Connection error.: <msg>" or flattened without Error.name by pi-ai.
const DETERMINISTIC_JS_RUNTIME_MESSAGE_PATTERN =
  /^(?:Connection error\.:\s*)?(?:(?:Range|Reference|URI|Eval)Error:|(?:TypeError:\s*)?(?:[a-z_$][\w$]* is not defined$|invalid url(?::|$|\s)))|\b(?:is not (?:a (?:function|constructor)|iterable)|cannot (?:(?:read|set) propert(?:y|ies) of (?:undefined|null)|destructure property\b.{0,120}\b(?:undefined|null)|convert undefined or null to object|access ['"][^'"]+['"] before initialization)|assignment to constant variable|maximum call stack size exceeded|converting circular structure to json|do not know how to serialize a bigint|failed to parse url|ERR_INVALID_URL|invalid (?:(?:time|count) value|(?:array|string) length)|uri malformed)\b/i;

export function jsRuntimeErrorName(value: unknown): string | undefined {
  if (!(value instanceof Error)) return undefined;
  const ctor = JS_ERRORS.find((C) => value instanceof C);
  if (ctor) return ctor.name;
  return JS_ERRORS.some((C) => C.name === value.name) ? value.name : undefined;
}

export function isDeterministicJsRuntimeError(
  runtimeSource: unknown,
  message: string,
): boolean {
  const name = jsRuntimeErrorName(runtimeSource);
  return (
    (name !== undefined && name !== "TypeError") ||
    DETERMINISTIC_JS_RUNTIME_MESSAGE_PATTERN.test(message)
  );
}
