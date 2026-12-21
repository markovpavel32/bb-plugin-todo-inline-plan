import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { applyArgs } from "./replay";
import { EMPTY_STATE, TODO_TEXT_MAX_LENGTH, type Task, type TaskState, type TodoItem } from "./types";

const EVENT_PAGE = 100;
/** Pages one call may read before it returns a partial plan and asks to continue. */
const MAX_PAGES_PER_CALL = 25;
const CACHE_LIMIT = 64;
/** Threads remembered as gone; a deleted thread is never read again. */
const GONE_LIMIT = 256;

type EventRow = { seq: number; type: string; data: unknown };

/** Replay state of one thread's `todo` tool calls. */
export interface ThreadScan {
  state: TaskState;
  /** Last event sequence folded into `state`. */
  afterSeq: string;
  /** Which plan `state` belongs to: set when a plan starts, null when it ends. */
  planId: string | null;
}

export interface ScanResult {
  planId: string | null;
  items: TodoItem[];
  /** The scan reached the end of the thread's events inside its page budget. */
  complete: boolean;
  /** This call joined a scan another call had already started. */
  joined: boolean;
  /** The thread does not exist any more: there is nothing to read, ever. */
  missing?: true;
}

/**
 * One scan per thread, kept between calls: a thread is read once and then only
 * the events after its last `afterSeq` are folded in. Bounded LRU at
 * `CACHE_LIMIT` threads, so a long-lived server cannot grow it without limit.
 */
const scans = new Map<string, ThreadScan>();

/** Scans in progress, so two renders or two RPC calls share one read. */
const inFlight = new Map<string, Promise<ScanResult>>();

/** Last logged failure per thread, so a broken page does not spam the log. */
const failures = new Map<string, string>();

/**
 * Bumped on every eviction. A scan that started before an eviction does not
 * write its result back. One global counter instead of one per thread is a
 * deliberate tradeoff: evicting any thread makes every scan that is in flight
 * skip its cache write, so those threads are re-read from event zero. Evictions
 * are rare (a deleted thread), and a wrong-but-conservative skip only costs a
 * re-read.
 */
let evictEpoch = 0;

/**
 * Threads known to be gone (deleted, or refused as missing). A gone thread is
 * answered from memory: no event page, no retry, no continuation, so a dead
 * thread costs nothing per invalidation instead of a failing SDK read.
 */
const gone = new Map<string, true>();

export function markThreadGone(threadId: string): void {
  remember(gone, threadId, true);
  evictThreadCache(threadId);
}

/** Something the caller answered 404 for: keep the answer out of the SDK. */
export function isThreadGone(threadId: string): boolean {
  return gone.has(threadId);
}

function isMissingThreadError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const fields = error as { status?: unknown; code?: unknown; serverCode?: unknown; message?: unknown };
  if (fields.status === 404) return true;
  for (const key of ["code", "serverCode"] as const) {
    if (fields[key] === "not_found") return true;
  }
  const message = error instanceof Error ? error.message : fields.message;
  return typeof message === "string" && /not found|unknown thread|no such thread|deleted thread/i.test(message);
}

function remember<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (!map.has(key) && map.size >= CACHE_LIMIT) {
    const oldest = map.keys().next();
    if (!oldest.done) map.delete(oldest.value);
  }
  // Re-insert so the least recently touched key is the first to go.
  map.delete(key);
  map.set(key, value);
}

function readScan(threadId: string): ThreadScan | undefined {
  const hit = scans.get(threadId);
  if (!hit) return undefined;
  remember(scans, threadId, hit);
  return hit;
}

function writeScan(threadId: string, entry: ThreadScan): void {
  const existing = scans.get(threadId);
  // A slower reader that saw an older sequence must not roll the state back.
  if (existing && Number(entry.afterSeq) < Number(existing.afterSeq)) return;
  remember(scans, threadId, entry);
}

/** Forget one thread: its next scan starts from event zero. */
export function evictThreadCache(threadId: string): void {
  scans.delete(threadId);
  inFlight.delete(threadId);
  failures.delete(threadId);
  evictEpoch += 1;
}

