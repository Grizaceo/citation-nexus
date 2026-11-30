import { describe, it, expect, vi, beforeEach } from "vitest";
import { forgetTabOnNavigation, handleMessage, MSG } from "@/lib/background-handler";
import type { Finding } from "@/patterns/core";
import type { BridgeDeps, TabState } from "@/lib/background-handler";

const sampleFinding = (start: number, end: number, text = "x"): Finding => ({
  patternId: "test.id",
  category: "citation",
  label: "Test",
  text,
  start,
  end,
  node: {} as Text,
  source: "text",
});

function makeDeps(overrides: Partial<BridgeDeps> = {}): BridgeDeps {
  const tabStates = new Map();
  return {
    tabStates,
    fetch: vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ stored: { path: "/x" } }),
    }) as unknown as typeof fetch,
    clipboard: {
      writeText: vi.fn().mockResolvedValue(undefined) as unknown as (
        text: string
      ) => Promise<void>,
    },
    executeScript: vi.fn().mockResolvedValue(undefined) as unknown as (
      tabId: number,
      files: string[]
    ) => Promise<unknown>,
    sendNativeMessage: vi.fn(
      (
        _app: string,
        _msg: unknown,
        callback: (resp: unknown) => void
      ) => {
        callback({ ok: true, data: { version: "0.1.0" } });
      }
    ) as unknown as BridgeDeps["sendNativeMessage"],
    ...overrides,
  };
}

describe("handleMessage — CITATIONS_UPDATE", () => {
  it("stores findings under sender.tab.id", () => {
    const deps = makeDeps();
    const { sync, reply } = handleMessage(
      {
        type: MSG.CITATIONS_UPDATE,
        payload: {
          url: "https://example.com",
          title: "Title",
          findings: [sampleFinding(0, 5, "arXiv:")],
        },
      },
      { tab: { id: 42 } },
      deps
    );
    expect(sync).toBe(true);
    expect(reply).toEqual({ ok: true });
    expect(deps.tabStates.get(42)).toMatchObject({
      url: "https://example.com",
      title: "Title",
    });
  });

  it("falls back to msg.senderTabId when sender.tab is missing", () => {
    const deps = makeDeps();
    handleMessage(
      { type: MSG.CITATIONS_UPDATE, senderTabId: 99, payload: { findings: [] } },
      {},
      deps
    );
    expect(deps.tabStates.get(99)).toBeDefined();
  });

  it("falls back to -1 when neither sender.tab nor senderTabId is set", () => {
    const deps = makeDeps();
    handleMessage(
      { type: MSG.CITATIONS_UPDATE, payload: { findings: [] } },
      {},
      deps
    );
    expect(deps.tabStates.get(-1)).toBeDefined();
  });
});

describe("handleMessage — GET_TAB_CITATIONS", () => {
  it("returns the stored state for the requested tab", () => {
    const deps = makeDeps();
    deps.tabStates.set(7, {
      url: "u",
      title: "t",
      findings: [sampleFinding(0, 1)],
      pageExcerpt: "",
      scannedAt: 100,
    });
    const { reply } = handleMessage(
      { type: MSG.GET_TAB_CITATIONS, tabId: 7 },
      {},
      deps
    );
    expect((reply as any).ok).toBe(true);
    expect((reply as any).state.url).toBe("u");
  });

  it("refuses state captured from a different document in the same tab", () => {
    const deps = makeDeps();
    deps.tabStates.set(7, {
      url: "https://private.example/notes",
      title: "Private notes",
      findings: [sampleFinding(0, 1)],
      pageExcerpt: "secret text",
      scannedAt: 100,
    });
    const { reply } = handleMessage(
      { type: MSG.GET_TAB_CITATIONS, tabId: 7, url: "https://arxiv.org/pdf/1706.03762" },
      {},
      deps
    );
    const state = (reply as any).state;
    expect(state.pageExcerpt).toBe("");
    expect(state.findings).toHaveLength(0);
  });

  it("returns the state when the URL differs only in the fragment", () => {
    const deps = makeDeps();
    deps.tabStates.set(7, {
      url: "https://a.org/p",
      title: "t",
      findings: [],
      pageExcerpt: "text",
      scannedAt: 100,
    });
    const { reply } = handleMessage(
      { type: MSG.GET_TAB_CITATIONS, tabId: 7, url: "https://a.org/p#refs" },
      {},
      deps
    );
    expect((reply as any).state.pageExcerpt).toBe("text");
  });

  it("returns empty state for unknown tab", () => {
    const deps = makeDeps();
    const { reply } = handleMessage(
      { type: MSG.GET_TAB_CITATIONS, tabId: 999 },
      {},
      deps
    );
    const state = (reply as any).state;
    expect(state.url).toBe("");
    expect(state.findings).toHaveLength(0);
  });
});

