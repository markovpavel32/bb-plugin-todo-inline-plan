/**
 * DOM host for the plan card at the end of a thread's timeline.
 *
 * bb renders a thread's messages inside `[data-timeline-row-list="top-level"]`,
 * and the composer (where a plugin can put a banner) sits below that scroller.
 * A card that belongs with the messages but must not live inside a message
 * therefore gets its own element appended after the timeline list, inside the
 * same scroll area and the same column width.
 *
 * Watching is one MutationObserver per mount, never a frame loop. Being a
 * subtree observer over the thread window, it sees every streaming batch, so
 * the callback does the least possible work per batch: it compares each
 * record's target against a small Set of the nodes it acts on, and returns as
 * soon as nothing it cares about moved. No query re-runs, no layout reads, no
 * re-append unless the card really is not last any more.
 */

const TIMELINE_ROOT_SELECTOR = '[data-timeline-row-list="top-level"]';
const THREAD_WINDOW_SELECTOR = "[data-thread-window]";

export type PluginScopeAttribute = [string, string];

/** The element that holds every message row of the thread in view. */
export function findTimelineContainer(threadWindow: Element): HTMLElement | null {
  return threadWindow.querySelector<HTMLElement>(TIMELINE_ROOT_SELECTOR)?.parentElement ?? null;
}

/**
 * The container a freshly added subtree brought with it, if any. Search only
 * inside the new nodes: a full `querySelector` over a long timeline is exactly
 * the cost this module avoids.
 */
function containerFromAddition(node: Node): HTMLElement | null {
  const element = asSearchableElement(node);
  if (!element) return null;
  if (element.matches(TIMELINE_ROOT_SELECTOR)) return element.parentElement as HTMLElement | null;
  const list = element.querySelector(TIMELINE_ROOT_SELECTOR);
  return (list?.parentElement as HTMLElement | null) ?? null;
}

/**
 * `querySelector` is the only capability this module needs from a node, and
 * duck-typing it keeps the module testable without a real DOM.
 */
function asSearchableElement(node: Node | null): Element | null {
  if (!node) return null;
  const element = node as Element;
  return typeof element.querySelector === "function" && typeof element.matches === "function"
    ? element
    : null;
}

/**
 * The attributes that make a node part of this plugin's scope: whatever the
 * banner's plugin root carries, plus bb's own portal-root triple. Ours go last
 * so a foreign scope cannot rename the plugin.
 */
export function readPluginScopeAttributes(
  anchor: Element | null,
  pluginId: string,
): readonly PluginScopeAttribute[] {
  const attributes: PluginScopeAttribute[] = [];
  const scope = anchor?.closest("[data-bb-plugin-root]");
  if (scope) {
    for (const attribute of Array.from(scope.attributes)) {
      if (attribute.name.startsWith("data-bb-plugin")) attributes.push([attribute.name, attribute.value]);
    }
  }
  attributes.push(["data-todo-inline-plan-mount", ""]);
  // bb's build reads the plugin id from this pair, so keep them next to each other.
  attributes.push(["data-bb-plugin-root", ""]);
  attributes.push(["data-bb-plugin", pluginId]);
  attributes.push([`data-bb-plugin-scope-${pluginId}`, ""]);
  return attributes;
}

export function copyPluginScopeAttributes(
  source: Element | null | readonly PluginScopeAttribute[],
  pluginId: string,
  target: HTMLElement,
): void {
  const attributes: readonly PluginScopeAttribute[] = isScopeAttributes(source)
    ? source
    : readPluginScopeAttributes(source, pluginId);
  for (const [name, value] of attributes) target.setAttribute(name, value);
}

function isScopeAttributes(value: unknown): value is readonly PluginScopeAttribute[] {
  return Array.isArray(value);
}

function rootNodeOf(anchor: Element | null): Node | null {
  if (!anchor) return null;
  if (typeof anchor.getRootNode === "function") return anchor.getRootNode();
  return anchor.ownerDocument ?? null;
}

/**
 * Wait until the banner's anchor sits inside a `[data-thread-window]`, which is
 * what `attachTimelineMount` needs. Resolves synchronously when it already
 * does — the normal case, because a banner renders inside its thread — and
 * otherwise watches the anchor's root until a batch puts the anchor into the
 * document. The observer is gone the moment it resolves.
 */
