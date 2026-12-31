/** Stands in for a saved environment or header value wherever a record leaves the Host. ASCII, as header fields require. */
export const REDACTED_VALUE = "********";

type Values = Record<string, string>;
/** The parts of an MCP server that hold credentials, and what they are sent to. */
export type CredentialedServer = { transport?: string; command?: string; url?: string; env?: Values; headers?: Values };

const redact = (values: Values): Values => Object.fromEntries(Object.keys(values).map((name) => [name, values[name] ? REDACTED_VALUE : ""]));

/** Names stay readable; values do not leave the Host. */
export function redactServer<T extends CredentialedServer>(server: T): T {
  return {
    ...server,
    ...(server.env ? { env: redact(server.env) } : {}),
    ...(server.headers ? { headers: redact(server.headers) } : {}),
  };
}

const origin = (url: string | undefined): string | null => {
  try {
    return new URL(url ?? "").origin;
  } catch {
    return null;
  }
};

/**
 * Put saved values back into a server a remote client edited. `null` when one
 * is unknown or the server is no longer the same: a saved value never goes to
 * another address or program.
 */
export function restoreServer<T extends CredentialedServer>(incoming: T, saved: CredentialedServer | undefined): T | null {
  const kept = [incoming.env, incoming.headers].some((values) => Object.values(values ?? {}).includes(REDACTED_VALUE));
  if (!kept) return incoming;
  const same = saved && (saved.transport === "http"
    ? incoming.transport === "http" && origin(saved.url) !== null && origin(incoming.url) === origin(saved.url)
    : incoming.transport === saved.transport && incoming.command === saved.command);
  if (!same) return null;
  let complete = true;
  const restore = (values: Values, from: Values | undefined): Values => Object.fromEntries(Object.entries(values).map(([name, value]) => {
    if (value !== REDACTED_VALUE) return [name, value];
    const known = from && Object.hasOwn(from, name) ? from[name] : undefined;
    if (known === undefined) complete = false;
    return [name, known ?? ""];
  }));
  const result = {
    ...incoming,
    ...(incoming.env ? { env: restore(incoming.env, saved.env) } : {}),
    ...(incoming.headers ? { headers: restore(incoming.headers, saved.headers) } : {}),
  };
  return complete ? result : null;
}
