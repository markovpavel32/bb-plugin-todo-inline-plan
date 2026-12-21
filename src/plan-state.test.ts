// DOM-free decisions of the plan card, including the per-plan collapse memory
// and the legacy-directive rule. `bun test` runs this file.
import { beforeEach, describe, expect, it } from "bun:test";
import {
  clearCollapseOverrides,
  countCompleted,
  findCurrentTask,
  isExpandedForPlan,
  overrideKey,
  rememberExpandedForPlan,
  shouldHideLegacyDirective,
  sortTodoItems,
} from "./plan-state";
import type { TodoItem } from "./types";

const items: TodoItem[] = [
  { id: "1", text: "Done", status: "completed" },
  { id: "2", text: "Waiting", status: "pending" },
  { id: "3", text: "Running", status: "in_progress", activeForm: "Running it" },
  { id: "4", text: "Also done", status: "completed" },
];

describe("sortTodoItems", () => {
  it("puts running work first, then pending, then what is done", () => {
    expect(sortTodoItems(items).map((item) => item.text)).toEqual(["Running", "Waiting", "Done", "Also done"]);
  });

  it("does not reorder the caller's array", () => {
    sortTodoItems(items);
    expect(items.map((item) => item.text)).toEqual(["Done", "Waiting", "Running", "Also done"]);
  });
});

describe("counters", () => {
  it("counts completed items", () => {
    expect(countCompleted(items)).toBe(2);
    expect(countCompleted([])).toBe(0);
  });

  it("finds the running item, and nothing when none runs", () => {
    expect(findCurrentTask(items)?.activeForm).toBe("Running it");
    expect(findCurrentTask(items.filter((item) => item.status !== "in_progress"))).toBeUndefined();
  });
});

describe("collapse memory", () => {
  beforeEach(() => {
    clearCollapseOverrides();
  });

  it("expands a plan the user has not touched", () => {
    expect(isExpandedForPlan("thr_a", "plan-1")).toBe(true);
  });

  it("keys the choice by thread and plan", () => {
    rememberExpandedForPlan("thr_a", "plan-1", false);

    expect(overrideKey("thr_a", "plan-1")).toBe("thr_a:plan-1");
    expect(isExpandedForPlan("thr_a", "plan-1")).toBe(false);
    expect(isExpandedForPlan("thr_a", "plan-2")).toBe(true);
    expect(isExpandedForPlan("thr_b", "plan-1")).toBe(true);
  });

  it("reopens once the plan id changes", () => {
    rememberExpandedForPlan("thr_a", "plan-1", false);
    expect(isExpandedForPlan("thr_a", "plan-1")).toBe(false);
    // A new plan in the same thread starts from the default again.
    expect(isExpandedForPlan("thr_a", "plan-2")).toBe(true);
  });

  it("keeps only the most recent choices", () => {
    for (let index = 0; index < 100; index += 1) {
      rememberExpandedForPlan("thr_a", `plan-${index}`, false);
    }

    // The default survives for the oldest keys once the memory is full.
    expect(isExpandedForPlan("thr_a", "plan-0")).toBe(true);
    expect(isExpandedForPlan("thr_a", "plan-99")).toBe(false);
  });

  it("clears on demand", () => {
    rememberExpandedForPlan("thr_a", "plan-1", false);
    clearCollapseOverrides();
    expect(isExpandedForPlan("thr_a", "plan-1")).toBe(true);
  });
});

describe("shouldHideLegacyDirective", () => {
  it("hides the plan marker and the attribute-less marker", () => {
    expect(shouldHideLegacyDirective({ show: "plan" })).toBe(true);
    expect(shouldHideLegacyDirective({})).toBe(true);
  });

  it("keeps a directive that asks for something else", () => {
    expect(shouldHideLegacyDirective({ show: "other" })).toBe(false);
  });
});
