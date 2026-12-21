// The mount follows bb's timeline through a small, hand-rolled DOM instead of
// a real browser: the module only needs child lists, attributes, `isConnected`
// and mutation records, and a fake keeps `bun test` dependency-free.
// `tsc` skips this file (see tsconfig `exclude`).
import { beforeEach, describe, expect, it } from "bun:test";
import {
  attachTimelineMount,
  copyPluginScopeAttributes,
  findTimelineContainer,
  readPluginScopeAttributes,
  waitForThreadWindow,
} from "./timeline-mount";

// ---------- minimal DOM ----------

interface FakeAttribute {
  name: string;
  value: string;
}

/** One child-list change, shaped like the `MutationRecord` fields the module reads. */
interface FakeMutation {
  target: FakeNode;
  added: FakeNode[];
  removed: FakeNode[];
}

const mutationLog: FakeMutation[] = [];

class FakeNode {
  parentElement: FakeNode | null = null;
  children: FakeNode[] = [];
  attributes: FakeAttribute[] = [];
  /** Marks the fake `document` root so `isConnected` has somewhere to stop. */
  isDocumentRoot = false;
  readonly tagName: string;

  constructor(tagName = "div") {
    this.tagName = tagName;
  }

  setAttribute(name: string, value: string): void {
    const existing = this.attributes.find((attribute) => attribute.name === name);
    if (existing) existing.value = value;
    else this.attributes.push({ name, value });
  }

  getAttribute(name: string): string | null {
    return this.attributes.find((attribute) => attribute.name === name)?.value ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.getAttribute(name) !== null;
  }

  appendChild(child: FakeNode): FakeNode {
    if (child.parentElement) child.parentElement.removeChild(child);
    this.children.push(child);
    child.parentElement = this;
    mutationLog.push({ target: this, added: [child], removed: [] });
    return child;
  }

  removeChild(child: FakeNode): FakeNode {
    const index = this.children.indexOf(child);
    if (index === -1) throw new Error(`${child.tagName} is not a child of ${this.tagName}`);
    this.children.splice(index, 1);
    child.parentElement = null;
    mutationLog.push({ target: this, added: [], removed: [child] });
    return child;
  }

  remove(): void {
    this.parentElement?.removeChild(this);
  }

  get nextSibling(): FakeNode | null {
    const parent = this.parentElement;
    if (!parent) return null;
    return parent.children[parent.children.indexOf(this) + 1] ?? null;
  }

  get isConnected(): boolean {
    let node: FakeNode | null = this;
    while (node) {
      if (node.isDocumentRoot) return true;
      node = node.parentElement;
    }
    return false;
  }

  getRootNode(): FakeNode {
    let node: FakeNode = this;
    while (node.parentElement) node = node.parentElement;
    return node;
  }

  matches(selector: string): boolean {
    return matchesSelector(this, selector);
  }

  closest(selector: string): FakeNode | null {
    let node: FakeNode | null = this;
    while (node) {
      if (matchesSelector(node, selector)) return node;
      node = node.parentElement;
    }
    return null;
  }

  querySelector(selector: string): FakeNode | null {
    queried += 1;
    for (const child of this.children) {
      if (matchesSelector(child, selector)) return child;
      const nested = child.querySelector(selector);
      if (nested) return nested;
    }
    return null;
  }
}

/** How many `querySelector` calls the module made: the cost this design avoids. */
let queried = 0;

/** Only the selector shapes this plugin uses: `[attr]` and `[attr="value"]`. */
function matchesSelector(element: FakeNode, selector: string): boolean {
  const match = /^\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(selector);
  if (!match) throw new Error(`unsupported selector in test: ${selector}`);
  const value = element.getAttribute(match[1]);
  return match[2] === undefined ? value !== null : value === match[2];
}

function isSelfOrAncestor(ancestor: FakeNode, node: FakeNode): boolean {
  let current: FakeNode | null = node;
  while (current) {
    if (current === ancestor) return true;
    current = current.parentElement;
  }
  return false;
}

class FakeMutationObserver {
  static active = new Set<FakeMutationObserver>();

  private target: FakeNode | null = null;
  private subtree = false;
  private cursor = mutationLog.length;
  private readonly callback: (records: MutationRecord[]) => void;

  constructor(callback: (records: MutationRecord[]) => void) {
    this.callback = callback;
  }

  observe(target: FakeNode, options?: { childList?: boolean; subtree?: boolean }): void {
    this.target = target;
    this.subtree = options?.subtree === true;
    this.cursor = mutationLog.length;
    FakeMutationObserver.active.add(this);
  }

  disconnect(): void {
    this.target = null;
    FakeMutationObserver.active.delete(this);
  }