/** Forget every thread (tests, and a full plugin reload). */
export function clearThreadCache(): void {
  scans.clear();
  inFlight.clear();
  failures.clear();
  gone.clear();
  evictEpoch += 1;
}

function trimAndTruncate(value: string): string {
  const trimmed = value.trim();
  return trimmed.length <= TODO_TEXT_MAX_LENGTH ? trimmed : trimmed.slice(0, TODO_TEXT_MAX_LENGTH);
}

export function itemsFromTasks(tasks: readonly Task[]): TodoItem[] {
  const items: TodoItem[] = [];
  for (const task of tasks) {
    if (task.status === "deleted") continue;
    const text = trimAndTruncate(task.subject);
    if (!text) continue;
    const activeForm = task.activeForm ? trimAndTruncate(task.activeForm) : "";
    items.push({
      id: String(task.id),
      text,
      status: task.status,
      ...(activeForm ? { activeForm } : {}),
    });
  }
  return items;
}

function hasUnfinishedTasks(state: TaskState): boolean {
  return state.tasks.some((task) => task.status === "pending" || task.status === "in_progress");
}

function todoArgsFromEvent(row: { type: string; data: unknown }): Record<string, unknown> | null {
  if (row.type !== "item/completed") return null;
  const data = row.data;
  if (!data || typeof data !== "object" || !("item" in data)) return null;
  const item = (data as { item?: unknown }).item;
  if (!item || typeof item !== "object") return null;
  const toolCall = item as {
    type?: unknown;
    tool?: unknown;
    status?: unknown;
    arguments?: unknown;
    result?: unknown;
  };
  if (toolCall.type !== "toolCall" || toolCall.tool !== "todo") return null;
  if (toolCall.status !== "completed") return null;
  if (typeof toolCall.result === "string" && toolCall.result.startsWith("Error:")) return null;
  if (!toolCall.arguments || typeof toolCall.arguments !== "object" || Array.isArray(toolCall.arguments)) {
    return null;
  }
  return toolCall.arguments as Record<string, unknown>;
}

function errorSignature(error: unknown): string {
  const parts: string[] = [];
  if (error instanceof Error) parts.push(error.message);
  if (error && typeof error === "object") {
    const fields = error as { message?: unknown; status?: unknown; code?: unknown; serverCode?: unknown };
    for (const key of ["status", "code", "serverCode", "message"] as const) {
      const value = fields[key];
      if (value === undefined || value === null || String(value) === "") continue;
      parts.push(`${key}=${String(value)}`);
    }
  } else if (!(error instanceof Error)) {
    parts.push(String(error));
  }
  return parts.join(" ") || "unknown error";
}

function reportFailure(bb: BbPluginApi, threadId: string, error: unknown): void {
  const signature = errorSignature(error);
  // Same failure as last time for this thread: already in the log.
  if (failures.get(threadId) === signature) return;
  remember(failures, threadId, signature);
  bb.log.warn(`todo event page failed for ${threadId} at limit 1: ${signature}`);
}

function clearFailure(threadId: string): void {
  failures.delete(threadId);
}

interface Page {
  rows: EventRow[];
  /** The limit that actually worked, so the caller can grow it back. */
  size: number;
}

/**
 * Read one page, halving the limit on any error. A big `limit` can be refused
 * by the server (or a proxy) while a small one works, and an event log is
 * append-only, so retrying smaller is always safe. At limit 1 there is nothing
 * left to shrink: log once per thread and failure and let the caller fail.
 */
async function fetchPage(
  bb: BbPluginApi,
  threadId: string,
  afterSeq: string | undefined,
  startSize: number,
): Promise<Page> {
  let size = startSize;
  for (;;) {
    try {
      const rows = await bb.sdk.threads.events.list({
        threadId,
        limit: String(size),
        // EOF below is "a page shorter than the limit". That only holds while
        // exactly ONE type is requested — BB's server turns a single-type
        // filter into a `typeFilter: "one"` query. Adding a second type here
        // makes a short page stop meaning "no more events": revisit the stop
        // conditions in `scanThread` before you do.
        types: ["item/completed"],
        ...(afterSeq ? { afterSeq } : {}),
      });
      clearFailure(threadId);
      return { rows, size };
    } catch (error) {
      // A gone thread fails every page size: do not spend six more reads on it.
      if (isMissingThreadError(error)) throw error;
      if (size <= 1) {
        reportFailure(bb, threadId, error);
        throw error;
      }
      size = Math.max(1, Math.floor(size / 2));
    }
  }
}

