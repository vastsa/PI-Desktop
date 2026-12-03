import {
  readAppSourceSync,
  readMainModuleSync,
  readMainSourceSync,
} from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ARCH_MISMATCH_STATUS,
  DB_SCHEMA_TOO_NEW_STATUS,
  DbSchemaTooNewError,
  detectRuntimeArch,
  isDbSchemaTooNewError,
  normalizeMachineArch,
  parseSchemaTooNew,
  schemaTooNewOf,
} from "../electron/main/host-boot-diagnostics.ts";
import {
  findCodeIntegrityBlockEvidence,
  isWindowsExecutableBlockedError,
  isWindowsSpawnBlocked,
  WINDOWS_EXECUTABLE_BLOCKED_STATUS,
  WindowsExecutableBlockedError,
} from "../electron/main/windows-app-control.ts";

const desktopRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = join(desktopRoot, "../..");
const read = (rel) => readFileSync(join(desktopRoot, rel), "utf8");
const mainSrc = readMainSourceSync();
const lifecycleSrc = readMainModuleSync("runtime/lifecycle.ts");
const hostSrc = read("electron/main/host-process.ts");
const appSrc = readAppSourceSync();
const enSrc = readFileSync(join(repoRoot, "packages/i18n/src/locales/en/index.ts"), "utf8");
const zhSrc = readFileSync(join(repoRoot, "packages/i18n/src/locales/zh-CN/index.ts"), "utf8");

const HOST_CORE_LINE =
  "Error: database schema version 14 is newer than supported 13";

test("host-core's downgrade refusal is parsed from stderr", () => {
  assert.deepEqual(parseSchemaTooNew(HOST_CORE_LINE), { found: 14, supported: 13 });
  assert.deepEqual(
    parseSchemaTooNew(`2026-09-10T03:46:01Z ERROR ${HOST_CORE_LINE}\n`),
    { found: 14, supported: 13 },
  );
  assert.equal(parseSchemaTooNew("host-core exited"), null);
  assert.equal(parseSchemaTooNew(undefined), null);
});

test("the schema error keeps both numbers and is recognised in every shape", () => {
  const error = new DbSchemaTooNewError({ found: 14, supported: 13 });
  assert.equal(error.code, DB_SCHEMA_TOO_NEW_STATUS);
  assert.match(error.message, /schema 14/);
  assert.match(error.message, /supports 13/);
  assert.deepEqual(schemaTooNewOf(error), { found: 14, supported: 13 });
  assert.deepEqual(
    schemaTooNewOf({ code: DB_SCHEMA_TOO_NEW_STATUS, found: 9, supported: 8 }),
    { found: 9, supported: 8 },
  );
  assert.deepEqual(schemaTooNewOf(new Error(HOST_CORE_LINE)), { found: 14, supported: 13 });
  assert.equal(isDbSchemaTooNewError(new Error("host-core exited")), false);
  assert.equal(isDbSchemaTooNewError(null), false);
});

test("machine architectures normalise to Node's arch names", () => {
  assert.equal(normalizeMachineArch("x86_64"), "x64");
  assert.equal(normalizeMachineArch("AMD64"), "x64");
  assert.equal(normalizeMachineArch("aarch64"), "arm64");
  assert.equal(normalizeMachineArch("arm64"), "arm64");
  assert.equal(normalizeMachineArch("i686"), "ia32");
});

test("an Intel build under Rosetta is a mismatch; native builds are not", () => {
  const rosetta = detectRuntimeArch({
    platform: "darwin",
    processArch: "x64",
    machine: "x86_64",
    darwinTranslated: true,
  });
  assert.deepEqual(rosetta, {
    platform: "darwin",
    processArch: "x64",
    machineArch: "arm64",
    mismatch: true,
  });
  assert.equal(
    detectRuntimeArch({
      platform: "darwin",
      processArch: "x64",
      machine: "x86_64",
      darwinTranslated: false,
    }).mismatch,
    false,
  );
  assert.equal(
    detectRuntimeArch({
      platform: "darwin",
      processArch: "arm64",
      machine: "arm64",
      darwinTranslated: false,
    }).mismatch,
    false,
  );
  assert.equal(
    detectRuntimeArch({ platform: "linux", processArch: "x64", machine: "aarch64" }).mismatch,
    true,
  );
  assert.equal(
    detectRuntimeArch({ platform: "win32", processArch: "x64", machine: "x86_64" }).mismatch,
    false,
  );
  assert.equal(ARCH_MISMATCH_STATUS, "ARCH_MISMATCH");
});