describe("handleMessage — COPY_FINDING", () => {
  it("copies the matching finding to clipboard and replies", () => {
    const deps = makeDeps();
    deps.tabStates.set(1, {
      url: "",
      title: "",
      findings: [sampleFinding(10, 20, "Transformer")],
      pageExcerpt: "",
      scannedAt: 0,
    });
    const { sync, reply } = handleMessage(
      { type: MSG.COPY_FINDING, key: "10-20", tabId: 1 },
      { tab: { id: 1 } },
      deps
    );
    expect(sync).toBe(true);
    expect((reply as any).copied).toBe("Transformer");
    expect(deps.clipboard.writeText).toHaveBeenCalledWith("Transformer");
  });

  it("returns error when key doesn't match any finding", () => {
    const deps = makeDeps();
    deps.tabStates.set(1, {
      url: "",
      title: "",
      findings: [sampleFinding(10, 20)],
      pageExcerpt: "",
      scannedAt: 0,
    });
    const { reply } = handleMessage(
      { type: MSG.COPY_FINDING, key: "99-100", tabId: 1 },
      { tab: { id: 1 } },
      deps
    );
    expect((reply as any).ok).toBe(false);
    expect(deps.clipboard.writeText).not.toHaveBeenCalled();
  });
});

describe("handleMessage — REQUEST_SCAN", () => {
  it("asks the running content script to rescan and does not re-inject it", async () => {
    const sendTabMessage = vi.fn().mockResolvedValue({ ok: true });
    const deps = makeDeps({ sendTabMessage });
    const { sync, reply, background } = handleMessage(
      { type: MSG.REQUEST_SCAN, tabId: 5 },
      {},
      deps
    );
    expect(sync).toBe(true);
    expect(reply).toEqual({ ok: true });
    await background;
    expect(sendTabMessage).toHaveBeenCalledWith(5, { type: MSG.RESCAN_TAB });
    expect(deps.executeScript).not.toHaveBeenCalled();
  });

  it("injects a fresh content script when no instance answers", async () => {
    const sendTabMessage = vi
      .fn()
      .mockRejectedValue(new Error("Receiving end does not exist."));
    const deps = makeDeps({ sendTabMessage });
    const { background } = handleMessage({ type: MSG.REQUEST_SCAN, tabId: 42 }, {}, deps);
    await background;
    expect(deps.executeScript).toHaveBeenCalledWith(42, [
      "content-scripts/content.js",
    ]);
  });

  it("uses the tabId from the message — the popup is not a tab, so sender.tab is undefined", async () => {
    const deps = makeDeps();
    const { background } = handleMessage({ type: MSG.REQUEST_SCAN, tabId: 42 }, {}, deps);
    await background;
    expect(deps.executeScript).toHaveBeenCalledWith(42, [
      "content-scripts/content.js",
    ]);
  });

  it("no-ops when tab id is unknown", () => {
    const deps = makeDeps();
    handleMessage({ type: MSG.REQUEST_SCAN }, {}, deps);
    expect(deps.executeScript).not.toHaveBeenCalled();
  });
});

