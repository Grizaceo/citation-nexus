// Citation Nexus — study log
//
// A tiny local database of everything the AI explained for the user:
// which citation or passage, on which page, what the model answered,
// and where the answer came from (on-device vs cloud). It lives in
// IndexedDB inside the extension profile — it survives popup closes
// and browser restarts, and it never leaves the device unless the
// user explicitly exports it or sends it to the vault.
//
// This is the substrate for the "study graph": entries carry the
// resolved paper metadata when an arXiv ID was explained, so a later
// export (JSON, or markdown notes written to the Obsidian vault via
// the native host) can link pages ↔ terms ↔ papers.
//
// No dependency: ~100 lines of promise-wrapped IndexedDB. The store
// is append-mostly — entries are written on successful AI calls and
// read newest-first for the History section.

import type { InferenceSource } from "./ai/prompts";

export type StudyKind = "explain" | "selection";

export interface StudyEntry {
  /** Autoincrement primary key. */
  id?: number;
  /** Epoch ms. */
  ts: number;
  kind: StudyKind;
  /** What was explained: the citation term, or a passage preview. */
  subject: string;
  /** The citation term when kind === "explain" (e.g. "arXiv:1706.03762"). */
  term?: string;
  pageTitle: string;
  pageUrl: string;
  /** The model's answer, verbatim. */
  answer: string;
  /** Where the answer was produced — same badge vocabulary as the UI. */
  source: InferenceSource;
  /** Resolved paper metadata, when the term was an arXiv ID present
   *  in the bundled index. These become graph nodes on export. */
  paperArxivId?: string;
  paperTitle?: string;
}

const DB_NAME = "citation-nexus-study";
const DB_VERSION = 1;
const STORE = "entries";

/** Newest-first cap for UI listings and vault exports. */
export const HISTORY_LIMIT = 200;

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (!dbPromise) {
    const opening: Promise<IDBDatabase> = new Promise<IDBDatabase>(
      (resolve, reject) => {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE)) {
            const store = db.createObjectStore(STORE, {
              keyPath: "id",
              autoIncrement: true,
            });
            store.createIndex("ts", "ts", { unique: false });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      }
    ).catch((err) => {
      // Don't cache a failure — a transient error shouldn't poison
      // the log for the session.
      if (dbPromise === opening) dbPromise = null;
      throw err;
    });
    dbPromise = opening;
  }
  return dbPromise;
}

function tx<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const t = db.transaction(STORE, mode);
        const req = run(t.objectStore(STORE));
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
        t.onerror = () => reject(t.error);
      })
  );
}

/** Append an entry. `ts` defaults to now; callers may pass one for
 *  tests or backfills. Fire-and-forget safe — callers should
 *  `.catch(() => {})` since a logging failure must never break the
 *  AI feature that produced the entry. */
export async function recordStudyEntry(
  entry: Omit<StudyEntry, "id" | "ts"> & { ts?: number }
): Promise<StudyEntry> {
  const full: StudyEntry = { ts: Date.now(), ...entry };
  const id = (await tx<IDBValidKey>("readwrite", (s) =>
    s.add(full)
  )) as number;
  return { ...full, id };
}

/** Newest-first listing, capped at `limit`. */
export async function listStudyEntries(
  limit = HISTORY_LIMIT
): Promise<StudyEntry[]> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, "readonly");
    const index = t.objectStore(STORE).index("ts");
    const req = index.openCursor(null, "prev");
    const out: StudyEntry[] = [];
    req.onsuccess = () => {
      const cursor = req.result;
      if (cursor && out.length < limit) {
        out.push(cursor.value as StudyEntry);
        cursor.continue();
      } else {
        resolve(out);
      }
    };
    req.onerror = () => reject(req.error);
    t.onerror = () => reject(t.error);
  });
}

export async function countStudyEntries(): Promise<number> {
  return tx<number>("readonly", (s) => s.count());
}

/** Remove all entries. Used by the History section's "Clear" action. */
export async function clearStudyEntries(): Promise<void> {
  await tx("readwrite", (s) => s.clear());
}
