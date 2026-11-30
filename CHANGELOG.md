# Changelog

All notable changes to Citation Nexus are documented here. The format
is loosely based on [Keep a Changelog](https://keepachangelog.com/), and
the version scheme follows `MAJOR.MINOR.PATCH.MICRO` (4-digit semver)
to align with the gstack-ship release workflow.

## [Unreleased]

## [0.3.2.0] - 2026-11-30

### Added

- **Explain selection** — selecting a passage of text on any page
  shows a floating "Explain" chip; clicking it opens the popup with
  the passage quoted and ready to be explained by the same hybrid
  path as citations (on-device first, cloud for selections over
  ~1,500 characters, on-device only in offline-only mode). The text
  is parked in `chrome.storage.session` — it never touches disk.
- **Study log** — every successful AI answer (explain, selection
  explain, page digest) is appended to a local IndexedDB database
  with its timestamp, page, answer text, inference source and the
  resolved paper metadata when available. The popup gains a
  History section listing recent entries with JSON export, a
  "Send to vault" action that writes markdown study notes into the
  user's Obsidian vault via the native messaging host (daily log
  note + per-paper notes with wikilinks), and a Clear action.
- **Study graph viewer** — `graph.html`, a full-tab 3D
  force-directed graph of the study log: papers, explained terms
  and pages as nodes, edges weighted by how often they co-occur.
  Opens from the History section's Graph button; orbit with drag,
  zoom with scroll, drag nodes, click for details; selecting a
  node dims the rest and highlights its neighbors. Rendered with a
  dependency-free WebGL2 pipeline styled after Graphium's GPU
  renderer: analytic sphere impostors with rim-lit states, hub
  aura/flare pass, per-edge colors with depth fade, and a breathing
  starfield — no graph library in the bundle.
  Fully local — reads the same IndexedDB, no network.
- **Broader citation recall** — four new citation patterns:
  bare arXiv IDs (`1706.03762`, the biggest real-world gap),
  legacy arXiv IDs (`hep-th/9901001`, `math.GT/0309136`),
  ACL Anthology IDs (`2020.acl-main.1`) and author–year citations
  (`Vaswani et al. 2017`, `(Smith et al., 2020)`) with exclusions
  for months, acronyms and structural words. Bare IDs lose overlap
  resolution to `arXiv:`/URL forms, so nothing double-reports.

### Fixed

- **Rescan degradation** — the +2s rescan and observer-triggered
  rescans ran on a DOM already wrapped in `nx-sentence` /
  `nx-highlight` marks, which the scanner intentionally skips;
  findings silently dropped (13 → 6 on the test page) and the
  popup kept the degraded set. Every scan now clears own
  highlights and normalizes the fragmented text nodes first, so
  rescans are deterministic. Also added a single-instance guard
  (`<html data-nx-instance>`) so two installed copies of the
  extension can't double-inject and race each other's scans.

- **Offline-only really is offline** — opening the popup initialized
  Firebase App Check with auto-refresh, which contacted Google on every
  open even in offline-only mode. App Check is now attached lazily,
  right before the first request that may reach the cloud, and never
  for on-device-only requests (which use a separate Firebase app).
  "Prepare on-device model" no longer touches the cloud path and now
  reports when Gemini Nano is unavailable instead of a false "ready".
- **Summarize page could send the previous page** — scan state is now
  dropped when a tab navigates or closes, and the digest refuses text
  that was not captured from the page currently shown.
- **Rescan kept working only once** — the popup's Rescan re-injected
  the content script, which invalidated the live instance and left its
  automatic rescans dead. Rescans are now a runtime message to the
  running instance (re-injection only as a fallback), and every
  listener is torn down when an instance is replaced.
- **Author–year citations could freeze a tab** — the connector chain
  and the separators before the year were unbounded (200 KB of
  "Smith and Jones and …" took ~18 s). All of them are bounded now.
- **Bare arXiv IDs** — only valid `YYMM.NNNN(N)` shapes match, so
  prices and measurements are no longer explained as papers.
- **Text selection on busy pages** — automatic rescans wait while text
  is selected instead of collapsing the selection.
