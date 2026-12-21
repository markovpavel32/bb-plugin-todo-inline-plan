// The `todo` state machine: which transitions exist, which are refused and
// which ids stay stable. `bun test` runs this file; tsconfig keeps it out of
// the plugin build.
import { describe, expect, it } from "bun:test";
import { applyArgs } from "./replay";
import { EMPTY_STATE, type TaskState } from "./types";

type Args = Record<string, unknown>;

function run(...actions: Args[]): TaskState {
  let state = EMPTY_STATE;
  for (const args of actions) {
    const next = applyArgs(state, args);
    if (!next) throw new Error(`rejected: ${JSON.stringify(args)}`);
    state = next;
  }
  return state;
}

function statusOf(state: TaskState, id: number): string | undefined {
  return state.tasks.find((task) => task.id === id)?.status;
}

function applyOk(state: TaskState, args: Args): TaskState {
  const next = applyArgs(state, args);
  if (!next) throw new Error(`rejected: ${JSON.stringify(args)}`);
  return next;
}

describe("create", () => {
  it("numbers tasks in order and keeps their fields", () => {
    const state = run({
      action: "create",
      tasks: [
        { subject: "First", activeForm: "Doing first", description: "why", owner: "me" },
        { subject: "Second" },
      ],
    });

    expect(state.tasks.map((task) => task.id)).toEqual([1, 2]);
    expect(state.nextId).toBe(3);
    expect(state.tasks[0]).toMatchObject({
      subject: "First",
      status: "pending",
      activeForm: "Doing first",
      description: "why",
      owner: "me",
    });
  });

  it("accepts a single task object as well as a batch", () => {
    expect(run({ action: "create", subject: "Alone" }).tasks).toHaveLength(1);
  });

  it("refuses a task without a subject, and the whole batch with it", () => {
    expect(applyArgs(EMPTY_STATE, { action: "create", subject: "   " })).toBeNull();
    expect(applyArgs(EMPTY_STATE, { action: "create", tasks: [{ subject: "ok" }, { subject: "" }] })).toBeNull();
  });

  it("accepts blockedBy for an existing task and refuses a missing one", () => {
    const one = run({ action: "create", subject: "One" });
    const two = applyArgs(one, { action: "create", subject: "Two", blockedBy: [1] });
    expect(two?.tasks[1].blockedBy).toEqual([1]);

    expect(applyArgs(one, { action: "create", subject: "Two", blockedBy: [9] })).toBeNull();
  });

  it("refuses a blockedBy that is not a list of numbers", () => {
    expect(applyArgs(EMPTY_STATE, { action: "create", subject: "One", blockedBy: "1" })).toBeNull();
  });
});

describe("update", () => {
  it("walks pending → in_progress → completed", () => {
    const state = run(
      { action: "create", subject: "One" },
      { action: "update", id: 1, status: "in_progress" },
      { action: "update", id: 1, status: "completed" },
    );

    expect(statusOf(state, 1)).toBe("completed");
  });

  it("keeps completion idempotent and never reopens a completed task", () => {
    const completed = run(
      { action: "create", subject: "One" },
      { action: "update", id: 1, status: "completed" },
    );

    expect(statusOf(applyOk(completed, { action: "update", id: 1, status: "completed" }), 1)).toBe("completed");
    expect(applyArgs(completed, { action: "update", id: 1, status: "in_progress" })).toBeNull();
    expect(applyArgs(completed, { action: "update", id: 1, status: "pending" })).toBeNull();
  });

  it("lets a completed task be deleted", () => {
    const state = run(
      { action: "create", subject: "One" },
      { action: "update", id: 1, status: "completed" },
      { action: "delete", id: 1 },
    );
    expect(statusOf(state, 1)).toBe("deleted");
  });

  it("changes fields without touching the status", () => {
    const state = run(
      { action: "create", subject: "One" },
      { action: "update", id: 1, subject: "Renamed", activeForm: "Renaming", owner: "you" },
    );

    expect(state.tasks[0]).toMatchObject({ subject: "Renamed", activeForm: "Renaming", owner: "you", status: "pending" });
  });

  it("refuses a no-op update, an unknown id and an unknown status", () => {
    const one = run({ action: "create", subject: "One" });

    expect(applyArgs(one, { action: "update", id: 1 })).toBeNull();
    expect(applyArgs(one, { action: "update", id: 7, subject: "x" })).toBeNull();
    expect(applyArgs(one, { action: "update", id: 1, status: "archived" })).toBeNull();
  });

  it("adds and removes blockers, and refuses self-blocking", () => {
    const state = run(
      { action: "create", subject: "One" },
      { action: "create", subject: "Two" },
      { action: "update", id: 2, addBlockedBy: [1] },
    );
    expect(state.tasks[1].blockedBy).toEqual([1]);

    const removed = applyOk(state, { action: "update", id: 2, removeBlockedBy: [1] });
    expect(removed.tasks[1].blockedBy).toBeUndefined();

    expect(applyArgs(state, { action: "update", id: 1, addBlockedBy: [1] })).toBeNull();
    expect(applyArgs(state, { action: "update", id: 2, addBlockedBy: [42] })).toBeNull();
  });
});

describe("delete and clear", () => {
  it("marks a task deleted and refuses to delete it twice", () => {
    const deleted = run({ action: "create", subject: "One" }, { action: "delete", id: 1 });

    expect(statusOf(deleted, 1)).toBe("deleted");
    expect(applyArgs(deleted, { action: "delete", id: 1 })).toBeNull();
    expect(applyArgs(deleted, { action: "update", id: 1, status: "pending" })).toBeNull();
  });

  it("clear empties the list and restarts ids", () => {
    const state = run(
      { action: "create", tasks: [{ subject: "One" }, { subject: "Two" }] },
      { action: "clear" },
    );

    expect(state.tasks).toEqual([]);
    expect(state.nextId).toBe(1);
  });
});

describe("non-mutating actions", () => {
  it("returns the state unchanged for list and get", () => {
    const one = run({ action: "create", subject: "One" });

    expect(applyArgs(one, { action: "list" })).toBe(one);
    expect(applyArgs(one, { action: "get", id: 1 })).toBe(one);
  });

  it("refuses an unknown action", () => {
    expect(applyArgs(EMPTY_STATE, { action: "archive" })).toBeNull();
    expect(applyArgs(EMPTY_STATE, {})).toBeNull();
  });
});
