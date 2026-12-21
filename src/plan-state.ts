import type { TodoItem } from "./types";

/**
 * DOM-free decisions of the plan card: ordering, counters, the per-plan
 * collapse memory and the legacy-directive rule. Kept apart from the React
 * component so `bun test` can check them without a browser.
 */

export const STATUS_ORDER = { in_progress: 0, pending: 1, completed: 2 } as const;

export function sortTodoItems(items: readonly TodoItem[]): TodoItem[] {
  return [...items].sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status]);
}

export function countCompleted(items: readonly TodoItem[]): number {
  return items.filter((item) => item.status === "completed").length;
}

export function findCurrentTask(items: readonly TodoItem[]): TodoItem | undefined {
  return items.find((item) => item.status === "in_progress");
}

/**
 * Manual collapse choices, keyed by plan rather than by thread: a new plan in
 * the same thread opens expanded again, an old one keeps what the user chose.
 * Bounded so a long session cannot grow it without limit.
 */
const OVERRIDE_LIMIT = 64;
const collapseOverrides = new Map<string, boolean>();

export function overrideKey(threadId: string, planId: string): string {
  return `${threadId}:${planId}`;
}

export function isExpandedForPlan(threadId: string, planId: string): boolean {
  return collapseOverrides.get(overrideKey(threadId, planId)) ?? true;
}

export function rememberExpandedForPlan(threadId: string, planId: string, expanded: boolean): void {
  const key = overrideKey(threadId, planId);
  if (!collapseOverrides.has(key) && collapseOverrides.size >= OVERRIDE_LIMIT) {
    const oldest = collapseOverrides.keys().next();
    if (!oldest.done) collapseOverrides.delete(oldest.value);
  }
  // Re-insert so the least recently used key is the first to go.
  collapseOverrides.delete(key);
  collapseOverrides.set(key, expanded);
}

export function clearCollapseOverrides(): void {
  collapseOverrides.clear();
}

/**
 * `::todo-inline-plan{show="plan"}` from old transcripts, and the attribute-less
 * `::todo-inline-plan{}` the first version wrote as well. Both are markers for
 * a card that no longer lives in a message, so both render as nothing.
 */
export function shouldHideLegacyDirective(attributes: Readonly<Record<string, string>>): boolean {
  return attributes.show === undefined || attributes.show === "plan";
}