async function scanThread(bb: BbPluginApi, threadId: string): Promise<ScanResult> {
  const startEpoch = evictEpoch;
  const cached = readScan(threadId);
  let state = cached?.state ?? EMPTY_STATE;
  let planId = cached?.planId ?? null;
  let afterSeq: string | undefined = cached?.afterSeq;
  let pageSize = EVENT_PAGE;
  let complete = false;

  for (let pageIndex = 0; pageIndex < MAX_PAGES_PER_CALL; pageIndex += 1) {
    let page: Page;
    try {
      page = await fetchPage(bb, threadId, afterSeq, pageSize);
    } catch (error) {
      if (!isMissingThreadError(error)) throw error;
      markThreadGone(threadId);
      bb.log.info(`thread ${threadId} is gone; its plan will not be read again`);
      return { planId: null, items: [], complete: true, joined: false, missing: true };
    }
    pageSize = Math.min(EVENT_PAGE, page.size * 2);
    if (page.rows.length === 0) {
      complete = true;
      break;
    }

    for (const row of page.rows) {
      const args = todoArgsFromEvent(row);
      if (!args) continue;
      const previousUnfinished = hasUnfinishedTasks(state);
      const next = applyArgs(state, args);
      if (!next) continue;
      const nextUnfinished = hasUnfinishedTasks(next);
      // A plan starts when unfinished work appears out of a finished state, or
      // right after a clear. The starting sequence identifies it, so a card
      // collapsed by the user stays collapsed for this plan only.
      if (nextUnfinished && (planId === null || !previousUnfinished || args.action === "clear")) {
        planId = String(row.seq);
      }
      if (!nextUnfinished) planId = null;
      state = next;
    }

    const last = page.rows.at(-1);
    if (!last) {
      complete = true;
      break;
    }
    const nextSeq = String(last.seq);
    if (nextSeq === afterSeq) {
      // A cursor that cannot advance will not advance on a retry either, so
      // stop instead of spinning through the continuation path.
      complete = true;
      break;
    }
    afterSeq = nextSeq;
    // Cache every finished page: a call that runs out of budget (or fails on a
    // later page) resumes from here without re-reading this one.
    if (evictEpoch === startEpoch) writeScan(threadId, { state, afterSeq, planId });
    if (page.rows.length < page.size) {
      complete = true;
      break;
    }
  }

  const active = hasUnfinishedTasks(state);
  const items = active ? itemsFromTasks(state.tasks) : [];
  if (planId === null || !active || items.length === 0) {
    return { planId: null, items: [], complete, joined: false };
  }
  return { planId, items, complete, joined: false };
}

/**
 * The thread's live plan, reconstructed from the `todo` tool calls in its
 * event log. No message marker is involved: any thread with an unfinished
 * task has a plan, and completing, deleting or clearing every task ends it,
 * which is what removes the card.
 *
 * Concurrent calls for the same thread share one scan; the follower gets the
 * same answer with `joined: true` and must not schedule a continuation of its
 * own on top of the leader's.
 */
export async function snapshotForThread(bb: BbPluginApi, threadId: string): Promise<ScanResult> {
  if (isThreadGone(threadId)) {
    // Known dead: answer from memory instead of asking the SDK again.
    return { planId: null, items: [], complete: true, joined: false, missing: true };
  }

  const running = inFlight.get(threadId);
  if (running) {
    const result = await running;
    return { ...result, joined: true };
  }

  const mine = scanThread(bb, threadId);
  inFlight.set(threadId, mine);
  try {
    return await mine;
  } finally {
    // An eviction may already have dropped (and replaced) this entry.
    if (inFlight.get(threadId) === mine) inFlight.delete(threadId);
  }
}
