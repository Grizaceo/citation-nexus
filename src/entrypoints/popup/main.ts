// Citation Nexus — Popup
// Reads the active tab's findings from the background worker, shows
// counts per category, and offers Rescan / Options actions. Per-
// finding actions: [Copy] and [Download] (where applicable).
//
// Auto-refreshes every second and listens for background updates to
// handle the case where the user opens the popup before the content
// script's first scan completes. The previous version loaded the
// state once and never updated, which caused the popup to show 0
// findings on pages where the content script was still mid-scan
// (notably YouTube, where the description loads after document_idle).

import {
  MSG,
  PAUSED_KEY,
  AUTO_RESCAN_COOLDOWN_MS,
  type TabState,
  state,
} from "./state";
import { setSub, paintPopup } from "./render";
import { initAiSection } from "./ai";
import { initHistorySection } from "./history";
import "./keywords";
import "./embeddings";
import "./dev-tools";

async function loadTab(): Promise<void> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) {
    setSub("No active tab");
    return;
  }
  state.currentTabId = tab.id;
  const res = await chrome.runtime.sendMessage({
    type: MSG.GET_TAB_CITATIONS,
    tabId: tab.id,
    // Lets the background refuse state scanned from a previous
    // document in this tab. Undefined when Chrome hides the URL, in
    // which case the stored state is returned as before.
    url: tab.url,
  });
  if (!res?.ok) {
    setSub("Background not ready");
    return;
  }
  const tabState = res.state as TabState;
  paintPopup(tabState);

  // Empty state = the background has no findings for this tab. Two
  // common causes: (1) the content script hasn't scanned yet (page
  // just loaded), or (2) the service worker was suspended and the
  // in-memory tabStates map was wiped between the last scan and
  // this popup open. In both cases, a re-scan produces fresh state.
  // We don't re-scan on every poll — the 30s cooldown stops us
  // from looping on pages that legitimately have 0 findings.
  if (
    (tabState.findings ?? []).length === 0 &&
    Date.now() - state.lastAutoRescanAt > AUTO_RESCAN_COOLDOWN_MS
  ) {
    state.lastAutoRescanAt = Date.now();
    setSub("Scanning…");
    // The background resolves the target tab from `tabId` — a popup
    // is not a tab, so `sender.tab` is undefined for this message.
    void chrome.runtime.sendMessage({
      type: MSG.REQUEST_SCAN,
      tabId: state.currentTabId,
    });
  }
}



document.getElementById("nx-rescan")?.addEventListener("click", async () => {
  await chrome.runtime.sendMessage({
    type: MSG.REQUEST_SCAN,
    tabId: state.currentTabId,
  });
  // Force the next paint to refresh even if the count is the same.
  state.lastFindingsCount = -1;
  setTimeout(loadTab, 300);
});

document.getElementById("nx-options")?.addEventListener("click", () => {
  chrome.runtime.openOptionsPage();
});

// ── Pause / Resume toggle ─────────────────────────────────────
// Reads/writes the shared paused flag. The content script listens
// to the same flag via chrome.storage.onChanged and stops/starts
// scanning accordingly. Stored in chrome.storage.local so it
// survives service-worker suspension and is shared across popups.
let isPaused = false;

function paintStatus(): void {
  const status = document.getElementById("nx-status");
  const text = document.getElementById("nx-status-text");
  const btn = document.getElementById("nx-toggle");
  if (status) status.dataset.paused = String(isPaused);
  if (text) text.textContent = isPaused ? "Paused" : "Active";
  if (btn) {
    btn.textContent = isPaused ? "Resume" : "Pause";
    btn.title = isPaused ? "Click to resume scanning" : "Click to pause scanning";
  }
}

async function loadPausedState(): Promise<void> {
  const stored = await chrome.storage.local.get(PAUSED_KEY);
  isPaused = stored[PAUSED_KEY] === true;
  paintStatus();
}

document.getElementById("nx-toggle")?.addEventListener("click", async () => {
  isPaused = !isPaused;
  await chrome.storage.local.set({ [PAUSED_KEY]: isPaused });
  paintStatus();
  // Reset the auto-rescan cooldown so the new state is reflected
  // immediately (and so a manual toggle doesn't get clobbered by
  // a stale 'state is empty' check).
  state.lastAutoRescanAt = 0;
});

// React to changes from other contexts (DevTools tweaks, another
// popup, the content script itself).
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (PAUSED_KEY in changes) {
    isPaused = changes[PAUSED_KEY].newValue === true;
    paintStatus();
  }
});

void loadPausedState();

// ── Auto-refresh + listener ────────────────────────────────────
// Re-poll every second while the popup is open. The popup context
// is destroyed when the user clicks away, so setInterval is
// cleaned up automatically.
function startAutoRefresh(): void {
  if (state.pollHandle === undefined) {
    state.pollHandle = window.setInterval(() => {
      void loadTab();
    }, 1000);
  }
  // When the background receives a fresh CITATIONS_UPDATE, push
  // the new state into the popup. The listener is added once per
  // popup lifetime — popups are recreated on each open.
  chrome.runtime.onMessage.addListener((msg: { type?: string }) => {
    if (msg.type === "CITATIONS_UPDATE") {
      // Bypass the same-count optimization; the source is fresh.
      state.lastFindingsCount = -1;
      void loadTab();
    }
  });
}

startAutoRefresh();
loadTab();

// ── AI section (Firebase AI Logic hybrid inference) ──────────
// Wires the "Explain" / "Summarize page" features and the
// offline-only toggle. Independent of the scan cycle: the AI
// feature works off the findings the scan already produced.
initAiSection();

// ── History section (study log) ──────────────────────────────
// Lists the entries the AI section records in IndexedDB and
// offers JSON export / vault export / clear.
initHistorySection();