- **Study graph** — node size, depth fade and hub aura were disabled by
  an inverted depth sign; clicks now hit the node as drawn; the idle
  graph redraws at ~15 fps.
- **Study log** — a write is reported only after it commits; JSON
  export and "Send to vault" take the whole log (up to 1,000 entries),
  not just the 200 listed.
- **Native host** — missing-host errors now reach the popup; framing
  errors are answered instead of crashing the host; the log no longer
  stores message bodies and rotates at 1 MB.
- **Firebase config** — a config pasted in Options for a different
  project no longer inherits the build's App Check token; `authDomain`
  is optional everywhere.

### Security

- **Prompt quoting** — page text can no longer close the
  `<sentence>`/`<passage>`/`<page>`/`<title>` delimiters to inject
  instructions.
- **Vault notes** — AI answers and page text are escaped before they
  are written to Obsidian: no remote images, embeds, HTML or Dataview
  queries from page-controlled text.
- **Content script** — web pages can no longer trigger rescans,
  impersonate the running instance, or click the Explain chip
  (closed shadow root, trusted clicks only). The background accepts
  only two message types from content scripts.
- **Downloads (native host and bridge)** — URLs that resolve to
  private, loopback or link-local addresses are refused on every
  redirect hop; downloads are capped at 100 MiB / 120 s and written
  atomically.
- **Bridge** — path traversal through `category` in `/import`,
  `/download` and `/papers` is blocked, and requests whose Host header
  is not localhost are rejected (DNS-rebinding defence).
- **Manifest** — `web_accessible_resources` removed; websites can no
  longer probe for the extension through its bundled assets.
- **Build** — `wxt zip` warns when the zip embeds an App Check debug
  token, with the quota/budget checklist.

## [0.3.1.0] - 2026-11-29

### Added

- **Grounded paper answers** — [Explain] on an arXiv identifier now
  resolves the paper against a bundled local index (7,141 papers
  with title, authors, year and abstract) so the model describes the
  actual work instead of the identifier format.

## [0.3.0.0] - 2026-11-28