  hasPending(): boolean {
    if (!this.target) return false;
    for (let index = this.cursor; index < mutationLog.length; index += 1) {
      const changed = mutationLog[index].target;
      if (changed === this.target) return true;
      if (this.subtree && isSelfOrAncestor(this.target, changed)) return true;
    }
    return false;
  }

  fire(): void {
    const records: MutationRecord[] = [];
    for (let index = this.cursor; index < mutationLog.length; index += 1) {
      const change = mutationLog[index];
      const reached = change.target === this.target ||
        (this.subtree && isSelfOrAncestor(this.target, change.target));
      if (!reached) continue;
      records.push({
        type: "childList",
        target: change.target,
        addedNodes: change.added,
        removedNodes: change.removed,
      } as unknown as MutationRecord);
    }
    this.cursor = mutationLog.length;
    this.callback(records);
  }
}

/** Deliver queued mutations until no observer reacts, like a browser's loop. */
function flushMutations(limit = 50): void {
  for (let pass = 0; pass < limit; pass += 1) {
    let fired = false;
    for (const observer of Array.from(FakeMutationObserver.active)) {
      if (!FakeMutationObserver.active.has(observer) || !observer.hasPending()) continue;
      fired = true;
      observer.fire();
    }
    if (!fired) return;
  }
  throw new Error("mutation observers did not settle");
}

globalThis.MutationObserver = FakeMutationObserver as unknown as typeof MutationObserver;

const asElement = <T>(node: FakeNode): T => node as unknown as T;

// ---------- fixtures ----------

interface Tree {
  root: FakeNode;
  threadWindow: FakeNode;
  scroller: FakeNode;
}

function makeThreadWindow(withTimeline = true): Tree {
  const root = new FakeNode("html");
  root.isDocumentRoot = true;
  const threadWindow = root.appendChild(new FakeNode("div"));
  threadWindow.setAttribute("data-thread-window", "");
  const scroller = threadWindow.appendChild(new FakeNode("div"));
  if (withTimeline) scroller.appendChild(makeTimelineContainer());
  return { root, threadWindow, scroller };
}

function makeTimelineContainer(): FakeNode {
  const container = new FakeNode("div");
  container.appendChild(new FakeNode("div")).setAttribute("data-timeline-row-list", "top-level");
  return container;
}

beforeEach(() => {
  mutationLog.length = 0;
  queried = 0;
  FakeMutationObserver.active.clear();
});

describe("findTimelineContainer", () => {
  it("returns the parent of the timeline row list", () => {
    const { threadWindow, scroller } = makeThreadWindow();
    expect(findTimelineContainer(asElement(threadWindow))).toBe(scroller.children[0] as unknown as HTMLElement);
  });

  it("returns null while the thread has not drawn its timeline", () => {
    const { threadWindow } = makeThreadWindow(false);
    expect(findTimelineContainer(asElement(threadWindow))).toBeNull();
  });
});

describe("plugin scope attributes", () => {
  it("reads the anchor's plugin root and adds bb's portal-root triple", () => {
    const scope = new FakeNode("div");
    scope.setAttribute("data-bb-plugin-root", "");
    scope.setAttribute("data-bb-plugin", "todo-inline-plan");
    scope.setAttribute("data-bb-plugin-scope-todo-inline-plan", "");
    const anchor = scope.appendChild(new FakeNode("span"));

    const attributes = readPluginScopeAttributes(asElement(anchor), "todo-inline-plan");
    const names = attributes.map(([name]) => name);

    expect(names).toContain("data-todo-inline-plan-mount");
    expect(names).toContain("data-bb-plugin-root");
    expect(new Map(attributes).get("data-bb-plugin")).toBe("todo-inline-plan");
    expect(names).toContain("data-bb-plugin-scope-todo-inline-plan");
  });

  it("marks a mount from the anchor or from already-read attributes", () => {
    const scope = new FakeNode("div");
    scope.setAttribute("data-bb-plugin", "todo-inline-plan");
    const anchor = scope.appendChild(new FakeNode("span"));

    const fromAnchor = new FakeNode("div");
    copyPluginScopeAttributes(asElement(anchor), "todo-inline-plan", asElement(fromAnchor));
    expect(fromAnchor.getAttribute("data-bb-plugin")).toBe("todo-inline-plan");
    expect(fromAnchor.getAttribute("data-todo-inline-plan-mount")).toBe("");

    const fromAttributes = new FakeNode("div");
    copyPluginScopeAttributes(readPluginScopeAttributes(asElement(anchor), "todo-inline-plan"), "todo-inline-plan", asElement(fromAttributes));
    expect(fromAttributes.getAttribute("data-bb-plugin")).toBe("todo-inline-plan");
    expect(fromAttributes.getAttribute("data-bb-plugin-scope-todo-inline-plan")).toBe("");
  });

  it("still marks the mount when the anchor has no plugin scope", () => {
    const target = new FakeNode("div");

    copyPluginScopeAttributes(null, "todo-inline-plan", asElement(target));

    expect(target.getAttribute("data-bb-plugin")).toBe("todo-inline-plan");
    expect(target.getAttribute("data-todo-inline-plan-mount")).toBe("");
  });
});

