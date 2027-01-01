import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import {
  classifyIpLiteral,
  classifyProxyRoute,
  isAcceptableUserEndpointAddress,
  isCloudMetadataAddress,
  isProxyFakeIpAddress,
  isUserSuppliedHostname,
  type PublicNetworkRoute,
} from "@pi-desktop/shared";
import { Agent, fetch as fetchPinned } from "undici";

export const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
export type ImageDownloadOptions = {
  /** Explicitly permits router/TUN benchmark fake-IP answers. */
  allowFakeIp?: boolean;
  /** Proxy-aware transport used when a URL routes through a proxy or allowed fake-IP. */
  fetchImpl?: typeof fetch;
  /** Session proxy decision for the download URL (`Session.resolveProxy`). */
  routeImpl?: (url: string) => Promise<string>;
};
export function imageError(code: string): Error & { errorCode: string } {
  return Object.assign(new Error(code), { errorCode: code });
}

/** An image host can fail after generation succeeded; never expose transport details. */
function throwDownloadFailure(error: unknown, signal: AbortSignal): never {
  signal.throwIfAborted();
  if (error && typeof error === "object" && "errorCode" in error &&
    (error.errorCode === "IMAGE_TOO_LARGE" || error.errorCode === "IMAGE_EMPTY_RESPONSE" ||
      error.errorCode === "IMAGE_DOWNLOAD_FAILED")) throw error;
  // The generation fetch wrapper can also throw IMAGE_AUTH_FAILED or
  // IMAGE_HTTP_*. Those describe this download, not the generation account.
  throw imageError("IMAGE_DOWNLOAD_FAILED");
}

export async function boundedBytes(
  response: Pick<Response, "headers" | "body">,
  max: number,
): Promise<Uint8Array> {
  if (Number(response.headers.get("content-length")) > max) {
    await response.body?.cancel();
    throw imageError("IMAGE_TOO_LARGE");
  }
  if (!response.body) throw imageError("IMAGE_EMPTY_RESPONSE");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.length;
      if (size > max) throw imageError("IMAGE_TOO_LARGE");
      chunks.push(part.value);
    }
    return Buffer.concat(chunks);
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}

/**
 * Whether a resolved address may be dialed for a generated image.
 *
 * The URL comes from the image provider's own response, but the provider is an
 * endpoint the user configured, and a self-hosted one (ComfyUI, SD-WebUI) hands
 * back its own LAN address. Judging it by the third-party rule made those setups
 * unusable, so loopback, RFC1918, CGNAT, link-local, ULA and site-local are all
 * reachable here, and the address classes are taken from `@pi-desktop/shared`
 * rather than re-derived so they cannot drift. Cloud metadata stays refused on
 * every input, as do the classes that name no destination at all (unspecified,
 * multicast, reserved, documentation, benchmark — a fake-IP answer is a proxy
 * placeholder, not a host this process dials).
 */
export function publicImageAddress(
  address: string,
  route: PublicNetworkRoute = "direct",
): boolean {
  if (typeof address !== "string" || !address) return false;
  if (isCloudMetadataAddress(address)) return false;
  return isAcceptableUserEndpointAddress(address, classifyIpLiteral(address), route);
}

type DownloadRouteDecision = {
  route: PublicNetworkRoute;
  /** True when Chromium's proxy list names at least one proxy chain. */
  usesProxy: boolean;
};

async function resolveDownloadRoute(
  url: string,
  routeImpl?: (url: string) => Promise<string>,
): Promise<DownloadRouteDecision> {
  if (!routeImpl) return { route: "unknown", usesProxy: false };
  let raw: string;
  try {
    raw = await routeImpl(url);
  } catch {
    return { route: "unknown", usesProxy: false };
  }
  const route = classifyProxyRoute(raw);
  if (route === "proxied") return { route, usesProxy: true };
  if (route === "direct") return { route, usesProxy: false };
  // A PAC rule such as `PROXY 127.0.0.1:7890; DIRECT` stays `unknown` for
  // address relaxation (ADR 0272), but still routes through the proxy first.
  if (typeof raw === "string") {
    const entries = raw.split(";").map((entry) => entry.trim()).filter(Boolean);
    let hasProxy = false;
    let valid = entries.length > 0;
    for (const entry of entries) {
      if (/^DIRECT$/i.test(entry)) continue;
      if (classifyProxyRoute(entry) === "proxied") {
        hasProxy = true;
        continue;
      }
      valid = false;
      break;
    }
    if (valid && hasProxy) return { route: "unknown", usesProxy: true };
  }
  return { route: "unknown", usesProxy: false };
}