test("a Windows spawn UNKNOWN block is recognised and named", () => {
  // Candidate signal only: Node's own spawn failure message. Child stderr or
  // generic unknown-error text must not count (#2744 review).
  assert.equal(isWindowsSpawnBlocked("win32", "spawn UNKNOWN"), true);
  assert.equal(isWindowsSpawnBlocked("win32", "spawn UNKNOWN ENOENT"), false);
  assert.equal(isWindowsSpawnBlocked("win32", "spawn ENOENT"), false);
  assert.equal(isWindowsSpawnBlocked("linux", "spawn UNKNOWN"), false);
  assert.equal(isWindowsSpawnBlocked("win32", "host-core process error: spawn UNKNOWN"), false);
  assert.equal(isWindowsSpawnBlocked("win32", ""), false);
  assert.equal(isWindowsSpawnBlocked("win32", undefined), false);

  const error = new WindowsExecutableBlockedError();
  assert.equal(error.code, WINDOWS_EXECUTABLE_BLOCKED_STATUS);
  assert.match(error.message, /Smart App Control|antivirus/);
  assert.doesNotMatch(error.message, /exclusion|install folder/, "no install-folder exclusion advice (#2744 review)");
  assert.match(error.message, /signed|administrator/, "points at signature/administrator checks instead");
  assert.equal(isWindowsExecutableBlockedError(error), true);
  assert.equal(
    isWindowsExecutableBlockedError({ code: WINDOWS_EXECUTABLE_BLOCKED_STATUS }),
    true,
  );
  assert.equal(isWindowsExecutableBlockedError(new Error("spawn UNKNOWN")), false);
  assert.equal(isWindowsExecutableBlockedError(null), false);
});

