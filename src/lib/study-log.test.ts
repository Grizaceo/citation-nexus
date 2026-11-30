// Study-log database tests.
//
// The study log is an IndexedDB store in the extension profile. There
// is no IndexedDB in happy-dom, so these tests run against
// `fake-indexeddb`.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import "fake-indexeddb/auto";
import {
  recordStudyEntry,
  listStudyEntries,
  countStudyEntries,
  clearStudyEntries,
  pruneStudyEntries,
  MAX_STORED_ENTRIES,
  type StudyEntry,
} from "@/lib/study-log";

function entry(over: Partial<StudyEntry> = {}) {
  return {
    kind: "explain" as const,
    subject: "arXiv:1706.03762",
    pageTitle: "A paper",
    pageUrl: "https://example.com/paper",
    answer: "The model answered.",
    source: "on-device" as const,
    ...over,
  };
}

describe("study log", () => {
  beforeEach(async () => {
    await clearStudyEntries();
  });

  afterEach(async () => {
    await clearStudyEntries();
  });

  it("stores an entry and reads it back", async () => {
    const saved = await recordStudyEntry(entry({ ts: 1000 }));
    expect(saved.id).toBeDefined();
    const all = await listStudyEntries();
    expect(all).toHaveLength(1);
    expect(all[0]!.subject).toBe("arXiv:1706.03762");
  });

  it("lists newest first", async () => {
    await recordStudyEntry(entry({ ts: 1000, subject: "old" }));
    await recordStudyEntry(entry({ ts: 2000, subject: "new" }));
    const all = await listStudyEntries();
    expect(all.map((e) => e.subject)).toEqual(["new", "old"]);
  });

  it("prunes the oldest entries past the cap", async () => {
    // Write more entries than the cap allows. The cap is read from
    // the module so this test does not have to hard-code 1000 writes
    // if the limit ever changes.
    const total = MAX_STORED_ENTRIES + 5;
    for (let i = 0; i < total; i++) {
      await recordStudyEntry(entry({ ts: 1000 + i, subject: `entry-${i}` }));
    }
    const count = await countStudyEntries();
    expect(count).toBeLessThanOrEqual(MAX_STORED_ENTRIES);
    // The newest entries survive; the oldest are gone.
    const all = await listStudyEntries(MAX_STORED_ENTRIES);
    expect(all[0]!.subject).toBe(`entry-${total - 1}`);
    expect(all.some((e) => e.subject === "entry-0")).toBe(false);
  });

  it("reports a write as failed when its transaction aborts after the request succeeded", async () => {
    // A readwrite transaction can abort after `add` succeeds (quota
    // exceeded, the database closing for an upgrade). The entry is
    // then NOT stored, so the caller must not be told it was.
    const realAdd = IDBObjectStore.prototype.add;
    IDBObjectStore.prototype.add = function (
      this: IDBObjectStore,
      ...args: Parameters<IDBObjectStore["add"]>
    ) {
      const req = realAdd.apply(this, args);
      req.addEventListener("success", () => this.transaction.abort());
      return req;
    };
    try {
      await expect(recordStudyEntry(entry({ ts: 1000 }))).rejects.toBeDefined();
    } finally {
      IDBObjectStore.prototype.add = realAdd;
    }
    expect(await countStudyEntries()).toBe(0);
  });

  it("pruneStudyEntries is a no-op below the cap", async () => {
    await recordStudyEntry(entry({ ts: 1000 }));
    const removed = await pruneStudyEntries(MAX_STORED_ENTRIES);
    expect(removed).toBe(0);
    expect(await countStudyEntries()).toBe(1);
  });
});
