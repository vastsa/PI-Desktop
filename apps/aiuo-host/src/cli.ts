#!/usr/bin/env node
import { parseArgs, resolveConfig, resolveDataDir } from "./config.js";

/**
 * `aiuo-host [--data-dir <dir>] [--port <n>] [--pair] [--host-core <bin>] [--sidecar <entry>]`
 *
 * stdout carries exactly the lines a bootstrap script parses:
 *   AIUO_HOST_READY {"hostId":..,"port":..,"version":..}
 *   AIUO_HOST_PAIRING_TOKEN {"token":..,"expiresAt":..}   (with --pair)
 * Everything else is structured stderr.
 */
async function main(): Promise<void> {
  if (process.argv[2] === "--version" || process.argv[2] === "-v" || process.argv[2] === "version") {
    const { APP_VERSION } = await import("@pi-desktop/shared");
    process.stdout.write(`${APP_VERSION}\n`);
    return;
  }
  if (process.argv[2] === "check-update") {
    const checkArgs = parseArgs(process.argv.slice(3));
    if (checkArgs.help === true) {
      process.stdout.write("Usage: aiuo-host check-update [--channel stable|beta] [--json]\n");
      return;
    }
    const rawChannel = typeof checkArgs.channel === "string" ? checkArgs.channel.trim() : undefined;
    if (rawChannel && rawChannel !== "stable" && rawChannel !== "beta") {
      process.stderr.write("Invalid --channel value. Use stable or beta.\n");
      process.exitCode = 1;
      return;
    }
    const channel = rawChannel === "stable" || rawChannel === "beta" ? rawChannel : undefined;
    const { checkAiuoHostUpdate } = await import("./update-check.js");
    const result = await checkAiuoHostUpdate({
      ...(channel ? { channel } : {}),
      repo: process.env.AIUO_HOST_REPO,
    });
    if (checkArgs.json === true) {
      process.stdout.write(`${JSON.stringify(result)}\n`);
    } else if (result.status === "available" && result.availableVersion) {
      process.stdout.write(`Update available: v${result.currentVersion} -> v${result.availableVersion}\n`);
      process.stdout.write(`Release: ${result.releasesUrl}\n`);
      process.stdout.write("Upgrade: curl -fsSL https://raw.githubusercontent.com/vastsa/PI-Desktop/main/scripts/install-aiuo-host.sh | bash\n");
    } else if (result.status === "up-to-date") {
      process.stdout.write(`aiuo-host v${result.currentVersion} is up to date (${result.channel}).\n`);
    } else {
      process.stderr.write(`Update check failed: ${result.error ?? "unknown error"}\n`);
      process.exitCode = 1;
    }
    return;
  }
  if (process.argv[2] === "provider-import") {
    const { runProviderImport } = await import("./provider-import.js");
    process.exitCode = await runProviderImport(process.argv.slice(3));
    return;
  }
  if (process.argv[2] === "pair") {
    const pairArgs = parseArgs(process.argv.slice(3));
    if (pairArgs.help === true) {
      process.stdout.write("Usage: aiuo-host pair [--data-dir <dir>] [--url <https-url>]\n");
      return;
    }
    const rawUrl = typeof pairArgs.url === "string" && pairArgs.url.trim() !== ""
      ? pairArgs.url
      : typeof pairArgs["public-url"] === "string" && pairArgs["public-url"].trim() !== ""
        ? pairArgs["public-url"]
        : undefined;
    const { normalizePublicUrl, publicRacpEndpoint } = await import("@pi-desktop/shared");
    const publicUrl = rawUrl ? normalizePublicUrl(rawUrl) : undefined;
    if (rawUrl && !publicUrl) {
      process.stderr.write("Invalid --url value. Enter an HTTPS domain or URL (for example https://pi.example.com).\n");
      process.exitCode = 1;
      return;
    }
    const { requestPairing } = await import("./admin-socket.js");
    const { uri: issuedUri, pairing } = await requestPairing(resolveDataDir(pairArgs));
    if (!issuedUri) {
      process.stderr.write("aiuo-host listens on this machine only. Restart it with --public-url <https-url> or --host <address> to pair without SSH.\n");
      process.exitCode = 1;
      return;
    }
    let uri = issuedUri;
    if (publicUrl) {
      const { formatPairingUri, parsePairingUri } = await import("@pi-desktop/racp");
      const parsed = parsePairingUri(issuedUri);
      if (parsed) {
        const primary = publicRacpEndpoint(publicUrl);
        uri = formatPairingUri({ ...parsed, endpoints: [primary, ...parsed.endpoints.filter((endpoint) => endpoint !== primary)] });
      }
    }
    process.stdout.write(`${uri}\n`);
    process.stderr.write(`Scan or paste this code in the AIUO app or Desktop (Settings > Remote hosts > Pair). It works once and expires at ${pairing.expiresAt}.\n`);
    return;
  }
  const args = parseArgs(process.argv.slice(2));
  if (args.help === true) {
    process.stdout.write(
      [
        "aiuo-host — headless AIUO Agent Host (RACP-WS)",
        "  pair [--url <https-url>]  print a single-use code for a running host",
        "  check-update [--json]     check GitHub Releases for a newer aiuo-host version",
        "  provider-import          import selected providers from SSH stdin",
        "  --version, -v             print version and exit",
        "",
        "  --data-dir <dir>          host data directory (default ~/.aiuo-host)",
        "  --port <n>                loopback port (default 0 = pick free)",
        "  --host <addr>             bind address (default 127.0.0.1); others accept encrypted clients only",
        "  --public-url <https-url>  public HTTPS domain/URL (for example behind Cloudflare Tunnel)",
        "  --pair                    print a single-use pairing token at start",
        "  --pairing-lifetime-ms <n> pairing token lifetime (default 600000)",
        "  --host-core <path>        pi-desktop-host-core binary",
        "  --sidecar <path>          agent sidecar entry",
        "  --browse-root <dir>       folder-picker root (default home)",
        "  --log-level <level>       info | warn | error",
        "",
      ].join("\n"),
    );
    return;
  }
  const config = resolveConfig(args);
  const { startAiuoHost } = await import("./app.js");
  const app = await startAiuoHost(config);
  process.stdout.write(`AIUO_HOST_READY ${JSON.stringify({ hostId: app.hostId, host: app.address.host, port: app.address.port, version: (await import("@pi-desktop/shared")).APP_VERSION, pairingProtocol: 1 })}\n`);
  if (config.pair) {
    const pairing = await app.issuePairingToken(config.pairingLifetimeMs);
    process.stdout.write(`AIUO_HOST_PAIRING_TOKEN ${JSON.stringify(pairing)}\n`);
  }
  const stop = (signal: string) => {
    app.log("info", "signal received", { signal });
    setTimeout(() => process.exit(1), 10_000).unref();
    void app.stop().finally(() => process.exit(0));
  };
  process.once("SIGINT", () => stop("SIGINT"));
  process.once("SIGTERM", () => stop("SIGTERM"));
  process.on("unhandledRejection", (reason) => {
    app.log("error", "unhandled rejection", { error: reason instanceof Error ? reason.stack ?? reason.message : String(reason) });
  });
  process.on("uncaughtException", (error) => {
    app.log("error", "uncaught exception", { error: error.stack ?? error.message });
  });
}

main().catch((error) => {
  const code = (error as { errorCode?: string })?.errorCode ?? "INTERNAL";
  process.stderr.write(`${JSON.stringify({ ts: new Date().toISOString(), level: "error", channel: "aiuo-host", message: "aiuo-host failed to start", data: { code, error: error instanceof Error ? error.message : String(error) } })}\n`);
  process.stdout.write(`AIUO_HOST_FAILED ${JSON.stringify({ code })}\n`);
  process.exit(1);
});