test("Code Integrity evidence gates the fatal branch", async () => {
  const now = () => Date.parse("2026-12-04T03:00:00.000Z");
  const actualPath = "C:\\Program Files\\PI-Desktop\\resources\\bin\\pi-desktop-host-core.exe";
  const xmlEvent = (time, processName) =>
    `<Event xmlns="http://schemas.microsoft.com/win/2004/08/events/event">` +
    `<System><TimeCreated SystemTime="${time}"/></System>` +
    `<EventData><Data Name="ProcessName">${processName}</Data></EventData></Event>`;
  const calls = [];
  const run = (cmd, args, opts, cb) => {
    calls.push([cmd, args.join(" ")]);
    if (calls.length === 1)
      cb(null, xmlEvent("2026-12-04T02:59:30.000Z", actualPath));
    else if (calls.length === 2) cb(new Error("no events"), "");
    else if (calls.length === 3)
      // Stale event: same install path but from a much earlier session.
      cb(null, xmlEvent("2026-12-03T09:00:00.000Z", actualPath));
    else if (calls.length === 4)
      // Same-named executable in a different install directory.
      cb(
        null,
        xmlEvent(
          "2026-12-04T02:59:30.000Z",
          "C:\\OtherApp\\pi-desktop-host-core.exe",
        ),
      );
    else if (calls.length === 5)
      // Recent but basename-only: cannot be correlated to an install location.
      cb(null, xmlEvent("2026-12-04T02:59:30.000Z", "pi-desktop-host-core.exe"));
    else cb(null, "");
  };
  const options = {
    platform: "win32",
    run,
    executablePath: actualPath,
    now,
    launchStartedAtMs: Date.parse("2026-12-04T02:59:00.000Z"),
  };
  const mapper = { mapDeviceVolume: () => "C:" };
  assert.equal(
    await findCodeIntegrityBlockEvidence(options),
    true,
    "a recent Code Integrity block event naming THIS executable path is evidence",
  );
  assert.match(calls[0][1], /CodeIntegrity/);
  assert.equal(
    await findCodeIntegrityBlockEvidence(options),
    false,
    "a failed log query is no evidence — the retry path stays",
  );
  assert.equal(
    await findCodeIntegrityBlockEvidence(options),
    false,
    "a stale same-path block event is no evidence for this launch",
  );
  assert.equal(
    await findCodeIntegrityBlockEvidence(options),
    false,
    "a same-named executable in another install directory is no evidence",
  );
  assert.equal(
    await findCodeIntegrityBlockEvidence(options),
    false,
    "a basename-only event cannot be correlated to this install",
  );
  assert.equal(
    await findCodeIntegrityBlockEvidence({ platform: "linux", run, now, executablePath: actualPath }),
    false,
  );
  // Volume-device spellings only correlate when the device volume is reliably
  // mapped to the same drive letter (#2744 review: preserve volume identity).
  assert.equal(
    await findCodeIntegrityBlockEvidence({
      ...options,
      mapDeviceVolume: undefined,
      run: (_c, _a, _o, cb) =>
        cb(
          null,
          xmlEvent(
            "2026-12-04T02:59:30.000Z",
            "\\Device\\HarddiskVolume3\\Program Files\\PI-Desktop\\resources\\bin\\pi-desktop-host-core.exe",
          ),
        ),
    }),
    false,
    "a device-volume spelling without a reliable mapping is no evidence",
  );
  assert.equal(
    await findCodeIntegrityBlockEvidence({
      ...options,
      ...mapper,
      run: (_c, _a, _o, cb) =>
        cb(
          null,
          xmlEvent(
            "2026-12-04T02:59:30.000Z",
            "\\Device\\HarddiskVolume3\\Program Files\\PI-Desktop\\resources\\bin\\pi-desktop-host-core.exe",
          ),
        ),
    }),
    true,
    "\\Device\\HarddiskVolumeN correlates when mapped to the same drive",
  );
  // Cross-drive counterexample (#2744 review): an identical relative suffix on
  // another drive is a different binary and must never be evidence.
  assert.equal(
    await findCodeIntegrityBlockEvidence({
      ...options,
      run: (_c, _a, _o, cb) =>
        cb(
          null,
          xmlEvent(
            "2026-12-04T02:59:30.000Z",
            "D:\\Program Files\\PI-Desktop\\resources\\bin\\pi-desktop-host-core.exe",
          ),
        ),
    }),
    false,
    "a same-suffix path on another drive is no evidence (volume identity)",
  );
  // Previous-launch counterexample (#2744 review): the same path, still inside
  // the 10-minute window, but from a launch BEFORE this attempt started.
  assert.equal(
    await findCodeIntegrityBlockEvidence({
      ...options,
      launchStartedAtMs: Date.parse("2026-12-04T02:59:50.000Z"),
      run: (_c, _a, _o, cb) =>
        cb(null, xmlEvent("2026-12-04T02:51:00.000Z", actualPath)),
    }),
    false,
    "a same-path event from the previous launch (9 min ago) is no evidence",
  );
  // No launch boundary: the correlation cannot be confirmed.
  assert.equal(
    await findCodeIntegrityBlockEvidence({
      ...options,
      launchStartedAtMs: undefined,
      run: (_c, _a, _o, cb) =>
        cb(null, xmlEvent("2026-12-04T02:59:30.000Z", actualPath)),
    }),
    false,
    "without a launch boundary nothing can be confirmed — keep the retry path",
  );
  // Without a resolvable executable path nothing can be correlated reliably.
  assert.equal(
    await findCodeIntegrityBlockEvidence({
      platform: "win32",
      run: (_c, _a, _o, cb) => cb(null, xmlEvent("2026-12-04T02:59:30.000Z", actualPath)),
      now,
      executablePath: null,
    }),
    false,
    "no reliable path correlation — keep the retry path",
  );
});

