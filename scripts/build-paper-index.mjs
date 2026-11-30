#!/usr/bin/env node
// Citation Nexus — paper index builder
//
// Scans an Obsidian research vault (or any directory of markdown
// notes with YAML frontmatter) and emits a compact JSON lookup:
// arXiv ID -> { title, authors, year, primary category, abstract }.
//
// The output is committed to the repo as a static asset
// (public/assets/papers-index.json) so the extension can resolve
// citation identifiers to real paper metadata fully offline — no
// network call, no new host permissions, works in offline-only mode.
//
// Usage:
//   node scripts/build-paper-index.mjs [vaultRoot]
//   PAPER_VAULT=/path/to/vault node scripts/build-paper-index.mjs
//
// Defaults to ~/OBSIDIAN/VAULT. Only notes carrying an `arxiv_id`
// frontmatter field are indexed; duplicates keep the richest entry
// (longest abstract wins).

import { readdirSync, readFileSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const VAULT = process.argv[2] ?? process.env.PAPER_VAULT ?? join(homedir(), "OBSIDIAN/VAULT");
const SCAN_DIR = join(VAULT, "03-Research");
const OUT = new URL("../public/assets/papers-index.json", import.meta.url).pathname;

/** Max abstract chars kept per paper. Enough for the model to know
 *  what the work is about; keeps the asset small. */
const ABSTRACT_MAX = 700;

function* walk(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (e.isFile() && e.name.endsWith(".md")) yield p;
  }
}

/** Minimal YAML frontmatter reader — the vault notes use flat
 *  `key: value` pairs plus inline `[a, b]` lists. Good enough for
 *  the fields we need; deliberately not a YAML parser. */
function parseFrontmatter(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return {};
  const fm = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
    if (!kv) continue;
    let v = kv[2].trim();
    if (v.startsWith("[") && v.endsWith("]")) {
      v = v.slice(1, -1).split(",").map((s) => s.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
    } else {
      v = v.replace(/^["']|["']$/g, "");
    }
    fm[kv[1]] = v;
  }
  return fm;
}

/** Pull the abstract: prefer the `> [!abstract]` callout, fall back
 *  to the `## Resumen` / `## Abstract` section body. */
function extractAbstract(text) {
  const callout = text.match(/>\s*\[!abstract\]\s*\r?\n((?:>\s*[^\n]*\r?\n?)+)/i);
  if (callout) {
    const body = callout[1].split(/\r?\n/).map((l) => l.replace(/^>\s?/, "")).join(" ").replace(/\s+/g, " ").trim();
    if (body) return body;
  }
  const sec = text.match(/##\s*(?:Resumen|Abstract)\s*\r?\n([\s\S]*?)(?:\r?\n##\s|$)/i);
  if (sec) {
    const body = sec[1].replace(/\[\[[^\]]*\]\]/g, "").replace(/\s+/g, " ").trim();
    if (body) return body;
  }
  return "";
}

function str(v) {
  return typeof v === "string" ? v.trim() : Array.isArray(v) ? v.join(", ") : "";
}

const papers = new Map();
let scanned = 0;
let withAbstract = 0;

for (const file of walk(SCAN_DIR)) {
  scanned++;
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    continue;
  }
  const fm = parseFrontmatter(text);
  const id = str(fm.arxiv_id);
  if (!/^\d{4}\.\d{4,5}$/.test(id)) continue;

  const abstract = extractAbstract(text).slice(0, ABSTRACT_MAX);
  const entry = {
    t: str(fm.title),
    a: str(fm.authors),
    y: typeof fm.year === "number" ? fm.year : parseInt(str(fm.year), 10) || 0,
    c: str(fm.primary_cat) || str(fm.categories).split(",")[0]?.trim() || "",
    s: abstract,
  };
  if (!entry.t) continue;
  if (abstract) withAbstract++;

  const prev = papers.get(id);
  // Keep the richest duplicate: longest abstract, then longest title.
  if (!prev || entry.s.length > prev.s.length || (entry.s.length === prev.s.length && entry.t.length > prev.t.length)) {
    papers.set(id, entry);
  }
}

const sorted = Object.fromEntries([...papers.entries()].sort(([a], [b]) => a.localeCompare(b)));
// `source` is a label, not a path: this file ships inside the public
// extension bundle, and a relative path leaked the maintainer's
// directory layout.
const out = { v: 1, source: "local Obsidian vault", count: papers.size, papers: sorted };

mkdirSync(new URL("../public/assets/", import.meta.url).pathname, { recursive: true });
writeFileSync(OUT, JSON.stringify(out));
const bytes = statSync(OUT).size;
console.log(`scanned ${scanned} notes -> ${papers.size} papers (${withAbstract} with abstract)`);
console.log(`wrote ${OUT} (${(bytes / 1024 / 1024).toFixed(2)} MB)`);