The hybrid AI release. The scanner, the pattern registry and the
local bridge are unchanged; what is new is an AI layer built on
**Firebase AI Logic hybrid inference** that explains a citation *in
the sentence it was found in* — on-device first (Gemini Nano via
Chrome's Prompt API), cloud fallback, with a badge that says which
one actually handled the request.

### Added

- **Hybrid AI features in the popup.**
  - **[Explain]** — a per-finding action that asks the model to
    explain the cited term in the context of the sentence it was
    found in. The request is issued with
    `InferenceMode.PREFER_ON_DEVICE`, so it runs on Gemini Nano
    when the device has it (no network, no cost, works offline)
    and falls back to the cloud-hosted Gemini model when it does
    not. The answer is labelled **on-device** or **cloud** from the
    SDK's own `inferenceSource`.
  - **[Summarize page]** — a digest of the page's readable text.
    Deliberately cloud-only: the on-device model caps at 9,216
    input tokens and is single-turn, so this is the request the
    cloud exists for.
  - **[Offline only]** toggle — when on, nothing may leave the
    device: [Explain] is forced to on-device-only (and fails
    loudly when the device has no local model) and [Summarize
    page] is disabled rather than silently falling back to the
    cloud.
  - **[Prepare on-device model]** — warms Gemini Nano from a click
    (Chrome requires a user gesture before the on-device model may
    be created).
- **New AI layer (`src/lib/ai/`).**
  - `prompts.ts` — prompt building + the routing policy. Pure
    module: no Firebase import, no DOM. This is where the product
    decision (what runs where) lives, and it is fully unit-tested.
  - `client.ts` — `HybridAiClient`, with the Firebase SDK behind a
    dependency-injection seam so the tests never touch the network.
  - `firebase.ts` — the only file that imports `firebase/ai`:
    Firebase app init, App Check (debug provider or reCAPTCHA
    Enterprise), one cached `GenerativeModel` per inference mode.
  - `config.ts` — resolves the Firebase config from a
    `chrome.storage.local` override (Options page) or from
    build-time `VITE_FIREBASE_*` env vars.
  - `status.ts` — maps the SDK's `inferenceSource` to the popup's
    status chip. Pure module, so the mapping is unit-tested.
- **Options page: Firebase web config field.** Paste the config
  JSON to enable the AI features without a rebuild. It is stored
  locally in `chrome.storage.local` and never leaves the browser.
- **Scanner context.** The content script now ships the sentence
  each finding was found in (`context`) plus a whitespace-collapsed
  page excerpt, so the model answers about the prose the reader is
  actually looking at.
- **`docs/HACKATHON.md`** — the #BuildHybridAI submission
  playbook: Firebase setup, the demo script, the video script and
  the submission description.
- `.env.example` — the build-time Firebase configuration template.

### Changed

- The manifest declares only the host permissions the extension
  actually contacts: `firebasevertexai.googleapis.com` (the Gemini
  endpoint — in `@firebase/ai` 3.x it is the default domain for
  *both* backends), `content-firebaseappcheck.googleapis.com` (the
  App Check token exchange — note the `content-` prefix) and
  `www.google.com` (the reCAPTCHA Enterprise script used by the
  production App Check provider), alongside the existing
  local-bridge and model-CDN ones.
- `PRIVACY.md` documents exactly what the AI features send to the
  cloud, what stays on the device, and what the offline-only
  guarantee covers. The previous "never sends page content to a
  remote server" claim no longer applies to the AI feature — it
  now applies to the rest of the extension.
- The findings list renders an **[Explain]** action per row.
- **[Explain]** now also sends the page title. The prompt builder
  already had a slot for it; the popup never filled it in.

### Fixed

- **The status chip claimed "on-device" for answers the SDK did not
  attribute.** Every source that was not "cloud" was painted as
  "on-device" — including "unknown", i.e. the case where the SDK
  reported no source at all. That is the one claim the chip must
  not get wrong, since "on-device" tells the user their text never
  left the machine. The mapping now lives in `src/lib/ai/status.ts`
  (pure, unit-tested) and reports "source unknown" on a neutral
  chip instead. The page digest, which hard-coded "cloud", follows
  the same rule.
- **The on-device download could lose its user activation.** The
  "Prepare on-device model" click awaited a cold Firebase
  start-up (config read, app init, App Check) before calling
  `initializeDeviceModel()`, and Chrome's Prompt API refuses that
  call outside a fresh user gesture — the symptom reads like
  "this device has no Gemini Nano" rather than the race it was.
  The client is now built when the popup opens, so the click goes
  straight to the model download.
- **The AI context was unbounded.** The sentence shipped with each
  finding was whatever the sentence splitter produced, which can
  be thousands of characters (minified markup in a `<p>`, a runaway
  caption). The context is now cut to a ~500-character window
  centred on the match — it is the one piece of page prose that can
  reach the cloud when the SDK falls back, so it is bounded where it
  is produced.
- **The page excerpt could start with JavaScript.** `textContent`
  concatenated `<script>` and `<style>` bodies into the excerpt,
  so on a page whose `<head>` carries an inline bundle the first
  8k of the "page text" was source code. The excerpt now skips
  `script`, `style`, `noscript` and `template` subtrees.
- **The host permissions did not match the code.** The manifest
  declared `generativelanguage.googleapis.com` and
  `firebaseinstallations.googleapis.com` (never contacted) and
  `firebaseappcheck.googleapis.com` (not the host this SDK version
  calls), while missing `content-firebaseappcheck.googleapis.com`
  and `www.google.com`. Each host is now confirmed by grepping the
  built bundle for the literal hostname.
- **PRIVACY.md** pinned itself to `v0.2.0.0` while the release is
  `v0.3.0.0`, and its list of host permissions did not match the
  manifest.

### Notes

- The AI features stay disabled until a Firebase config is present
  (Options page or `VITE_FIREBASE_*` env vars). The scanner, the
  popup and the bridge are unaffected.
- The App Check **debug token** is a secret: it is never committed
  to the repository (`.env*` is gitignored).
- Test suite: 373 vitest tests (27 files), 16 bridge tests, 13
  native-host tests, and a goldset of 24 patterns at macro F1
  1.000. The README and this changelog cite those numbers.

## [0.2.0.0] - 2026-06-13

The "v2" release. Closes the v1 source-detection gaps, adds the
opt-in embeddings toggle, fixes the math.equation volume/issue
false positive, and wires the downloader to bioRxiv, medRxiv,
PMC, and Europe PMC. The high-confidence source list now covers
six scanner types: meta tags (Highwire + Dublin Core), JSON-LD,
canonical link, OpenGraph, Schema.org microdata, and a generic
PDF-URL meta tag.

### Added

- **Opt-in embeddings section in the popup.** The embeddings
  panel (dropdown + search + dev tools) is hidden by default
  behind a "Use semantic search" toggle. The 22.5 MB ONNX
  runtime WASM stays bundled (one-time download) but the
  service worker no longer initializes it unless the user
  opts in.
- **High-confidence source scanners.**
  - `scanOpenGraph`: extracts DOI / arXiv from `og:url` and
    `og:see_also` (confidence 0.85).
  - `scanMicrodata`: walks `itemscope` elements with academic
    `itemtype` (ScholarlyArticle, CreativeWork, Article,
    Publication, bare), reads `itemprop` descendants with the
    spec's full attribute lookup order (`content` → `href` →
    `src` → `textContent`), confidence 0.85.
  - `scanMetaTags` now also accepts Dublin Core `DC.*` meta
    tags (legacy / institutional repositories), case-
    insensitive, with `.` normalized to `_` in the map lookup.
  - `citation_pdf_url` recognized as a `pdf_url` pattern, with
    the URL passed through to the downloader as-is.
