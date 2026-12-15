import { describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_GLOBAL_INSTRUCTION_BYTES,
  MAX_MAX_GLOBAL_INSTRUCTION_BYTES,
  MIN_MAX_GLOBAL_INSTRUCTION_BYTES,
  normalizeMaxGlobalInstructionBytes,
} from "./instruction-settings.js";

describe("normalizeMaxGlobalInstructionBytes", () => {
  it("reads a missing or invalid value as the 32 KiB default", () => {
    for (const value of [
      undefined,
      null,
      "65536",
      0,
      MIN_MAX_GLOBAL_INSTRUCTION_BYTES - 1,
      MAX_MAX_GLOBAL_INSTRUCTION_BYTES + 1,
      65536.5,
      Number.NaN,
    ]) {
      expect(normalizeMaxGlobalInstructionBytes(value)).toBe(
        DEFAULT_MAX_GLOBAL_INSTRUCTION_BYTES,
      );
    }
  });

  it("keeps an integer inside the configured bounds", () => {
    expect(normalizeMaxGlobalInstructionBytes(MIN_MAX_GLOBAL_INSTRUCTION_BYTES)).toBe(
      MIN_MAX_GLOBAL_INSTRUCTION_BYTES,
    );
    expect(normalizeMaxGlobalInstructionBytes(96 * 1024)).toBe(96 * 1024);
    expect(normalizeMaxGlobalInstructionBytes(MAX_MAX_GLOBAL_INSTRUCTION_BYTES)).toBe(
      MAX_MAX_GLOBAL_INSTRUCTION_BYTES,
    );
  });
});