describe("waitForThreadWindow", () => {
  it("resolves at once when the anchor is already inside a thread window", () => {
    const { threadWindow, scroller } = makeThreadWindow();
    const anchor = scroller.appendChild(new FakeNode("span"));
    const seen: FakeNode[] = [];

    const stop = waitForThreadWindow(asElement(anchor), "todo-inline-plan", (window) => seen.push(window as unknown as FakeNode));

    expect(seen).toEqual([threadWindow]);
    stop();
  });

  it("waits for the window to be drawn, then resolves once", () => {
    const root = new FakeNode("html");
    root.isDocumentRoot = true;
    const holder = root.appendChild(new FakeNode("div"));
    const anchor = holder.appendChild(new FakeNode("span"));
    const seen: FakeNode[] = [];

    const stop = waitForThreadWindow(asElement(anchor), "todo-inline-plan", (window) => seen.push(window as unknown as FakeNode));
    flushMutations();
    expect(seen).toEqual([]);

    const threadWindow = root.appendChild(new FakeNode("div"));
    threadWindow.setAttribute("data-thread-window", "");
    threadWindow.appendChild(holder);
    flushMutations();

    expect(seen).toEqual([threadWindow]);
    expect(FakeMutationObserver.active.size).toBe(0);
    stop();
  });

  it("stops watching after cleanup", () => {
    const root = new FakeNode("html");
    root.isDocumentRoot = true;
    const holder = root.appendChild(new FakeNode("div"));
    const anchor = holder.appendChild(new FakeNode("span"));
    const seen: FakeNode[] = [];

    const stop = waitForThreadWindow(asElement(anchor), "todo-inline-plan", (window) => seen.push(window as unknown as FakeNode));
    stop();

    const threadWindow = root.appendChild(new FakeNode("div"));
    threadWindow.setAttribute("data-thread-window", "");
    threadWindow.appendChild(holder);
    flushMutations();

    expect(seen).toEqual([]);
  });
});