- **Downloader support for new sources.** The downloader now
  builds URLs for:
  - `biorxiv`  → `https://www.biorxiv.org/content/{DOI}.full.pdf`
  - `medrxiv` → `https://www.medrxiv.org/content/{DOI}.full.pdf`
  - `pdf_url` → uses the meta-tag URL verbatim
  - `dc.identifier` → DOI forms go via doi.org; arXiv forms
    via arxiv.org/pdf; unrecognised values return null
  - `pmid` → `https://europepmc.org/article/MED/{PMID}` (HTML
    landing page; honest best-effort — the API-hop version is
    deferred to a later release)
- **Tests:** 257 TS tests (+57 over 0.1.0), 16 bridge tests,
  11 agent tests. Goldset F1 = 1.000 (24 patterns).

### Changed

- **JSON-LD walker** now recurses into the `description` field
  (was only `identifier` / `doi` / `sameAs` / `url`). The
  classifier recognizes the `arXiv:NNNN.NNNNN` prefix form in
  addition to `arxiv.org/abs/...` URL form. Fixes the YouTube
  video-description use case.
- **Downloader input contract clarified.** The `payload?: any`
  in `IncomingMessage` became `payload?: Record<string,
  unknown>`, with two new typed pluck helpers (`pluckString`,
  `pluckFindings`) for the consumer side. Stricter source
  gate still wins on `text`-source findings.

### Fixed

- **Math false positive on volume/issue.** `math.equation`
  matched the `(N)` parens in journal citation format like
  `JAMA Dermatol. 2023;159(2):201-209` as if they were
  equation references. Added a falsifier (`before: /\d\($/`)
  that drops the match when the open paren is preceded by a
  digit (the journal volume). Real equation references are
  preceded by whitespace, punctuation, or operators and
  survive the gate.
- **Popup type-cleanup pass.** Two dead exports from the v1
  audit (`DEFAULT_MODEL_ID`, `MessageType`) removed; the
  unused `_internal` namespace in `sources.ts` removed.
- **`FindingSource` union extended.** New sources `opengraph`
  and `microdata` recognized in the type system alongside the
  pre-existing `text` / `meta` / `json-ld` / `canonical`.

### Security

- No security-relevant changes in this release. The popup's
  embeddings opt-in toggle reduces the attack surface by
  deferring the WASM load until the user explicitly requests
  it. Source confidence gate (MIN = 0.85) keeps text-body
  matches out of the download path.

## [0.1.0] - 2026-05-23

