// The card no longer depends on a message marker: any thread whose `todo`
// replay still has an unfinished task has a plan, and the scan is resumable.
// These tests drive the real scan with a fake event log.
import { beforeEach, describe, expect, it } from "bun:test";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { clearThreadCache, evictThreadCache, markThreadGone, snapshotForThread } from "./snapshot";

type Args = Record<string, unknown>;

interface Row {
  seq: number;
  type: string;
  data: unknown;
}

interface ListArgs {
  threadId: string;
  limit?: string;
  afterSeq?: string;
  types?: readonly string[];
}

interface Faults {
  /** Refuse any page whose limit is above this. */
  failAbove?: number;
  /** Refuse any page that starts at or past this sequence. */
  failFrom?: number;
  /** Answer with rows that never move the cursor. */
  stuck?: boolean;
  /** Hold every answer until this resolves. */
  gate?: Promise<void>;
  /** The thread does not exist: every read is a 404. */
  missing?: boolean;
}

function todo(seq: number, args: Args): Row {
  return {
    seq,
    type: "item/completed",
    data: { item: { type: "toolCall", tool: "todo", status: "completed", arguments: args } },
  };
}

function message(seq: number): Row {
  return { seq, type: "item/completed", data: { item: { type: "agentMessage", id: `m${seq}`, text: `m${seq}` } } };
}

/** `count` rows, with `specials` dropping a todo call at the given sequence. */
function log(count: number, specials: ReadonlyMap<number, Args> = new Map()): Row[] {
  const rows: Row[] = [];
  for (let seq = 1; seq <= count; seq += 1) {
    const args = specials.get(seq);
    rows.push(args ? todo(seq, args) : message(seq));
  }
  return rows;
}

const STUCK_ROW: Row = { seq: 5, type: "item/completed", data: { item: { type: "agentMessage", id: "m", text: "m" } } };

function fakeBb(rows: Row[], faults: Faults = {}) {
  const calls: ListArgs[] = [];
  const warnings: string[] = [];
  const bb = {
    log: {
      debug() {},
      info() {},
      warn(message: string) {
        warnings.push(message);
      },
      error() {},
    },
    sdk: {
      threads: {
        events: {
          async list(args: ListArgs) {
            calls.push({ ...args });
            if (faults.gate) await faults.gate;
            if (faults.missing) throw Object.assign(new Error("Thread not found"), { status: 404 });
            const limit = Number(args.limit ?? 0) || 1;
            if (faults.failAbove !== undefined && limit > faults.failAbove) throw new Error("page too large");
            const after = args.afterSeq === undefined ? Number.NEGATIVE_INFINITY : Number(args.afterSeq);
            if (faults.failFrom !== undefined && after >= faults.failFrom) throw new Error("server refused the page");
            if (faults.stuck) return Array.from({ length: limit }, () => STUCK_ROW);
            return rows.filter((row) => row.seq > after).slice(0, limit);
          },
        },
      },
    },
  };
  return { bb: bb as unknown as BbPluginApi, calls, warnings };
}

const THREAD = "thr_test";

function limitsOf(calls: readonly ListArgs[]): string[] {
  return calls.map((call) => call.limit ?? "");
}

beforeEach(() => {
  clearThreadCache();
});

