// Citation Nexus — Background message routing
// Pure function that dispatches an incoming chrome.runtime message to
// the appropriate handler. Extracted from background.ts so it can be
// unit-tested without a real chrome.* global.

import type { Finding } from "@/patterns/core";
import {
  normalizeSelection,
  SELECTION_MAX_CHARS,
  type SelectionPayload,
} from "./selection";

export interface TabState {
  url: string;
  title: string;
  findings: Finding[];
  /** First slice of the page's readable text, captured locally by
   *  the content script. Only sent to the cloud when the user asks
   *  for the page digest. */
  pageExcerpt: string;
  scannedAt: number;
}

export const MSG = {
  GET_TAB_CITATIONS: "GET_TAB_CITATIONS",
  CITATIONS_UPDATE: "CITATIONS_UPDATE",
  REQUEST_SCAN: "REQUEST_SCAN",
  COPY_FINDING: "COPY_FINDING",
  IMPORT_BRIDGE: "IMPORT_BRIDGE",
  NATIVE_HEALTH: "NATIVE_HEALTH",
  NATIVE_IMPORT: "NATIVE_IMPORT",
  DOWNLOAD_PAPER: "DOWNLOAD_PAPER",
  LOAD_EMBEDDING_MODEL: "LOAD_EMBEDDING_MODEL",
  EMBED_FIND_SIMILAR: "EMBED_FIND_SIMILAR",
  EXPLAIN_SELECTION: "EXPLAIN_SELECTION",
} as const;

/** Minimal surface the dispatcher needs from chrome.* APIs. */
export interface BridgeDeps {
  tabStates: Map<number, TabState>;
  fetch: typeof fetch;
  clipboard: { writeText: (text: string) => Promise<void> };
  executeScript: (tabId: number, files: string[]) => Promise<unknown>;
  sendNativeMessage: (
    application: string,
    message: unknown,
    callback: (response: unknown) => void
  ) => unknown;
  /**
   * Async: load the named embedding model. Returns an embedder
   * function or throws. The dispatcher wraps in try/catch so the
   * popup sees a { ok, error } shape. */
  loadEmbeddingModel?: (modelId: string) => Promise<unknown>;
  /**
   * Async: embed a single text using the named model. Throws
   * if the model hasn't been loaded. */
  embedText?: (modelId: string, text: string) => Promise<Float32Array>;
  /**
   * Persist a pending "explain this selection" payload where the
   * popup can read it (chrome.storage.session in production). */
  savePendingSelection?: (payload: SelectionPayload) => void | Promise<void>;
  /**
   * Try to open the action popup. Chrome requires a user gesture;
   * the content-script click provides it, but the call can still
   * fail — callers must tolerate that (the payload stays stored
   * and the popup shows it on the next manual open). */
  openPopup?: () => void | Promise<void>;
}

export interface IncomingMessage {
  type: string;
  // Loose shape: the message router reads `payload?.foo` with
  // optional chaining + nullish defaults everywhere, so a
  // `Record<string, unknown>` is enough. The narrow types live at
  // the consumer (each MSG.* handler validates what it needs).
  payload?: Record<string, unknown>;
  tabId?: number;
  key?: string;
  senderTabId?: number;
}

/** Read a string-typed field from a loose payload. Returns
 *  `fallback` when the key is missing or the value isn't a string.
 *  Cheaper than a full schema validator for the dozen or so
 *  fields the router reads. */
function pluckString(
  payload: Record<string, unknown> | undefined,
  key: string,
  fallback: string
): string {
  const v = payload?.[key];
  return typeof v === "string" ? v : fallback;
}

/** Read a Finding[]-typed field. Falls back to `[]` when the key
 *  is missing or the value isn't an array. We don't validate the
 *  element shape here — the consumer (TabState, the popup) trusts
 *  that the content script sent a well-formed findings list. */
