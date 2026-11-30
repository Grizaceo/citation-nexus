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

/** Newest-first cap for the History list in the popup. Exports (JSON,
 *  vault) take the whole log — up to MAX_STORED_ENTRIES. */
export const HISTORY_LIMIT = 200;

/**
 * Hard cap on how many entries the database keeps.
 *
 * `HISTORY_LIMIT` only caps what we *list* — without a second cap the
 * store grew forever, silently accumulating every answer the user ever
 * asked for (each one potentially several KB). The oldest entries are
 * pruned on write.
 */
export const MAX_STORED_ENTRIES = 1000;

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (!dbPromise) {
    const opening: Promise<IDBDatabase> = new Promise<IDBDatabase>(
      (resolve, reject) => {
        let settled = false;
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
        req.onsuccess = () => {
          const db = req.result;
          if (settled) {
            // We already gave up on this open (blocked); don't leak
            // the connection.
            db.close();
            return;
          }
          // Another context (another extension page, another tab) may
          // upgrade the schema. If we keep this handle, our cached
          // promise points at a stale connection that refuses every
          // operation. Close it and drop the cache so the next call
          // reopens against the new version.
          db.onversionchange = () => {
            db.close();
            if (dbPromise === opening) dbPromise = null;
          };
          settled = true;
          resolve(db);
        };
        req.onerror = () => {
          settled = true;
          reject(req.error);
        };
        req.onblocked = () => {
          // Another context holds an older version open. Don't hang
          // the caller forever waiting for it to close.
          settled = true;
          reject(
            new Error(
              `study log database upgrade blocked by another context`
            )
          );
        };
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

/**
 * Run one request in its own transaction and resolve with its result
 * once the transaction has COMMITTED.
 *
 * A request's `success` fires before the commit; a readwrite
 * transaction can still abort after it (quota exceeded, the database
 * closing for a version change), and the write is then lost. Resolving
 * on `complete` — and rejecting on `abort` — means a caller that was
 * told "recorded" really has its entry on disk.
 */
function tx<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const t = db.transaction(STORE, mode);
        const req = run(t.objectStore(STORE));
        let result: T;
        req.onsuccess = () => {
          result = req.result;
        };
        req.onerror = () => reject(req.error);
        t.oncomplete = () => resolve(result);
        t.onerror = () => reject(t.error ?? req.error);
        t.onabort = () =>
          reject(t.error ?? new Error("study log transaction aborted"));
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
  // Keep the database bounded. This is best-effort: a pruning failure
  // must never fail the write that just succeeded.
  try {
    await pruneStudyEntries();
  } catch {
    /* ignore */
  }
  return { ...full, id };
}

/**
 * Delete the oldest entries until at most `max` remain.
 *
 * Returns the number of entries removed. Safe to call when the store
 * is already small (it does nothing).
 */
export async function pruneStudyEntries(
  max = MAX_STORED_ENTRIES
): Promise<number> {
  const db = await openDb();
  return new Promise<number>((resolve, reject) => {
    const t = db.transaction(STORE, "readwrite");
    const store = t.objectStore(STORE);
    let removed = 0;
    const countReq = store.count();
    countReq.onsuccess = () => {
      let excess = countReq.result - max;
      if (excess <= 0) return;
      // Oldest first: the "ts" index is ascending, and equal
      // timestamps fall back to the (monotonic) primary key.
      const req = store.index("ts").openCursor(null, "next");
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor || excess <= 0) return;
        cursor.delete();
        excess -= 1;
        removed += 1;
        cursor.continue();
      };
      req.onerror = () => reject(req.error);
    };
    countReq.onerror = () => reject(countReq.error);
    t.oncomplete = () => resolve(removed);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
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
    t.onabort = () => reject(t.error ?? new Error("study log transaction aborted"));
  });
}

export async function countStudyEntries(): Promise<number> {
  return tx<number>("readonly", (s) => s.count());
}

/** Remove all entries. Used by the History section's "Clear" action. */
export async function clearStudyEntries(): Promise<void> {
  await tx("readwrite", (s) => s.clear());
}