describe("handleMessage — sender policy", () => {
  const page = { tab: { id: 3 }, url: "https://example.org/article" };

  it.each([
    MSG.REQUEST_SCAN,
    MSG.GET_TAB_CITATIONS,
    MSG.IMPORT_BRIDGE,
    MSG.NATIVE_HEALTH,
    MSG.NATIVE_IMPORT,
    MSG.DOWNLOAD_PAPER,
    MSG.LOAD_EMBEDDING_MODEL,
    MSG.EMBED_FIND_SIMILAR,
  ])("refuses %s from a content script", (type) => {
    const sendNativeMessage = vi.fn();
    const deps = makeDeps({ sendNativeMessage, extensionOrigin: "chrome-extension://abc/" });
    const { sync, reply } = handleMessage({ type, tabId: 3, payload: {} }, page, deps);
    expect(sync).toBe(true);
    expect((reply as { ok: boolean }).ok).toBe(false);
    expect(sendNativeMessage).not.toHaveBeenCalled();
    expect(deps.fetch).not.toHaveBeenCalled();
    expect(deps.executeScript).not.toHaveBeenCalled();
  });

  it("accepts the content script's own messages", () => {
    const deps = makeDeps({ extensionOrigin: "chrome-extension://abc/" });
    const { reply } = handleMessage(
      { type: MSG.CITATIONS_UPDATE, payload: { url: page.url, findings: [] } },
      page,
      deps
    );
    expect((reply as { ok: boolean }).ok).toBe(true);
    expect(deps.tabStates.has(3)).toBe(true);
  });

  it("treats an extension page opened in a tab (Options, graph) as trusted", async () => {
    const sendNativeMessage = vi.fn((_app: string, _msg: unknown, cb: (r: unknown) => void) =>
      cb({ ok: true })
    );
    const deps = makeDeps({ sendNativeMessage, extensionOrigin: "chrome-extension://abc/" });
    handleMessage(
      { type: MSG.NATIVE_HEALTH },
      { tab: { id: 9 }, url: "chrome-extension://abc/options.html" },
      deps
    );
    expect(sendNativeMessage).toHaveBeenCalled();
  });
});

describe("handleMessage — IMPORT_BRIDGE", () => {
  it("kicks off an async fetch (sync: false)", () => {
    const deps = makeDeps();
    const { sync } = handleMessage(
      { type: MSG.IMPORT_BRIDGE, payload: { category: "citation" } },
      {},
      deps
    );
    expect(sync).toBe(false);
    // The fetch was called; response will be sent later.
    expect(deps.fetch).toHaveBeenCalled();
  });
});

describe("handleMessage — NATIVE_HEALTH", () => {
  it("calls sendNativeMessage with the right app + action and replies with the host's response", async () => {
    const deps = makeDeps({
      sendNativeMessage: vi.fn(
        (
          _app: string,
          _msg: unknown,
          callback: (resp: unknown) => void
        ) => {
          callback({ ok: true, data: { ok: true, version: "0.1.0" } });
        }
      ) as unknown as BridgeDeps["sendNativeMessage"],
    });
    const { sync, reply } = handleMessage(
      { type: MSG.NATIVE_HEALTH },
      {},
      deps
    );
    expect(sync).toBe(false);
    expect(deps.sendNativeMessage).toHaveBeenCalledWith(
      "com.nexus.host",
      { action: "health" },
      expect.any(Function)
    );
    const resolved = await (reply as Promise<{ ok: boolean; data: unknown }>);
    expect(resolved.ok).toBe(true);
    // The handler resolves the host reply VERBATIM — it must not
    // re-wrap it in `{ ok: true, data: <host resp> }`, because
    // background.ts wraps it once more and a second wrap would hide
    // the host's own `ok: false` behind an inner `ok: true`.
    // The host returned { ok: true, data: { ok: true, version } },
    // so the version string is at resolved.data.version.
    const hostResp = resolved.data as { version: string };
    expect(hostResp.version).toBe("0.1.0");
  });

  it("returns { ok: false, error } when sendNativeMessage throws synchronously", async () => {
    const deps = makeDeps({
      sendNativeMessage: vi.fn(() => {
        throw new Error("host not registered");
      }) as unknown as BridgeDeps["sendNativeMessage"],
    });
    const { sync, reply } = handleMessage(
      { type: MSG.NATIVE_HEALTH },
      {},
      deps
    );
    expect(sync).toBe(false);
    const resolved = await (reply as Promise<{ ok: boolean; error: string }>);
    expect(resolved.ok).toBe(false);
    expect(resolved.error).toMatch(/host not registered/);
  });
});

