/**
 * Plugin egress policy.
 *
 * Reading a secret is only half of an exfiltration; the other half is an
 * outbound request. Permissions cannot express "read broadly but leak nothing",
 * so the host keeps a single per-plugin domain allowlist and enforces it at
 * every egress chokepoint it owns: the panel session, `pi.net.fetch`, and
 * remote MCP endpoints. Absent `manifest.net.domains`, a plugin gets no egress
 * at all — which is what makes a generous `fs.read` grant affordable.
 *
 * The one escape hatch is the `net.anyHost` permission: an install-time grant
 * that lifts the allowlist for every http(s)/ws(s) host except the cloud
 * metadata service, whose answers are instance credentials. It exists for
 * plugins whose endpoints the user types in (self-hosted servers), where no
 * manifest written ahead of time can name the hosts.
 */

/** Hostname, or `*.suffix` for "this domain and its subdomains". */
export type PluginNetDomain = string;

const HOSTNAME = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;

/** Hostnames cloud providers answer with instance credentials. */
const CLOUD_METADATA_HOSTS = new Set([
  "169.254.169.254",
  "metadata.google.internal",
  "metadata",
  "instance-data",
  "100.100.100.200",
  "fd00:ec2::254",
]);

/**
 * Whether an allowlist entry admits a loopback, link-local, or cloud metadata
 * host. Such an entry gives the plugin a path to local services and instance
 * credentials that the egress allowlist exists to keep it from, so tooling
 * warns about it; the entry itself stays valid because a plugin that talks to
 * a local daemon is a legitimate, if unusual, design.
 */
export function isLocalNetDomain(entry: string): boolean {
  const value = entry.trim().toLowerCase().replace(/\.$/, "");
  const bare = value.startsWith("*.") ? value.slice(2) : value;
  if (!bare) return false;
  if (bare === "localhost" || bare.endsWith(".localhost")) return true;
  if (bare === "0.0.0.0" || bare === "::1" || bare === "::") return true;
  if (CLOUD_METADATA_HOSTS.has(bare)) return true;
  const ipv4 = bare.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const first = Number(ipv4[1]);
    const second = Number(ipv4[2]);
    if (first === 127) return true;
    if (first === 169 && second === 254) return true;
    return false;
  }
  // IPv6 link-local (fe80::/10) and IPv4-mapped loopback.
  if (/^fe[89ab][0-9a-f]:/.test(bare)) return true;
  if (bare === "::ffff:127.0.0.1") return true;
  return false;
}

/**
 * Validate `manifest.net.domains`. Patterns are hostnames only: no scheme, no
 * port, no path, and no bare `*`. A plugin that genuinely needs arbitrary,
 * user-chosen hosts declares the `net.anyHost` permission instead — there is
 * no way to declare its way there.
 */
export function parseNetDomains(raw: unknown): {
  ok: boolean;
  domains?: string[];
  error?: string;
} {
  if (raw === undefined) return { ok: true, domains: [] };
  if (!Array.isArray(raw)) return { ok: false, error: "net.domains must be an array" };
  const domains: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string" || !entry.trim()) {
      return { ok: false, error: "net.domains entries must be non-empty strings" };
    }
    const value = entry.trim().toLowerCase();
    if (value === "*") {
      return { ok: false, error: 'net.domains must not contain "*"; list the hosts you call' };
    }
    if (/[:/?#]/.test(value)) {
      return {
        ok: false,
        error: `net.domains entry must be a bare hostname: ${entry}`,
      };
    }
    const bare = value.startsWith("*.") ? value.slice(2) : value;
    if (!bare || !HOSTNAME.test(bare)) {
      return { ok: false, error: `net.domains entry is not a valid hostname: ${entry}` };
    }
    if (!domains.includes(value)) domains.push(value);
  }
  return { ok: true, domains };
}

/** Match a hostname against one parsed allowlist entry. */
function matchesDomain(host: string, pattern: string): boolean {
  if (pattern.startsWith("*.")) {
    const suffix = pattern.slice(2);
    return host === suffix || host.endsWith(`.${suffix}`);
  }
  return host === pattern;
}

/** True when `host` is covered by the allowlist. An empty list allows nothing. */
export function isNetHostAllowed(host: string, domains: readonly string[]): boolean {
  const value = host.trim().toLowerCase().replace(/\.$/, "");
  if (!value) return false;
  return domains.some((pattern) => matchesDomain(value, pattern));
}

/**
 * True when a URL may be requested. Only http(s) is considered: other schemes
 * are decided by the caller, because what is safe differs per chokepoint (a
 * panel may load its own `file://` assets; `pi.net.fetch` may not).
 */
export function isNetUrlAllowed(url: string, domains: readonly string[]): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
  return isNetHostAllowed(parsed.hostname, domains);
}