describe("snapshotForThread", () => {
  it("returns the active plan without any directive in the transcript", async () => {
    const { bb, calls } = fakeBb(
      log(
        4,
        new Map<number, Args>([
          [1, { action: "create", tasks: [{ subject: "Read the plugin", activeForm: "Reading the plugin" }, { subject: "Rewrite the card" }] }],
          [3, { action: "update", id: 1, status: "in_progress" }],
        ]),
      ),
    );

    const result = await snapshotForThread(bb, THREAD);

    expect(result).toEqual({
      planId: "1",
      items: [
        { id: "1", text: "Read the plugin", activeForm: "Reading the plugin", status: "in_progress" },
        { id: "2", text: "Rewrite the card", status: "pending" },
      ],
      complete: true,
      joined: false,
    });
    expect(calls[0]).toMatchObject({ threadId: THREAD, limit: "100", types: ["item/completed"] });
    expect(calls[0].afterSeq).toBeUndefined();
  });

  it("ends the plan when every task is completed", async () => {
    const { bb } = fakeBb(
      log(
        3,
        new Map<number, Args>([
          [1, { action: "create", tasks: [{ subject: "One" }, { subject: "Two" }] }],
          [2, { action: "update", id: 1, status: "completed" }],
          [3, { action: "update", id: 2, status: "completed" }],
        ]),
      ),
    );

    expect(await snapshotForThread(bb, THREAD)).toMatchObject({ planId: null, items: [] });
  });

  it("ends the plan when every task is deleted or cleared", async () => {
    const deleted = fakeBb(
      log(
        2,
        new Map<number, Args>([
          [1, { action: "create", tasks: [{ subject: "One" }] }],
          [2, { action: "delete", id: 1 }],
        ]),
      ),
    );
    expect(await snapshotForThread(deleted.bb, THREAD)).toMatchObject({ planId: null, items: [] });

    clearThreadCache();
    const cleared = fakeBb(
      log(
        2,
        new Map<number, Args>([
          [1, { action: "create", tasks: [{ subject: "One" }] }],
          [2, { action: "clear" }],
        ]),
      ),
    );
    expect(await snapshotForThread(cleared.bb, THREAD)).toMatchObject({ planId: null, items: [] });
  });

  it("reports nothing for a thread without todo calls", async () => {
    const { bb } = fakeBb(log(3));

    expect(await snapshotForThread(bb, THREAD)).toEqual({ planId: null, items: [], complete: true, joined: false });
  });

  it("gives a new plan after a clear a new plan id", async () => {
    const { bb } = fakeBb(
      log(
        4,
        new Map<number, Args>([
          [1, { action: "create", tasks: [{ subject: "First plan" }] }],
          [2, { action: "clear" }],
          [4, { action: "create", tasks: [{ subject: "Second plan" }] }],
        ]),
      ),
    );

    const result = await snapshotForThread(bb, THREAD);

    expect(result.planId).toBe("4");
    expect(result.items.map((item) => item.text)).toEqual(["Second plan"]);
  });
});

describe("paging", () => {
  it("walks every page of a long thread", async () => {
    const { bb, calls } = fakeBb(
      log(
        250,
        new Map<number, Args>([
          [1, { action: "create", tasks: [{ subject: "One" }] }],
          [250, { action: "update", id: 1, status: "in_progress" }],
        ]),
      ),
    );

    const result = await snapshotForThread(bb, THREAD);

    expect(calls.map((call) => call.afterSeq)).toEqual([undefined, "100", "200"]);
    expect(result).toMatchObject({ planId: "1", complete: true });
    expect(result.items[0].status).toBe("in_progress");
  });

  it("stops at its page budget and resumes from the cached cursor", async () => {
    const { bb, calls } = fakeBb(
      log(2601, new Map<number, Args>([[2601, { action: "create", tasks: [{ subject: "Late plan" }] }]])),
    );

    const first = await snapshotForThread(bb, THREAD);
    expect(first).toMatchObject({ planId: null, items: [], complete: false, joined: false });
    expect(calls).toHaveLength(25);
    expect(calls.at(-1)?.afterSeq).toBe("2400");

    const second = await snapshotForThread(bb, THREAD);
    expect(calls[25].afterSeq).toBe("2500");
    expect(second).toMatchObject({ planId: "2601", complete: true });
    expect(second.items.map((item) => item.text)).toEqual(["Late plan"]);
  });

  it("stops when the cursor cannot advance, instead of looping", async () => {
    const { bb, calls } = fakeBb(log(1), { stuck: true });

    const result = await snapshotForThread(bb, THREAD);

    expect(calls).toHaveLength(2);
    expect(result.complete).toBe(true);
    expect(result.planId).toBeNull();
  });
});

describe("page size and failures", () => {
  it("halves the limit when the server refuses the page", async () => {
    const { bb, calls, warnings } = fakeBb(log(10), { failAbove: 50 });

    const result = await snapshotForThread(bb, THREAD);

    expect(limitsOf(calls)).toEqual(["100", "50"]);
    expect(warnings).toEqual([]);
    expect(result).toMatchObject({ planId: null, complete: true });
  });

  it("gives up at limit 1, logs one line per thread and failure, and rethrows", async () => {
    const { bb, calls, warnings } = fakeBb(log(10), { failAbove: 0 });

    await expect(snapshotForThread(bb, THREAD)).rejects.toThrow("page too large");
    expect(limitsOf(calls)).toEqual(["100", "50", "25", "12", "6", "3", "1"]);
    expect(warnings).toHaveLength(1);

    // The same failure is not logged twice for the same thread.
    await expect(snapshotForThread(bb, THREAD)).rejects.toThrow("page too large");
    expect(warnings).toHaveLength(1);
  });

  it("keeps the cursor of the pages it already read when a later page fails", async () => {
    const faults: Faults = { failFrom: 100 };
    const { bb, calls } = fakeBb(
      log(150, new Map<number, Args>([[1, { action: "create", tasks: [{ subject: "One" }] }]])),
      faults,
    );

    await expect(snapshotForThread(bb, THREAD)).rejects.toThrow("server refused the page");
    const callsBeforeRecovery = calls.length;

    delete faults.failFrom;
    const result = await snapshotForThread(bb, THREAD);

    expect(calls[callsBeforeRecovery].afterSeq).toBe("100");
    expect(result).toMatchObject({ planId: "1", complete: true });
  });
});