describe("handleMessage — NATIVE_IMPORT", () => {
  it("wraps the payload in { action: 'import', request: payload }", async () => {
    const deps = makeDeps({
      sendNativeMessage: vi.fn(
        (
          _app: string,
          _msg: unknown,
          callback: (resp: unknown) => void
        ) => {
          callback({
            ok: true,
            data: { stored: { path: "/vault/x.md" } },
          });
        }
      ) as unknown as BridgeDeps["sendNativeMessage"],
    });
    const { reply } = handleMessage(
      {
        type: MSG.NATIVE_IMPORT,
        payload: {
          category: "citation",
          patternId: "arxiv.id",
          text: "arXiv:2401.01234",
        },
      },
      {},
      deps
    );
    const resolved = await (reply as Promise<{ ok: boolean; data: unknown }>);
    expect(resolved.ok).toBe(true);
    expect(deps.sendNativeMessage).toHaveBeenCalledWith(
      "com.nexus.host",
      {
        action: "import",
        request: {
          category: "citation",
          patternId: "arxiv.id",
          text: "arXiv:2401.01234",
        },
      },
      expect.any(Function)
    );
  });
});

describe("handleMessage — DOWNLOAD_PAPER", () => {
  /** Mirrors what background.ts does with the resolved value: wrap it
   *  exactly once in `{ ok: true, data: <reply> }`. */
  const asBackgroundResponse = <T>(r: T): { ok: true; data: T } => ({
    ok: true,
    data: r,
  });

  it("surfaces a native-host error so the popup reports Failed, not Saved", async () => {
    const deps = makeDeps({
      sendNativeMessage: vi.fn(
        (
          _app: string,
          _msg: unknown,
          callback: (resp: unknown) => void
        ) => {
          callback({ ok: false, error: "download: HTTP 404" });
        }
      ) as unknown as BridgeDeps["sendNativeMessage"],
    });
    const { sync, reply } = handleMessage(
      {
        type: MSG.DOWNLOAD_PAPER,
        payload: {
          url: "https://arxiv.org/pdf/2401.01234",
          category: "arxiv",
          filename: "2401.01234",
          format: "pdf",
        },
      },
      {},
      deps
    );
    expect(sync).toBe(false);
    const hostReply = await (reply as Promise<{
      ok: boolean;
      error?: string;
    }>);
    const res = asBackgroundResponse(hostReply);

    // This is the predicate popup/render.ts uses to pick the
    // "Saved ✓" branch. A host-reported failure must make it false.
    expect(res.ok && res.data.ok).toBe(false);
    expect(res.data.error).toBe("download: HTTP 404");
  });

  it("keeps the host's success payload where the popup reads path and size", async () => {
    const deps = makeDeps({
      sendNativeMessage: vi.fn(
        (
          _app: string,
          _msg: unknown,
          callback: (resp: unknown) => void
        ) => {
          callback({
            ok: true,
            path: "/vault/papers/arxiv/2401.01234.pdf",
            size: 2048,
          });
        }
      ) as unknown as BridgeDeps["sendNativeMessage"],
    });
    const { reply } = handleMessage(
      {
        type: MSG.DOWNLOAD_PAPER,
        payload: {
          url: "https://arxiv.org/pdf/2401.01234",
          category: "arxiv",
          filename: "2401.01234",
          format: "pdf",
        },
      },
      {},
      deps
    );
    const hostReply = await (reply as Promise<{
      ok: boolean;
      path: string;
      size: number;
    }>);
    const res = asBackgroundResponse(hostReply);

    expect(res.ok && res.data.ok).toBe(true);
    expect(res.data.path).toBe("/vault/papers/arxiv/2401.01234.pdf");
    expect(res.data.size).toBe(2048);
    expect(Math.round(res.data.size / 1024)).toBe(2);
  });
});

