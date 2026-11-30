// Citation Nexus — Content Script
// Scans the active page, applies registered PatternSets, highlights matches,
// and reports them to the background worker. Re-runs on SPA mutations.

import "@/assets/content.css";
import { getDefaultRegistry } from "@/patterns/registry";
import { runScanCycle } from "@/lib/content-runner";
import { MSG } from "@/lib/background-handler";
import { normalizeSelection } from "@/lib/selection";
import type { ContentScriptContext } from "wxt/utils/content-script-context";

// Shared with the popup. chrome.storage.local is the only
// extension-wide state that survives service-worker suspension
// and is observable from every context (popup, background,
// content script, options page).
const PAUSED_KEY = "nx.paused.v1";
// When false (default), only the sentence wrapper renders —
// citation IDs are NOT visually highlighted in the page, per
// the "quiet diagonal reading" requirement. Toggled from the
// popup's "Show citation keywords" checkbox.
const KEYWORDS_KEY = "nx.keywords.v1";

/** Shape of a Chrome extension id (32 letters a–p). */
const EXTENSION_ID = /^[a-p]{32}$/;

/** Minimum gap between two "Explain selection" sends. A click is a
 *  user gesture, so this only guards against double-clicks and key
 *  repeat on the focused chip. */
const EXPLAIN_COOLDOWN_MS = 1500;