function pluckFindings(
  payload: Record<string, unknown> | undefined,
  key: string
): Finding[] {
  const v = payload?.[key];
  return Array.isArray(v) ? (v as Finding[]) : [];
}

export interface Sender {
  /** Loose shape: we only read .id. The real chrome.runtime.MessageSender
   *  has Tab | undefined, where Tab.id is number | undefined. We
   *  tolerate that and fall back to msg.senderTabId. */
  tab?: { id?: number };
}

/**
 * Route a single message. Returns true if the handler replied
 * synchronously (caller should call sendResponse). False means the
 * handler will reply later (caller must return true to keep the
 * channel open).
 */
export function handleMessage(
  msg: IncomingMessage,
  sender: Sender,
  deps: BridgeDeps
): { sync: boolean; reply: unknown } {
  switch (msg.type) {
    case MSG.CITATIONS_UPDATE: {
      const tabId = sender.tab?.id ?? msg.senderTabId ?? -1;
      deps.tabStates.set(tabId, {
        url: pluckString(msg.payload, "url", ""),
        title: pluckString(msg.payload, "title", ""),
        findings: pluckFindings(msg.payload, "findings"),
        pageExcerpt: pluckString(msg.payload, "pageExcerpt", ""),
        scannedAt: Date.now(),
      });
      return { sync: true, reply: { ok: true } };
    }
    case MSG.GET_TAB_CITATIONS: {
      const tabId = msg.tabId ?? -1;
      const state =
        deps.tabStates.get(tabId) ?? {
          url: "",
          title: "",
          findings: [],
          pageExcerpt: "",
          scannedAt: 0,
        };
      return { sync: true, reply: { ok: true, state } };
    }
    case MSG.COPY_FINDING: {
      const tabId = sender.tab?.id ?? -1;
      const state = deps.tabStates.get(tabId);
      const finding = state?.findings.find(
        (f) => `${f.start}-${f.end}` === msg.key
      );
      if (finding) {
        // Fire-and-forget; the user clicked Copy, the response is
        // best-effort.
        void deps.clipboard.writeText(finding.text);
        return { sync: true, reply: { ok: true, copied: finding.text } };
      }
      return { sync: true, reply: { ok: false, error: "Finding not found" } };
    }
    case MSG.IMPORT_BRIDGE: {
      // Async; returns a promise resolved later. Caller must return
      // true to keep the channel open.
      deps
        .fetch("http://127.0.0.1:3002/import", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(msg.payload),
        })
        .then((r) => r.json())
        .then((data) => ({ ok: true, data }))
        .catch((e) => ({ ok: false, error: String(e) }));
      return { sync: false, reply: undefined };
    }
    case MSG.NATIVE_HEALTH: {
      // Async; the reply is the host's response.
      const promise = new Promise<unknown>((resolve) => {
        try {
          deps.sendNativeMessage(
            "com.nexus.host",
            { action: "health" },
            (resp) => resolve({ ok: true, data: resp })
          );
        } catch (e) {
          resolve({ ok: false, error: String(e) });
        }
      });
      return { sync: false, reply: promise };
    }
    case MSG.NATIVE_IMPORT: {
      // Async; the reply is the host's response.
      const promise = new Promise<unknown>((resolve) => {
        try {
          deps.sendNativeMessage(
            "com.nexus.host",
            { action: "import", request: msg.payload },
            (resp) => resolve({ ok: true, data: resp })
          );
        } catch (e) {
          resolve({ ok: false, error: String(e) });
        }
      });
      return { sync: false, reply: promise };
    }
    case MSG.DOWNLOAD_PAPER: {
      // Same shape as NATIVE_IMPORT — calls the native host's
      // 'download' action, which fetches the URL and writes to
      // ~/.local/share/nexus/vault/papers/<category>/<filename>.<ext>.
      // The popup passes the DownloadInfo (url, category, filename,
      // format) computed by the pure downloader module.
      const promise = new Promise<unknown>((resolve) => {
        try {
          deps.sendNativeMessage(
            "com.nexus.host",
            { action: "download", request: msg.payload },
            (resp) => resolve({ ok: true, data: resp })
          );
        } catch (e) {
          resolve({ ok: false, error: String(e) });
        }
      });
      return { sync: false, reply: promise };
    }
    case MSG.LOAD_EMBEDDING_MODEL: {
      // Async: dynamic-imports @huggingface/transformers, downloads
      // the ONNX model from the HF CDN, caches in memory. The
      // popup calls this when the user picks a model from the
      // embeddings dropdown. Returns { ok, ms, error? }.
      const promise = new Promise<unknown>(async (resolve) => {
        if (!deps.loadEmbeddingModel) {
          resolve({ ok: false, error: "loadEmbeddingModel not wired" });
          return;
        }
        try {
          await deps.loadEmbeddingModel(
            pluckString(msg.payload, "modelId", "multilingual")
          );
          resolve({ ok: true, modelId: pluckString(msg.payload, "modelId", "multilingual") });
        } catch (e) {
          resolve({
            ok: false,
            error: e instanceof Error ? e.message : String(e),
          });
        }
      });
      return { sync: false, reply: promise };
    }
    case MSG.EMBED_FIND_SIMILAR: {
      // Async: embed the query text, then return the top-k matches
      // from the pre-computed keyword index. The actual index
      // lookup is the caller's job (popup) — we just embed here.
      // Wait, the lookup is in the popup; we want the embed + the
      // lookup in the same place so the index is cached server-side
      // (in the service worker). For v1 the lookup is local to
      // the popup; if the user reloads the popup the index reloads
      // (it's only 600KB so this is fine).
      const promise = new Promise<unknown>(async (resolve) => {
        if (!deps.embedText) {
          resolve({ ok: false, error: "embedText not wired" });
          return;
        }
        try {
          const text = pluckString(msg.payload, "text", "").trim();
          if (!text) {
            resolve({ ok: false, error: "empty text" });
            return;
          }
          const modelId = pluckString(msg.payload, "modelId", "multilingual");
          const vector = await deps.embedText(modelId, text);
          resolve({
            ok: true,
            data: {
              modelId,
              text,
              vectorLength: vector.length,
              vector: Array.from(vector), // serialize for the message
            },
          });
        } catch (e) {
          resolve({
            ok: false,
            error: e instanceof Error ? e.message : String(e),
          });
        }
      });
      return { sync: false, reply: promise };
    }
    case MSG.EXPLAIN_SELECTION: {
      // The content script's selection chip fired. Validate +
      // normalize the text, persist it for the popup, then try to
      // open the popup. All of it is best-effort: the reply is
      // immediate and the side effects run detached, so a failure
      // to open the popup never surfaces as a message error — the
      // payload remains stored for the next manual popup open.
      const text = normalizeSelection(pluckString(msg.payload, "text", ""));
      if (!text) {
        return { sync: true, reply: { ok: false, error: "selection too short" } };
      }
      const payload: SelectionPayload = {
        text: text.slice(0, SELECTION_MAX_CHARS),
        pageTitle: pluckString(msg.payload, "pageTitle", "") || undefined,
        url: pluckString(msg.payload, "url", "") || undefined,
      };
      void (async () => {
        try {
          await deps.savePendingSelection?.(payload);
          await deps.openPopup?.();
        } catch {
          /* popup stays closed; payload still stored */
        }
      })();
      return { sync: true, reply: { ok: true } };
    }
    case MSG.REQUEST_SCAN: {
      const tabId = sender.tab?.id ?? -1;
      if (tabId !== -1) {
        void deps.executeScript(tabId, ["content-scripts/content.js"]);
      }
      return { sync: true, reply: { ok: true } };
    }
    default:
      return { sync: true, reply: { ok: false, error: "Unknown message type" } };
  }
}
