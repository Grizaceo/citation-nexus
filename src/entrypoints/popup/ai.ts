// Citation Nexus — popup AI section (Firebase AI Logic hybrid inference)
//
// This is the surface where the hybrid app earns its keep. Two
// features, deliberately split along the on-device / cloud line:
//
//   1. "Explain" — a short ask about ONE citation, grounded in the
//      sentence the citation appeared in. Preferred mode is
//      on-device (Gemini Nano via Chrome's Prompt API): no network
//      round-trip, no cost, works offline, and the sentence never
//      leaves the machine. When the device has no Gemini Nano the
//      SDK falls back to the cloud model and we *say so* in the
//      badge.
//
//   2. "Summarize page" — a long ask over the whole page excerpt.
//      The on-device model caps at 9,216 input tokens and has no
//      multi-turn chat, so this one is cloud-only by design. It is
//      also the only feature that sends page text to the cloud, and
//      only after the user clicks the button.
//
// The "Offline only" toggle turns the first feature into
// on-device-only (it fails loudly if Gemini Nano is missing instead
// of falling back to the cloud) and blocks the second one outright.
//
// Wiring: the findings list dispatches an "nx:explain" DOM event
// with the finding's detail; this module listens for it. That keeps
// the two modules decoupled — render.ts doesn't know the AI exists,
// and this module doesn't know how findings are rendered.
//
// Docs:
//   - https://firebase.google.com/docs/ai-logic/hybrid
//   - https://firebase.google.com/docs/ai-logic/hybrid/web/get-started

import { AiError, HybridAiClient, type AiResult } from "@/lib/ai/client";
import { extractArxivId, lookupArxivPaper } from "@/lib/papers/index";
import {
  isValidSelectionPayload,
  PENDING_SELECTION_KEY,
  type SelectionPayload,
} from "@/lib/selection";
import { recordStudyEntry } from "@/lib/study-log";
import { refreshHistorySection } from "./history";
import {
  FIREBASE_CONFIG_STORAGE_KEY,
  firebaseConfigFromEnv,
  firebaseConfigFromStorage,
  mergeFirebaseConfig,
  type NexusFirebaseConfig,
} from "@/lib/ai/config";
import { createFirebaseDeps } from "@/lib/ai/firebase";
import { sameDocumentUrl } from "@/lib/tab-url";
import { statusForSource, type StatusKind } from "@/lib/ai/status";
import { AI_OFFLINE_KEY, MSG, type TabState } from "./state";

/** Detail carried by the "nx:explain" event the findings list fires. */
export interface ExplainDetail {
  term: string;
  label: string;
  category: string;
  /** Scanner pattern id (e.g. "arxiv.id") — used to decide whether
   *  the term can be resolved against the local paper index. */
  patternId?: string;
  context: string;
}

const STATUS_EL = document.getElementById("nx-ai-status");
const OUTPUT_EL = document.getElementById("nx-ai-output");
const SELECTION_EL = document.getElementById("nx-ai-selection");
const PREPARE_BTN = document.getElementById("nx-ai-prepare") as HTMLButtonElement | null;
const DIGEST_BTN = document.getElementById("nx-ai-digest") as HTMLButtonElement | null;
const OFFLINE_BOX = document.getElementById("nx-ai-offline") as HTMLInputElement | null;

// ── Cached client ─────────────────────────────────────────────
// The popup is a fresh JS context on every open, so the Firebase
// app and the model instances are per-popup. Both are cached within
// the popup's lifetime: creating a GenerativeModel per click would
// re-read its configuration every time.
let clientPromise: Promise<HybridAiClient> | null = null;
let configPromise: Promise<NexusFirebaseConfig | null> | null = null;

/** Offline-only mode. Read from storage on load, written on toggle. */
let offlineOnly = false;

/** Settles once the stored offline-only flag has been read. Until
 *  then `offlineOnly` holds its default (false), so a click that
 *  lands in the first milliseconds after the popup opens would be
 *  routed as if cloud were allowed. Every AI request awaits this
 *  through `routeOptions()`. */
let offlineLoaded: Promise<void> = Promise.resolve();

/** The routing options for a request, read only after the stored
 *  offline-only flag is known. */
async function routeOptions(): Promise<{ offlineOnly: boolean }> {
  await offlineLoaded;
  return { offlineOnly };
}

