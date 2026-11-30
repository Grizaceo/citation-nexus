// Citation Nexus — Background Service Worker
// Owns tab state, popup ↔ content messaging, and bridge to local HTTP server.

import type { Finding } from "@/patterns/core";
import { handleMessage, MSG } from "@/lib/background-handler";
import { PENDING_SELECTION_KEY } from "@/lib/selection";
import {
  loadModel,
  loadModelAndReport,
  embedText as embedTextFn,
} from "@/lib/embeddings/transformer_loader";

export default defineBackground(() => {
  const tabStates = new Map<number, import("@/lib/background-handler").TabState>();

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    const deps = {
      tabStates,
      fetch: globalThis.fetch.bind(globalThis),
      clipboard: navigator.clipboard,
      executeScript: (tabId: number, files: string[]) =>
        chrome.scripting.executeScript({ target: { tabId }, files }),
      sendNativeMessage: (
        application: string,
        message: unknown,
        callback: (response: unknown) => void
      ) =>
        // @types/chrome declares the second arg as `Object`; we
        // pass `unknown` (a strict superset) and cast at the
        // boundary. The actual message shape is enforced by the
        // native host's own JSON contract.
        chrome.runtime.sendNativeMessage(
          application,
          message as object,
          callback
        ),
      // Embedding model wiring. The loader does its own dynamic
      // import of @huggingface/transformers; the WASM is extracted
      // by wxt-plugins/transformers-wasm.ts so the bundle stays
      // small (~564 KB JS, 23 MB WASM) instead of ballooning to
      // 62 MB in a single background.js.
      loadEmbeddingModel: async (modelId: string) => {
        const r = await loadModelAndReport(modelId as "multilingual");
        if (!r.ok) throw new Error(r.error);
        return r;
      },
      embedText: async (modelId: string, text: string) => {
        // loadModel is idempotent and cached, so the second
        // call here just returns the cached embedder.
        await loadModel(modelId as "multilingual");
        return embedTextFn(modelId as "multilingual", text);
      },
      // "Explain selection" flow: the content script's chip sends
      // the selected text here; we park it in session storage
      // (survives SW suspension, dies with the browser session —
      // the text is never persisted to disk) and then try to open
      // the popup. openPopup needs a user gesture; the chip click
      // is one, but Chrome can still refuse — the stored payload
      // means the popup offers the explain on the next manual open.
      savePendingSelection: (payload: import("@/lib/selection").SelectionPayload) =>
        chrome.storage.session.set({ [PENDING_SELECTION_KEY]: payload }),
      openPopup: async () => {
        try {
          await chrome.action.openPopup();
        } catch {
          /* no gesture / unsupported — popup opens on icon click */
        }
      },
    };
    const { sync, reply } = handleMessage(msg, sender, deps);
    if (sync) {
      sendResponse(reply);
      return;
    }
    // async — the handler kicked off a fetch; resolve the response when it lands.
    // The reply is wrapped EXACTLY once, here. Handlers that talk to the
    // native host resolve the host's reply verbatim, so the popup sees
    // the host's real `ok` flag at `response.data.ok` instead of an
    // inner wrapper that always reports success.
    const promise = reply as unknown as Promise<unknown>;
    Promise.resolve(promise)
      .then((r) => sendResponse({ ok: true, data: r }))
      .catch((e) => sendResponse({ ok: false, error: String(e) }));
    return true; // keep channel open
  });
});
