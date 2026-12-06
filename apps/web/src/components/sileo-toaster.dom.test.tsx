import enCommon from "@cockpit-chess/locales/src/en-US/common.json";
import esCommon from "@cockpit-chess/locales/src/es-MX/common.json";
import { Toaster, toast } from "@cockpit-chess/ui/components/sileo";
import { createInstance } from "i18next";
import { act, StrictMode, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UiLabelsBridge } from "./ui-labels-bridge";

vi.mock("sileo/styles.css", () => ({}));

type RegisteredObserver = {
  target: FakeNode;
  options: MutationObserverInit;
  callback: () => void;
  scheduled: boolean;
};

const activeObservers = new Set<RegisteredObserver>();

function notifyObservers(
  node: FakeNode | null,
  kind: "childList" | "attributes",
  attrName?: string,
): void {
  if (activeObservers.size === 0 || !node) return;
  for (const obs of activeObservers) {
    if (kind === "childList" && !obs.options.childList) continue;
    if (kind === "attributes") {
      if (!obs.options.attributes) continue;
      if (
        obs.options.attributeFilter &&
        (attrName === undefined || !obs.options.attributeFilter.includes(attrName))
      ) {
        continue;
      }
    }
    let matched = node === obs.target;
    if (!matched && obs.options.subtree) {
      let cur = node.parentNode;
      while (cur) {
        if (cur === obs.target) {
          matched = true;
          break;
        }
        cur = cur.parentNode;
      }
    }
    if (matched && !obs.scheduled) {
      obs.scheduled = true;
      queueMicrotask(() => {
        obs.scheduled = false;
        if (activeObservers.has(obs)) obs.callback();
      });
    }
  }
}

class FakeMutationObserver {
  private entry: RegisteredObserver | null = null;
  constructor(private readonly callback: () => void) {}
  observe(target: FakeNode, options: MutationObserverInit = {}) {
    this.disconnect();
    this.entry = { target, options, callback: this.callback, scheduled: false };
    activeObservers.add(this.entry);
  }
  disconnect() {
    if (this.entry) {
      activeObservers.delete(this.entry);
      this.entry = null;
    }
  }
}

class FakeMouseEvent {
  readonly bubbles: boolean;
  readonly cancelable: boolean;
  defaultPrevented = false;
  propagationStopped = false;
  target: unknown = null;
  currentTarget: unknown = null;
  constructor(
    readonly type: string,
    init?: { bubbles?: boolean; cancelable?: boolean },
  ) {
    this.bubbles = init?.bubbles ?? false;
    this.cancelable = init?.cancelable ?? false;
  }
  preventDefault() {
    this.defaultPrevented = true;
  }
  stopPropagation() {
    this.propagationStopped = true;
  }
}

function matchesSimple(el: FakeElement, token: string): boolean {
  const attr = token.match(/^\[([^=\]]+)(?:=["']([^"']*)["'])?\]$/);
  if (attr) {
    const val = el.getAttribute(attr[1]!);
    return attr[2] !== undefined ? val === attr[2] : val !== null;
  }
  return el.localName === token.toLowerCase();
}

function matchesSelectorPart(el: FakeElement, part: string): boolean {
  const tokens = part.trim().split(/\s+/);
  const last = tokens.at(-1);
  if (!last || !matchesSimple(el, last)) return false;
  let ancestor = el.parentNode;
  for (let i = tokens.length - 2; i >= 0; i--) {
    const needed = tokens[i]!;
    let matched = false;
    while (ancestor instanceof FakeElement) {
      if (matchesSimple(ancestor, needed)) {
        matched = true;
        ancestor = ancestor.parentNode;
        break;
      }
      ancestor = ancestor.parentNode;
    }
    if (!matched) return false;
  }
  return true;
}

function matchesSelector(el: FakeElement, selector: string): boolean {
  return selector.split(",").some((part) => matchesSelectorPart(el, part));
}

