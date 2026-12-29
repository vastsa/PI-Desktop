import { expect, it } from "vitest";

import { IPC } from "../protocol.js";
import { RACP_OPERATIONS } from "./operations/index.js";
import {
  CLIENT_CHANNELS,
  COVERED_CHANNELS,
  HOST_EVENT_TOPICS,
  LIVE_EVENT_CHANNELS,
  LOCAL_EVENT_CHANNELS,
  PENDING_CHANNELS,
  RETIRED_CHANNELS,
  SESSION_EVENT_CHANNELS,
  SHELL_CHANNELS,
} from "./parity.js";

/** Lower this when channels gain an operation. Raising it needs a decision (ADR racp-unified-control). */
const MAX_PENDING_CHANNELS = 135;

it("classifies every IPC channel exactly once", () => {
  const invoke = [
    ...Object.keys(COVERED_CHANNELS), ...Object.keys(PENDING_CHANNELS), ...CLIENT_CHANNELS, ...SHELL_CHANNELS, ...RETIRED_CHANNELS,
  ];
  expect(invoke.sort()).toEqual(Object.keys(IPC.invoke).sort());
  const events = [...Object.keys(HOST_EVENT_TOPICS), ...SESSION_EVENT_CHANNELS, ...LIVE_EVENT_CHANNELS, ...LOCAL_EVENT_CHANNELS];
  expect(events.sort()).toEqual(Object.keys(IPC.event).sort());
});

it("only shrinks the pending list and keeps the excluded channels fixed", () => {
  expect(Object.keys(PENDING_CHANNELS).length).toBeLessThanOrEqual(MAX_PENDING_CHANNELS);
  expect(SHELL_CHANNELS).toHaveLength(28);
  expect(RETIRED_CHANNELS).toHaveLength(6);
  for (const operation of Object.values(PENDING_CHANNELS)) expect(operation).toMatch(/^[a-z][a-zA-Z]*\/[a-z][a-zA-Z]*$/);
  for (const operation of Object.values(COVERED_CHANNELS)) expect(RACP_OPERATIONS).toHaveProperty([operation]);
});
