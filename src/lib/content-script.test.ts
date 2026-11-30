// Content-script level tests.
//
// These exercise the DOM-level behaviour of the content script that
// unit tests of the pure modules cannot reach: the single-instance
// guard, the rescan request path, teardown on invalidation, and the
// "Explain selection" chip.
//
// `defineContentScript` is a WXT auto-import; the stub below lets the
// entrypoint module be imported directly. The content script's `main()`
// swallows every error, so these tests assert on observable side
// effects (the messages sent to the background) rather than on return
// values.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { MSG } from "@/lib/background-handler";

vi.stubGlobal("defineContentScript", (def: unknown) => def);

interface ContentScriptDefinition {
  main(ctx: unknown): void;
}

/**
 * A minimal stand-in for WXT's ContentScriptContext: an AbortController
 * that removes ctx-registered listeners on invalidation, plus timers
 * that only run when a test flushes them (the 2s second pass and the
 * observer debounce would otherwise make scan counts
 * non-deterministic).
 */
const liveContexts: Array<{ invalidate(): void }> = [];

function makeCtx() {
  const controller = new AbortController();
  const timers: Array<{ delay: number; fn: () => void }> = [];
  const ctx = {
    get isInvalid() {
      return controller.signal.aborted;
    },
    get isValid() {
      return !controller.signal.aborted;
    },
    invalidate() {
      controller.abort();
    },
    /** Run (once) every pending timer scheduled with `delay`. */
    flush(delay: number) {
      const due = timers.filter((t) => t.delay === delay);
      for (const t of due) timers.splice(timers.indexOf(t), 1);
      for (const t of due) if (!controller.signal.aborted) t.fn();
    },
    setTimeout(fn: () => void, delay: number) {
      timers.push({ fn, delay });
      return 0;
    },
    setInterval: () => 0,
    onInvalidated(cb: () => void) {
      controller.signal.addEventListener("abort", cb);
      return () => controller.signal.removeEventListener("abort", cb);
    },
    addEventListener(
      target: EventTarget,
      type: string,
      handler: EventListener,
      options?: AddEventListenerOptions
    ) {
      target.addEventListener(type, handler, { ...options, signal: controller.signal });
    },
  };
  liveContexts.push(ctx);
  return ctx;
}

type Listener = (msg: unknown, sender: unknown, respond: (r: unknown) => void) => void;

function stubChrome(id = "abcdefghijklmnopabcdefghijklmnop") {
  const sendMessage = vi.fn();
  const listeners = new Set<Listener>();
  vi.stubGlobal("chrome", {
    runtime: {
      id,
      sendMessage,
      onMessage: {
        addListener: (l: Listener) => listeners.add(l),
        removeListener: (l: Listener) => listeners.delete(l),
      },
    },
    storage: {
      local: { get: vi.fn().mockResolvedValue({}) },
      onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
    },
  });
  /** Deliver a runtime message the way chrome.tabs.sendMessage would. */
  function deliver(msg: unknown): unknown[] {
    const responses: unknown[] = [];
    for (const l of listeners) l(msg, {}, (r) => responses.push(r));
    return responses;
  }
  return { sendMessage, listeners, deliver };
}

async function loadContentScript(): Promise<ContentScriptDefinition> {
  const mod = await import("../entrypoints/content");
  return mod.default as unknown as ContentScriptDefinition;
}

function sentOfType(sendMessage: { mock: { calls: unknown[][] } }, type: string): number {
  return sendMessage.mock.calls.filter(
    (c) => (c[0] as { type?: string } | undefined)?.type === type
  ).length;
}

// Every instance started by a test is torn down after it, so its
// observer and page listeners cannot leak into the next test.
afterEach(() => {
  for (const ctx of liveContexts.splice(0)) ctx.invalidate();
});

beforeEach(() => {
  document.documentElement.removeAttribute("data-nx-instance");
  document.documentElement.removeAttribute("data-nx-token");
  document.body.innerHTML = "";
  document.body.appendChild(
    document.createTextNode("A reference to arXiv:2401.01234 in the text.")
  );
  document.title = "Test page";
});

