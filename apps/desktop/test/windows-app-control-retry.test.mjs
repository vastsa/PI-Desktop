import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import {
  isWindowsExecutableBlockedError,
  WindowsExecutableBlockedError,
} from "../electron/main/windows-app-control.ts";

const supervisorSource = readFileSync(
  new URL("../../../packages/host-runtime/src/runtime-supervisor.ts", import.meta.url),
  "utf8",
);
const supervisorOutput = ts.transpileModule(supervisorSource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const supervisorModule = { exports: {} };
new Function("exports", "module", supervisorOutput)(supervisorModule.exports, supervisorModule);
const { RuntimeSupervisor } = supervisorModule.exports;

const lifecycleSource = readFileSync(
  new URL("../electron/main/runtime/lifecycle.ts", import.meta.url),
  "utf8",
);
const lifecycleAst = ts.createSourceFile("lifecycle.ts", lifecycleSource, ts.ScriptTarget.Latest, true);
const lifecycleDeclaration = lifecycleAst.statements.find(
  (node) => ts.isFunctionDeclaration(node) && node.name?.text === "createRuntimeLifecycle",
);
const startHostNamedDeclaration = lifecycleDeclaration.body.statements
  .filter(ts.isVariableStatement)
  .flatMap((statement) => [...statement.declarationList.declarations])
  .find((declaration) => declaration.name.getText(lifecycleAst) === "startHostNamed");
const startHostNamedFactory = ts.transpileModule(
  `const startHostNamed = ${startHostNamedDeclaration.initializer.getText(lifecycleAst)};\nreturn startHostNamed;`,
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
).outputText;

function loadStartHostNamed(dependencies) {
  return new Function(...Object.keys(dependencies), startHostNamedFactory)(...Object.values(dependencies));
}

test("uncorrelated Windows spawn failures stay neutral and the supervisor retries", async () => {
  const spawnFailure = new Error(
    "host-core process error: spawn C:\\Program Files\\PI-Desktop\\resources\\bin\\pi-desktop-host-core.exe UNKNOWN",
  );
  const executablePath = "C:\\Program Files\\PI-Desktop\\resources\\bin\\pi-desktop-host-core.exe";
  const logs = [];
  const events = [];
  let startAttempts = 0;
  let evidenceOptions;
  const startHostNamed = loadStartHostNamed({
    process: { platform: "win32" },
    Date: { now: () => 1_765_000_000_000 },
    startHost: async () => {
      startAttempts += 1;
      if (startAttempts === 1) throw spawnFailure;
    },
    isWindowsSpawnBlocked: () => true,
    resolveHostBinary: () => executablePath,
    findCodeIntegrityBlockEvidence: async (options) => {
      evidenceOptions = options;
      return false;
    },
    WindowsExecutableBlockedError,
    ErrorCodes: { HOST_UNAVAILABLE: "HOST_UNAVAILABLE" },
    logger: { app: (...entry) => logs.push(entry) },
  });
  const supervisor = new RuntimeSupervisor({
    start: { host: startHostNamed, sidecar: async () => {} },
    isUnrecoverable: isWindowsExecutableBlockedError,
    onEvent: (event) => events.push(event),
    sleep: async () => {},
    now: () => 1_000,
  });

  await supervisor.superviseRestart("host");

  assert.equal(startAttempts, 2, "a failure without reliable policy evidence is retried");
  assert.equal(evidenceOptions.executablePath, executablePath);
  assert.equal(evidenceOptions.launchStartedAtMs, 1_765_000_000_000);
  assert.equal(logs[0]?.[2], "host spawn failed without policy evidence; recovery continues");
  assert.equal(events.some((event) => event.phase === "fatal"), false);
  assert.equal(events.filter((event) => event.phase === "restart_failed")[0]?.error, spawnFailure);
  assert.equal(events.at(-1)?.phase, "restarted");
});
