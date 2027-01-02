import { expect, it } from "vitest";

import { IPC } from "../protocol.js";
import { RACP_OPERATIONS } from "./operations/index.js";
import {
  CLIENT_CHANNELS,
  COVERED_CHANNELS,
  HOST_EVENT_TOPICS,
  LIVE_EVENT_CHANNELS,
  LOCAL_EVENT_CHANNELS,
  RETIRED_CHANNELS,
  SESSION_EVENT_CHANNELS,
  SHELL_CHANNELS,
} from "./parity.js";

it("classifies every IPC channel exactly once", () => {
  const invoke = [
    ...Object.keys(COVERED_CHANNELS), ...CLIENT_CHANNELS, ...SHELL_CHANNELS, ...RETIRED_CHANNELS,
  ];
  expect(invoke.sort()).toEqual(Object.keys(IPC.invoke).sort());
  const events = [...Object.keys(HOST_EVENT_TOPICS), ...SESSION_EVENT_CHANNELS, ...LIVE_EVENT_CHANNELS, ...LOCAL_EVENT_CHANNELS];
  expect(events.sort()).toEqual(Object.keys(IPC.event).sort());
});

it("binds every covered channel and keeps the excluded ones fixed", () => {
  expect(SHELL_CHANNELS).toHaveLength(39);
  expect(SHELL_CHANNELS).toContain("pluginLauncherIcon");
  expect(RETIRED_CHANNELS).toHaveLength(6);
  for (const operation of Object.values(COVERED_CHANNELS)) expect(RACP_OPERATIONS).toHaveProperty([operation]);
});

/** What spends money, holds credentials, acts as the user or changes this installation (security spec §4.1). */
const OWNER_ONLY = /^(provider|modelConfig|setting|network|secret|jev|mcp|skill|subagent\/|agent\/|plugin|market|browser|browserCookie|device|configSync|remoteHost|update|storage|scheduled|projectGroup|project\/(register|browse|clone|remove|memory)|voice|workspace\/(tool|files|pluginFiles|resolveRef)|tools|session\/(delete$|revoke|import|replaceMessages)|worktree\/setupCommand)/;

it("keeps every sensitive operation with the owner", () => {
  const lowered = Object.entries(RACP_OPERATIONS).filter(([name, { role }]) => OWNER_ONLY.test(name) && role !== "owner").map(([name]) => name);
  expect(lowered).toEqual([]);
  // A viewer never changes anything: its operations are reads or its own subscription.
  const changing = Object.entries(RACP_OPERATIONS).filter(([, { role, idempotency }]) => role === "viewer" && idempotency !== "none").map(([name]) => name);
  expect(changing.sort()).toEqual(["events/ack", "events/unsubscribe"]);
});