export function waitForThreadWindow(
  anchor: Element | null,
  pluginId: string,
  onResolved: (threadWindow: HTMLElement, scopeAttrs: readonly PluginScopeAttribute[]) => void,
): () => void {
  let observer: MutationObserver | null = null;

  const stop = () => {
    observer?.disconnect();
    observer = null;
  };

  const attempt = (): boolean => {
    // `closest` returns Element; the marker only ever sits on an HTML element.
    const threadWindow = anchor?.closest(THREAD_WINDOW_SELECTOR) as HTMLElement | null | undefined;
    if (!threadWindow) return false;
    stop();
    onResolved(threadWindow, readPluginScopeAttributes(anchor, pluginId));
    return true;
  };

  if (attempt()) return () => {};

  const root = rootNodeOf(anchor);
  if (!root) return () => {};

  observer = new MutationObserver(() => {
    // Only a batch that put the anchor in the document can bring its window.
    if (!anchor?.isConnected) return;
    attempt();
  });
  observer.observe(root, { childList: true, subtree: true });

  return stop;
}

/**
 * Keep `mount` as the last child of the thread's timeline container, re-adding
 * it whenever bb re-renders the list, wraps it in another element or replaces
 * the container. Reports every attach and detach, and reports a detached thread
 * window so the caller can build a fresh host instead of holding a dead one.
 *
 * Returns a cleanup that stops watching and takes `mount` out of the DOM.
 */
export function attachTimelineMount(
  threadWindow: HTMLElement,
  mount: HTMLElement,
  onAttachedChange: (attached: boolean) => void,
  onWindowDetached?: () => void,
): () => void {
  let disposed = false;
  let attached = false;
  let container: HTMLElement | null = null;
  /**
   * The container plus every ancestor up to the thread window: the only nodes
   * whose child lists this mount reacts to. A record for anything else — a
   * streamed token inside a message row, a widget in a sibling pane — costs one
   * Set lookup and is dropped.
   */
  let watched = new Set<HTMLElement>();
  let detachedReported = false;

  const setAttached = (next: boolean) => {
    if (attached === next) return;
    attached = next;
    onAttachedChange(next);
  };

  const placeLast = (target: HTMLElement) => {
    if (mount.parentElement !== target || mount.nextSibling !== null) target.appendChild(mount);
  };

  /** Record the nodes worth reacting to; false when the target is not ours. */
  const watchChain = (target: HTMLElement): boolean => {
    const chain = new Set<HTMLElement>();
    let node: HTMLElement | null = target;
    while (node) {
      chain.add(node);
      if (node === threadWindow) break;
      node = node.parentElement;
    }
    if (!chain.has(threadWindow)) return false;
    watched = chain;
    return true;
  };

  const enter = (target: HTMLElement) => {
    if (!watchChain(target)) return;
    container = target;
    placeLast(target);
    setAttached(true);
  };

  const leave = () => {
    container = null;
    watched = new Set<HTMLElement>();
    setAttached(false);
  };

  const reportDetached = () => {
    if (detachedReported) return;
    detachedReported = true;
    leave();
    onWindowDetached?.();
  };

  /** Adopt a container that arrived with the nodes this batch added. */
  const adoptFrom = (records: readonly MutationRecord[]): void => {
    for (const record of records) {
      if (record.type !== "childList") continue;
      for (const node of Array.from(record.addedNodes)) {
        const found = containerFromAddition(node);
        if (found) {
          enter(found);
          return;
        }
      }
    }
  };

  function onMutations(records: readonly MutationRecord[]): void {
    if (disposed) return;
    if (!threadWindow.isConnected) {
      // The whole thread view is gone: the caller must pick up a new window.
      reportDetached();
      return;
    }

    if (container === null) {
      // No list yet: only an added subtree can bring one.
      adoptFrom(records);
      return;
    }

    let touched = false;
    for (const record of records) {
      if (watched.has(record.target as HTMLElement)) {
        touched = true;
        break;
      }
    }
    if (!touched) return;

    if (!container.isConnected) {
      // The list was redrawn: adopt whatever replaced it.
      leave();
      adoptFrom(records);
      return;
    }

    if (!watchChain(container)) {
      // The container ended up outside this window; follow the window's own list.
      leave();
      const replacement = findTimelineContainer(threadWindow);
      if (replacement) enter(replacement);
      else adoptFrom(records);
      return;
    }

    placeLast(container);
  }

  const observer = new MutationObserver(onMutations);
  observer.observe(threadWindow, { childList: true, subtree: true });
  const existing = findTimelineContainer(threadWindow);
  if (existing) enter(existing);

  return () => {
    disposed = true;
    observer.disconnect();
    leave();
    if (mount.parentElement) mount.parentElement.removeChild(mount);
  };
}