describe("single flight", () => {
  it("shares one scan between concurrent calls", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { bb, calls } = fakeBb(
      log(10, new Map<number, Args>([[1, { action: "create", tasks: [{ subject: "One" }] }]])),
      { gate },
    );

    const leader = snapshotForThread(bb, THREAD);
    const follower = snapshotForThread(bb, THREAD);
    release();
    const [first, second] = await Promise.all([leader, follower]);

    expect(calls).toHaveLength(1);
    expect(first.joined).toBe(false);
    expect(second.joined).toBe(true);
    expect(second.planId).toBe(first.planId);
  });

  it("releases the in-flight entry after a failure", async () => {
    const { bb, calls } = fakeBb(log(10), { failAbove: 0 });

    await expect(snapshotForThread(bb, THREAD)).rejects.toThrow();
    const afterFirst = calls.length;
    await expect(snapshotForThread(bb, THREAD)).rejects.toThrow();

    expect(calls.length).toBeGreaterThan(afterFirst);
  });
});

describe("cache eviction", () => {
  it("rebuilds from event zero after evictThreadCache", async () => {
    const { bb, calls } = fakeBb(
      log(
        2,
        new Map<number, Args>([
          [1, { action: "create", tasks: [{ subject: "One" }] }],
          [2, { action: "update", id: 1, status: "in_progress" }],
        ]),
      ),
    );

    await snapshotForThread(bb, THREAD);
    evictThreadCache(THREAD);
    const rebuilt = await snapshotForThread(bb, THREAD);

    expect(calls[1].afterSeq).toBeUndefined();
    expect(rebuilt).toMatchObject({ planId: "1" });
    expect(rebuilt.items[0].status).toBe("in_progress");
  });

  it("does not cache a thread evicted while its snapshot was in flight", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { bb, calls } = fakeBb(
      log(2, new Map<number, Args>([[1, { action: "create", tasks: [{ subject: "One" }] }]])),
      { gate },
    );

    const inFlight = snapshotForThread(bb, THREAD);
    evictThreadCache(THREAD);
    release();
    await inFlight;

    const cachedCall = calls.length;
    await snapshotForThread(bb, THREAD);

    // No cursor was kept, so the create is replayed from the first event.
    expect(calls[cachedCall].afterSeq).toBeUndefined();
  });
});

describe("threads that no longer exist", () => {
  it("answers once and never reads the thread again", async () => {
    const { bb, calls } = fakeBb(log(10), { missing: true });

    const first = await snapshotForThread(bb, THREAD);
    expect(first).toMatchObject({ planId: null, items: [], complete: true, missing: true });

    const second = await snapshotForThread(bb, THREAD);
    expect(second).toMatchObject({ planId: null, items: [], complete: true, missing: true });

    // One refused page, not a halving walk down to limit 1, and nothing after.
    expect(calls).toHaveLength(1);
    expect(calls[0].limit).toBe("100");
  });

  it("does not log a missing thread as a page failure", async () => {
    const { bb, warnings } = fakeBb(log(10), { missing: true });

    await snapshotForThread(bb, THREAD);

    expect(warnings).toEqual([]);
  });

  it("skips the SDK entirely for a thread the server already saw deleted", async () => {
    const { bb, calls } = fakeBb(log(4));

    markThreadGone(THREAD);
    const result = await snapshotForThread(bb, THREAD);

    expect(result).toMatchObject({ planId: null, items: [], missing: true });
    expect(calls).toHaveLength(0);
  });

  it("still reads a thread whose plan is empty but whose events exist", async () => {
    const { bb, calls } = fakeBb(log(2));

    const result = await snapshotForThread(bb, THREAD);

    expect(result.missing).toBeUndefined();
    expect(calls).toHaveLength(1);
  });
});