describe("handleMessage — default", () => {
  it("returns 'Unknown message type' for unrecognized messages", () => {
    const deps = makeDeps();
    const { reply } = handleMessage(
      { type: "WHAT_IS_THAT" },
      {},
      deps
    );
    expect((reply as any).ok).toBe(false);
    expect((reply as any).error).toBe("Unknown message type");
  });
});

describe("handleMessage — EXPLAIN_SELECTION", () => {
  it("stores the normalized selection and opens the popup", async () => {
    const savePendingSelection = vi.fn().mockResolvedValue(undefined);
    const openPopup = vi.fn().mockResolvedValue(undefined);
    const deps = makeDeps({ savePendingSelection, openPopup });
    const { reply } = handleMessage(
      {
        type: MSG.EXPLAIN_SELECTION,
        payload: {
          text: "  The   quick\n\nbrown fox jumps over the lazy dog and keeps running  ",
          pageTitle: "A paper",
          url: "https://example.com/paper",
        },
      },
      {},
      deps
    );
    expect((reply as any).ok).toBe(true);
    // The side effects are detached; let the microtask queue flush.
    await new Promise((r) => setTimeout(r, 0));
    expect(savePendingSelection).toHaveBeenCalledWith({
      text: "The quick brown fox jumps over the lazy dog and keeps running",
      pageTitle: "A paper",
      url: "https://example.com/paper",
      // Stamped so the popup can expire a stale payload.
      createdAt: expect.any(Number),
    });
    expect(openPopup).toHaveBeenCalledOnce();
  });

  it("rejects a selection that is too short", async () => {
    const savePendingSelection = vi.fn();
    const deps = makeDeps({ savePendingSelection });
    const { reply } = handleMessage(
      { type: MSG.EXPLAIN_SELECTION, payload: { text: "arXiv:2401" } },
      {},
      deps
    );
    expect((reply as any).ok).toBe(false);
    await new Promise((r) => setTimeout(r, 0));
    expect(savePendingSelection).not.toHaveBeenCalled();
  });

  it("still replies ok when the popup cannot be opened", async () => {
    const deps = makeDeps({
      savePendingSelection: vi.fn().mockResolvedValue(undefined),
      openPopup: vi.fn().mockRejectedValue(new Error("no gesture")),
    });
    const { reply } = handleMessage(
      {
        type: MSG.EXPLAIN_SELECTION,
        payload: { text: "x".repeat(60) },
      },
      {},
      deps
    );
    expect((reply as any).ok).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
  });
});

describe("forgetTabOnNavigation", () => {
  const stateFor = (url: string): TabState => ({
    url,
    title: "t",
    findings: [],
    pageExcerpt: "text",
    scannedAt: 1,
  });

  it("drops the state when the tab starts loading another document", () => {
    const states = new Map<number, TabState>([[1, stateFor("https://a.org/p")]]);
    forgetTabOnNavigation(states, 1, { status: "loading" }, "https://b.org/");
    expect(states.has(1)).toBe(false);
  });

  it("drops the state when Chrome hides the new URL", () => {
    const states = new Map<number, TabState>([[1, stateFor("https://a.org/p")]]);
    forgetTabOnNavigation(states, 1, { status: "loading" }, undefined);
    expect(states.has(1)).toBe(false);
  });

  it("keeps the state for same-document updates and unrelated events", () => {
    const states = new Map<number, TabState>([[1, stateFor("https://a.org/p")]]);
    forgetTabOnNavigation(states, 1, { url: "https://a.org/p#refs" });
    forgetTabOnNavigation(states, 1, { status: "complete" }, "https://b.org/");
    forgetTabOnNavigation(states, 1, {}, undefined);
    expect(states.has(1)).toBe(true);
  });
});
