# TODOS

Open work for Citation Nexus, organized by component with
priorities (P0 = blocker, P1 = next release, P2 = soon,
P3 = eventually, P4 = someday). Items at the top of each
section are higher priority.

## ai (hybrid inference)

- [x] **Firebase AI Logic hybrid layer** **Completed:** v0.3.0.0
  The on-device / cloud split now exists in code, not just in the
  README. `src/lib/ai/prompts.ts` owns the routing policy (pure,
  unit-tested), `src/lib/ai/client.ts` owns the request path
  behind a DI seam, and `src/lib/ai/firebase.ts` is the only file
  that imports `firebase/ai`. 27 new unit tests.
- [x] **Sentence context in the scan payload** **Completed:**
  v0.3.0.0 The content script now ships the sentence each match
  was found in, plus a whitespace-collapsed page excerpt. The
  sentence is what makes an explanation useful — the model
  answers about the prose the reader is looking at, not the bare
  identifier.
- [x] **Offline-only guarantee** **Completed:** v0.3.0.0
  `nx.ai.offline.v1` in `chrome.storage.local`. When on,
  [Explain] is forced to `ONLY_ON_DEVICE` (failing loudly if
  Gemini Nano is absent) and [Summarize page] is disabled rather
  than silently falling back to the cloud.
- [x] **Firebase config without a rebuild** **Completed:**
  v0.3.0.0 The Options page accepts the Firebase web config JSON
  and stores it in `chrome.storage.local`; it overrides the
  build-time `VITE_FIREBASE_*` env vars.
- [ ] **Replace the ONNX embeddings with Gemini Nano** **Priority:**
  P3 The local embedding stack (`@huggingface/transformers`, 22.5 MB
  of WASM) overlaps with the on-device model. If the on-device
  path proves fast enough, the embeddings section could be
  dropped entirely — a much lighter extension. Needs a
  quality/latency comparison first.