/**
 * True when a WebSocket URL may be connected to. `ws`/`wss` are the same
 * decision as `http`/`https` for the host: the hostname still has to be in the
 * allowlist, and `ws://` is the plaintext form of `http://` rather than a
 * second, more permissive channel.
 */
export function isNetSocketUrlAllowed(url: string, domains: readonly string[]): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "wss:" && parsed.protocol !== "ws:") return false;
  return isNetHostAllowed(parsed.hostname, domains);
}

/**
 * Parse an IPv6 literal (with optional trailing dotted IPv4) into 8 16-bit groups.
 */
function parseIpv6Groups(host: string): number[] | undefined {
  if (!host.includes(":")) return undefined;
  const halves = host.split("::");
  if (halves.length > 2) return undefined;
  const hasCompression = halves.length === 2;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = hasCompression && halves[1] ? halves[1].split(":") : [];
  const tokens = [...head, ...tail];
  if (tokens.some((token) => !token)) return undefined;

  const expanded: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.includes(".")) {
      if (i !== tokens.length - 1) return undefined;
      const ipv4 = parseIpv4Octets(token);
      if (!ipv4) return undefined;
      expanded.push(
        (((ipv4[0]! << 8) | ipv4[1]!) >>> 0).toString(16),
        (((ipv4[2]! << 8) | ipv4[3]!) >>> 0).toString(16),
      );
    } else {
      expanded.push(token);
    }
  }

  if (hasCompression) {
    const fill = 8 - expanded.length;
    if (fill < 1) return undefined;
    expanded.splice(head.length, 0, ...Array.from({ length: fill }, () => "0"));
  } else if (expanded.length !== 8) {
    return undefined;
  }

  if (expanded.length !== 8) return undefined;
  const groups: number[] = [];
  for (const part of expanded) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return undefined;
    groups.push(parseInt(part, 16));
  }
  return groups;
}

function parseIpv4Octets(host: string): [number, number, number, number] | undefined {
  const match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!match) return undefined;
  const octets = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])] as const;
  if (octets.some((n) => n < 0 || n > 255)) return undefined;
  return [octets[0], octets[1], octets[2], octets[3]];
}

/**
 * Whether `host` is a cloud metadata endpoint. The `net.anyHost` grant never
 * reaches these: their answers are instance credentials, and wide egress
 * exists to keep a plugin from exfiltrating exactly that. A declared allowlist
 * entry keeps today's behavior — tooling warns about it, it stays valid.
 */
export function isMetadataNetHost(host: string): boolean {
  const raw = host.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!raw) return false;
  if (CLOUD_METADATA_HOSTS.has(raw)) return true;

  const directIpv4 = parseIpv4Octets(raw);
  if (directIpv4) {
    return directIpv4[0] === 169 && directIpv4[1] === 254;
  }

  const groups = parseIpv6Groups(raw);
  if (!groups) return false;

  // AWS EC2 IPv6 metadata endpoint fd00:ec2::254 in any compressed/expanded form.
  if (
    groups[0] === 0xfd00 &&
    groups[1] === 0x0ec2 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0 &&
    groups[6] === 0 &&
    groups[7] === 0x0254
  ) {
    return true;
  }

  // IPv4-mapped (::ffff:a.b.c.d / ::ffff:aabb:ccdd) and IPv4-compatible (::a.b.c.d / ::aabb:ccdd).
  const isZeroPrefix =
    groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0;
  if (isZeroPrefix && (groups[5] === 0xffff || groups[5] === 0)) {
    const first = (groups[6]! >> 8) & 0xff;
    const second = groups[6]! & 0xff;
    return first === 169 && second === 254;
  }
  return false;
}

/** What a plugin's egress decision needs: its allowlist plus the anyHost grant. */
export type PluginNetEgressGrant = {
  domains: readonly string[];
  anyHost?: boolean;
};

/**
 * `isNetUrlAllowed` with the `net.anyHost` escape hatch: the declared
 * allowlist wins first (unchanged semantics), then the grant admits any other
 * http(s) host except a cloud metadata endpoint. Unparseable input and
 * non-http schemes are refused either way.
 */
export function isNetUrlAllowedWithGrant(
  url: string,
  grant: PluginNetEgressGrant,
): boolean {
  if (isNetUrlAllowed(url, grant.domains)) return true;
  if (!grant.anyHost) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
  return !isMetadataNetHost(parsed.hostname);
}

/**
 * The socket half of the grant: same decision shape as
 * `isNetUrlAllowedWithGrant` over `ws`/`wss`.
 */
export function isNetSocketUrlAllowedWithGrant(
  url: string,
  grant: PluginNetEgressGrant,
): boolean {
  if (isNetSocketUrlAllowed(url, grant.domains)) return true;
  if (!grant.anyHost) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "wss:" && parsed.protocol !== "ws:") return false;
  return !isMetadataNetHost(parsed.hostname);
}
