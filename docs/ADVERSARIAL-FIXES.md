# Adversarial review — fixes plan (continuation guide)

> **Purpose.** This file is the hand-off for the fixes from the adversarial
> review of `feat/hybrid-ai-firebase`. If the agent that started the work runs
> out of quota, another agent should be able to finish by reading this file,
> checking the status table, and running the verification commands at the end.
>
> **Branch:** `feat/hybrid-ai-firebase` (PR #2, #BuildHybridAI).
> **Baseline at the time of the review:** `npx tsc --noEmit` clean,
> `npx vitest run` 393/393 green, `agent/.venv/bin/python -m pytest` 17/17
> green, `npm run build` succeeds. None of the bugs below are covered by
> existing tests.

## How to resume

1. `git status --short` and `git log --oneline -5` to see what is already done.
2. Read the status table below. Each row points at the exact file and function.
3. Do the remaining items **in the listed order** (highest impact first).
4. After each item run the narrow test, then the full gate at the end:
   ```bash
   npx tsc --noEmit && npx vitest run
   cd agent && .venv/bin/python -m pytest -q && cd ..
   npm run build
   ```
5. Update the **Status** column in this file as you go. Do not rewrite history;
   append notes under "Progress log" at the bottom.

## Status table

| # | Severity | Finding | Files | Status |
|---|----------|---------|-------|--------|
| 1 | P0 | Built extension references a WASM asset that the build renames | `wxt-plugins/transformers-wasm.ts`, `wxt.config.ts` | DONE |
| 2 | P0 | "Save" shows success when the native host fails (double `{ok,data}` wrap) | `src/lib/background-handler.ts`, `src/entrypoints/background.ts`, `src/entrypoints/popup/render.ts` | DONE |
| 3 | P1 | Rescan / auto-rescan is dead because the re-injected content script hits the `nxInstance` guard | `src/entrypoints/content.ts` | DONE |
| 4 | P1 | `arxiv.oldstyle` matches any `word/1234567` | `src/patterns/sets/citations.ts` | DONE |
| 5 | P1 | `citation.authoryear` quadratic backtracking + product false positives | `src/patterns/sets/citations.ts` | DONE |
| 6 | P2 | Native host crashes on `ts=1e308` / non-string fields | `agent/native_host.py`, `agent/tests/test_native_host.py` | DONE |
| 7 | P2 | Page title injects Markdown/newlines into the vault note | `agent/native_host.py`, `agent/tests/test_native_host.py` | DONE |
| 8 | P3 | Study log grows without bound | `src/lib/study-log.ts` | DONE |
| 9 | P3 | Pending selection has no TTL and is not tab-scoped | `src/lib/selection.ts`, `src/entrypoints/popup/ai.ts`, `src/lib/background-handler.ts`, `src/lib/selection.test.ts` | DONE |
| 10 | P3 | `clearHighlights()` normalizes the whole `document.body` on every scan | `src/entrypoints/content.ts` | DONE |
| 11 | P3 | Graph: idle re-uploads, no context-loss handler, UTF-16 label slicing, 260-tick freeze | `src/entrypoints/graph/main.ts` | DONE |
| 12 | P3 | Page-controlled text interpolated into prompts without delimiters | `src/lib/ai/prompts.ts`, `src/lib/ai/prompts.test.ts` | DONE |

## Detailed steps

### 1. WASM asset filename (P0)

**Symptom.** Build log says `emitted ort-wasm-simd-threaded.asyncify.wasm`, but
the file on disk is `.output/chrome-mv3/assets/background.wasm`. The bundle
contains `new URL(chrome.runtime.getURL('assets/ort-wasm-simd-threaded.asyncify.wasm')).href`,
so the embedding model's ONNX runtime fetches a 404 and the opt-in embeddings
feature cannot load.

**Cause.** `wxt-plugins/transformers-wasm.ts` calls
`this.emitFile({ type: "asset", name: ... })`. WXT/Rollup runs emitted assets
through `assetFileNames`, which renames them to the entry chunk name
(`background.wasm`). `name` is not a stable output filename.

**Fix.** Emit with `fileName` (used verbatim by Rollup) and dedupe in a
plugin-scoped `Set`:

- In `transformersWasmPlugin()`, add `const emitted = new Set<string>();`.
- Replace every `this.emitFile({ type: "asset", name: X, source: bytes })` with
  `this.emitFile({ type: "asset", fileName: \`assets/${X}\`, source: bytes })`
  guarded by `if (!emitted.has(X)) { ...; emitted.add(X); }`.
- The `.wasm` branch currently builds `ort-wasm-${basename}` which double-prefixes
  `ort-wasm-...`; use the basename as-is.
- Keep the `chrome.runtime.getURL("assets/<outName>")` references unchanged.

**Verify.**
```bash
npm run build
find .output/chrome-mv3 -name '*.wasm' -printf '%f\n'
grep -o 'assets/[^"`]*\.wasm' .output/chrome-mv3/background.js | sort -u
```
Every referenced filename must exist on disk. Then (manual) load the extension,
open the popup, choose an embedding model, and confirm no 404 in the service
worker console.

### 2. Save false-success (P0)

**Symptom.** When the native host returns `{ok:false,error:"…"}`, the popup
shows `Saved ✓ (undefined · NaN KB)`.

**Cause.** `background-handler.ts` resolves the native reply as
`{ ok: true, data: resp }` (lines ~184/199/218) and `background.ts:79` wraps
again as `{ ok: true, data: r }`. So `render.ts:213` sees `res.ok === true` and
`res.data.ok === true` even when `resp.ok === false`.

**Fix.**
- In `src/lib/background-handler.ts`, for `NATIVE_HEALTH`, `NATIVE_IMPORT` and
  `DOWNLOAD_PAPER`, resolve the host reply directly: `(resp) => resolve(resp)`.
  Then `background.ts` wraps exactly once.
- In `src/entrypoints/popup/render.ts`, keep `res?.ok && res.data?.ok` and read
  `res.data.path` / `res.data.size` (they now sit one level up).
- Also fix `IMPORT_BRIDGE`: it currently returns `{ sync:false, reply: undefined }`
  and discards the fetch result. Return the promise as `reply` and let
  `background.ts` wrap it. (No caller today, but it is dead/broken code.)
- Update `src/lib/background-handler.test.ts` NATIVE_HEALTH assertion: the
  resolved value is now the host reply itself (`resolved.data.version`), not
  `resolved.data.data.version`.

**Verify.** Add a test that a host reply `{ok:false,error:"x"}` makes the popup
predicate false. Re-run the probe:
`npx tsx /tmp/opencode/probe-save-ui.ts` (if it still exists) and confirm
`Failed (download: HTTP 404)` instead of `Saved ✓`.

### 3. Dead rescan (P1)

**Symptom.** The popup's Rescan button and the empty-state auto-rescan do
nothing on a page whose content script is already injected. After MV3
service-worker suspension the popup can stay at 0 findings on a static page.

**Cause.** `content.ts:49-50` sets `document.documentElement.dataset.nxInstance`
and returns on re-entry. `REQUEST_SCAN` re-injects `content-scripts/content.js`,
which hits the guard and never calls `runScan()`.

**Fix.**
- In the guard branch, dispatch a DOM event before returning:
  ```ts
  if (rootEl?.dataset.nxInstance) {
    try { document.dispatchEvent(new CustomEvent("nx:rescan")); } catch {}
    return;
  }
  ```
- In the primary instance, after `runScan` is defined, add:
  ```ts
  document.addEventListener("nx:rescan", () => {
    if (isPaused) { clearHighlights(); return; }
    runScan();
  });
  ```
- Keep the dataset flag so genuinely duplicate injections are still suppressed.

**Verify.** Manual: load a static page, open the popup, wait for the SW to
suspend (>30 s), reopen, click Rescan; findings must repopulate. Add a unit test
if a DOM harness is available (happy-dom is a devDependency).

### 4. `arxiv.oldstyle` false positives (P1)

**Symptom.** `example.com/1234567`, `docs/1234567`, `src/main/1234567`,
`USD/1234567` all become arXiv findings.

**Fix.** Replace the regex at `citations.ts:88` with an archive-prefix
allowlist:
```
\b(?:hep-th|hep-ph|hep-ex|hep-lat|hep-an|cond-mat|quant-ph|astro-ph|gr-qc|nucl-th|nucl-ex|math\.[A-Z]{2}|cs|physics|q-bio|q-fin|stat|eess|econ|nlin|chao-dyn|solv-int|patt-sol|adap-org|comp-gas|alg-geom|dg-ga|funct-an|q-alg|mtrl-th|supr-con|chem-ph|acc-phys|ao-sci|bayes-an|plasm-ph)/\d{7}\b
```
Add regression cases to `src/patterns/tests/citations.test.ts` for the four
false positives above and for `hep-th/9901001` (must still match).

### 5. `citation.authoryear` backtracking + precision (P1)

**Symptom.** `"A-".repeat(60000)` takes ~1.4 s; 120k chars ~6.6 s. Also
`Build 2024`, `Windows 2020`, `React 2020`, `Github 2020` are false positives.

**Fix.** Replace the regex at `citations.ts:123` with a version that
(a) removes the unbounded lookahead `(?=[...]*[a-z])`, and (b) only allows a
space-separated year when a connector (`et al.` / `and Name` / `& Name`) is
present; single-author forms require `(`/`[`/`,` before the year:
```
\b(?!January|February|March|April|May|June|July|August|September|October|November|December|Fig(?:ure)?|Table|Eq(?:uation)?|Section|Chapter|Algorithm|Appendix|The|This|These|Those|It|Its|We|Our|Their|They|He|She|In|On|For|As|At|By|To|From|With|Without|After|Before|During|Since|Until|Between|Among|Within|Across|Per|Via|vs|etc|e\.g|i\.e|No|Vol|Issue|Part|Step|Phase|Stage|Round|Version|Release|Copyright|All|Rights|Reserved)\b(?:[A-Z][a-zA-Z'’.\-]{1,25}(?:\s+(?:et\s+al\.?|and\s+[A-Z][a-zA-Z'’.\-]{1,25}|&\s*[A-Z][a-zA-Z'’.\-]{1,25})){1,2}\s*(?:\(\s*|\[\s*|,\s*|\s+)(?:19|20)\d{2}[a-z]?\s*\)?|[A-Z][a-zA-Z'’.\-]{1,25}\s*(?:\(\s*|\[\s*|,\s*)(?:19|20)\d{2}[a-z]?\s*\)?)
```
Add tests: `Smith et al. (2020)`, `(Smith et al., 2020)`, `Smith and Jones 2019`
must match; `Build 2024`, `Windows 2020`, `React 2020` must not. Add a timing
guard (e.g. 60k `"A-"` under 200 ms) if the test runner tolerates it, or leave
it as a manual probe.

### 6. Native host crash on malformed entries (P2)

**Symptom.** `dispatch({"action":"log_study", ...})` raises
`OverflowError` for `ts=1e308` and `AttributeError` for a non-string
`pageTitle`; `main()` does not catch it, so the host process dies.

**Fix.**
- `_entry_date`: catch `(TypeError, ValueError, OSError, ArithmeticError)`.
- `_wikilink` / `_safe_name`: coerce with `str(text)` before `.replace` /
  iteration.
- `main()`: wrap `dispatch(msg)` in `try/except Exception` and reply
  `{"ok": False, "error": str(e)}` instead of exiting.
- Add tests to `agent/tests/test_native_host.py` using `tmp_path` +
  `monkeypatch.setattr(mod, "STUDY_ROOT", tmp_path)`: `ts=1e308` and
  `pageTitle=123` must return `ok` and must not raise.

### 7. Vault Markdown injection (P2)

**Symptom.** A page title containing `\n![[secret]]\n[x](https://evil)` lands
verbatim inside `[[…]]` in the note.

**Fix.**
- `_wikilink`: collapse `\r\n\t` and other control chars to spaces before the
  `[ ] | #` replacements.
- `_safe_name`: collapse whitespace too; when truncating at `max_len`, append a
  short SHA-1 suffix (`-<8 hex>`) so two long titles do not collide.
- Add tests: `_wikilink("a\nb")` has no newline; two distinct 200-char titles
  produce distinct `_safe_name` results.

### 8. Study log unbounded growth (P3)

**Fix.** In `src/lib/study-log.ts`:
- Add `export const MAX_STORED_ENTRIES = 1000;`.
- Add `pruneStudyEntries(max = MAX_STORED_ENTRIES)` that opens a readwrite
  transaction, counts, and deletes oldest entries (via the `ts` index, `next`
  cursor) until `count <= max`.
- In `recordStudyEntry`, call `await pruneStudyEntries()` inside a
  `try { … } catch { /* non-fatal */ }` after the `add`.
- No `fake-indexeddb` in devDependencies, so cover this with a manual/browser
  check or add `fake-indexeddb` as a devDependency if a unit test is required.

### 9. Pending selection TTL + tab scoping (P3)

**Fix.**
- `src/lib/selection.ts`: add `export const SELECTION_TTL_MS = 10 * 60 * 1000;`
  and `createdAt?: number` to `SelectionPayload`.
- `isValidSelectionPayload`: if `typeof v.createdAt === "number"` and
  `Date.now() - v.createdAt > SELECTION_TTL_MS`, return `false`.
- `src/lib/background-handler.ts` `EXPLAIN_SELECTION`: add
  `createdAt: Date.now()` to the stored payload.
- `src/entrypoints/popup/ai.ts` `loadPendingSelection`: after validating, get
  the active tab (`activeTabInfo()`), and if `candidate.url` and `tab.url` are
  both present and differ, clear session storage and set `pendingSelection =
  null`.
- Add tests to `src/lib/selection.test.ts` for a stale `createdAt` (rejected)
  and a recent one (accepted).

### 10. `clearHighlights()` scope (P3)

**Fix.** In `content.ts`, stop calling `normalize()` on `document.body` and on
every shadow root. Instead:
- Collect the **parents** of the unwrapped elements in a `Set<Node>`.
- After unwrapping, call `normalize?.()` on each collected parent only.
- This keeps the merge scoped to the nodes the highlighter actually split.
- While there, remove the redundant `if (c.shadowRoot) stack.push(c)` in the
  shadow walk (the element is already pushed).

### 11. Graph viewer (P3)

In `src/entrypoints/graph/main.ts`:
- **Idle re-upload:** add `let needsUpload = true;`. In `frame()`, only call
  `upload()` when `alpha >= 0.01 || dragging || panning || needsUpload`, then
  reset `needsUpload = false`. Set `needsUpload = true` in `select`, on hover
  change, and on `resize`.
- **Context loss:** add
  ```ts
  let contextLost = false;
  canvas.addEventListener("webglcontextlost", (e) => { e.preventDefault(); contextLost = true; });
  canvas.addEventListener("webglcontextrestored", () => { contextLost = false; location.reload(); });
  ```
  and early-return from `frame()` when `contextLost`.
- **Labels:** use `Array.from(n.label)` before slicing so surrogate pairs are
  not split.
- **Pre-run:** scale the 260 synchronous ticks by node count (e.g. 260 for
  `<300`, 140 for `<600`, 60 above) so large graphs do not freeze the tab.

### 12. Prompt delimiters (P3)

In `src/lib/ai/prompts.ts`, wrap page-controlled text in explicit tags and add
one instruction line telling the model to treat them as data:
- `It appears in this sentence: "<context>"` → `<sentence>…</sentence>`
- `The document is titled "<pageTitle>".` → `<title>…</title>`
- `Selected passage: "<text>"` → `<passage>…</passage>`
- `buildDigestPrompt`: wrap the excerpt in `<page>…</page>`.
Update `src/lib/ai/prompts.test.ts` assertions that look for the old strings.

## Verification gate (run before declaring done)

```bash
npx tsc --noEmit
npx vitest run
cd agent && .venv/bin/python -m pytest -q && cd ..
# The bridge is a separate package with its own venv. CI runs it; the
# first round skipped it locally and shipped a red CI job.
#   (once) cd bridge && uv venv .venv && uv pip install --python .venv/bin/python -e ".[dev]"
cd bridge && .venv/bin/python -m pytest -q && cd ..
python3 goldset/scripts/eval_goldset.py
npm run build
# WASM asset consistency (fix #1)
find .output/chrome-mv3 -name '*.wasm' -printf '%f\n'
grep -o 'assets/[^"`]*\.wasm' .output/chrome-mv3/background.js | sort -u
```

## Progress log

- 2026-11-30 — All 12 items completed (mcode ran out of quota mid-way;
  finished by Devin). Items 1–10 were already implemented in the working
  tree; this session implemented #11 (graph viewer: `needsUpload` gating,
  `webglcontextlost`/`restored` handlers, `Array.from` label slicing,
  node-count-scaled pre-run) and #12 (`<sentence>`/`<title>`/`<passage>`/
  `<page>` delimiters + "treat as data" instruction in all three prompts,
  plus a new `prompt data delimiters` test block).
- Deviations from the plan:
  - `src/entrypoints/content.test.ts` broke `wxt build` (WXT treats every
    file directly under `entrypoints/` as an entrypoint → duplicate
    `content` name). Moved to `src/lib/content-script.test.ts` with the
    dynamic import repointed to `../entrypoints/content`.
  - `buildDigestPrompt` title is also wrapped in `<title>` (page-controlled,
    same injection surface as the excerpt).
  - The arXiv oldstyle allowlist includes a few extra archive prefixes
    (`hep-qc`, `hep-phi`, `hep-ef`) beyond the plan's list.
  - Fixed two `noUncheckedIndexedAccess` errors in `study-log.test.ts`
    (`all[0]!`).
- Verification gate: `npx tsc --noEmit` clean · `npx vitest run`
  416/416 · `agent/.venv/bin/python -m pytest` 28/28 · `npm run build` ok ·
  `.output/chrome-mv3/assets/ort-wasm-simd-threaded.asyncify.wasm` exists
  and is the only `.wasm` referenced by the bundle.

## Round 2 — full-branch audit (2026-11-30)

A second review audited the whole branch against `master` (not only the
round-1 commit). It confirmed round-1 items #1, #2, #4, #6, #8 and #9;
found #3, #5, #7, #10 and #12 incomplete; and added new findings. All of
them are fixed in the working tree; each fix has a test that fails on
the previous code unless noted.

| Sev | Finding | Fix | Files |
|-----|---------|-----|-------|
| P0 | CI `version-check` red: VERSION 0.3.0.0 vs package.json 0.3.1.0 | Bumped everything to **0.3.2.0** (0.3.1.0 is already tagged); split CHANGELOG into 0.3.2.0 / 0.3.1.0 | `VERSION`, `package*.json`, `CHANGELOG.md` |
| P0 | CI `bridge` red: 4 TS patterns missing from bridge `PATTERN_SETS` | Added `arxiv.bare`, `arxiv.oldstyle`, `acl.anthology`, `citation.authoryear`; bridge added to the local gate above | `bridge/nexus_bridge/server.py` |
| P1 | Offline-only still contacted Google: App Check (auto-refresh) initialized on every popup open | App Check + cloud AI instance created lazily on the first cloud-capable model, `isTokenAutoRefreshEnabled: false`; `only_on_device` uses a separate Firebase app that never has App Check; "Prepare on-device" uses `only_on_device`; AI requests wait for the stored offline flag; digest button starts disabled | `src/lib/ai/firebase.ts`, `client.ts`, `popup/ai.ts`, `popup/index.html` |
| P1 | "Summarize page" could send the previous page's excerpt (tab ids survive navigation; PDF viewer has no content script) | `tabs.onUpdated`/`onRemoved` cleanup; `GET_TAB_CITATIONS` refuses state from another document; digest refuses without a matching URL | `src/lib/tab-url.ts`, `background-handler.ts`, `background.ts`, `popup/ai.ts`, `popup/main.ts` |
| P1 | Round-1 #5 incomplete: `citation.authoryear` still quadratic via unbounded connector chain and whitespace runs (200 KB → ~18 s) | Bounded every quantifier after the name (`{0,3}` connectors, bounded separators); tests with the real hostile inputs | `src/patterns/sets/citations.ts` |
| P1 | App Check debug token ships in the public build | Operational (see below); `wxt zip` now prints a warning with the checklist | `wxt.config.ts` |
| P2 | Round-1 #12 incomplete: page text could close its own `<sentence>`/`<page>` tag | `quoteForPrompt()` escapes `<`/`>` in every quoted field; term moved into `<term>` | `src/lib/ai/prompts.ts` |
| P2 | Round-1 #7 incomplete: AI answers/subjects reached the vault as live Markdown/HTML (remote images, embeds, Dataview) | `_inline_text()` escapes Markdown + HTML; http(s)-only autolinks; validated arXiv ids; dedup matches the whole `<!-- nx:… -->` comment (also fixes `nx:1` vs `nx:10`) | `agent/native_host.py` |
| P2 | Page could force rescans (`nx:rescan` without detail) and impersonate the instance (token on `<html>`) | Rescan is a runtime message (`MSG.RESCAN_TAB`) from the background, with re-injection only as fallback; DOM handshake removed | `content.ts`, `background-handler.ts` |
| P2 | Round-1 #3 incomplete: re-injection invalidated the live instance via WXT's ctx and left it with `isRendering` stuck → auto-rescans died after the first Rescan | Same change; all page listeners, observer and runtime listener are torn down on `ctx` invalidation | `content.ts` |
| P2 | Page could click the Explain chip (open shadow root, no `isTrusted`) | Closed shadow root, `isTrusted` check, 1.5 s cooldown | `content.ts` |
| P2 | Auto-rescans destroyed the user's text selection on busy pages | Automatic scans wait while a selection is active | `content.ts` |
| P2 | `arxiv.bare` matched prices/measurements | YYMM + era-specific sequence length; currency falsifier | `citations.ts` |
| P2 | Graph depth sign inverted (`-clip.w`): every node at the 40 px cap, no depth fade/aura; pick radius disagreed | `clip.w`; DPR-aware caps; size scale retuned; pick mirrors the shader. **Not checked visually.** | `graph/main.ts` |
| P2 | Native host download: SSRF, no size cap, partial file treated as complete, HTML saved as .pdf | Public-address check on every redirect hop, 100 MiB / 120 s caps, temp file + atomic rename, HTML saved as `.html` | `agent/native_host.py` |
| P3 | `tx()` resolved before commit | Resolve on `complete`, reject on `abort` | `study-log.ts` |
| P3 | Export / vault took only 200 of up to 1000 entries | Whole log; vault in batches of 200 | `popup/history.ts` |
| P3 | Host logged full messages, no rotation; framing errors crashed it | Logs action names only, rotates at 1 MB; `FramingError` answered, EOF exits cleanly | `agent/native_host.py` |
| P3 | No sender validation in the background | Content scripts limited to `CITATIONS_UPDATE`, `EXPLAIN_SELECTION`, `COPY_FINDING` | `background-handler.ts` |
| P3 | Native `lastError` ignored ("unknown error") | Converted to `{ok:false, error}` | `background.ts` |
| P3 | Per-field config merge leaked the build's debug token into a user's project; Options required `authDomain` | Merge resets on a different `projectId`; `authDomain` optional everywhere | `src/lib/ai/config.ts` |
| P3 | Graph: `javascript:` hrefs, stuck hover, 60 fps forever | http(s)-only links; `mouseleave` repaints; ~15 fps when idle | `graph/main.ts` |
| P3 | `web_accessible_resources` exposed assets to every site | Removed (only extension pages read them) | `wxt.config.ts` |
| P3 | `papers-index.json` leaked the maintainer's vault path | `source` is now a label | `public/assets/papers-index.json`, `scripts/build-paper-index.mjs` |
| P3 | Shadow-DOM cleanup walk was O(n·depth) | Each element visited once | `content.ts` |
| P3 | Bridge: category traversal in `/import` (mkdir before the check, string-prefix check), `/download`, `/papers`; no DNS-rebinding defence; same SSRF | Segment validation + `is_relative_to`; Host allowlist middleware; same download hardening | `bridge/nexus_bridge/server.py` |
| P3 | Tests touched the network (happy-dom fetched `<link>` hrefs) | Resource loading disabled in `vitest.config.ts` | `vitest.config.ts` |
| P3 | Failed embedding-model load cached until SW restart | Failure evicted from the cache | `transformer_loader.ts` |

**Operational, not code (P1 — debug token):** before sharing a
debug-token build, set per-user/per-minute quotas on the Firebase AI
Logic API, add a billing budget alert, restrict the API key to the
Firebase AI Logic + App Check APIs, and revoke the debug token when
judging ends. Never upload a debug-token build to the Chrome Web Store.

**Left as-is, by decision:** the bundled `papers-index.json` still lists
the maintainer's 7,141 papers (it is what grounds the Explain answers);
a page can still forge another install's id on `<html>` to make the
content script back off on that page (it can strip our highlights
anyway); the native host and bridge check resolved addresses before
connecting, so DNS rebinding between check and connect remains a
residual risk; stale zips in `.output/` were left untouched.
