import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ENABLE_REACT_PERF_MEASURES_FLAG,
  installDevReactMeasureGuard,
  isReactDevToolsMeasure,
} from "../src/lib/dev-react-measure-guard.ts";

function createFakePerformance() {
  const calls = [];
  const fake = {
    measure(...args) {
      calls.push({ receiver: this, args });
      return { name: args[0], argsCount: args.length };
    },
  };
  return { fake, calls };
}

describe("isReactDevToolsMeasure", () => {
  it("matches React 19 Components and Scheduler DevTools measures", () => {
    assert.equal(
      isReactDevToolsMeasure("\u200bChatTranscript", {
        start: 1,
        end: 2,
        detail: { devtools: { track: "Components \u269b", properties: [] } },
      }),
      true,
    );
    assert.equal(
      isReactDevToolsMeasure("Mount", {
        start: 1,
        end: 2,
        detail: { devtools: { track: "Components \u269b" } },
      }),
      true,
    );
    assert.equal(
      isReactDevToolsMeasure("Recovered", {
        start: 1,
        end: 2,
        detail: {
          devtools: {
            track: "Blocking",
            trackGroup: "Scheduler \u269b",
          },
        },
      }),
      true,
    );
  });

  it("ignores non-React performance.measure calls", () => {
    assert.equal(isReactDevToolsMeasure("app-work", "start"), false);
    assert.equal(
      isReactDevToolsMeasure("custom", {
        start: 0,
        end: 10,
        detail: { custom: true },
      }),
      false,
    );
    assert.equal(
      isReactDevToolsMeasure("\u200bcustom-without-devtools", {
        start: 0,
        end: 10,
      }),
      false,
    );
    assert.equal(isReactDevToolsMeasure("plain"), false);
  });
});

describe("installDevReactMeasureGuard", () => {
  it("suppresses React DevTools measures while passing through regular measures", () => {
    const { fake, calls } = createFakePerformance();
    const restore = installDevReactMeasureGuard(fake, {});
    try {
      const skipped1 = fake.measure("\u200bTranscriptBody", {
        start: 0,
        end: 5,
        detail: { devtools: { track: "Components \u269b", properties: [["a", "b"]] } },
      });
      const skipped2 = fake.measure("Mount", {
        start: 0,
        end: 5,
        detail: { devtools: { track: "Components \u269b" } },
      });
      const skipped3 = fake.measure("Errored", {
        start: 0,
        end: 5,
        detail: { devtools: { trackGroup: "Scheduler \u269b" } },
      });
      assert.equal(skipped1, undefined);
      assert.equal(skipped2, undefined);
      assert.equal(skipped3, undefined);
      assert.equal(calls.length, 0);

      const kept1 = fake.measure("app-work", "start-mark", "end-mark");
      const kept2 = fake.measure("custom", {
        start: 1,
        end: 2,
        detail: { custom: true },
      });
      assert.deepEqual(kept1, { name: "app-work", argsCount: 3 });
      assert.deepEqual(kept2, { name: "custom", argsCount: 2 });
      assert.equal(calls.length, 2);
      assert.equal(calls[0].receiver, fake);
      assert.deepEqual(calls[0].args, ["app-work", "start-mark", "end-mark"]);
      assert.deepEqual(calls[1].args, [
        "custom",
        { start: 1, end: 2, detail: { custom: true } },
      ]);
    } finally {
      restore();
    }
  });

  it("allows opting in to React DevTools measures via the global flag", () => {
    const { fake, calls } = createFakePerformance();
    const env = { [ENABLE_REACT_PERF_MEASURES_FLAG]: true };
    const restore = installDevReactMeasureGuard(fake, env);
    try {
      const result = fake.measure("\u200bChatTranscript", {
        start: 0,
        end: 5,
        detail: { devtools: { track: "Components \u269b" } },
      });
      assert.deepEqual(result, { name: "\u200bChatTranscript", argsCount: 2 });
      assert.equal(calls.length, 1);
    } finally {
      restore();
    }
  });

  it("is idempotent and restores the original measure function", () => {
    const { fake, calls } = createFakePerformance();
    const original = fake.measure;
    const restoreFirst = installDevReactMeasureGuard(fake, {});
    const wrapped = fake.measure;
    const restoreSecond = installDevReactMeasureGuard(fake, {});

    assert.equal(restoreFirst, restoreSecond);
    assert.equal(fake.measure, wrapped);
    assert.notEqual(wrapped, original);

    restoreFirst();
    assert.equal(fake.measure, original);

    fake.measure("\u200bAfterRestore", {
      start: 0,
      end: 5,
      detail: { devtools: { track: "Components \u269b" } },
    });
    assert.equal(calls.length, 1);
  });
});