describe("attachTimelineMount", () => {
  it("waits for the timeline, then holds the last slot", () => {
    const { threadWindow, scroller } = makeThreadWindow(false);
    const mount = new FakeNode("div");
    const attached: boolean[] = [];

    const detach = attachTimelineMount(asElement(threadWindow), asElement(mount), (value) => attached.push(value));
    flushMutations();
    expect(attached).toEqual([]);
    expect(mount.parentElement).toBeNull();

    const container = scroller.appendChild(makeTimelineContainer());
    flushMutations();

    expect(attached).toEqual([true]);
    expect(mount.parentElement).toBe(container);
    expect(container.children.at(-1)).toBe(mount);
    detach();
  });

  it("stays the last child when bb appends rows to the timeline", () => {
    const { threadWindow, scroller } = makeThreadWindow();
    const container = scroller.children[0];
    const mount = new FakeNode("div");
    const detach = attachTimelineMount(asElement(threadWindow), asElement(mount), () => {});
    flushMutations();

    container.appendChild(new FakeNode("div"));
    container.appendChild(new FakeNode("div"));
    flushMutations();

    expect(container.children.at(-1)).toBe(mount);
    expect(container.children).toHaveLength(4);
    detach();
  });

  it("ignores a streaming batch inside a message row without re-querying the timeline", () => {
    const { threadWindow, scroller } = makeThreadWindow();
    const container = scroller.children[0];
    const row = container.appendChild(new FakeNode("div"));
    const mount = new FakeNode("div");
    const detach = attachTimelineMount(asElement(threadWindow), asElement(mount), () => {});
    flushMutations();
    const before = queried;

    // Tokens land deep inside a row: not a watched node, so nothing to redo.
    const span = row.appendChild(new FakeNode("span"));
    span.appendChild(new FakeNode("em"));
    flushMutations();

    expect(queried).toBe(before);
    expect(mount.parentElement).toBe(container);
    expect(container.children.at(-1)).toBe(mount);
    detach();
  });

  it("moves the mount out of wherever it already was", () => {
    const { threadWindow, scroller } = makeThreadWindow();
    const elsewhere = new FakeNode("div");
    const mount = elsewhere.appendChild(new FakeNode("div"));
    const detach = attachTimelineMount(asElement(threadWindow), asElement(mount), () => {});
    flushMutations();

    expect(elsewhere.children).toHaveLength(0);
    expect(mount.parentElement).toBe(scroller.children[0]);
    detach();
  });

  it("re-attaches when bb redraws the timeline container", () => {
    const { threadWindow, scroller } = makeThreadWindow();
    const first = scroller.children[0];
    const mount = new FakeNode("div");
    const attached: boolean[] = [];
    let windowDetached = 0;
    const detach = attachTimelineMount(
      asElement(threadWindow),
      asElement(mount),
      (value) => attached.push(value),
      () => {
        windowDetached += 1;
      },
    );
    flushMutations();
    expect(attached).toEqual([true]);

    scroller.removeChild(first);
    const second = scroller.appendChild(makeTimelineContainer());
    flushMutations();

    expect(attached).toEqual([true, false, true]);
    expect(windowDetached).toBe(0);
    expect(mount.parentElement).toBe(second);
    expect(second.children.at(-1)).toBe(mount);
    detach();
  });

  it("rebuilds the ancestor chain when the container's grandparent is replaced", () => {
    const { threadWindow } = makeThreadWindow();
    const chain: FakeNode[] = [threadWindow.children[0]];
    const container = chain[0].children[0];
    const mount = new FakeNode("div");
    const attached: boolean[] = [];
    const detach = attachTimelineMount(asElement(threadWindow), asElement(mount), (value) => attached.push(value));
    flushMutations();
    expect(FakeMutationObserver.active.size).toBe(1); // one observer for the whole mount

    // Replace the container's parent with a fresh element holding the same container.
    threadWindow.removeChild(chain[0]);
    const replacement = threadWindow.appendChild(new FakeNode("div"));
    replacement.appendChild(container);
    flushMutations();

    expect(attached).toEqual([true]);
    expect(mount.parentElement).toBe(container);
    detach();
  });

  it("rebuilds the ancestor chain when bb wraps the container", () => {
    const { threadWindow, scroller } = makeThreadWindow();
    const container = scroller.children[0];
    const mount = new FakeNode("div");
    const attached: boolean[] = [];
    const detach = attachTimelineMount(asElement(threadWindow), asElement(mount), (value) => attached.push(value));
    flushMutations();
    expect(FakeMutationObserver.active.size).toBe(1);

    const wrapper = new FakeNode("div");
    scroller.removeChild(container);
    scroller.appendChild(wrapper);
    wrapper.appendChild(container);
    flushMutations();

    expect(attached).toEqual([true]);
    expect(mount.parentElement).toBe(container);
    expect(FakeMutationObserver.active.size).toBe(1);

    detach();
    expect(FakeMutationObserver.active.size).toBe(0);
    expect(mount.parentElement).toBeNull();
  });

  it("follows a second thread window and lets go of the first", () => {
    const first = makeThreadWindow();
    const second = makeThreadWindow();
    const mount = new FakeNode("div");

    const detachFirst = attachTimelineMount(asElement(first.threadWindow), asElement(mount), () => {});
    flushMutations();
    expect(mount.parentElement).toBe(first.scroller.children[0]);

    detachFirst();
    const detachSecond = attachTimelineMount(asElement(second.threadWindow), asElement(mount), () => {});
    flushMutations();

    expect(mount.parentElement).toBe(second.scroller.children[0]);
    expect(second.scroller.children[0].children.at(-1)).toBe(mount);
    detachSecond();
  });

  it("reports a detached thread window, and only for that", () => {
    const { root, threadWindow, scroller } = makeThreadWindow();
    const container = scroller.children[0];
    const mount = new FakeNode("div");
    const attached: boolean[] = [];
    let windowDetached = 0;
    const detach = attachTimelineMount(
      asElement(threadWindow),
      asElement(mount),
      (value) => attached.push(value),
      () => {
        windowDetached += 1;
      },
    );
    flushMutations();

    // The whole thread view goes away; a later render inside the dead tree is
    // what tells the mount its window is gone.
    root.removeChild(threadWindow);
    container.appendChild(new FakeNode("div"));
    flushMutations();

    expect(windowDetached).toBe(1);
    expect(attached).toEqual([true, false]);
    detach();
  });

  it("cleans up: removes the mount, reports the detach and stops watching", () => {
    const { threadWindow, scroller } = makeThreadWindow();
    const container = scroller.children[0];
    const mount = new FakeNode("div");
    const attached: boolean[] = [];
    const detach = attachTimelineMount(asElement(threadWindow), asElement(mount), (value) => attached.push(value));
    flushMutations();

    detach();
    expect(attached).toEqual([true, false]);
    expect(mount.parentElement).toBeNull();
    expect(FakeMutationObserver.active.size).toBe(0);

    container.appendChild(new FakeNode("div"));
    flushMutations();
    expect(mount.parentElement).toBeNull();
    expect(attached).toEqual([true, false]);
  });
});