// ── Status chip ───────────────────────────────────────────────
// The chip's states are defined in @/lib/ai/status (pure, unit-
// tested); this module only paints them.

function paintStatus(kind: StatusKind, text: string): void {
  if (!STATUS_EL) return;
  STATUS_EL.dataset.status = kind;
  STATUS_EL.textContent = text;
}

/** Paint the chip for a finished request. The source decides the
 *  state: "unknown" must never be shown as "on-device", because
 *  that would claim the text stayed local when it may not have. */
function paintSourceStatus(result: AiResult): void {
  const { kind, text } = statusForSource(result.source);
  paintStatus(kind, text);
}

// ── Output area ──────────────────────────────────────────────
function clearOutput(): void {
  if (OUTPUT_EL) OUTPUT_EL.replaceChildren();
}

/** Render one AI result: the badge (where it came from), the
 *  routing reason, and the text. */
function renderResult(title: string, result: AiResult): void {
  if (!OUTPUT_EL) return;
  OUTPUT_EL.replaceChildren();

  const head = document.createElement("div");
  head.className = "nx-ai-result-head";

  const label = document.createElement("span");
  label.className = "nx-ai-result-title";
  label.textContent = title;

  const badge = document.createElement("span");
  badge.className = "nx-ai-badge";
  badge.dataset.source = result.source;
  badge.textContent =
    result.source === "on-device"
      ? "on-device"
      : result.source === "cloud"
        ? "cloud"
        : "unknown";

  head.append(label, badge);

  const reason = document.createElement("div");
  reason.className = "nx-ai-reason";
  reason.textContent = result.reason;

  const body = document.createElement("div");
  body.className = "nx-ai-text";
  body.textContent = result.text;

  OUTPUT_EL.append(head, reason, body);
}

/** Render an error in the same slot, so the user always sees the
 *  latest thing that happened. */
function renderError(message: string, kind: "error" | "note" = "error"): void {
  if (!OUTPUT_EL) return;
  OUTPUT_EL.replaceChildren();
  const body = document.createElement("div");
  body.className = kind === "note" ? "nx-ai-text nx-ai-note" : "nx-ai-text nx-ai-error";
  body.textContent = message;
  OUTPUT_EL.append(body);
}

// ── Config + client ──────────────────────────────────────────
async function getConfig(): Promise<NexusFirebaseConfig | null> {
  if (!configPromise) {
    configPromise = (async () => {
      const stored = (await chrome.storage.local.get(
        FIREBASE_CONFIG_STORAGE_KEY
      )) as Record<string, unknown>;
      const fromStorage = firebaseConfigFromStorage(
        stored[FIREBASE_CONFIG_STORAGE_KEY]
      );
      const fromEnv = firebaseConfigFromEnv(
        import.meta.env as unknown as Record<string, unknown>
      );
      // The stored config wins: it is the explicit, user-provided
      // override (Options page). The env config is the build-time
      // default shipped with the published build.
      return mergeFirebaseConfig(fromEnv, fromStorage);
    })();
  }
  return configPromise;
}

async function getClient(): Promise<HybridAiClient> {
  if (!clientPromise) {
    clientPromise = (async () => {
      const config = await getConfig();
      if (!config) {
        throw new AiError(
          "Firebase is not configured. Add your project config in the Options page, or build with VITE_FIREBASE_* env vars.",
          "not_configured"
        );
      }
      return new HybridAiClient(await createFirebaseDeps(config));
    })().catch((err) => {
      // Don't cache a failure: a transient network error shouldn't
      // poison the popup for its whole lifetime.
      clientPromise = null;
      throw err;
    });
  }
  return clientPromise;
}

// ── Features ─────────────────────────────────────────────────
/** The active tab's title and URL, used to orient the model and to
 *  tag study-log entries ("which paper was I reading when I asked
 *  this?"). Undefined fields when the tab can't be read. */
async function activeTabInfo(): Promise<{ title?: string; url?: string }> {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return { title: tab?.title || undefined, url: tab?.url || undefined };
  } catch {
    return {};
  }
}

