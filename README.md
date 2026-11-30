# Citation Nexus

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Goldset F1](https://img.shields.io/badge/goldset_F1-1.000-brightgreen)](goldset/reports/latest.md)
[![Tests](https://img.shields.io/badge/tests-319_passing-brightgreen)](#tests)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-blue)](src)

Chrome extension (Manifest V3) that detects **academic citations** and
**English-language science concepts** on any web page, highlights them
for **diagonal reading**, and exposes an **agentic JSON API** over a local
HTTP bridge and a Chrome native messaging host.

A single greenfield repo that integrates a citation spotter (arXiv, DOI,
PubMed, GitHub, bioRxiv, medRxiv) with a domain-agnostic English science
pattern set (math, physics, biology, CS/ML, chemistry), plus a Python
bridge and a native host that any CLI agent (Hermes, Claude, plain
`curl`) can drive.

## What it does

On any page, the content script:

1. Walks the DOM, skipping `<script>`/`<style>`/our own wrappers.
2. Applies every registered pattern from `citations` and `science` sets.
3. Resolves overlapping matches (longest-wins, then higher-priority).
4. Wraps each match in `<span class="nx-highlight nx-highlight-{cat}">`
   with a tooltip.
5. **Sentence-aware** — any sentence that contains at least one match
   is also wrapped in `<mark class="nx-sentence">` with a subtle
   background, so diagonal readers can scan whole relevant blocks.
6. Pushes the findings to the background worker so the popup can show
   counts per category without re-scanning.

Hover any highlighted span → tooltip with the pattern label. Open the
popup → category chips, raw findings list, rescan/options buttons.

## Pattern sets

| Set id      | Categories                | Examples                              |
|-------------|---------------------------|---------------------------------------|
| `citations` | citation                  | `arXiv:2401.01234`, `10.1038/...`, `PMID: 33445566`, `github.com/o/r` |
| `science`   | math, physics, biology, cs, chemistry | `Theorem 1.2`, `Z boson`, `TP53`, `Llama-3`, `H2O` |

See [`docs/PATTERNS.md`](docs/PATTERNS.md) for the catalog and the
recipe to add a new pattern or set.

## Agentic — four ways to drive it

1. **HTTP bridge** (recommended, no Chrome required)

   ```bash
   curl -s http://127.0.0.1:3002/health
   curl -s -X POST http://127.0.0.1:3002/import \
     -H "Content-Type: application/json" \
     -d '{"category":"citation","patternId":"arxiv.id","text":"arXiv:2401.01234"}'
   ```

2. **Native messaging host** — Chrome calls a small Python binary
   (`agent/native_host.py`) that exposes the same `download`
   action (writes to the same vault/papers/ dir). The
   extension's popup uses this path. See [`agent/README.md`](agent/README.md).

3. **CDP / kimi-webbridge** — control Chrome from a CLI agent and *see*
   the popup. See [`docs/AGENT.md`](docs/AGENT.md).

## AI — hybrid inference (Firebase AI Logic)

The popup has an optional AI layer that explains a citation *in the
sentence it was found in*. It is built on **Firebase AI Logic
hybrid inference**, and the routing is the point:

| Feature | Where it runs | Why |
|---|---|---|
| **Explain** — one cited term, grounded in its sentence | **on-device first** (Gemini Nano via Chrome's Prompt API), cloud fallback | A sentence is short: no network, no cost, works offline, and the text never leaves the machine |
| **Summarize page** — digest of the page text | **cloud only** | Long context; the on-device model caps at 9,216 input tokens and is single-turn |
| **Offline only** toggle | — | Nothing may leave the device: [Explain] is forced on-device (and fails loudly if there is no local model), [Summarize page] is disabled instead of silently falling back |

Every answer carries a badge — **on-device** or **cloud** — taken
from the SDK's own `inferenceSource`, so the routing is visible
rather than claimed. When the SDK doesn't report a source the badge
says "source unknown"; it never guesses "on-device", because that
would claim the page text stayed on the machine when it may not have.

The same explain path works on arbitrary text: select a passage on
any page and an **Explain** chip appears next to the selection —
the popup opens with the passage quoted, ready to be explained
(on-device first; long selections go to the cloud).

Every successful answer is appended to a local **study log**
(IndexedDB — nothing leaves the device). The popup's History
section lists recent entries, exports them as JSON, and can send
them to your Obsidian vault as markdown notes (a daily log note
plus per-paper notes with `[[wikilinks]]`, via the native
messaging host — only on explicit click). A **Graph** button opens
`graph.html`: the log rendered as a 3D force-directed graph of
papers, terms and pages — the study companion's knowledge view,
fully local. Raw WebGL2 renderer (no libraries): orbit, zoom,
drag nodes, click for details.

Setup (needs a Firebase project — see
[`docs/HACKATHON.md`](docs/HACKATHON.md) for the full walkthrough):

```bash
cp .env.example .env.local   # fill in your Firebase web config
npm run build                # the config is inlined at build time
```

…or paste the config into the extension's Options page at runtime,
which needs no rebuild. The AI features stay disabled until one of
the two is in place; the scanner works either way.

Code map:

- `src/lib/ai/prompts.ts` — prompts + the routing policy (pure,
  unit-tested, no SDK import).
- `src/lib/ai/client.ts` — the client behind a dependency-injection
  seam, so the tests never touch the network.
- `src/lib/ai/firebase.ts` — the only file that imports
  `firebase/ai`.
- `src/entrypoints/popup/ai.ts` — the popup's AI panel.
- `src/lib/study-log.ts` + `src/entrypoints/popup/history.ts` —
  the IndexedDB study log and its History UI.
- `src/lib/study-graph.ts` + `src/entrypoints/graph/` — the study
  graph builder and its full-tab 3D WebGL2 viewer.
- `agent/native_host.py` — `log_study` action writes the vault
  notes (`Logs/YYYY-MM-DD.md` + `Papers/<arxivId> - <title>.md`).

## Quick start

### Extension

```bash
npm install
npm run build        # → .output/chrome-mv3
```

> **If `npm install` fails while building `sharp`:** `sharp` is a
> transitive dependency of WXT, and its installer prefers a
> system-wide libvips when it finds one. On machines with libvips
> installed (Arch, Fedora, Debian with `libvips-dev`), the installer
> then tries to compile sharp from source and fails. The prebuilt
> binary works fine — tell sharp to ignore the system one:
>
> ```bash
> SHARP_IGNORE_GLOBAL_LIBVIPS=1 npm install
> ```

Then in Chrome: `chrome://extensions` → enable Developer mode → "Load
unpacked" → select `.output/chrome-mv3`. Open
[`demo/demo.html`](demo/demo.html) to see the highlighter on a curated
sample.

### Bridge

```bash
cd bridge
python3 -m venv .venv && source .venv/bin/activate
pip install -e ".[dev]"
nexus-bridge --port 3002
# or:  uvicorn nexus_bridge.server:app --port 3002
```

### Tests

```bash
npm test              # vitest: 393 unit + integration tests
cd bridge && pytest   # bridge API + protocol tests (16)
cd ../agent && python3 -m pytest tests/   # native host tests (13)
```

CI runs 4 jobs in parallel: `typescript`, `bridge`, `goldset`, `native-host`.
MIT