- [ ] **Firestore-backed explanation history** **Priority:** P3
  Explanations are ephemeral today. Syncing them per user would
  make the extension genuinely useful across sessions ("what did
  this paper's method do again?"). Also a good excuse to use
  another Firebase product, which the challenge encourages.
- [ ] **Remote Config for the routing policy** **Priority:** P4
  The on-device input limit and the prompt wording are currently
  compiled in. Remote Config would let us tune them without a
  release — and would demonstrate the wider Firebase stack.
- [ ] **Android / iOS ports** **Priority:** P4 The Grand Prize
  judges give "strong consideration" to multi-platform apps, but a
  second platform is a second codebase. Only worth it with weeks
  of runway, not days.

## popup

- [x] **Refactor `popup/main.ts` (633 LOC → 6 files)** **Priority:** P1 ✓
  Split into state.ts (MSG/bridge/storage keys/TabState/state),
  render.ts (setSub/paintPopup/renderFindingRow), keywords.ts
  (toggle), embeddings.ts (opt-in + dropdown + debounced search),
  dev-tools.ts (Status/Embed/Find-similar), and a thin
  orchestrator main.ts. Shipped in 5 phases (commits
  2169c86, 240c7c4, 47c2ac1, 203ad87, 5484335) on 2026-06-13.
  No behavior change. All tests + goldset + build green at
  every commit. main.ts: 633 → 143 LOC.
- [x] **Deduplicate repeated findings in the popup** **Completed:** v0.2.0.1
  When a paper is cited multiple times on the page
  (e.g. abstract + intro + bibliography) the scanner produces
  N findings with the same `text`, and the old popup showed
  N rows with N identical "Open" buttons that all went to the
  same URL. Subsumes the older P2 "Deduplicate text-vs-meta
  findings with the same ID" item, which was a narrower case
  of the same problem.

  `src/lib/dedupe.ts` groups findings by (category,
  normalizedText). Representative = highest source+confidence
  rank (meta > json-ld > canonical > opengraph ~ microdata >
  text > anchor). Order = category asc, then first-appearance
  start asc. paintPopup renders one row per group, with a
  `× N` badge when N > 1 and the stat label "X unique · Y
  mentions" when Y > X. The highlighter in the content script
  still wraps every match on the page — only the popup's row
  count collapses. 12 unit tests cover the edge cases.
- [x] **arXiv v-suffix in dedup normalize** **Completed:** v0.2.0.1
  The dedup normalizer now strips a trailing `\d+v\d+$` so
  the meta-tag capture (`2401.01234`) and the text-body
  capture (`2401.01234v3`) collapse to the same group. The
  strip is gated on the preceding char being a digit (arXiv
  IDs always end in a digit before the version), so it's
  precise for the intended target and safe for words like
  `lev1` / `rev2`. Unit test pins the contract.
- [x] **Anchor-href scanner (medrxiv collection page gap)** **Completed:** v0.2.0.1
  New `scanAnchorHrefs` in `src/patterns/sources.ts` walks
  every `<a href>` and `<link href>` and emits a finding for
  every URL containing a recognizable citation identifier
  (arxiv.org / biorxiv.org / medrxiv.org / doi.org / pubmed /
  pmcid). New `FindingSource = "anchor"` with confidence 0.6
  (strictly below text body at 0.7, so prose citations always
  win as the dedup representative). Below the 0.85 download
  threshold, so anchor findings never trigger a [Save] click
  — they're "show in popup" only. The motivating use case
  was the medRxiv / bioRxiv collection pages (a list of 50+
  papers where each paper's `href` is the only place the URL
  appears); before this scanner, those pages produced 0
  findings. 9 new unit tests cover the URL shapes, the
  within-page href dedup, the non-citation anchor rejection,
  and the shadow-root limitation.

## downloads

- [ ] **Real PDF download for PMID (Europe PMC API hop)** **Priority:** P2
  Current `pmid` case routes to `europepmc.org/article/MED/{PMID}`
  (HTML landing). The "real" path: GET
  `https://www.ebi.ac.uk/europepmc/webservices/rest/MED/{PMID}?resultType=core&format=json`,
  parse the `pmcid` field, then build the PMC PDF URL
  `https://www.ncbi.nlm.nih.gov/pmc/articles/{PMCID}/pdf/...`.
  Requires fetcher changes (native host) to support an async
  "look up then download" pattern.
- [ ] **GitHub repo download support** **Priority:** P3
  `github` pattern matches the repo URL but `getDownloadInfo`
  returns null. Needs clone URL parsing + zip download. Use
  `https://api.github.com/repos/{owner}/{repo}/zipball/{ref}`.
- [ ] **JSTOR / IEEE Xplore / ScienceDirect specific paths** **Priority:** P4
  Other publisher-specific download patterns. Lower priority
  because most academic PDFs are accessible via the DOI's
  `doi.org` redirect already.

## sources

- [ ] **Expand Dublin Core recognition** **Priority:** P3
  Currently only `DC.identifier` is mapped. `DC.title`,
  `DC.creator`, `DC.subject`, `DC.date` could enrich the
  finding metadata displayed in the popup tooltip. No
  download impact, only display.
- [ ] **PRISM meta tag support** **Priority:** P4
  `<meta name="prism.doi">`, `<meta name="prism.publicationName">`,
  etc. Low usage today; PubMed Central dropped PRISM in favor
  of citation_* a while back. Keep on radar for institutional
  repositories that haven't migrated.

## embeddings

- [ ] **SPECTER2 model adapter** **Priority:** P3
  v2 of `cs.model` was always meant to add SPECTER2 (English
  academic paper similarity) as a second model. The MODELS
  registry already has the placeholder (`scholar: null`).
  SPECTER2 int8 is ~110 MB — too big for the opt-in toggle
  to feel "lightweight", but it's the right model for paper-
  to-paper similarity.
- [ ] **fastText keyword vectors** **Priority:** P4
  v2 placeholder for `keywords` model. 60 MB, 157 languages.
  Word-level vectors; useful for matching by single token
  rather than full sentence. Low priority — current
  `findSimilar` works fine for the goldset.
- [x] **Embedding result dedup at the popup level** **Completed:** v0.2.0.1
  `runEmbedSearch` in popup/embeddings.ts now calls
  `findSimilarAsync` against the pre-computed
  `public/assets/embeddings-index.json` and renders a top-5 list
  with cosine scores. Pre-2.0.1 the search box only showed the
  embedding's head (first 8 components) as a "did it work?"
  diagnostic. The smoke test in
  `src/lib/embeddings-index.test.ts` validates the committed
  index file's schema on every CI run.

## build / infra

- [ ] **Bun + happy-dom test runner switch** **Priority:** P3
  The happy-dom-based test environment has occasional
  DOMException noise (`Failed to execute "fetch()"` warnings)
  when individual tests trigger network calls. Switching to
  Bun's native test runner + happy-dom-globals would
  eliminate the happy-dom fetch layer entirely.
- [x] **VERSION + CHANGELOG + TODOS integration with CI** **Completed:** v0.2.0.1
  New job `version-check` in `.github/workflows/ci.yml` gates
  every push and PR on two conditions: (1) `VERSION` and
  `package.json.version` must match exactly, and (2)
  `CHANGELOG.md` must contain a `## [<current version>]` heading.
  Both run in pure bash + node + grep — no extra dependencies,
  <1s wall time. Errors surface as GitHub annotations
  (`::error::VERSION (...) and package.json version (...) differ`)
  so the failure shows up in the PR UI with the actual values.
  Closes the P2 item: contributors can no longer silently
  desync the three files.

## docs / release

- [ ] **First Chrome Web Store release** **Priority:** P1
  v0.2.0 is the natural first public release on the Chrome
  Web Store. Requires: store screenshots (3 sizes), a
  privacy policy URL, a `STORE.md` with the human-readable
  description, and a submission through the Chrome Web Store
  Developer Dashboard.
- [ ] **PR/landing infrastructure via gstack-ship** **Priority:** P2
  Steps 18-20 of gstack-ship (`doc-release` subagent, PR
  creation, metrics persistence) require `gh` CLI auth and
  the `~/.gstack/projects/` setup. Currently we push direct
  to master, which is fine for a single-dev repo but blocks
  the gstack-ship PR workflow. Set up when we onboard a
  second contributor.
- [ ] **Third-party licenses attribution doc** **Priority:** P4
  License file is present (MIT) but LICENSE in repo root is
  the only copy. Add a `THIRD_PARTY_LICENSES.md` for the
  bundled WASM / ONNX runtime / transformers.js. Required
  for Chrome Web Store distribution. The
  `@huggingface/transformers` and `onnxruntime-web` packages
  ship their own LICENSE files in `node_modules/`, but a
  consolidated attribution doc makes auditing easier.

## test coverage

- [ ] **End-to-end popup test in happy-dom** **Priority:** P2
  The popup entry has no direct unit tests (the renderer is
  hard to test without a real DOM context). Add a happy-dom
  test that loads `popup/index.html` + `main.ts`, simulates
  a few messages from the background (GET_TAB_CITATIONS with
  a fixture), and asserts the rendered rows.
- [ ] **Goldset expansion: PMC and PubMed cases** **Priority:** P3
  The current goldset is curated from real arXiv and Wikipedia
  text. Add 20-30 PubMed / PMC / journal-publisher cases to
  guard against regressions when we add the real PDF
  download path.

## Completed

- [x] **6 quick-win audit cleanups** **Completed:** v0.2.0 (2026-06-13)
  Replaced `any` with `unknown` in background-handler payload;
  made `Embedder` / `LoadResult` / `ScoredItem` / `_internal`
  file-private; wired the popup to consume the MODELS
  registry dynamically.
- [x] **Math.equation volume/issue false positive fix** **Completed:** v0.2.0
  Added `before: /\d\($/` falsifier. 6 PubMed FP → 0.
- [x] **JSON-LD description walker + arXiv prefix support** **Completed:** v0.2.0
  `description` recurse + `arXiv:` prefix form in classifier.
  YouTube paper-review use case now works.
- [x] **High-confidence downloader paths: bioRxiv, medRxiv,
  PMC pdf_url, og:url, PMID via Europe PMC, Dublin Core
  DC.identifier, Schema.org microdata** **Completed:** v0.2.0
  All six (A-F) from the v1 gaps audit closed.
- [x] **Opt-in embeddings toggle in popup** **Completed:** v0.2.0
  "Use semantic search" checkbox. WASM only loads when
  user explicitly requests it.
- [x] **Pre-push audit (gstack-ship Step 16)** **Completed:** v0.2.0
  257 TS tests + 27 Python tests + goldset F1=1.000 + build clean.
- [x] **Push 9 commits to origin/master** **Completed:** v0.2.0
  c20c1c0 = HEAD, branch tracking set up.
- [x] **VERSION/CHANGELOG/TODOS scaffolding** **Completed:** v0.2.0
  4-digit semver file, gstack-style changelog with v0.2.0
  and v0.1.0 entries, and TODOS.md with priority-organized
  pending work. Awaiting CI integration in a follow-up.