async function handleExplain(detail: ExplainDetail): Promise<void> {
  clearOutput();
  paintStatus("ready", "thinking…");
  try {
    const client = await getClient();
    // Local-first grounding: when the term is an arXiv identifier
    // present in the bundled paper index, resolve it to real
    // metadata (title, authors, abstract) so the model answers
    // about the actual paper. Fully offline — the index is a
    // bundled asset, and a miss just falls back to the bare term.
    let resolvedPaper: import("@/lib/ai/prompts").ResolvedPaperMeta | undefined;
    if (detail.patternId?.startsWith("arxiv.")) {
      const arxivId = extractArxivId(detail.term);
      if (arxivId) {
        try {
          resolvedPaper = (await lookupArxivPaper(arxivId)) ?? undefined;
        } catch {
          resolvedPaper = undefined;
        }
      }
    }
    const tab = await activeTabInfo();
    const result = await client.explain(
      {
        term: detail.term,
        label: detail.label,
        category: detail.category,
        context: detail.context,
        pageTitle: tab.title,
        ...(resolvedPaper ? { resolvedPaper } : {}),
      },
      await routeOptions()
    );
    paintSourceStatus(result);
    renderResult(detail.term, result);
    // Study log: record what was explained, where, and what the
    // model said. Fire-and-forget — a logging failure must never
    // break the answer the user is already reading.
    void recordStudyEntry({
      kind: "explain",
      subject: detail.term,
      term: detail.term,
      pageTitle: tab.title ?? "",
      pageUrl: tab.url ?? "",
      answer: result.text,
      source: result.source,
      ...(resolvedPaper
        ? {
            paperArxivId: resolvedPaper.arxivId,
            paperTitle: resolvedPaper.title,
          }
        : {}),
    }).then(() => refreshHistorySection()).catch(() => {});
  } catch (err) {
    const e = err instanceof AiError ? err : new AiError(String(err), "unknown");
    paintStatus("error", e.kind === "not_configured" ? "not configured" : "error");
    renderError(
      e.kind === "not_configured"
        ? e.message
        : e.kind === "no_on_device"
          ? "This device has no on-device model available, and offline-only mode forbids the cloud fallback."
          : e.message,
      e.kind === "not_configured" ? "note" : "error"
    );
  }
}

async function handleDigest(): Promise<void> {
  clearOutput();
  paintStatus("ready", "summarizing…");
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) throw new AiError("No active tab.", "unknown");
    // The digest sends page text to the cloud, so it must be the text
    // of THIS page. Without the tab's URL there is no way to tell the
    // stored excerpt apart from one captured on a previous page in
    // the same tab — refuse rather than guess.
    if (!tab.url) {
      throw new AiError(
        "Can't confirm which page this is. Open the popup from the toolbar icon and try again.",
        "unknown"
      );
    }
    const res = await chrome.runtime.sendMessage({
      type: MSG.GET_TAB_CITATIONS,
      tabId: tab.id,
      url: tab.url,
    });
    if (!res?.ok) throw new AiError("Background not ready.", "unknown");
    const tabState = res.state as TabState;
    if (!tabState.pageExcerpt || !sameDocumentUrl(tabState.url, tab.url)) {
      throw new AiError(
        "No page text captured for this page yet. Press Rescan and try again.",
        "unknown"
      );
    }
    const client = await getClient();
    const result = await client.digest(
      tabState.pageExcerpt,
      tabState.title,
      await routeOptions()
    );
    // The digest is cloud-only by design, but the chip reports what
    // the SDK actually did — same rule as the explain path.
    paintSourceStatus(result);
    renderResult("Page digest", result);
  } catch (err) {
    const e = err instanceof AiError ? err : new AiError(String(err), "unknown");
    paintStatus("error", "error");
    renderError(e.message);
  }
}

async function handlePrepare(): Promise<void> {
  if (!PREPARE_BTN) return;
  const original = PREPARE_BTN.textContent;
  PREPARE_BTN.disabled = true;
  paintStatus("ready", "preparing…");
  try {
    const client = await getClient();
    await client.prepareOnDevice((progress) => {
      const pct = Math.round(progress * 100);
      paintStatus("ready", `downloading ${pct}%`);
      if (PREPARE_BTN) PREPARE_BTN.textContent = `Downloading ${pct}%`;
    });
    paintStatus("ready", "on-device ready");
    if (PREPARE_BTN) PREPARE_BTN.textContent = "On-device model ready";
    setTimeout(() => {
      if (PREPARE_BTN) PREPARE_BTN.textContent = original;
    }, 2500);
  } catch (err) {
    const e = err instanceof AiError ? err : new AiError(String(err), "unknown");
    paintStatus("error", "error");
    renderError(e.message);
    if (PREPARE_BTN) PREPARE_BTN.textContent = original;
  } finally {
    PREPARE_BTN.disabled = false;
  }
}