class FakeNode {
  childNodes: FakeNode[] = [];
  parentNode: FakeNode | null = null;
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>();
  constructor(
    readonly ownerDocument: FakeDocument | null,
    readonly nodeType: number,
    readonly nodeName: string,
  ) {}
  appendChild<T extends FakeNode>(child: T): T {
    child.parentNode?.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    notifyObservers(this, "childList");
    return child;
  }
  insertBefore<T extends FakeNode>(child: T, ref: FakeNode | null): T {
    if (!ref) return this.appendChild(child);
    child.parentNode?.removeChild(child);
    const index = this.childNodes.indexOf(ref);
    if (index === -1) return this.appendChild(child);
    child.parentNode = this;
    this.childNodes.splice(index, 0, child);
    notifyObservers(this, "childList");
    return child;
  }
  removeChild<T extends FakeNode>(child: T): T {
    const index = this.childNodes.indexOf(child);
    if (index !== -1) {
      this.childNodes.splice(index, 1);
      child.parentNode = null;
      notifyObservers(this, "childList");
    }
    return child;
  }
  append(...nodes: FakeNode[]) {
    for (const node of nodes) this.appendChild(node);
  }
  remove() {
    this.parentNode?.removeChild(this);
  }
  addEventListener(type: string, listener: (event: unknown) => void) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }
  removeEventListener(type: string, listener: (event: unknown) => void) {
    this.listeners.get(type)?.delete(listener);
  }
  dispatchEvent(event: FakeMouseEvent) {
    if (!event.target) event.target = this;
    let cur: FakeNode | null = this;
    while (cur) {
      event.currentTarget = cur;
      for (const listener of cur.listeners.get(event.type) ?? []) listener(event);
      if (event.propagationStopped) break;
      cur = event.bubbles ? cur.parentNode : null;
    }
    return !event.defaultPrevented;
  }
  closest(selector: string): FakeElement | null {
    let cur: FakeNode | null = this;
    while (cur instanceof FakeElement) {
      if (matchesSelector(cur, selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  querySelector(selector: string): FakeElement | null {
    for (const child of this.childNodes) {
      if (child instanceof FakeElement) {
        if (matchesSelector(child, selector)) return child;
        const found = child.querySelector(selector);
        if (found) return found;
      }
    }
    return null;
  }
  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = [];
    for (const child of this.childNodes) {
      if (child instanceof FakeElement) {
        if (matchesSelector(child, selector)) out.push(child);
        out.push(...child.querySelectorAll(selector));
      }
    }
    return out;
  }
}

class FakeText extends FakeNode {
  nodeValue: string;
  constructor(ownerDocument: FakeDocument, text: string, nodeType = 3) {
    super(ownerDocument, nodeType, nodeType === 3 ? "#text" : "#comment");
    this.nodeValue = text;
  }
  get textContent() {
    return this.nodeValue;
  }
  set textContent(value: string) {
    this.nodeValue = value;
  }
}

class FakeElement extends FakeNode {
  readonly attributes = new Map<string, string>();
  readonly style: Record<string, unknown> & {
    setProperty: (name: string, value: string) => void;
    removeProperty: (name: string) => void;
  } = {
    setProperty: (name: string, value: string) => {
      this.style[name] = value;
    },
    removeProperty: (name: string) => {
      delete this.style[name];
    },
  };
  scrollWidth = 120;
  scrollHeight = 40;
  readonly tagName: string;
  constructor(
    ownerDocument: FakeDocument,
    readonly localName: string,
    readonly namespaceURI: string,
  ) {
    super(ownerDocument, 1, localName.toUpperCase());
    this.tagName = this.nodeName;
  }
  setAttribute(name: string, value: unknown) {
    this.attributes.set(name, String(value));
    notifyObservers(this, "attributes", name);
  }
  setAttributeNS(_ns: string, name: string, value: unknown) {
    this.setAttribute(name, value);
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  hasAttribute(name: string) {
    return this.attributes.has(name);
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
    notifyObservers(this, "attributes", name);
  }
  getBoundingClientRect() {
    return { left: 0, right: 120, top: 0, bottom: 40, width: 120, height: 40 };
  }
  get textContent(): string {
    return this.childNodes
      .map((child) =>
        child instanceof FakeText || child instanceof FakeElement ? child.textContent : "",
      )
      .join("");
  }
  set textContent(value: string) {
    this.childNodes = [];
    if (value) this.appendChild(this.ownerDocument!.createTextNode(value));
  }
}

class FakeDocument extends FakeNode {
  readonly documentElement: FakeElement;
  readonly head: FakeElement;
  readonly body: FakeElement;
  readonly activeElement = null;
  defaultView: unknown = null;
  constructor() {
    super(null, 9, "#document");
    this.documentElement = this.appendChild(this.createElement("html"));
    this.head = this.documentElement.appendChild(this.createElement("head"));
    this.body = this.documentElement.appendChild(this.createElement("body"));
  }
  createElement(tag: string) {
    return new FakeElement(this, tag.toLowerCase(), "http://www.w3.org/1999/xhtml");
  }
  createElementNS(ns: string, tag: string) {
    return new FakeElement(this, tag, ns);
  }
  createTextNode(text: string) {
    return new FakeText(this, text);
  }
  createComment(text: string) {
    return new FakeText(this, text, 8);
  }
}

let doc: FakeDocument;
let container: FakeElement;
let root: Root;
let matchMediaWide = false;
const matchMediaListeners = new Set<(event: { matches: boolean; media: string }) => void>();

function setMatchMediaWide(next: boolean): void {
  matchMediaWide = next;
  const event = { matches: next, media: "(min-width: 768px)" };
  for (const listener of matchMediaListeners) listener(event);
}

beforeEach(() => {
  matchMediaWide = false;
  matchMediaListeners.clear();
  activeObservers.clear();
  doc = new FakeDocument();
  const classes = {
    Node: FakeNode,
    Element: FakeElement,
    HTMLElement: FakeElement,
    SVGElement: FakeElement,
    HTMLIFrameElement: class {},
    MouseEvent: FakeMouseEvent,
    MutationObserver: FakeMutationObserver,
    ResizeObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  };
  const win = {
    ...classes,
    document: doc,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    requestAnimationFrame: (cb: FrameRequestCallback) => globalThis.setTimeout(() => cb(0), 0),
    cancelAnimationFrame: (id: number) => globalThis.clearTimeout(id),
    getComputedStyle: () => ({
      paddingLeft: "8",
      paddingRight: "8",
      fontSize: "16px",
      fontFamily: "sans-serif",
    }),
    matchMedia: (query: string) => {
      const isWideQuery = query === "(min-width: 768px)";
      return {
        media: query,
        get matches() {
          return isWideQuery && matchMediaWide;
        },
        addEventListener(
          type: string,
          listener: (event: { matches: boolean; media: string }) => void,
        ) {
          if (type === "change" && isWideQuery) matchMediaListeners.add(listener);
        },
        removeEventListener(
          type: string,
          listener: (event: { matches: boolean; media: string }) => void,
        ) {
          if (type === "change" && isWideQuery) matchMediaListeners.delete(listener);
        },
      };
    },
    addEventListener() {},
    removeEventListener() {},
  };
  doc.defaultView = win;
  vi.stubGlobal("window", win);
  vi.stubGlobal("document", doc);
  vi.stubGlobal("getComputedStyle", win.getComputedStyle);
  vi.stubGlobal("requestAnimationFrame", win.requestAnimationFrame);
  vi.stubGlobal("cancelAnimationFrame", win.cancelAnimationFrame);
  for (const [name, value] of Object.entries(classes)) vi.stubGlobal(name, value);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

  container = doc.body.appendChild(doc.createElement("div"));
  root = createRoot(container as unknown as Element);
});

afterEach(() => {
  act(() => {
    toast.clear();
    root.unmount();
  });
  container.remove();
  activeObservers.clear();
  vi.unstubAllGlobals();
});

async function mountToaster(language?: "en-US" | "es-MX") {
  if (language) {
    const i18n = createInstance();
    await i18n.init({
      lng: language,
      resources: { "en-US": { common: enCommon }, "es-MX": { common: esCommon } },
      defaultNS: "common",
      interpolation: { escapeValue: false },
      react: { useSuspense: false },
    });
    await act(async () => {
      root.render(
        <I18nextProvider i18n={i18n}>
          <UiLabelsBridge>
            <Toaster position="bottom-center" />
          </UiLabelsBridge>
        </I18nextProvider>,
      );
    });
  } else {
    await act(async () => {
      root.render(<Toaster position="bottom-center" />);
    });
  }
  // Flush the lazy import of `./sileo-toaster`.
  await act(async () => {
    await import("@cockpit-chess/ui/components/sileo-toaster");
  });
}

describe("Toaster action nesting", () => {
  it("renders action toasts as a single button control with no nested interactive descendants", async () => {
    await mountToaster();
    const onUndo = vi.fn();

    await act(async () => {
      toast.success("User archived", {
        duration: 8000,
        action: { label: "Undo", onClick: onUndo },
      });
      await Promise.resolve();
    });

    const toastEl = container.querySelector("[data-sileo-toast]");
    expect(toastEl).not.toBeNull();
    expect(toastEl?.tagName).toBe("BUTTON");
    expect(toastEl?.getAttribute("aria-label")).toBe("User archived — Undo");
    expect(toastEl?.querySelectorAll("a, button, [role='button'], [tabindex]")).toHaveLength(0);

    const actionPill = toastEl?.querySelector("[data-sileo-button]");
    expect(actionPill?.tagName).toBe("SPAN");
    expect(actionPill?.getAttribute("data-state")).toBe("success");
    expect(actionPill?.textContent).toBe("Undo");

    act(() => {
      actionPill?.dispatchEvent(new FakeMouseEvent("click", { bubbles: true, cancelable: true }));
    });
    expect(onUndo).toHaveBeenCalledTimes(1);

    act(() => {
      toastEl?.dispatchEvent(new FakeMouseEvent("click", { bubbles: true, cancelable: true }));
    });
    expect(onUndo).toHaveBeenCalledTimes(2);

    // Exiting (dismissed) toasts ignore late clicks.
    toastEl?.setAttribute("data-exiting", "true");
    act(() => {
      toastEl?.dispatchEvent(new FakeMouseEvent("click", { bubbles: true, cancelable: true }));
    });
    expect(onUndo).toHaveBeenCalledTimes(2);
  });

  it("moves overflowing message text into description under a short title alongside the action pill", async () => {
    await mountToaster("en-US");
    const onRetry = vi.fn();
    const long = "We couldn't reach the server while saving your changes. Try again.";

    await act(async () => {
      toast.error(long, { action: { label: "Try again", onClick: onRetry } });
      await Promise.resolve();
    });

    const toastEl = container.querySelector("[data-sileo-toast]");
    // WCAG 2.5.3 Label in Name: includes the visible localized title, full message, and action.
    expect(toastEl?.getAttribute("aria-label")).toBe(
      `${enCommon.toast.error}: ${long} — Try again`,
    );
    expect(toastEl?.querySelector("[data-sileo-title]")?.textContent).toBe(enCommon.toast.error);
    const desc = toastEl?.querySelector("[data-sileo-description]");
    expect(desc?.textContent).toContain(long);
    expect(desc?.querySelector("[data-sileo-button]")?.textContent).toBe("Try again");
    expect(toastEl?.querySelectorAll("a, button, [role='button']")).toHaveLength(0);
  });

  it("uses the localized Spanish status title in a promoted action toast's accessible name", async () => {
    await mountToaster("es-MX");
    const onUndo = vi.fn();
    const longEs =
      "Puedes crear 5 partidas simultáneas por hora. Vuelve a intentarlo en 60 minutos.";

    await act(async () => {
      toast.success(longEs, { action: { label: "Deshacer", onClick: onUndo } });
      await Promise.resolve();
    });

    const toastEl = container.querySelector("[data-sileo-toast]");
    expect(toastEl?.querySelector("[data-sileo-title]")?.textContent).toBe(esCommon.toast.success);
    expect(toastEl?.getAttribute("aria-label")).toBe(
      `${esCommon.toast.success}: ${longEs} — Deshacer`,
    );
  });
});

function liveItems(channel: "polite" | "assertive"): string[] {
  return container.querySelectorAll(`[data-toast-live="${channel}"] p`).map((el) => el.textContent);
}

function SiblingToastEmitter({ message }: { message: string }) {
  // effect:audited — test harness emits a toast during the commit passive-effect phase.
  useEffect(() => {
    toast.error(message);
  }, [message]);
  return null;
}

describe("Toaster readability, localization, and screen-reader announcements", () => {
  it("keeps short toasts in the compact pill without a description and announces politely once", async () => {
    await mountToaster("en-US");

    const polite = container.querySelector('[data-toast-live="polite"]');
    const assertive = container.querySelector('[data-toast-live="assertive"]');
    expect(polite?.getAttribute("role")).toBe("status");
    expect(polite?.getAttribute("aria-live")).toBe("polite");
    expect(polite?.getAttribute("aria-atomic")).toBe("false");
    expect(polite?.getAttribute("aria-relevant")).toBe("additions");
    expect(assertive?.getAttribute("role")).toBe("alert");
    expect(assertive?.getAttribute("aria-live")).toBe("assertive");
    expect(assertive?.getAttribute("aria-atomic")).toBe("false");
    expect(assertive?.getAttribute("aria-relevant")).toBe("additions");

    await act(async () => {
      toast.success("Saved");
      await Promise.resolve();
    });

    const toastEl = container.querySelector("[data-sileo-toast]");
    expect(toastEl?.querySelector("[data-sileo-title]")?.textContent).toBe("Saved");
    expect(toastEl?.querySelector("[data-sileo-content]")).toBeNull();
    expect(toastEl?.querySelector("[data-sileo-description]")).toBeNull();
    expect(liveItems("polite")).toEqual(["Saved"]);
    expect(assertive?.textContent).toBe("");

    // Sileo's dynamic viewport is silenced and its decorative SVGs hidden so
    // assistive tech never double-announces or reads English icon titles.
    const viewport = container.querySelector("[data-sileo-viewport]");
    const canvas = toastEl?.querySelector("[data-sileo-canvas]");
    const badge = toastEl?.querySelector("[data-sileo-badge]");
    expect(viewport?.getAttribute("aria-live")).toBe("off");
    expect(canvas?.getAttribute("aria-hidden")).toBe("true");
    expect(badge?.getAttribute("aria-hidden")).toBe("true");

    // Re-mutating aria-live/aria-hidden on existing descendants triggers the
    // attribute-filtered subtree observer to re-sanitize them.
    await act(async () => {
      viewport?.setAttribute("aria-live", "polite");
      canvas?.setAttribute("aria-hidden", "false");
      badge?.setAttribute("aria-hidden", "false");
      await Promise.resolve();
    });
    expect(viewport?.getAttribute("aria-live")).toBe("off");
    expect(canvas?.getAttribute("aria-hidden")).toBe("true");
    expect(badge?.getAttribute("aria-hidden")).toBe("true");
  });

  it("renders long error messages under a localized short title and announces assertively once", async () => {
    await mountToaster("es-MX");
    const longEs = "Demasiados intentos. Espera unos minutos e inténtalo de nuevo.";

    await act(async () => {
      toast.error(longEs);
      await Promise.resolve();
    });

    const toastEl = container.querySelector("[data-sileo-toast]");
    expect(toastEl?.querySelector("[data-sileo-title]")?.textContent).toBe(esCommon.toast.error);
    const desc = toastEl?.querySelector("[data-sileo-description]");
    expect(desc?.textContent).toBe(longEs);
    // The full message appears once in the visible DOM, never duplicated in the title.
    expect(toastEl?.querySelector("[data-sileo-title]")?.textContent).not.toContain(longEs);
    expect(liveItems("assertive")).toEqual([longEs]);
    expect(container.querySelector('[data-toast-live="polite"]')?.textContent).toBe("");
    expect(container.querySelector("[data-sileo-viewport]")?.getAttribute("aria-live")).toBe("off");
  });

  it("uses localized short titles for Spanish success, warning, info, and neutral toasts", async () => {
    await mountToaster("es-MX");
    const longEs =
      "No tienes conexión. Este cambio se enviará cuando te vuelvas a conectar. Mantén esta pestaña abierta.";

    await act(async () => {
      toast.success(longEs);
      toast.warning(longEs);
      toast.info(longEs);
      toast.message(longEs);
      await Promise.resolve();
    });

    const titles = container.querySelectorAll("[data-sileo-title]").map((el) => el.textContent);
    expect(titles).toEqual([
      esCommon.toast.success,
      esCommon.toast.warning,
      esCommon.toast.info,
      esCommon.toast.message,
    ]);
    const descriptions = container
      .querySelectorAll("[data-sileo-description]")
      .map((el) => el.textContent);
    expect(descriptions).toEqual([longEs, longEs, longEs, longEs]);
  });

  it("preserves synchronous burst announcements, identical repeats, dismiss, and clear", async () => {
    await mountToaster("en-US");

    let firstErrId = "";
    act(() => {
      firstErrId = toast.error("First error");
      toast.error("Second error");
      toast.success("Saved");
      toast.success("Saved");
    });

    expect(liveItems("assertive")).toEqual(["First error", "Second error"]);

    const politeItems = container.querySelectorAll('[data-toast-live="polite"] p');
    expect(politeItems.map((el) => el.textContent)).toEqual(["Saved", "Saved"]);
    expect(politeItems[0]).not.toBe(politeItems[1]);

    act(() => {
      toast.dismiss(firstErrId);
    });
    expect(liveItems("assertive")).toEqual(["Second error"]);

    act(() => {
      toast.clear();
    });
    expect(container.querySelector('[data-toast-live="polite"]')?.textContent).toBe("");
    expect(container.querySelector('[data-toast-live="assertive"]')?.textContent).toBe("");
  });

  it("replays pre-mount announcements independently of the lazy visual backend and honors clear", async () => {
    // Fire toasts before <Toaster /> mounts (no visual backend attached yet).
    toast.error("Before mount 1");
    toast.error("Before mount 2");
    toast.success("Early notice");

    // Mount only eager <Toaster /> without waiting for LazySileoToaster.
    await act(async () => {
      root.render(<Toaster position="bottom-center" />);
      await Promise.resolve();
    });

    expect(liveItems("assertive")).toEqual(["Before mount 1", "Before mount 2"]);
    expect(liveItems("polite")).toEqual(["Early notice"]);

    // Pre-mount clear cancels queued announcements before a new Toaster mounts.
    act(() => {
      toast.clear();
      root.unmount();
    });
    root = createRoot(container as unknown as Element);
    toast.error("Cancelled before mount");
    toast.clear();
    await act(async () => {
      root.render(<Toaster position="bottom-center" />);
      await Promise.resolve();
    });
    expect(container.querySelector('[data-toast-live="assertive"]')?.textContent).toBe("");
  });

  it("keeps strict FIFO order when a sibling effect emits after subscribe before replay flushes", async () => {
    toast.error("Queued first");

    // Toaster subscribes (scheduling the replay microtask) and SiblingToastEmitter's
    // passive effect fires in the same commit before that microtask executes.
    await act(async () => {
      root.render(
        <>
          <Toaster position="bottom-center" />
          <SiblingToastEmitter message="Immediate second" />
        </>,
      );
      await Promise.resolve();
    });

    expect(liveItems("assertive")).toEqual(["Queued first", "Immediate second"]);
  });

  it("replays pre-mount announcements once under StrictMode double-invocation", async () => {
    toast.error("StrictMode queued");

    await act(async () => {
      root.render(
        <StrictMode>
          <Toaster position="bottom-center" />
          <SiblingToastEmitter message="StrictMode sibling" />
        </StrictMode>,
      );
      await Promise.resolve();
    });

    const items = liveItems("assertive");
    expect(items[0]).toBe("StrictMode queued");
    expect(items.filter((text) => text === "StrictMode queued")).toHaveLength(1);
    expect(items).toContain("StrictMode sibling");
  });

  it("assigns one announcement owner across overlapping Toasters and drops history on remount", async () => {
    await mountToaster("en-US");
    const extraContainer = doc.body.appendChild(doc.createElement("div"));
    const extraRoot = createRoot(extraContainer as unknown as Element);

    try {
      await act(async () => {
        extraRoot.render(<Toaster position="bottom-center" />);
      });

      act(() => {
        toast.error("Single announcement");
      });

      expect(liveItems("assertive")).toEqual(["Single announcement"]);
      expect(extraContainer.querySelector('[data-toast-live="assertive"]')?.textContent).toBe("");

      // Unmounting the first owner clears already-delivered history and hands
      // ownership to the remaining Toaster for future toasts only.
      act(() => {
        root.unmount();
      });
      expect(extraContainer.querySelector('[data-toast-live="assertive"]')?.textContent).toBe("");

      act(() => {
        toast.error("After handoff");
      });
      expect(
        extraContainer
          .querySelectorAll('[data-toast-live="assertive"] p')
          .map((el) => el.textContent),
      ).toEqual(["After handoff"]);
    } finally {
      act(() => {
        extraRoot.unmount();
      });
      extraContainer.remove();
    }

    // Remounting without toast.clear() must not re-announce delivered history.
    root = createRoot(container as unknown as Element);
    await act(async () => {
      root.render(<Toaster position="bottom-center" />);
      await Promise.resolve();
    });
    expect(liveItems("assertive")).toEqual([]);
  });

  it("defaults to bottom-center on narrow screens and switches on breakpoint changes", async () => {
    matchMediaWide = false;
    await act(async () => {
      root.render(<Toaster />);
    });
    await act(async () => {
      await import("@cockpit-chess/ui/components/sileo-toaster");
      toast.success("Narrow toast");
      await Promise.resolve();
    });
    expect(container.querySelector("[data-sileo-viewport]")?.getAttribute("data-position")).toBe(
      "bottom-center",
    );

    await act(async () => {
      toast.clear();
      setMatchMediaWide(true);
      await Promise.resolve();
    });
    await act(async () => {
      toast.success("Wide toast");
      await Promise.resolve();
    });
    expect(container.querySelector("[data-sileo-viewport]")?.getAttribute("data-position")).toBe(
      "bottom-right",
    );

    await act(async () => {
      toast.clear();
      setMatchMediaWide(false);
      await Promise.resolve();
    });
    await act(async () => {
      toast.success("Back to narrow");
      await Promise.resolve();
    });
    expect(container.querySelector("[data-sileo-viewport]")?.getAttribute("data-position")).toBe(
      "bottom-center",
    );
  });
});