describe("content script — instance guard and rescan requests", () => {
  it("scans on the first injection", async () => {
    const { sendMessage } = stubChrome();
    const def = await loadContentScript();
    def.main(makeCtx());
    expect(sentOfType(sendMessage, "CITATIONS_UPDATE")).toBe(1);
  });

  it("rescans when the background asks through a runtime message", async () => {
    const { sendMessage, deliver } = stubChrome();
    const def = await loadContentScript();
    def.main(makeCtx());
    const responses = deliver({ type: MSG.RESCAN_TAB });
    expect(responses).toEqual([{ ok: true }]);
    expect(sentOfType(sendMessage, "CITATIONS_UPDATE")).toBe(2);
  });

  it("ignores rescan requests a page dispatches as DOM events", async () => {
    const { sendMessage } = stubChrome();
    const def = await loadContentScript();
    def.main(makeCtx());
    // The handshake events of earlier builds. A page could fire these
    // in a loop to force unlimited scans.
    document.dispatchEvent(new CustomEvent("nx:rescan"));
    document.dispatchEvent(new CustomEvent("nx:rescan", { detail: {} }));
    document.dispatchEvent(new CustomEvent("nx:ping", { detail: { token: "x" } }));
    expect(sentOfType(sendMessage, "CITATIONS_UPDATE")).toBe(1);
    // Nothing a page could use to impersonate the instance is published.
    expect(document.documentElement.dataset.nxToken).toBeUndefined();
  });

  it("a re-injected copy takes over from an invalidated instance", async () => {
    const { sendMessage, deliver, listeners } = stubChrome();
    const def = await loadContentScript();
    const first = makeCtx();
    def.main(first);
    // WXT invalidates the older context as soon as a newer copy of the
    // same content script is constructed (or the extension reloads).
    first.invalidate();
    expect(listeners.size).toBe(0);

    def.main(makeCtx());
    expect(sentOfType(sendMessage, "CITATIONS_UPDATE")).toBe(2);

    // Only the live instance answers rescan requests.
    expect(deliver({ type: MSG.RESCAN_TAB })).toEqual([{ ok: true }]);
    expect(sentOfType(sendMessage, "CITATIONS_UPDATE")).toBe(3);
  });

  it("an invalidated instance stops its automatic rescans", async () => {
    const { sendMessage } = stubChrome();
    const def = await loadContentScript();
    const ctx = makeCtx();
    def.main(ctx);
    ctx.invalidate();
    ctx.flush(2000);
    document.body.appendChild(document.createTextNode(" more text"));
    await new Promise((r) => setTimeout(r, 0)); // let the observer run
    ctx.flush(800);
    expect(sentOfType(sendMessage, "CITATIONS_UPDATE")).toBe(1);
  });

  it("backs off when another install of the extension owns the page", async () => {
    const { sendMessage } = stubChrome("abcdefghijklmnopabcdefghijklmnop");
    document.documentElement.dataset.nxInstance = "ponmlkjihgfedcbaponmlkjihgfedcba";
    const def = await loadContentScript();
    def.main(makeCtx());
    expect(sentOfType(sendMessage, "CITATIONS_UPDATE")).toBe(0);
  });

  it("takes over a page flagged by a build that used the old marker", async () => {
    const { sendMessage } = stubChrome();
    document.documentElement.dataset.nxInstance = "1";
    document.documentElement.dataset.nxToken = "stale-token";
    const def = await loadContentScript();
    def.main(makeCtx());
    expect(sentOfType(sendMessage, "CITATIONS_UPDATE")).toBe(1);
    expect(document.documentElement.dataset.nxToken).toBeUndefined();
  });

  it("does not normalize the whole document body on every scan", async () => {
    const { sendMessage } = stubChrome();
    // Two adjacent text nodes the page itself created (a server-rendered
    // split, or a split made by another extension). Normalizing
    // document.body merged them, which changed content the user did
    // not ask us to touch.
    const p = document.createElement("p");
    p.appendChild(document.createTextNode("Hello "));
    p.appendChild(document.createTextNode("world"));
    document.body.appendChild(p);

    const def = await loadContentScript();
    def.main(makeCtx());

    expect(sentOfType(sendMessage, "CITATIONS_UPDATE")).toBe(1);
    expect(p.childNodes.length).toBe(2);
  });
});

describe("content script — automatic rescans and the user's selection", () => {
  it("postpones the delayed rescan while text is selected", async () => {
    const { sendMessage } = stubChrome();
    const def = await loadContentScript();
    const ctx = makeCtx();
    def.main(ctx);

    const range = document.createRange();
    range.selectNodeContents(document.body);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);

    ctx.flush(2000);
    expect(sentOfType(sendMessage, "CITATIONS_UPDATE")).toBe(1);

    sel.removeAllRanges();
    ctx.flush(800);
    expect(sentOfType(sendMessage, "CITATIONS_UPDATE")).toBe(2);
  });
});

describe("content script — Explain selection chip", () => {
  let shadowRoots: ShadowRoot[] = [];
  const realAttachShadow = Element.prototype.attachShadow;

  beforeEach(() => {
    shadowRoots = [];
    Element.prototype.attachShadow = function (init: ShadowRootInit) {
      const root = realAttachShadow.call(this, init);
      shadowRoots.push(root);
      return root;
    };
    vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue({
      top: 100,
      bottom: 120,
      left: 10,
      right: 300,
      width: 290,
      height: 20,
      x: 10,
      y: 100,
      toJSON: () => ({}),
    } as DOMRect);
  });

  afterEach(() => {
    Element.prototype.attachShadow = realAttachShadow;
    vi.restoreAllMocks();
    window.getSelection()?.removeAllRanges();
  });

  async function showChip() {
    const chrome = stubChrome();
    document.body.innerHTML =
      "<p>The Transformer replaces recurrence with attention, letting every token attend to every other token.</p>";
    const def = await loadContentScript();
    const ctx = makeCtx();
    def.main(ctx);
    const range = document.createRange();
    range.selectNodeContents(document.querySelector("p")!);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
    ctx.flush(150);
    const root = shadowRoots.at(-1);
    const button = root?.querySelector("button");
    if (!button) throw new Error("chip not rendered");
    return { ...chrome, button, root: root! };
  }

  it("renders the chip in a closed shadow root", async () => {
    const { root } = await showChip();
    expect(root.mode).toBe("closed");
  });

  it("ignores synthetic clicks a page script could dispatch", async () => {
    const { sendMessage, button } = await showChip();
    button.click();
    button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(sentOfType(sendMessage, MSG.EXPLAIN_SELECTION)).toBe(0);
  });

  it("sends the selection on a trusted click, once per cooldown", async () => {
    const { sendMessage, button } = await showChip();
    const trustedClick = () => {
      const ev = new MouseEvent("click", { bubbles: true });
      Object.defineProperty(ev, "isTrusted", { value: true });
      button.dispatchEvent(ev);
    };
    trustedClick();
    trustedClick();
    expect(sentOfType(sendMessage, MSG.EXPLAIN_SELECTION)).toBe(1);
  });
});
