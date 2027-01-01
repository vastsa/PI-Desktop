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
  if (process.argv[2] === "provider-import") {
    const { runProviderImport } = await import("./provider-import.js");
    process.exitCode = await runProviderImport(process.argv.slice(3));
    return;
  }
  if (process.argv[2] === "pair") {
    const { requestPairing } = await import("./admin-socket.js");
    const { uri, pairing } = await requestPairing(resolveDataDir(parseArgs(process.argv.slice(3))));
    if (!uri) {
      process.stderr.write("aiuo-host listens on this machine only. Restart it with --host <address> to pair without SSH.\n");
      process.exitCode = 1;
      return;
    }
    process.stdout.write(`${uri}\n`);
    process.stderr.write(`Paste this code into Desktop: Settings > Remote hosts > Pair. It works once and expires at ${pairing.expiresAt}.\n`);
    return;
  }
  const args = parseArgs(process.argv.slice(2));
  if (args.help === true) {
    process.stdout.write(
      [
        "aiuo-host — headless AIUO Agent Host (RACP-WS)",
        "  pair                     print a single-use code for a running host",
        "  provider-import          import selected providers from SSH stdin",
        "",
        "  --data-dir <dir>          host data directory (default ~/.aiuo-host)",
        "  --port <n>                loopback port (default 0 = pick free)",
        "  --host <addr>             bind address (default 127.0.0.1); others accept encrypted clients only",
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
