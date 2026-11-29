// Citation Nexus — text-selection explain
//
// Pure module: no chrome.* API, no DOM. Shared by the content script
// (which captures the selection and decides whether it is worth
// offering "Explain" for) and the background worker (which validates
// and stores the payload before opening the popup).
//
// The flow is deliberately two-step:
//
//   1. The content script shows a small "Explain" chip next to a
//      qualifying selection and, on click, sends the text to the
//      background worker.
//   2. The worker stores it in chrome.storage.session (survives SW
//      suspension, dies with the browser session — the text never
//      persists) and tries to open the action popup. The popup reads
//      the pending selection, shows it in a card, and runs the same
//      hybrid explain path used for citations.

/** Below this many characters a selection is probably accidental
 *  (a word, a partial line) and not worth a model call. */
export const SELECTION_MIN_CHARS = 40;

/** Above this we truncate before storing. The routing layer sends
 *  anything over ~1,500 chars to the cloud anyway; the cap just
 *  keeps a pathological "select the whole page" from writing a
 *  giant blob into session storage. */
export const SELECTION_MAX_CHARS = 6_000;

/** chrome.storage.session key holding the pending selection the
 *  popup should offer to explain. Session-scoped: cleared when the
 *  browser closes, never synced, never written to disk. */
export const PENDING_SELECTION_KEY = "nx.pendingSelection.v1";

/** What travels from the content script to the popup. */
export interface SelectionPayload {
  /** Normalized selection text (whitespace collapsed, length-capped). */
  text: string;
  /** Page title at selection time — orients the model. */
  pageTitle?: string;
  /** Page URL at selection time — for the user's context only. */
  url?: string;
}

/**
 * Normalize a raw DOM selection into storable text.
 *
 * Returns "" when the selection is not worth explaining (too short,
 * whitespace-only). Collapses runs of whitespace so multi-line
 * selections stay readable, and hard-caps at SELECTION_MAX_CHARS.
 */
export function normalizeSelection(raw: string | null | undefined): string {
  if (typeof raw !== "string") return "";
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (collapsed.length < SELECTION_MIN_CHARS) return "";
  return collapsed.slice(0, SELECTION_MAX_CHARS);
}

/** Inverse-ish: does this stored payload still qualify? Used by the
 *  popup before rendering the card (storage could hold an older or
 *  hand-edited value). */
export function isValidSelectionPayload(
  value: unknown
): value is SelectionPayload {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v.text === "string" && v.text.length >= SELECTION_MIN_CHARS;
}
