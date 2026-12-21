import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { rpcContract, todoTag } from "./src/contract";
import { markThreadGone, isThreadGone, snapshotForThread } from "./src/snapshot";

/** A scan that ran out of its page budget continues on the next tick. */
const CONTINUATION_DELAY_MS = 50;
/** Back-to-back continuations a thread may chain before bb stops nudging it. */
const CONTINUATION_LIMIT = 20;
const TRACKED_THREADS = 64;

const pendingContinuations = new Map<string, ReturnType<typeof setTimeout>>();
const continuationCounts = new Map<string, number>();
const continuationWarnings = new Map<string, true>();

function remember<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (!map.has(key) && map.size >= TRACKED_THREADS) {
    const oldest = map.keys().next();
    if (!oldest.done) map.delete(oldest.value);
  }
  map.delete(key);
  map.set(key, value);
}

function cancelContinuation(threadId: string): void {
  const timer = pendingContinuations.get(threadId);
  if (timer !== undefined) clearTimeout(timer);
  pendingContinuations.delete(threadId);
}

/** Keep the timer map bounded, and never drop a queued timer without clearing it. */
function rememberContinuationTimer(threadId: string, timer: ReturnType<typeof setTimeout>): void {
  if (!pendingContinuations.has(threadId) && pendingContinuations.size >= TRACKED_THREADS) {
    const oldest = pendingContinuations.keys().next();
    if (!oldest.done) {
      const dropped = pendingContinuations.get(oldest.value);
      if (dropped !== undefined) clearTimeout(dropped);
      pendingContinuations.delete(oldest.value);
    }
  }
  pendingContinuations.delete(threadId);
  pendingContinuations.set(threadId, timer);
}

function resetContinuations(threadId: string): void {
  cancelContinuation(threadId);
  continuationCounts.delete(threadId);
  continuationWarnings.delete(threadId);
}

/**
 * Ask the client to read again, so a long thread finishes its scan over a few
 * calls instead of one slow RPC. Deliberately fire-and-forget: the next
 * `getTodos` resumes from the cached cursor.
 */
function scheduleContinuation(bb: BbPluginApi, threadId: string): void {
  // A timer is already queued for this thread.
  if (pendingContinuations.has(threadId)) return;

  const runs = continuationCounts.get(threadId) ?? 0;
  if (runs >= CONTINUATION_LIMIT) {
    if (!continuationWarnings.has(threadId)) {
      remember(continuationWarnings, threadId, true);
      bb.log.warn(
        `todo inline plan: stopped continuing ${threadId} after ${CONTINUATION_LIMIT} scans; its timeline may be unreadable`,
      );
    }
    return;
  }
  // Count the attempt at schedule time: a timer that never gets to refetch has
  // still consumed one nudge.
  remember(continuationCounts, threadId, runs + 1);

  let timer: ReturnType<typeof setTimeout>;
  timer = setTimeout(() => {
    if (pendingContinuations.get(threadId) === timer) pendingContinuations.delete(threadId);
    try {
      bb.rpc.experimental_invalidate([todoTag(threadId)]);
    } catch {
      // The thread is gone (or bb is shutting down): nothing to invalidate.
    }
  }, CONTINUATION_DELAY_MS);
  rememberContinuationTimer(threadId, timer);
}

export default function plugin(bb: BbPluginApi) {
  bb.rpc.register(rpcContract, {
    async getTodos({ threadId }) {
      const { planId, items, complete, joined, missing } = await snapshotForThread(bb, threadId);
      if (complete) {
        // The scan caught up with the thread; the next long one starts fresh.
        resetContinuations(threadId);
      } else if (!joined) {
        scheduleContinuation(bb, threadId);
      }
      return { planId, items, ...(missing === true ? { missing: true as const } : {}) };
    },
  });

  bb.events.on("experimental_thread.events", ({ thread }) => {
    // A gone thread has no plan to refresh; telling every client otherwise only
    // spends a read on an answer we already know.
    if (isThreadGone(thread.id)) return;
    bb.rpc.experimental_invalidate([todoTag(thread.id)]);
  });

  bb.events.on("thread.deleted", ({ thread }) => {
    resetContinuations(thread.id);
    markThreadGone(thread.id);
  });

  bb.log.info("loaded");
}