async function downloadViaFetch(
  url: URL,
  signal: AbortSignal,
  fetchImpl?: typeof fetch,
): Promise<Uint8Array> {
  try {
    const response = await (fetchImpl ?? fetch)(url, {
      signal,
      redirect: "error",
    });
    if (!response.ok) throw imageError("IMAGE_DOWNLOAD_FAILED");
    return await boundedBytes(response, MAX_IMAGE_BYTES);
  } catch (error) {
    throwDownloadFailure(error, signal);
  }
}

/**
 * Download a generated image URL; never forward provider headers or redirects.
 *
 * Plain `http` and any port are accepted because the realistic target is a
 * self-hosted generator on the user's own machine or LAN, where TLS and port
 * 443 are the exception. Direct routes pin the checked DNS answer to the
 * connection; when the session resolves a proxy route (system, custom, or PAC)
 * or an explicitly opted-in fake-IP answer applies, the download uses the
 * proxy-aware `fetchImpl` so it obeys the configured proxy instead of dialing
 * the destination IP directly.
 */
export async function downloadGeneratedImage(
  raw: string,
  signal: AbortSignal,
  options: ImageDownloadOptions = {},
): Promise<Uint8Array> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw imageError("IMAGE_INVALID_URL");
  }
  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username ||
    url.password
  ) {
    throw imageError("IMAGE_INVALID_URL");
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  if (!isUserSuppliedHostname(hostname)) {
    throw imageError("IMAGE_UNSAFE_URL");
  }
  const { route, usesProxy } = await resolveDownloadRoute(url.href, options.routeImpl);
  signal.throwIfAborted();
  let answers: LookupAddress[];
  try {
    answers = await lookup(hostname, { all: true });
  } catch {
    signal.throwIfAborted();
    if (route === "proxied") {
      return await downloadViaFetch(url, signal, options.fetchImpl);
    }
    throw imageError("IMAGE_DOWNLOAD_FAILED");
  }
  signal.throwIfAborted();
  if (!answers.length) {
    if (route === "proxied") {
      return await downloadViaFetch(url, signal, options.fetchImpl);
    }
    throw imageError("IMAGE_UNSAFE_URL");
  }
  const hasUnsafeAddress = answers.some((answer) => !publicImageAddress(answer.address, route));
  const hasFakeIp = answers.some((answer) => hasFakeIpAddress(answer.address));
  const onlyFakeIp = answers.length > 0 && answers.every((answer) => hasFakeIpAddress(answer.address));
  if (
    hasUnsafeAddress && !(options.allowFakeIp === true && hasFakeIp && onlyFakeIp)
  )
    throw imageError("IMAGE_UNSAFE_URL");
  if (usesProxy || (options.allowFakeIp === true && hasFakeIp)) {
    return await downloadViaFetch(url, signal, options.fetchImpl);
  }
  const address = answers[0];
  const dispatcher = new Agent({
    connect: {
      lookup: (_name, options, callback) => {
        if (options.all) callback(null, [address]);
        else callback(null, address.address, address.family);
      },
    },
  });
  try {
    const response = await fetchPinned(url, { signal, redirect: "error", dispatcher });
    if (!response.ok) throw imageError("IMAGE_DOWNLOAD_FAILED");
    return await boundedBytes(response as unknown as Response, MAX_IMAGE_BYTES);
  } catch (error) {
    throwDownloadFailure(error, signal);
  } finally {
    await dispatcher.destroy();
  }
}

function hasFakeIpAddress(address: string): boolean {
  return isProxyFakeIpAddress(classifyIpLiteral(address));
}

export function generatedImageType(bytes: Uint8Array): { mimeType: string; extension: string } {
  const data = Buffer.from(bytes);
  if (data.length > MAX_IMAGE_BYTES) throw imageError("IMAGE_TOO_LARGE");
  if (
    data.length >= 24 &&
    data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) &&
    data.toString("ascii", 12, 16) === "IHDR"
  )
    return { mimeType: "image/png", extension: "png" };
  if (
    data.length > 4 &&
    data[0] === 255 &&
    data[1] === 216 &&
    data[2] === 255 &&
    data[data.length - 2] === 255 &&
    data[data.length - 1] === 217
  )
    return { mimeType: "image/jpeg", extension: "jpg" };
  if (
    data.length >= 16 &&
    data.toString("ascii", 0, 4) === "RIFF" &&
    data.toString("ascii", 8, 12) === "WEBP"
  )
    return { mimeType: "image/webp", extension: "webp" };
  throw imageError("IMAGE_INVALID_CONTENT");
}
