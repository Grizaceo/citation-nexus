// Citation Nexus — popup History section (study log)
//
// Shows what the AI has explained for the user: every successful
// Explain / Explain-selection is recorded in IndexedDB (see
// lib/study-log.ts). This section lists the recent entries and
// offers three actions:
//
//   - Export JSON — downloads the whole log as a file.
//   - Send to vault — hands the entries to the native messaging
//     host, which writes them as Markdown notes into the user's
//     Obsidian vault (daily log + per-paper notes). Obsidian's
//     graph view and Graphium then pick the notes up as nodes and
//     edges — that is the "knowledge graph" half of the feature.
//   - Clear — wipes the local IndexedDB log.
//
// Everything here is local-first: the log never leaves the device
// unless the user clicks one of the export buttons.

import {
  clearStudyEntries,
  countStudyEntries,
  HISTORY_LIMIT,
  MAX_STORED_ENTRIES,
  listStudyEntries,
  type StudyEntry,
} from "@/lib/study-log";

const HOST_EL = document.getElementById("nx-history");
const COUNT_EL = document.getElementById("nx-history-count");
const LIST_EL = document.getElementById("nx-history-list");
const EXPORT_BTN = document.getElementById("nx-history-export") as HTMLButtonElement | null;
const VAULT_BTN = document.getElementById("nx-history-vault") as HTMLButtonElement | null;
const CLEAR_BTN = document.getElementById("nx-history-clear") as HTMLButtonElement | null;
const GRAPH_BTN = document.getElementById("nx-history-graph") as HTMLButtonElement | null;
const STATUS_EL = document.getElementById("nx-history-status");

const NATIVE_HOST = "com.nexus.host";

function setStatus(text: string): void {
  if (STATUS_EL) STATUS_EL.textContent = text;
}

function fmtTime(ts: number): string {
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function renderEntry(entry: StudyEntry): HTMLElement {
  const li = document.createElement("li");
  li.className = "nx-history-entry";

  const head = document.createElement("div");
  head.className = "nx-history-entry-head";

  const subject = document.createElement("span");
  subject.className = "nx-history-subject";
  subject.textContent =
    entry.kind === "explain" ? `❝${entry.subject}❞` : `“${entry.subject}…”`;
  subject.title = entry.subject;

  const badge = document.createElement("span");
  badge.className = "nx-history-badge";
  badge.dataset.source = entry.source;
  badge.textContent = entry.source === "on-device" ? "on-device" : entry.source === "cloud" ? "cloud" : "unknown";

  const meta = document.createElement("span");
  meta.className = "nx-history-meta";
  meta.textContent = `${fmtTime(entry.ts)} · ${entry.pageTitle || entry.pageUrl || "unknown page"}`;
  meta.title = entry.pageUrl;

  head.append(subject, badge, meta);

  const answer = document.createElement("div");
  answer.className = "nx-history-answer";
  const shown =
    entry.answer.length > 180 ? `${entry.answer.slice(0, 180)}…` : entry.answer;
  answer.textContent = shown;
  answer.title = entry.answer;

  li.append(head, answer);
  return li;
}

/** Re-read the log and repaint. Called on popup open and after the
 *  AI section records a new entry. */
export async function refreshHistorySection(): Promise<void> {
  if (!HOST_EL || !LIST_EL) return;
  try {
    const [count, entries] = await Promise.all([
      countStudyEntries(),
      listStudyEntries(HISTORY_LIMIT),
    ]);
    if (COUNT_EL) COUNT_EL.textContent = String(count);
    LIST_EL.replaceChildren();
    for (const e of entries) LIST_EL.append(renderEntry(e));
    HOST_EL.dataset.empty = count === 0 ? "true" : "false";
  } catch {
    if (COUNT_EL) COUNT_EL.textContent = "0";
    HOST_EL.dataset.empty = "true";
  }
}

function downloadJson(entries: StudyEntry[]): void {
  const blob = new Blob([JSON.stringify(entries, null, 2)], {
    type: "application/json",
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `citation-nexus-study-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(url);
}

/** Entries sent to the native host per message. The whole log can
 *  hold MAX_STORED_ENTRIES answers of several KB each; smaller batches
 *  keep every message well under the host's per-request cap. */
const VAULT_BATCH = 200;

async function exportJson(): Promise<void> {
  // The whole log, not just what the History list shows.
  const entries = await listStudyEntries(MAX_STORED_ENTRIES);
  downloadJson(entries);
  setStatus(`Exported ${entries.length} entr${entries.length === 1 ? "y" : "ies"}.`);
}

async function sendToVault(): Promise<void> {
  if (!VAULT_BTN) return;
  VAULT_BTN.disabled = true;
  setStatus("Sending to vault…");
  try {
    const entries = await listStudyEntries(MAX_STORED_ENTRIES);
    if (entries.length === 0) {
      setStatus("Nothing to send — the log is empty.");
      return;
    }
    let written = 0;
    let skipped = 0;
    let root = "";
    for (let i = 0; i < entries.length; i += VAULT_BATCH) {
      const res = await chrome.runtime.sendNativeMessage(NATIVE_HOST, {
        action: "log_study",
        request: { entries: entries.slice(i, i + VAULT_BATCH) },
      });
      // The host's log_study action returns {ok, written, skipped,
      // root} at the top level (unlike the bridge-forwarding actions,
      // which nest under `data`).
      if (!res?.ok) {
        setStatus(
          `Vault error after ${written} written: ${res?.error ?? "native host unavailable"}`
        );
        return;
      }
      const d = (res.data ?? res) as Record<string, unknown>;
      written += Number(d.written ?? 0);
      skipped += Number(d.skipped ?? 0);
      root = String(d.root ?? root);
    }
    setStatus(`Vault: ${written} written, ${skipped} already there — ${root}`);
  } catch (e) {
    setStatus(
      `Vault unavailable: ${e instanceof Error ? e.message : String(e)} (is the native host installed?)`
    );
  } finally {
    VAULT_BTN.disabled = false;
  }
}

async function clearAll(): Promise<void> {
  if (!CLEAR_BTN) return;
  CLEAR_BTN.disabled = true;
  try {
    await clearStudyEntries();
    setStatus("History cleared.");
    await refreshHistorySection();
  } finally {
    CLEAR_BTN.disabled = false;
  }
}

/** Wire the History section. Called once from main.ts on popup open. */
export function initHistorySection(): void {
  if (!HOST_EL) return;
  EXPORT_BTN?.addEventListener("click", () => void exportJson());
  VAULT_BTN?.addEventListener("click", () => void sendToVault());
  CLEAR_BTN?.addEventListener("click", () => void clearAll());
  GRAPH_BTN?.addEventListener("click", () => {
    // The graph page is a regular extension page — it shares this
    // origin, so it reads the same IndexedDB study log directly.
    window.open(chrome.runtime.getURL("graph.html"), "_blank");
  });
  void refreshHistorySection();
}