export default defineContentScript({
  matches: ["<all_urls>"],
  runAt: "document_idle",
  main(ctx: ContentScriptContext) {
    // WXT's IIFE wrapper at the bottom of the bundle re-throws any
    // synchronous error from main() up to the page console. To make
    // sure the user never sees an "Uncaught" error here — including
    // the noisy "Extension context invalidated" race when the
    // extension is reloaded mid-page — we wrap the whole body in
    // a top-level try/catch that swallows everything. The visual
    // highlight side-effects (applyPatterns, renderHighlights) are
    // independent of the messaging path, so a failure there just
    // means no findings reach the popup; the page still gets its
    // highlights.
    try {
      // Single-instance guard — across INSTALLS of the extension.
      //
      // If two copies of Citation Nexus are installed (a stable build
      // plus an unpacked dev build), each injects its own content
      // script into every page. Both would wrap the same sentences,
      // each one's scan would unwrap the other's marks, and their
      // MutationObservers would keep re-triggering each other. The
      // first copy to arrive claims the page by writing its extension
      // id on <html>; a copy from a different install backs off.
      //
      // A re-injection of THIS extension's script always takes over.
      // It only happens when no live instance answered the popup's
      // rescan message (extension reloaded or updated, or the tab
      // predates the install), and WXT's ContentScriptContext
      // invalidates any older instance as soon as the new one is
      // constructed — the old one then tears its listeners and
      // observer down (see the ctx.onInvalidated hooks below).
      //
      // A live instance is asked to rescan with a runtime message
      // (MSG.RESCAN_TAB), which only this extension can send. The
      // previous design used DOM events and a token published on
      // <html>; the page could read the token, fake the running
      // instance and trigger unlimited rescans.
      const rootEl = document.documentElement;
      const ourId = chrome.runtime?.id ?? "";
      const owner = rootEl?.dataset.nxInstance ?? "";
      if (owner && ourId && owner !== ourId && EXTENSION_ID.test(owner)) {
        return;
      }
      if (rootEl) {
        rootEl.dataset.nxInstance = ourId || "1";
        // Left behind by builds before 0.3.2.0.
        delete rootEl.dataset.nxToken;
      }

      const registry = getDefaultRegistry();
      const page = { url: location.href, title: document.title };

      // While we're rendering, ignore observer-triggered re-scans.
      // The MutationObserver fires on ANY DOM mutation including the
      // ones we make (replacing text nodes with mark/span fragments).
      // Without this guard, each render spawns another observer
      // tick, which re-scans, which re-renders, ad infinitum —
      // visible as "StatStatStatStat..." on the page.
      let isRendering = false;

      // Pause flag: read once on init, kept in sync via
      // chrome.storage.onChanged. When true, runScan() becomes a
      // no-op and existing highlights are removed. The flag is
      // shared with the popup's pause/resume toggle.
      let isPaused = false;
      chrome.storage.local
        .get(PAUSED_KEY)
        .then((v: Record<string, unknown>) => {
          isPaused = v[PAUSED_KEY] === true;
          if (typeof console !== "undefined") {
            console.debug(
              `[citation-nexus] pause init: isPaused=${isPaused} (from storage)`
            );
          }
        });
      const onPausedChange = (
        changes: Record<string, chrome.storage.StorageChange>,
        area: string
      ) => {
          if (area !== "local") return;
          if (!(PAUSED_KEY in changes)) return;
          const newVal = changes[PAUSED_KEY].newValue === true;
          isPaused = newVal;
          if (typeof console !== "undefined") {
            console.debug(
              `[citation-nexus] pause change: isPaused=${newVal} (from storage.onChanged)`
            );
          }
          if (isPaused) {
            // Clear existing highlights so the page looks "off".
            clearHighlights();
          } else {
            // Resume: kick a fresh scan immediately.
            runScan();
          }
      };
      chrome.storage.onChanged.addListener(onPausedChange);
      ctx.onInvalidated(() => chrome.storage.onChanged.removeListener(onPausedChange));

      // Keyword-highlight flag: same shape as the pause flag.
      // Default false — the page is visually quiet by default,
      // suitable for diagonal reading. The popup's "Show
      // citation keywords" checkbox flips this; when true, we
      // re-scan so the new keyword highlights are emitted.
      let showKeywords = false;
      chrome.storage.local
        .get(KEYWORDS_KEY)
        .then((v: Record<string, unknown>) => {
          showKeywords = v[KEYWORDS_KEY] === true;
        });
      const onKeywordsChange = (
        changes: Record<string, chrome.storage.StorageChange>,
        area: string
      ) => {
          if (area !== "local") return;
          if (!(KEYWORDS_KEY in changes)) return;
          const newVal = changes[KEYWORDS_KEY].newValue === true;
          showKeywords = newVal;
          // Re-scan so the new visibility takes effect immediately.
          // (Sentence wrappers are always emitted, so toggling
          //  on adds keyword spans; toggling off removes them.)
          runScan();
      };
      chrome.storage.onChanged.addListener(onKeywordsChange);
      ctx.onInvalidated(() => chrome.storage.onChanged.removeListener(onKeywordsChange));

      /** Remove every <mark.nx-sentence> and <span.nx-highlight>
       *  we previously inserted. Walks shadow roots too, mirroring
       *  the scanner so we don't leave half-cleared state in any
       *  custom element. */
      function clearHighlights(): void {
        const root = document.body;
        if (!root) return;
        // Unwrapping leaves the text nodes the highlighter split
        // behind as adjacent siblings — without normalize() the
        // scanner would still see fragments and miss matches that
        // span the old mark boundaries.
        //
        // Only the PARENTS of the elements we actually unwrap are
        // normalized. Normalizing document.body (and every shadow
        // root) merged every adjacent pair of text nodes on the
        // page — including nodes the page's own scripts or another
        // extension had split — which visibly changed content on
        // editor-like pages.
        const normalizeRoots = new Set<Node>();
        // Light DOM
        addParents(root.querySelectorAll("mark.nx-sentence"));
        addParents(root.querySelectorAll("span.nx-highlight"));
        // Shadow roots (open only; closed roots are browser-inaccessible).
        // Each element is visited exactly once: a shadow root
        // contributes its top-level children, which the walk then
        // descends like any other subtree. (Pushing
        // `shadowRoot.querySelectorAll("*")` AND every element's
        // children visited an element once per ancestor inside the
        // shadow tree — quadratic on deep components.)
        const stack: Element[] = [root];
        while (stack.length) {
          const el = stack.pop();
          if (!el) continue;
          if (el.shadowRoot) {
            addParents(el.shadowRoot.querySelectorAll("mark.nx-sentence"));
            addParents(el.shadowRoot.querySelectorAll("span.nx-highlight"));
            for (const c of Array.from(el.shadowRoot.children)) stack.push(c);
          }
          for (const c of Array.from(el.children)) stack.push(c);
        }
        for (const r of normalizeRoots) {
          (r as Element).normalize?.();
        }

        /** Unwrap every element in `els`, remembering the parents we
         *  touched so they can be normalized afterwards. */
        function addParents(els: NodeListOf<Element>): void {
          for (const el of Array.from(els)) {
            const parent = el.parentNode;
            if (!parent) continue;
            while (el.firstChild) parent.insertBefore(el.firstChild, el);
            parent.removeChild(el);
            if (typeof (parent as Element).normalize === "function") {
              normalizeRoots.add(parent);
            }
          }
        }
      }

      function runScan() {
        // Skip the whole cycle when paused. Logged for debugging
        // the dogfooding "pause button doesn't actually pause" case.
        if (isPaused) {
          if (typeof console !== "undefined") {
            console.debug("[citation-nexus] runScan skipped (paused)");
          }
          clearHighlights();
          return;
        }
        // When the extension is reloaded, the content script's
        // chrome.runtime context is invalidated: chrome.runtime.id
        // becomes null and any further sendMessage throws "Extension
        // context invalidated". Skip the whole run in that case —
        // a fresh content script from the new build will replace us
        // on the next page load. `ctx.isInvalid` also covers the case
        // where a newer copy of this script took the page over.
        if (ctx.isInvalid || !chrome.runtime?.id) return;
        // Restore pristine text before scanning: the scanner skips
        // text inside our own nx-sentence/nx-highlight wrappers, so
        // scanning a previously-highlighted DOM silently drops the
        // findings that produced those wrappers (observed: 13 → 6
        // on the +2s rescan). Clearing first makes every scan
        // deterministic; renderHighlights re-wraps synchronously
        // in the same task, so there is no visible flicker.
        clearHighlights();
        isRendering = true;
        try {
          const n = runScanCycle(
            document.body,
            registry,
            page,
            (msg) => {
              // Same guard at the call site: sendMessage is the actual
              // thing that throws, and we want to swallow any race
              // between the runtime.id check and the call.
              if (!chrome.runtime?.id) return;
              try {
                // Diagnostic: log every send so the user can verify in
                // DevTools console that the message reached the background.
                // Cheap, single line, prefixed for grep.
                if (typeof console !== "undefined") {
                  console.debug(
                    `[citation-nexus] CITATIONS_UPDATE findings=${msg.payload?.findings?.length ?? 0} url=${msg.payload?.url?.slice(0, 60) ?? ""}`
                  );
                }
                chrome.runtime.sendMessage(msg);
              } catch (e) {
                if (typeof console !== "undefined") {
                  console.debug(
                    `[citation-nexus] sendMessage failed: ${String(e)}`
                  );
                }
              }
            },
            { showKeywords }
          );
          if (typeof console !== "undefined" && n > 0) {
            console.debug(`[citation-nexus] scan found ${n} matches`);
          }
        } finally {
          // Wait a tick so the observer's own-trigger fires (and is
          // ignored) before we re-enable.
          ctx.setTimeout(() => {
            isRendering = false;
          }, 100);
        }
      }

      // ── "Explain selection" chip ─────────────────────────
      // When the user selects a passage of text, offer a small
      // floating "Explain" button. Clicking it hands the text to
      // the background worker, which parks it in session storage
      // and opens the popup — the popup then runs the same hybrid
      // explain path used for citations (on-device first, cloud
      // fallback for long selections).
      //
      // The chip lives in a CLOSED shadow root so page CSS can't
      // restyle or hide it and page scripts can't reach the button
      // (an open root let a page call `.click()` on it). The click
      // handler also requires a trusted (user-generated) event: a
      // page must not be able to plant a selection of its choosing
      // and open the popup on it by itself.
      let selHost: HTMLElement | null = null;
      let selPending = false;
      let lastExplainAt = 0;

      function hideSelectionChip(): void {
        selHost?.remove();
        selHost = null;
      }

      function showSelectionChip(rect: DOMRect): void {
        if (!selHost) {
          selHost = document.createElement("div");
          selHost.style.cssText =
            "position:fixed;z-index:2147483647;pointer-events:none;";
          const shadow = selHost.attachShadow({ mode: "closed" });
          shadow.innerHTML = `
            <style>
              button {
                pointer-events: auto;
                font: 600 12px/1 system-ui, sans-serif;
                color: #fff;
                background: #1a1a2e;
                border: 1px solid #4a4a6a;
                border-radius: 6px;
                padding: 5px 10px;
                cursor: pointer;
                box-shadow: 0 2px 8px rgba(0,0,0,.35);
              }
              button:hover { background: #2a2a4e; }
            </style>
            <button type="button" title="Explain this passage with AI">Explain</button>
          `;
          shadow.querySelector("button")?.addEventListener("click", (e) => {
            if (!e.isTrusted) return;
            const now = Date.now();
            if (now - lastExplainAt < EXPLAIN_COOLDOWN_MS) return;
            const sel = window.getSelection();
            const text = normalizeSelection(sel?.toString() ?? "");
            hideSelectionChip();
            if (!text || ctx.isInvalid || !chrome.runtime?.id) return;
            lastExplainAt = now;
            try {
              chrome.runtime.sendMessage({
                type: MSG.EXPLAIN_SELECTION,
                payload: {
                  text,
                  pageTitle: document.title,
                  url: location.href,
                },
              });
            } catch {
              /* extension reloading — chip already hidden */
            }
          });
          (document.documentElement ?? document.body).appendChild(selHost);
        }
        // Place above the selection when there's room, below
        // otherwise. Clamp horizontally so the chip never leaves
        // the viewport.
        const chipW = 72;
        const chipH = 30;
        let top = rect.top - chipH - 6;
        if (top < 4) top = rect.bottom + 6;
        const left = Math.max(
          4,
          Math.min(rect.left + rect.width / 2 - chipW / 2, window.innerWidth - chipW - 4)
        );
        selHost.style.top = `${top}px`;
        selHost.style.left = `${left}px`;
      }

      function updateSelectionChip(): void {
        const sel = window.getSelection();
        if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
          hideSelectionChip();
          return;
        }
        const text = normalizeSelection(sel.toString());
        if (!text) {
          hideSelectionChip();
          return;
        }
        try {
          const rect = sel.getRangeAt(0).getBoundingClientRect();
          if (!rect || (rect.width === 0 && rect.height === 0)) {
            hideSelectionChip();
            return;
          }
          showSelectionChip(rect);
        } catch {
          hideSelectionChip();
        }
      }

      // Page listeners go through ctx.addEventListener: they are
      // removed when this instance is invalidated (extension reload,
      // or a newer copy taking the page over), so a dead instance
      // never keeps showing its own chip next to the live one's.
      //
      // Debounced: selectionchange fires on every caret move.
      ctx.addEventListener(document, "selectionchange", () => {
        if (selPending) return;
        selPending = true;
        ctx.setTimeout(() => {
          selPending = false;
          updateSelectionChip();
        }, 150);
      });
      // Hide when the user scrolls — the chip's fixed position
      // would detach from the selection.
      ctx.addEventListener(window, "scroll", () => hideSelectionChip(), {
        passive: true,
        capture: true,
      });
      // Escape dismisses the chip.
      ctx.addEventListener(document, "keydown", (e) => {
        if ((e as KeyboardEvent).key === "Escape") hideSelectionChip();
      });
      ctx.onInvalidated(() => hideSelectionChip());

      // ── Rescan on request ────────────────────────────────
      // The popup's Rescan button and its empty-state auto-rescan go
      // through the background, which messages this instance
      // directly. chrome.runtime messages reach a content script only
      // from its own extension, so a page cannot trigger scans (the
      // old DOM-event handshake let it force one per event).
      const onRuntimeMessage = (
        message: unknown,
        _sender: chrome.runtime.MessageSender,
        sendResponse: (response: unknown) => void
      ): void => {
        if ((message as { type?: string } | null)?.type !== MSG.RESCAN_TAB) return;
        if (ctx.isInvalid) return;
        runScan();
        sendResponse({ ok: true });
      };
      chrome.runtime.onMessage?.addListener(onRuntimeMessage);
      ctx.onInvalidated(() => chrome.runtime.onMessage?.removeListener(onRuntimeMessage));

      /** True while the user has text selected. Automatic rescans
       *  unwrap and re-wrap the highlight marks, which collapses a
       *  selection that starts or ends inside one (and the Explain
       *  chip with it); on pages that mutate constantly (clocks,
       *  ads, live feeds) that made selecting text nearly impossible.
       *  Automatic scans wait until the selection is gone. */
      function userIsSelecting(): boolean {
        const sel = window.getSelection();
        return !!sel && !sel.isCollapsed && sel.rangeCount > 0;
      }

      /** Run an automatic (not user-requested) scan after `delay`,
       *  postponing it while the user is selecting text. */
      function scheduleAutoScan(delay: number, onRun?: () => void): void {
        ctx.setTimeout(() => {
          if (userIsSelecting()) {
            scheduleAutoScan(800, onRun);
            return;
          }
          onRun?.();
          runScan();
        }, delay);
      }

      // First pass: scan whatever's in the DOM at document_idle.
      runScan();

      // Second pass: SPAs (YouTube, Reddit, arxiv) often inject
      // content *after* document_idle. A 2s timer catches the most
      // common case. Use ctx.setTimeout so the timer is auto-cleared
      // if the context is invalidated (extension reload) — otherwise
      // the timer keeps firing against a dead runtime.
      scheduleAutoScan(2000);

      // Third pass: MutationObserver for SPAs that mutate later
      // (e.g. arxiv's MathJax re-render, infinite scroll). We
      // debounce to avoid re-running on every keystroke. The
      // isRendering guard above prevents the self-trigger feedback
      // loop.
      let pending = false;
      const observer = new MutationObserver(() => {
        if (isRendering) return;
        if (ctx.isInvalid || !chrome.runtime?.id) return;
        if (pending) return;
        pending = true;
        scheduleAutoScan(800, () => {
          pending = false;
        });
      });
      observer.observe(document.body, { childList: true, subtree: true });
      ctx.onInvalidated(() => observer.disconnect());

      // Also re-scan on URL change (SPA route change).
      // ctx.setInterval auto-clears on context invalidation, so this
      // won't keep firing against a dead runtime after the extension
      // is reloaded.
      let lastUrl = location.href;
      ctx.setInterval(() => {
        if (location.href !== lastUrl) {
          lastUrl = location.href;
          page.url = location.href;
          page.title = document.title;
          runScan();
        }
      }, 1000);
    } catch {
      // Top-level safety net. Never let an error in this content
      // script surface as "Uncaught" in the page console — the
      // WXT IIFE would otherwise re-throw it.
    }
  },
});
