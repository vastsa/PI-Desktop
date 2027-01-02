import { describe, expect, it } from "vitest";

import { TerminalService } from "./terminal.js";

function createFakePty() {
  const spawned: Array<{
    pid: number;
    killed: boolean;
    emitData: (data: string) => void;
    emitExit: (code: number) => void;
  }> = [];
  let nextPid = 1000;
  return {
    spawned,
    module: {
      spawn() {
        let onData: ((data: string) => void) | undefined;
        let onExit: ((event: { exitCode: number }) => void) | undefined;
        const entry = {
          pid: ++nextPid,
          killed: false,
          emitData: (data: string) => onData?.(data),
          emitExit: (code: number) => onExit?.({ exitCode: code }),
        };
        spawned.push(entry);
        return {
          pid: entry.pid,
          write() {},
          resize() {},
          kill() {
            entry.killed = true;
          },
          onData(listener: (data: string) => void) {
            onData = listener;
            return { dispose() {} };
          },
          onExit(listener: (event: { exitCode: number }) => void) {
            onExit = listener;
            return { dispose() {} };
          },
        };
      },
    },
  };
}

describe("TerminalService", () => {
  it("enforces maxPerSession across concurrent open calls", async () => {
    const pty = createFakePty();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const service = new TerminalService({
      pty: pty.module,
      sessionRoot: async () => {
        await gate;
        return "/tmp/work";
      },
      maxPerSession: 1,
      log: () => undefined,
    });
    const sink = { output: () => undefined, exit: () => undefined };
    const first = service.open("s1", { cols: 80, rows: 24 }, sink);
    const second = service.open("s1", { cols: 80, rows: 24 }, sink);
    release();

    const [a, b] = await Promise.allSettled([first, second]);
    expect(a.status).toBe("fulfilled");
    expect(b.status).toBe("rejected");
    expect((b as PromiseRejectedResult).reason).toMatchObject({ code: "RATE_LIMITED" });
    expect(pty.spawned).toHaveLength(1);
  });

  it("closes only the deleted session's terminals and replays buffered output", async () => {
    const pty = createFakePty();
    const service = new TerminalService({
      pty: pty.module,
      sessionRoot: async () => "/tmp/work",
      log: () => undefined,
    });
    const received: string[] = [];
    const sink = {
      output: (data: string) => received.push(Buffer.from(data, "base64").toString("utf8")),
      exit: () => undefined,
    };
    const t1 = await service.open("s1", { cols: 80, rows: 24 }, sink);
    const t2 = await service.open("s2", { cols: 80, rows: 24 }, sink);
    pty.spawned[0]!.emitData("hello");
    expect(received).toEqual(["hello"]);

    const attached = await service.attach(t1.terminalId, sink);
    expect(Buffer.from(attached!.replay, "base64").toString("utf8")).toBe("hello");

    await service.closeSession("s1");
    expect(pty.spawned[0]!.killed).toBe(true);
    expect(pty.spawned[1]!.killed).toBe(false);
    expect(await service.attach(t1.terminalId, sink)).toBeNull();
    expect(await service.attach(t2.terminalId, sink)).not.toBeNull();
  });
});
