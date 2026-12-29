import { flushSync } from "react-dom";
import { api } from "../../apps/desktop/src/lib/api";
import { goalsApi } from "../../apps/desktop/src/features/goals/goals-api";
import { modesApi } from "../../apps/desktop/src/features/modes/modes-api";
import { slotRegistry } from "../../apps/desktop/src/plugins/renderer-slots/registry";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";
import { assert, row, session, transcriptLongHistoryProbe, until } from "./transcript-long-history";
import { body, histories } from "./slot-history-data.mjs";

async function fixture(data) {
  const messages = Array.from({ length: data.count }, (_, index) => row(
    `${data.id}-${index}`, index % 2 ? "assistant" : "user", body(data, index),
    index === data.count - 1 ? { status: "streaming" } : {},
  ));
  const bytes = new TextEncoder().encode(JSON.stringify(messages.map((message) => message.content)));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const hash = Array.from(digest, (value) => value.toString(16).padStart(2, "0")).join("");
  assert(hash === data.sha256 && data.tokens > 1_000_000, `recount o200k_base for ${data.id}`);
  const item = session(data.id, messages);
  item.summary.title = `${data.id} · ${data.count.toLocaleString("en-US")} rows · ${data.tokens.toLocaleString("en-US")} tokens`;
  return item;
}

function observeSubscriptions() {
  const counts = { live: 0, notifications: 0 };
  function observe(target, method, index) {
    const subscribe = target?.[method];
    if (!subscribe) return;
    target[method] = (...args) => {
      const listener = args[index];
      args[index] = () => { counts.notifications++; listener(); };
      const remove = subscribe.apply(target, args);
      counts.live++;
      return () => { counts.live--; remove(); };
    };
  }
  observe(slotRegistry, "subscribe", 0);
  observe(slotRegistry, "subscribeSlot", 1);
  observe(slotRegistry, "subscribeTriggers", 0);
  observe(slotRegistry.demand, "subscribe", 0);
  return counts;
}

function measureChurn(counts) {
  const card = { slot: "toolCard", toolName: "unused", component: () => null };
  const cycle = () => flushSync(() => slotRegistry.register("bench.unused", card, ["unused"])());
  for (let warm = 0; warm < 20; warm++) cycle();
  const before = counts.notifications;
  const pairs = 100;
  const samplesMs = Array.from({ length: 15 }, () => {
    const start = performance.now();
    for (let index = 0; index < pairs; index++) cycle();
    return performance.now() - start;
  });
  const perPair = (counts.notifications - before) / (pairs * samplesMs.length);
  assert(perPair > 0, "registration instrumentation did not observe the tool catalog");
  return { pairs, samplesMs, notificationsPerPair: perPair };
}

async function run() {
  api.getTodos = async (sessionId) => ({ sessionId, revision: 0, updatedAt: 0, todos: [] });
  api.backgroundTasksList = async () => ({ tasks: [] });
  goalsApi.get = async () => null;
  modesApi.getRun = async () => null;
  const sessions = await Promise.all(histories.map(fixture));
  const counts = observeSubscriptions();
  const empty = [];
  let example;
  await transcriptLongHistoryProbe({ sessions, async run(driver) {
    for (const item of sessions) {
      await driver.select(item);
      await driver.stream(item, " First, check the input.");
      const listeners = counts.live;
      const mountedRows = driver.host.querySelectorAll(".message-row").length;
      assert(mountedRows > 0 && mountedRows < 150, `mounted ${mountedRows} rows`);
      const work = measureChurn(counts);
      await driver.settled();
      assert(counts.live === listeners, "registration churn leaked subscriptions");
      if (SLOT_CANDIDATE) {
        const current = slotRegistry.stats();
        assert(listeners === current.listeners + current.demandListeners, "subscription counters disagree");
        assert(listeners > 0 && listeners <= 10 && work.notificationsPerPair === 2,
          `empty-slot budget exceeded: ${listeners} listeners, ${work.notificationsPerPair} notifications`);
      }
      empty.push({ id: item.summary.id, listeners, mountedRows, ...work });
    }
    if (SLOT_CANDIDATE) {
      const { exerciseExample } = await import("./slot-history-example.mjs");
      example = await exerciseExample(driver, sessions, counts);
    }
    assert(useAppStore.getState().messages.length > 10000, "lost loaded history");
  } });
  await until(() => counts.live === 0, "all slot subscriptions released", () => counts);
  return { empty, example, listenersAfterUnmount: counts.live };
}

const wheel = Promise.withResolvers();
const ready = Promise.withResolvers();
const resume = Promise.withResolvers();
globalThis.requestWheel = wheel.resolve;
globalThis.captureExample = () => { ready.resolve(true); return resume.promise; };
globalThis.beginBenchmark = () => {
  const result = run();
  globalThis.waitForCapture = () => Promise.race([ready.promise, result.then(() => false)]);
  globalThis.finishBenchmark = () => { resume.resolve(); return result; };
  return Promise.race([wheel.promise, result.then(() => null)]);
};
