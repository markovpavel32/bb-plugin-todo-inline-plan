import { useCallback, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  experimental_usePluginId,
  experimental_useRpcQuery,
  useComposer,
  type PluginMessageDirectiveProps,
} from "@get-bb/plugin-sdk/app";
import { rpcContract } from "./contract";
import { CheckIcon, ChevronDownIcon, ListTodoIcon, LoaderIcon, SquareIcon } from "./icons";
import { useDocumentVisible } from "./page-visibility";
import {
  countCompleted,
  findCurrentTask,
  isExpandedForPlan,
  rememberExpandedForPlan,
  shouldHideLegacyDirective,
  sortTodoItems,
} from "./plan-state";
import {
  attachTimelineMount,
  copyPluginScopeAttributes,
  waitForThreadWindow,
  type PluginScopeAttribute,
} from "./timeline-mount";
import type { TodoItem } from "./types";

function TodoRow({ item }: { item: TodoItem }) {
  const active = item.status === "in_progress";
  const done = item.status === "completed";
  const current = active ? item.activeForm : null;
  const Icon = active ? LoaderIcon : done ? CheckIcon : SquareIcon;

  return (
    <li className={`tip-row${active ? " tip-row-active" : ""}${done ? " tip-row-done" : ""}`}>
      <Icon className={`tip-icon${active ? " tip-spin" : ""}`} />
      <span className="tip-row-text" title={current ? `${item.text} — ${current}` : item.text}>
        <span className="tip-row-title">{item.text}</span>
        {current ? <span className="tip-row-sub">{current}</span> : null}
      </span>
    </li>
  );
}

interface PlanCardViewProps {
  items: readonly TodoItem[];
  expanded: boolean;
  listId: string;
  onToggle: () => void;
}

/** The card itself. Rendered into the timeline, never inside a message. */
export function PlanCardView({ items, expanded, listId, onToggle }: PlanCardViewProps) {
  const sorted = sortTodoItems(items);
  const completed = countCompleted(sorted);
  const current = findCurrentTask(sorted);

  return (
    <section className="tip-inline-plan" aria-label="Plan">
      <button
        type="button"
        className="tip-header"
        aria-expanded={expanded}
        aria-controls={expanded ? listId : undefined}
        onMouseDown={(event) => event.preventDefault()}
        onClick={onToggle}
      >
        <ListTodoIcon className="tip-icon" />
        <span className="tip-title">
          Plan · {completed}/{sorted.length} complete
        </span>
        {current ? <span className="tip-current"> · {current.activeForm || current.text}</span> : null}
        <ChevronDownIcon className={`tip-chevron${expanded ? " tip-chevron-open" : ""}`} />
      </button>
      {expanded ? (
        <ul id={listId} className="tip-list">
          {sorted.map((item) => <TodoRow key={item.id} item={item} />)}
        </ul>
      ) : null}
    </section>
  );
}

/** The thread window a host is bound to, and the scope attributes to stamp. */
interface Host {
  threadId: string;
  threadWindow: HTMLElement;
  scopeAttrs: readonly PluginScopeAttribute[];
}

/**
 * Composer banner that owns the card's DOM host. The banner slot stays empty —
 * zero nodes when there is no plan, and only a portal (also zero in-flow nodes)
 * once the host is attached — so the card never adds a strip above the
 * composer. The card itself is portalled into a node kept as the last child of
 * the thread's timeline, so it trails the messages and the working indicator.
 */
export function TodoTimelinePortal() {
  const composer = useComposer();
  const pluginId = experimental_usePluginId();
  const threadId = composer.scope.kind === "thread" ? composer.scope.threadId : null;
  const listId = useId();
  const anchorRef = useRef<HTMLSpanElement | null>(null);
  const warnedRef = useRef<string | null>(null);
  const [expanded, setExpanded] = useState(true);
  const [host, setHost] = useState<Host | null>(null);
  const [mountHost, setMountHost] = useState<HTMLElement | null>(null);
  const [attached, setAttached] = useState(false);
  // A thread the server answered for as gone stays answered: asking again, or
  // refetching on every invalidation, can only repeat that answer.
  const [threadGone, setThreadGone] = useState(false);
  const pageVisible = useDocumentVisible();

  const { data, error } = experimental_useRpcQuery({
    contract: rpcContract,
    method: "getTodos",
    input: { threadId: threadId ?? "" },
    // No window on screen, no thread, or a thread that does not exist any more:
    // there is nothing to read and nobody to show it to.
    enabled: Boolean(threadId) && pageVisible && !threadGone,
  });

  // One source of truth: the server says whether a plan is running and which
  // one it is. Items alone never decide, so a finished plan cannot linger.
  const planId = data?.planId ?? null;
  const items = data?.items ?? [];
  const loaded = data !== undefined;
  const hasActive = planId !== null;

  const hostValid = host !== null && host.threadId === threadId && host.threadWindow.isConnected;

  useEffect(() => {
    if (!error) return;
    const message = error.message || "getTodos failed";
    if (warnedRef.current === message) return;
    warnedRef.current = message;
    console.warn("[todo-inline-plan]", message);
  }, [error]);

  useEffect(() => {
    if (data?.missing === true) setThreadGone(true);
  }, [data]);

  useEffect(() => {
    if (!loaded || !planId || !threadId) return;
    setExpanded(isExpandedForPlan(threadId, planId));
  }, [loaded, planId, threadId]);

  // 1. Find the thread window the anchor lives in (or wait for it).
  useEffect(() => {
    if (!hasActive || hostValid || threadId === null) return;
    return waitForThreadWindow(anchorRef.current, pluginId, (threadWindow, scopeAttrs) => {
      setHost({ threadId, threadWindow, scopeAttrs });
    });
  }, [hasActive, hostValid, threadId, pluginId]);

  // 2. Hold a mount node at the end of that window's timeline.
  useEffect(() => {
    if (!hasActive || !hostValid || host === null) return;
    const mount = document.createElement("div");
    copyPluginScopeAttributes(host.scopeAttrs, pluginId, mount);
    const detach = attachTimelineMount(host.threadWindow, mount, setAttached, () => setHost(null));
    setMountHost(mount);

    return () => {
      detach();
      if (mount.parentElement) mount.parentElement.removeChild(mount);
      setMountHost(null);
      setAttached(false);
    };
  }, [hasActive, hostValid, host, pluginId]);

  const toggle = useCallback(() => {
    const next = !expanded;
    setExpanded(next);
    if (threadId && planId) rememberExpandedForPlan(threadId, planId, next);
  }, [expanded, threadId, planId]);

  if (!hasActive) return null;

  if (hostValid) {
    return attached && mountHost
      ? createPortal(
          <PlanCardView items={items} expanded={expanded} listId={listId} onToggle={toggle} />,
          mountHost,
        )
      : null;
  }

  return <span ref={anchorRef} hidden aria-hidden="true" />;
}

/**
 * Legacy `::todo-inline-plan{...}` markers from older threads render as
 * nothing, so old transcripts do not leak the raw directive text.
 */
export function LegacyDirectiveHider({ attributes, source }: PluginMessageDirectiveProps) {
  if (shouldHideLegacyDirective(attributes)) return null;
  return <>{source}</>;
}
