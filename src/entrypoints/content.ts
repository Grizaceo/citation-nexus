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
      // Single-instance guard. If two copies of the extension are
      // installed (e.g. a stable build plus an unpacked dev build,
      // or a reload race), each would inject its own content
      // script — and the second scan runs on a DOM already
      // fragmented by the first one's <mark> highlights, silently
      // dropping findings and overwriting the good scan in the
      // popup. Isolated worlds share the DOM, so a dataset flag on
      // <html> is an atomic check-and-set on the main thread.
      // The marker dies with the page, so navigations and
      // extension reloads are unaffected.
      const rootEl = document.documentElement;

      // REQUEST_SCAN re-injects this file into a tab that already
      // has a content script running. The re-injected copy must not
      // scan again on its own (that would fragment the DOM twice),
      // but it MUST still trigger a scan somewhere — otherwise the
      // popup's Rescan button and the 30s auto-rescan are silent
      // no-ops on every page that already has the content script,
      // and the popup stays at 0 findings after the service worker
      // is suspended and its tabStates map is wiped.
      //
      // Handshake: the new copy pings; the instance that is already
      // running answers with a pong. Pong → ask that instance to
      // rescan and bail out. No pong → the previous instance is gone
      // (the extension was reloaded, which invalidates its context
      // but leaves the DOM flag behind) → take the page over.
      const RESCAN_EVENT = "nx:rescan";
      const PING_EVENT = "nx:ping";
      const PONG_EVENT = "nx:pong";
      // Per-instance token, so a pong from an unrelated listener (or
      // a page script that replayed the dataset attribute) is not
      // mistaken for our own running instance.
      const instanceToken = `${Date.now().toString(36)}-${Math.random()
        .toString(36)
        .slice(2)}`;

      if (rootEl?.dataset.nxInstance) {
        const currentToken = rootEl.dataset.nxToken ?? "";
        let primaryAlive = false;
        const onPong = (e: Event) => {
          const detail = (e as CustomEvent).detail as
            | { token?: string }
            | undefined;
          if (detail?.token && detail.token === currentToken) {
            primaryAlive = true;
          }
        };
        document.addEventListener(PONG_EVENT, onPong, { once: true });
        try {
          document.dispatchEvent(
            new CustomEvent(PING_EVENT, { detail: { token: currentToken } })
          );
        } catch {
          /* CustomEvent unavailable — treat as "no live instance" */
        }
        document.removeEventListener(PONG_EVENT, onPong);
        if (primaryAlive) {
          try {
            document.dispatchEvent(
              new CustomEvent(RESCAN_EVENT, { detail: { token: currentToken } })
            );
          } catch {
            /* ignore */
          }
          return;
        }
        // The previous instance is no longer alive — take the page
        // over and scan it ourselves.
      }
      if (rootEl) {
        rootEl.dataset.nxInstance = "1";
        rootEl.dataset.nxToken = instanceToken;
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
      chrome.storage.onChanged.addListener(
        (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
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
        }
      );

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
      chrome.storage.onChanged.addListener(
        (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
          if (area !== "local") return;
          if (!(KEYWORDS_KEY in changes)) return;
          const newVal = changes[KEYWORDS_KEY].newValue === true;
          showKeywords = newVal;
          // Re-scan so the new visibility takes effect immediately.
          // (Sentence wrappers are always emitted, so toggling
          //  on adds keyword spans; toggling off removes them.)
          runScan();
        }
      );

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
        const stack: Element[] = [root];
        while (stack.length) {
          const el = stack.pop();
          if (!el) continue;
          if (el.shadowRoot) {
            addParents(el.shadowRoot.querySelectorAll("mark.nx-sentence"));
            addParents(el.shadowRoot.querySelectorAll("span.nx-highlight"));
            // Continue walking inside the shadow.
            for (const c of Array.from(el.shadowRoot.querySelectorAll("*"))) {
              stack.push(c);
            }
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
        // on the next page load.
        if (!chrome.runtime?.id) return;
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
      // The chip lives in a shadow root so page CSS can't restyle
      // or hide it, and it renders above everything else.
      let selHost: HTMLElement | null = null;
      let selPending = false;

      function hideSelectionChip(): void {
        selHost?.remove();
        selHost = null;
      }

      function showSelectionChip(rect: DOMRect): void {
        if (!selHost) {
          selHost = document.createElement("div");
          selHost.style.cssText =
            "position:fixed;z-index:2147483647;pointer-events:none;";
          const shadow = selHost.attachShadow({ mode: "open" });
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
          shadow.querySelector("button")?.addEventListener("click", () => {
            const sel = window.getSelection();
            const text = normalizeSelection(sel?.toString() ?? "");
            hideSelectionChip();
            if (!text || !chrome.runtime?.id) return;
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

      // Debounced: selectionchange fires on every caret move.
      document.addEventListener("selectionchange", () => {
        if (selPending) return;
        selPending = true;
        ctx.setTimeout(() => {
          selPending = false;
          updateSelectionChip();
        }, 150);
      });
      // Hide when the user scrolls — the chip's fixed position
      // would detach from the selection.
      window.addEventListener(
        "scroll",
        () => hideSelectionChip(),
        { passive: true, capture: true }
      );
      // Escape dismisses the chip.
      document.addEventListener("keydown", (e) => {
        if (e.key === "Escape") hideSelectionChip();
      });

      // ── Rescan handshake ─────────────────────────────────
      // A re-injected copy of this script (triggered by the popup's
      // Rescan button or the empty-state auto-rescan) pings us
      // instead of scanning on its own. Answer the ping, and act on
      // a rescan request.
      document.addEventListener(PING_EVENT, (e: Event) => {
        const detail = (e as CustomEvent).detail as { token?: string } | undefined;
        // Only answer a ping that names the token we published on
        // <html>; a stale token means the page was taken over by
        // another instance and we are the stale one.
        if (!detail?.token || detail.token !== instanceToken) return;
        try {
          document.dispatchEvent(
            new CustomEvent(PONG_EVENT, { detail: { token: instanceToken } })
          );
        } catch {
          /* ignore */
        }
      });
      document.addEventListener(RESCAN_EVENT, (e: Event) => {
        const detail = (e as CustomEvent).detail as { token?: string } | undefined;
        if (detail?.token && detail.token !== instanceToken) return;
        if (isPaused) {
          clearHighlights();
          return;
        }
        runScan();
      });

      // First pass: scan whatever's in the DOM at document_idle.
      runScan();

      // Second pass: SPAs (YouTube, Reddit, arxiv) often inject
      // content *after* document_idle. A 2s timer catches the most
      // common case. Use ctx.setTimeout so the timer is auto-cleared
      // if the context is invalidated (extension reload) — otherwise
      // the timer keeps firing against a dead runtime.
      ctx.setTimeout(runScan, 2000);

      // Third pass: MutationObserver for SPAs that mutate later
      // (e.g. arxiv's MathJax re-render, infinite scroll). We
      // debounce to avoid re-running on every keystroke. The
      // isRendering guard above prevents the self-trigger feedback
      // loop.
      let pending = false;
      const observer = new MutationObserver(() => {
        if (isRendering) return;
        if (!chrome.runtime?.id) return;
        if (pending) return;
        pending = true;
        ctx.setTimeout(() => {
          pending = false;
          runScan();
        }, 800);
      });
      observer.observe(document.body, { childList: true, subtree: true });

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