test("main stops restarting on a Windows block and pushes a named status", () => {
  // Only evidence-backed blocks reach the fatal naming: the lifecycle confirms
  // a Code Integrity event first and otherwise rethrows the neutral error, so
  // the supervisor's normal retry path stays (#2744 review).
  assert.match(lifecycleSrc, /if \(!isWindowsSpawnBlocked\(process\.platform, message\)\) throw error;/);
  assert.match(lifecycleSrc, /const launchStartedAtMs = Date\.now\(\);/);
  assert.match(
    lifecycleSrc,
    /const evidence = await findCodeIntegrityBlockEvidence\(\{\s*executablePath: hostCorePath,\s*launchStartedAtMs,\s*\}\);/,
    "evidence is anchored to this launch attempt's start time",
  );
  assert.match(lifecycleSrc, /if \(!evidence\)[\s\S]*?throw error;/);
  assert.match(lifecycleSrc, /throw new WindowsExecutableBlockedError\(\);/);
  assert.doesNotMatch(
    hostSrc,
    /isWindowsSpawnBlocked\(/,
    "diagnosis must not turn stderr or message text into a fatal block (#2744 review)",
  );
  const fatal = lifecycleSrc.slice(
    lifecycleSrc.indexOf("const fatalStatusFor ="),
    lifecycleSrc.indexOf("const supervisor = new RuntimeSupervisor("),
  );
  assert.match(fatal, /isWindowsExecutableBlockedError\(error\)/);
  assert.match(fatal, /message: WINDOWS_EXECUTABLE_BLOCKED_STATUS,/);
  assert.match(lifecycleSrc, /isWindowsExecutableBlockedError\(error\)/);
  const boot = lifecycleSrc.slice(lifecycleSrc.indexOf("const bootHostStatus ="));
  assert.match(boot, /status\.message = WINDOWS_EXECUTABLE_BLOCKED_STATUS;/);
  // Every host start goes through the evidence gate.
  assert.equal((lifecycleSrc.match(/await startHostNamed\(\);/g) || []).length, 3);
});

test("host-process turns the refusal into a typed error before glibc matching", () => {
  // The transport lives in @pi-desktop/host-runtime; the desktop only names
  // the refusals it can phrase, through the injected failure diagnosis.
  const body = hostSrc.slice(hostSrc.indexOf("export function diagnoseHostFailure("));
  const schemaAt = body.indexOf("parseSchemaTooNew(lastStderr)");
  const glibcAt = body.indexOf("glibcMissingSymbol(lastStderr)");
  assert.ok(schemaAt > 0 && glibcAt > 0);
  assert.ok(schemaAt < glibcAt, "schema refusal must be checked first");
  assert.match(body, /new DbSchemaTooNewError\(schema\)/);
  assert.match(hostSrc, /diagnoseFailure: diagnoseHostFailure,/);
});

test("main stops restarting on a schema refusal and pushes a named status", () => {
  // The restart policy lives in the shared RuntimeSupervisor; main only names
  // the two unrecoverable refusals and phrases their status for the renderer.
  const fatal = lifecycleSrc.slice(
    lifecycleSrc.indexOf("const fatalStatusFor ="),
    lifecycleSrc.indexOf("const supervisor = new RuntimeSupervisor("),
  );
  const schemaAt = fatal.indexOf("schemaTooNewOf(error)");
  const glibcAt = fatal.indexOf("isGlibcUnsupportedError(error)");
  assert.ok(schemaAt > 0 && schemaAt < glibcAt);
  assert.match(fatal.slice(schemaAt, glibcAt), /message: DB_SCHEMA_TOO_NEW_STATUS,\s*schema,\s*\};/);
  assert.match(
    lifecycleSrc,
    /isUnrecoverable: \(error\) =>\s*Boolean\(schemaTooNewOf\(error\)\)\s*\|\|\s*isGlibcUnsupportedError\(error\)/,
  );
  const boot = lifecycleSrc.slice(lifecycleSrc.indexOf("const bootHostStatus ="));
  assert.match(boot, /status\.message = DB_SCHEMA_TOO_NEW_STATUS;\s*status\.schema = schema;/);
  assert.match(boot, /status\.archMismatch = \{/);
  assert.match(mainSrc, /sendToRenderer\(IPC\.event\.hostStatus, bootHostStatus\(bootError\)\);/);
});

test("the renderer phrases both notices in every locale", () => {
  assert.match(appSrc, /backendDown\.message === "DB_SCHEMA_TOO_NEW"/);
  assert.match(appSrc, /t\("status\.dbSchemaTooNew", \{\s*found:/);
  assert.match(appSrc, /if \(status\.archMismatch\) setArchMismatch\(status\.archMismatch\);/);
  assert.match(appSrc, /t\("status\.archMismatch", \{/);
  assert.match(appSrc, /status\.archNames\.\$\{archMismatch\.platform\}\.\$\{archMismatch\.processArch\}/);
  for (const src of [enSrc, zhSrc]) {
    assert.match(src, /dbSchemaTooNew:\s*"[^"]*\{\{found\}\}[^"]*\{\{supported\}\}/);
    assert.match(src, /archMismatch:\s*"[^"]*\{\{buildArch\}\}[^"]*\{\{machineArch\}\}/);
    assert.match(src, /dismissArchMismatch: "/);
    assert.match(src, /darwin: \{ x64: "Intel", arm64: "Apple Silicon" \}/);
  }
});