// ── Explain selection ────────────────────────────────────────
// The content script's selection chip sends the selected text to
// the background worker, which parks it in chrome.storage.session.
// When the popup opens (auto-opened by the worker, or manually)
// we offer to explain it through the same hybrid path as
// citations: on-device first, cloud for long selections.
let pendingSelection: SelectionPayload | null = null;

async function loadPendingSelection(): Promise<void> {
  try {
    const stored = await chrome.storage.session.get(PENDING_SELECTION_KEY);
    const value = stored[PENDING_SELECTION_KEY];
    pendingSelection = isValidSelectionPayload(value) ? value : null;
    if (pendingSelection) {
      // The payload describes a passage from ONE page. If the user
      // has since switched tabs, offering to explain a passage that
      // is not in front of them is confusing at best (and the model
      // gets a page title and URL that do not match what the user
      // is looking at). Drop it.
      const tab = await activeTabInfo();
      if (
        pendingSelection.url &&
        tab.url &&
        pendingSelection.url !== tab.url
      ) {
        pendingSelection = null;
        void chrome.storage.session
          .remove(PENDING_SELECTION_KEY)
          .catch(() => {});
      }
    }
  } catch {
    // chrome.storage.session unavailable (older browser) — the
    // feature degrades to "no selection card".
    pendingSelection = null;
  }
  renderSelectionCard();
}

function renderSelectionCard(): void {
  if (!SELECTION_EL) return;
  SELECTION_EL.replaceChildren();
  if (!pendingSelection) {
    SELECTION_EL.hidden = true;
    return;
  }
  SELECTION_EL.hidden = false;

  const quote = document.createElement("div");
  quote.className = "nx-ai-selection-quote";
  const shown =
    pendingSelection.text.length > 220
      ? `${pendingSelection.text.slice(0, 220)}…`
      : pendingSelection.text;
  quote.textContent = `“${shown}”`;
  quote.title = pendingSelection.text;

  const actions = document.createElement("div");
  actions.className = "nx-ai-selection-actions";

  const explainBtn = document.createElement("button");
  explainBtn.className = "nx-btn nx-btn-sm";
  explainBtn.textContent = "Explain selection";
  explainBtn.addEventListener("click", () => {
    if (pendingSelection) void handleExplainSelection(pendingSelection);
  });

  const dismissBtn = document.createElement("button");
  dismissBtn.className = "nx-btn nx-btn-sm nx-ai-selection-dismiss";
  dismissBtn.textContent = "Dismiss";
  dismissBtn.title = "Discard this selection";
  dismissBtn.addEventListener("click", () => {
    pendingSelection = null;
    renderSelectionCard();
    void chrome.storage.session.remove(PENDING_SELECTION_KEY).catch(() => {});
  });

  actions.append(explainBtn, dismissBtn);
  SELECTION_EL.append(quote, actions);
}

async function handleExplainSelection(payload: SelectionPayload): Promise<void> {
  clearOutput();
  paintStatus("ready", "thinking…");
  try {
    const client = await getClient();
    const result = await client.explainPassage(
      { text: payload.text, pageTitle: payload.pageTitle },
      await routeOptions()
    );
    paintSourceStatus(result);
    renderResult("Selected passage", result);
    // Study log — same record as the citation explain, tagged as a
    // selection so the History view can tell them apart.
    void recordStudyEntry({
      kind: "selection",
      subject: payload.text.slice(0, 140),
      pageTitle: payload.pageTitle ?? "",
      pageUrl: payload.url ?? "",
      answer: result.text,
      source: result.source,
    }).then(() => refreshHistorySection()).catch(() => {});
    // The answer is on screen; the pending payload has served its
    // purpose. Clear it so a later manual popup open doesn't
    // resurrect a stale selection.
    pendingSelection = null;
    renderSelectionCard();
    void chrome.storage.session.remove(PENDING_SELECTION_KEY).catch(() => {});
  } catch (err) {
    const e = err instanceof AiError ? err : new AiError(String(err), "unknown");
    paintStatus("error", e.kind === "not_configured" ? "not configured" : "error");
    renderError(
      e.kind === "not_configured"
        ? e.message
        : e.kind === "no_on_device"
          ? "This device has no on-device model available, and offline-only mode forbids the cloud fallback."
          : e.message,
      e.kind === "not_configured" ? "note" : "error"
    );
    // Keep the card so the user can retry.
  }
}