Initial public release. v0.1.0 ships the Highwire `citation_*`
meta tag scanner, JSON-LD (identifier / doi / sameAs / url),
canonical link, and text-pattern detection for arXiv / DOI /
PubMed / GitHub / bioRxiv / medRxiv / PMC. Embeddings feature
(in-browser MiniLM via `@huggingface/transformers`) and the
downloader for arXiv + DOI URLs. 200 TS tests, 16 bridge tests,
11 agent tests. Goldset F1 = 1.000.

## [Unreleased]

## [0.2.0.1] - 2026-06-20

Closes the medRxiv / bioRxiv collection-page scanner gap, ships the
popup dedup feature (`× N` badge for repeated findings), and adds
arXiv-version-suffix stripping so the meta-tag capture (no version)
and the text-body capture (with `vN`) collapse to one dedup group.

### Added

- **Anchor-href scanner (`scanAnchorHrefs`).** New high-recall
  source that walks every `<a href>` and `<link href>` on the page
  and emits a finding for every URL containing a recognizable
  citation identifier (arxiv.org / biorxiv.org / medrxiv.org /
  doi.org / pubmed.ncbi.nlm.nih.gov / ncbi.nlm.nih.gov/pmc). The
  motivating use case: a medRxiv or bioRxiv **collection page**
  (e.g. `https://www.medrxiv.org/collection/respiratory-medicine`)
  lists 50+ papers where each paper title is a link whose `href`
  is `https://www.medrxiv.org/content/10.64898/...v1`. The body
  text contains titles but never the URLs; the URLs are only in
  the anchor's `href` attribute. Before this scanner, a
  collection page produced 0 findings — a real usability gap
  discovered during dogfooding on 2026-06-13.
  - New `FindingSource = "anchor"` with confidence 0.6
    (strictly below text body at 0.7, so the prose version of
    a paper always wins as the dedup representative). Below the
    0.85 download threshold, so anchor findings never trigger a
    [Save] click — they're "show in popup" only.
  - Identical hrefs within a single page are deduplicated
    (medRxiv repeats the same href in the title link and the
    "PDF" link, so the page-level dedup is required for clean
    output).
  - 9 new unit tests in `src/patterns/tests/sources.test.ts`:
    arxiv / medrxiv / biorxiv / doi.org / pubmed / pmcid hrefs,
    identical-href dedup, generic non-citation anchor rejection,
    missing-href handling, and shadow-root limitation.
- **Popup finding dedup.** When a paper is cited multiple times on
  the same page (abstract + intro + bibliography) the scanner
  produced N rows with N identical "Open" buttons pointing at the
  same URL. `src/lib/dedupe.ts` groups findings by
  (category, normalizedText), with the highest source+confidence
  rank as the representative and the rest as suppressed mentions.
  paintPopup renders one row per group with a `× N` badge when
  N > 1 and the stat label "X unique · Y mentions" when Y > X.
  14 unit tests cover the edge cases.

### Fixed

- **arXiv v-suffix dedup mismatch.** On an arXiv abstract page,
  the `citation_arxiv_id` meta tag has the bare ID
  (`2401.01234`) while text-body matches include the version
  (`2401.01234v3`). The two produce separate dedup groups, so
  the popup shows 2 rows for the same paper. The
  `dedupe.normalize()` function now strips a trailing
  `\d+v\d+$` so they collapse. Strip is gated on the preceding
  character being a digit (arXiv IDs always end in a digit
  before the version), which makes it safe for words like
  `lev1` / `rev2` that happen to end in `v<digit>`. DOIs /
  PMIDs / GitHub URLs don't use the `v<digits>` suffix, so the
  strip is a no-op on them. New unit test in
  `src/lib/dedupe.test.ts` pins the contract.

### Security

- No security-relevant changes. The new scanner is read-only
  (extracts identifiers from `href` attributes, never writes
  anywhere) and emits the same shape as the existing source
  scanners.

[Unreleased]: https://github.com/Grizaceo/citation-nexus/compare/v0.2.0.1...HEAD
[0.2.0.1]: https://github.com/Grizaceo/citation-nexus/compare/v0.2.0.0...v0.2.0.1
[0.2.0.0]: https://github.com/Grizaceo/citation-nexus/compare/v0.1.0...v0.2.0.0
[0.1.0]: https://github.com/Grizaceo/citation-nexus/releases/tag/v0.1.0
