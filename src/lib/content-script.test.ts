// Content-script level tests.
//
// These exercise the DOM-level behaviour of the content script that
// unit tests of the pure modules cannot reach: the single-instance
// guard and the rescan handshake.
//
// `defineContentScript` is a WXT auto-import; the stub below lets the
// entrypoint module be imported directly. The content script's `main()`
// swallows every error, so these tests assert on observable side
// effects (the number of CITATIONS_UPDATE messages sent to the
// background) rather than on return values.

import { describe, it, expect, vi, beforeEach } from "vitest";

vi.stubGlobal("defineContentScript", (def: unknown) => def);

interface ContentScriptDefinition {
  main(ctx: unknown): void;
}

/** A context that never schedules anything: the content script's
 *  timers (the 2s second pass, the observer debounce) would make the
 *  scan counts non-deterministic. */
function makeCtx() {
  return {
    setTimeout: () => 0,
    setInterval: () => 0,
    clearTimeout: () => undefined,
    clearInterval: () => undefined,
    onInvalidated: () => () => undefined,
    addEventListener: () => () => undefined,
  };
}

function stubChrome() {
  const sendMessage = vi.fn();
  vi.stubGlobal("chrome", {
    runtime: { id: "test-extension-id", sendMessage },
    storage: {
      local: { get: vi.fn().mockResolvedValue({}) },
      onChanged: { addListener: vi.fn() },
    },
  });
  return { sendMessage };
}

async function loadContentScript(): Promise<ContentScriptDefinition> {
  const mod = await import("../entrypoints/content");
  return mod.default as unknown as ContentScriptDefinition;
}

/** The `type` of the nth message the content script sent. */
function sentType(sendMessage: { mock: { calls: unknown[][] } }, n: number): string {
  const msg = sendMessage.mock.calls[n]?.[0] as { type?: string } | undefined;
  return msg?.type ?? "";
}

describe("content script — single-instance guard and rescan handshake", () => {
  beforeEach(() => {
    document.documentElement.removeAttribute("data-nx-instance");
    document.documentElement.removeAttribute("data-nx-token");
    document.body.innerHTML = "";
    document.body.appendChild(
      document.createTextNode("A reference to arXiv:2401.01234 in the text.")
    );
    document.title = "Test page";
  });

  it("scans on the first injection", async () => {
    const { sendMessage } = stubChrome();
    const def = await loadContentScript();
    def.main(makeCtx());
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sentType(sendMessage, 0)).toBe("CITATIONS_UPDATE");
  });

  it("re-injection triggers a rescan in the running instance", async () => {
    const { sendMessage } = stubChrome();
    const def = await loadContentScript();
    def.main(makeCtx());
    expect(sendMessage).toHaveBeenCalledTimes(1);

    // REQUEST_SCAN re-injects the content script into a tab that
    // already has one. The second copy must not scan on its own, but
    // it must make the running instance scan — otherwise the popup's
    // Rescan button is a no-op on every page that already has the
    // content script.
    def.main(makeCtx());

    // Exactly one extra scan: the running instance scanned once for
    // the re-injection. The re-injected copy did NOT scan on its own
    // (which would show up as a third message).
    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(sentType(sendMessage, 1)).toBe("CITATIONS_UPDATE");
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

    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(p.childNodes.length).toBe(2);
  });

  it("takes the page over when the previous instance is no longer alive", async () => {
    const { sendMessage } = stubChrome();
    const def = await loadContentScript();

    // Simulate an extension reload: the DOM flag survives (it lives
    // in the page) but the instance that set it is gone, so nothing
    // answers the ping.
    document.documentElement.dataset.nxInstance = "1";
    document.documentElement.dataset.nxToken = "stale-token";

    def.main(makeCtx());

    // The new instance takes over and scans by itself.
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(document.documentElement.dataset.nxToken).not.toBe("stale-token");
  });
});