// ── Offline-only toggle ──────────────────────────────────────
async function loadOffline(): Promise<void> {
  const stored = await chrome.storage.local.get(AI_OFFLINE_KEY);
  offlineOnly = stored[AI_OFFLINE_KEY] === true;
  if (OFFLINE_BOX) OFFLINE_BOX.checked = offlineOnly;
  paintOfflineEffects();
}

function paintOfflineEffects(): void {
  if (DIGEST_BTN) {
    DIGEST_BTN.disabled = offlineOnly;
    DIGEST_BTN.title = offlineOnly
      ? "Blocked: offline-only mode forbids sending page text to the cloud."
      : "Sends a page excerpt to the cloud model for a summary.";
  }
  if (STATUS_EL && offlineOnly) {
    STATUS_EL.dataset.status = "off";
    STATUS_EL.textContent = "offline only";
  }
}

// ── Init ─────────────────────────────────────────────────────
/** Wire the AI section. Called once from main.ts on popup open. */
export function initAiSection(): void {
  // The findings list fires this when the user clicks "Explain".
  document.addEventListener("nx:explain", (event) => {
    const detail = (event as CustomEvent<ExplainDetail>).detail;
    if (!detail?.term) return;
    void handleExplain(detail);
  });

  PREPARE_BTN?.addEventListener("click", () => {
    void handlePrepare();
  });

  DIGEST_BTN?.addEventListener("click", () => {
    void handleDigest();
  });

  OFFLINE_BOX?.addEventListener("change", async () => {
    offlineOnly = OFFLINE_BOX.checked;
    await chrome.storage.local.set({ [AI_OFFLINE_KEY]: offlineOnly });
    paintOfflineEffects();
  });

  // A config change elsewhere (Options page) invalidates the client.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "session" && PENDING_SELECTION_KEY in changes) {
      // A new selection arrived while the popup was already open.
      void loadPendingSelection();
      return;
    }
    if (area !== "local") return;
    if (FIREBASE_CONFIG_STORAGE_KEY in changes) {
      configPromise = null;
      clientPromise = null;
      void loadConfigStatus();
    }
  });

  // Prewarm the Firebase client.
  //
  // Chrome's Prompt API requires `initializeDeviceModel()` to run
  // within a user gesture, and a user activation expires after a
  // few seconds. If the "Prepare on-device model" click had to
  // await a cold Firebase start-up (reading the config from
  // storage, spinning up the app), the
  // activation would be gone by the time the model was created and
  // the download would be refused.
  //
  // Building the client when the popup opens moves that work off
  // the click path: by the time the user presses the button, the
  // client is already resolved and the click goes straight to
  // initializeDeviceModel(). A failure here is not fatal — the
  // config may simply not be set yet, and the "not configured"
  // chip covers that case.
  //
  // This prewarm performs no network I/O: App Check (a token
  // exchange with Google) is attached lazily, right before the first
  // request that may reach the cloud — never in offline-only mode.
  // See createFirebaseDeps() in @/lib/ai/firebase.
  void getClient().catch(() => {
    /* handled by loadConfigStatus() */
  });

  // The offline-only flag decides whether the cloud-side features
  // are usable, so it must be applied before any button is enabled:
  // otherwise the digest button could be briefly clickable in
  // offline-only mode.
  offlineLoaded = loadOffline().catch(() => {
    /* unreadable storage: keep the default and the UI as rendered */
  });
  void (async () => {
    await offlineLoaded;
    await loadConfigStatus();
    await loadPendingSelection();
  })();
}

/** Show whether the AI feature can run at all. */
async function loadConfigStatus(): Promise<void> {
  const config = await getConfig();
  if (!config) {
    paintStatus("off", "not configured");
    if (PREPARE_BTN) PREPARE_BTN.disabled = true;
    if (DIGEST_BTN) DIGEST_BTN.disabled = true;
    return;
  }
  if (PREPARE_BTN) PREPARE_BTN.disabled = false;
  paintOfflineEffects();
  if (!offlineOnly) paintStatus("ready", "ready");
}

/** Exposed for the options page's "test the connection" affordance
 *  and for the unit tests. */
export function __resetAiCaches(): void {
  clientPromise = null;
  configPromise = null;
}
