# Citation Nexus — Architecture

A Chrome extension (Manifest V3) plus a local HTTP bridge and a native
messaging host. The extension works fully without the bridge; the bridge
exists to expose the same data over a CLI-friendly JSON API.

## Components

```
+-------------------------+        +---------------------+
|  Content script (page)  |  msg   |  Background worker  |
|  - applyPatterns()      | -----> |  - tab state        |
|  - renderHighlights()   |        |  - bridge forward   |
+-------------------------+        +---------------------+
                                          |
                              chrome.runtime.sendNativeMessage
                                          |
                                          v
                                +---------------------+
                                |  native_host.py     |
                                |  (stdin/stdout)     |
                                +---------------------+
                                          |
                                          v
                                +---------------------+
                                |  HTTP bridge        |
                                |  127.0.0.1:3002     |
                                |  FastAPI            |
                                +---------------------+
                                          |
                                          v
                                +---------------------+
                                |  Vault              |
                                |  imports/<cat>/...  |
                                +---------------------+
```

### Content script (`src/entrypoints/content.ts`)

- Walks the DOM, calls `applyPatterns(root, registry)`, then
  `renderHighlights(findings)`.
- Sends a `CITATIONS_UPDATE` message with the (already-deduplicated)
  findings to the background worker.

### Background worker (`src/entrypoints/background.ts`)

- Owns the in-memory per-tab state. Stores the most recent scan so the
  popup can show counts without re-scanning.
- Exposes `GET_TAB_CITATIONS` for the popup and `IMPORT_BRIDGE` which
  forwards to the local HTTP bridge.

### Pattern registry (`src/patterns/`)

- `core.ts` — types (`PatternDef`, `PatternSet`, `Finding`).
- `registry.ts` — `applyPatterns(root, registry)` does the DOM walk and
  match resolution. Overlaps are dropped by `start` ascending and
  `(end - start)` descending.
- `highlight.ts` — wraps each Finding in a `<span class="nx-highlight
  nx-highlight-{category}">` and attaches a tooltip.
- `sets/citations.ts` — arXiv, DOI, PMID, PMC, GitHub, bioRxiv, medRxiv.
- `sets/science.ts` — math, physics, biology, CS, chemistry (English).

### Popup (`src/entrypoints/popup/`)

- Renders the active tab's findings as category chips.
- Rescan / Options buttons.
- **Embeddings section is opt-in**: hidden by default behind a
  "Use semantic search" checkbox in the actions row. When
  unchecked, the section is `display:none` and the service
  worker is never asked to load the ONNX runtime WASM (22.5 MB).
  The bundled WASM is still shipped with the extension (see
  `wxt-plugins/transformers-wasm.ts`); the opt-in only gates the
  runtime load + service-worker memory cost. The persisted
  flag is `nx.embeddings.enabled.v1` in `chrome.storage.local`.
- **AI section** (`popup/ai.ts`): the hybrid Firebase AI Logic
  features. The findings list dispatches an `nx:explain` DOM
  event; this module listens for it, runs the request, and renders
  the answer with an `on-device` / `cloud` badge. The section is
  independent of the scan cycle and degrades to "not configured"
  when no Firebase project is set up.

### AI layer (`src/lib/ai/`)

- `prompts.ts` — pure module: builds the prompts and decides the
  inference mode (`prefer_on_device` / `only_on_device` /
  `prefer_in_cloud` / `only_in_cloud`). No Firebase import, no
  DOM — this is where the product decision lives, and where the
  unit tests point.
- `client.ts` — `HybridAiClient`, the request path: pick the mode,
  issue the prompt, read back `inferenceSource`. The Firebase SDK
  sits behind the `AiDeps` seam, so the tests use a fake.
- `firebase.ts` — the only file that imports `firebase/ai`.
  Initializes the Firebase app, App Check (debug provider or
  reCAPTCHA Enterprise), and caches one `GenerativeModel` per
  inference mode.
- `status.ts` — pure module: maps the SDK's `inferenceSource` to the
  popup's status chip (`on-device` / `cloud` / `ready` + "source
  unknown"). Lives outside the popup because the popup module is
  DOM-bound and therefore not unit-testable.
- `config.ts` — resolves the Firebase config from a
  `chrome.storage.local` override (Options page) or from
  build-time `VITE_FIREBASE_*` env vars.

The AI calls run in the **popup page**, not the service worker:
Chrome's Prompt API requires a user gesture before the on-device
model can be created, and the popup's buttons are that gesture.
Because a user activation expires after a few seconds, the popup
builds the Firebase client when it *opens* rather than on the click —
otherwise the cold start-up would consume the gesture the model
download needs.

### Scanner context (`src/lib/content-runner.ts`)

The content script ships, next to each finding, the **sentence the
match was found in** (`context`) and an excerpt of the page text
(`pageExcerpt`). The sentence is what makes an explanation useful
("what is this reference and why does it matter *here*"); the
excerpt feeds the cloud-side page digest. Both are computed
before the highlighter rewrites the DOM.

Two bounds are applied at the source, not at the consumer:

- `context` is cut to a ~500-character window **centred on the
  match** (word boundaries respected, trimmed ends marked with an
  ellipsis). The context is the one piece of page prose that can
  reach the cloud — when Gemini Nano is unavailable the SDK falls
  back to the cloud model — so its size is bounded where it is
  produced. A single "sentence" can be arbitrarily long (minified
  markup in a `<p>`, a runaway caption), and the bound is what keeps
  an [Explain] click from turning into a page upload.
- `pageExcerpt` skips `script`, `style`, `noscript` and `template`
  subtrees. `textContent` would otherwise concatenate a `<script>`
  body into the excerpt: on a page whose `<head>` carries an inline
  bundle, the first 8k of the "page text" would be JavaScript.

What actually leaves the device:

| Field | Computed | Leaves the device |
|---|---|---|
| `context` | every scan, locally | only on [Explain], and only if the SDK falls back to the cloud |
| `pageExcerpt` | every scan, locally | only on [Summarize page] (cloud-only by design) |
| page title | every scan, locally | with either AI request |

The excerpt is recomputed on each scan and kept in memory per tab;
it is never written to `chrome.storage.local` and is never sent in
offline-only mode (the button is disabled there).

### Options (`src/entrypoints/options/`)

- Toggle which pattern sets run.
- Configure the local bridge URL.

### Bridge (`bridge/nexus_bridge/server.py`)

- FastAPI, 127.0.0.1:3002 by default.
- `/import` writes a Markdown file to the local vault under
  `imports/<category>/`.
- `/patterns` returns the catalog mirrored from the TS side; a test
  (`test_pattern_sets_match_ts`) verifies the two stay in sync.

### Native messaging host (`agent/native_host.py`)

- Small Python binary that Chrome spawns on `sendNativeMessage`.
- Speaks Chrome's length-prefixed JSON framing.
- Forwards `action: import|patterns|health` to the bridge.
- The `download` action is handled IN the host (no bridge hop):
  fetches the URL, writes the response body to the local vault
  at `papers/<category>/<filename>.<format>`. Returns the saved
  path + size + content-type. Idempotent: skips an existing
  file > 1KB so re-runs don't re-download.

### Native client (`src/lib/native-client.ts`)

- TypeScript wrapper around `chrome.runtime.sendNativeMessage` with the
  registered host name (`com.nexus.host`).
- Exposes `nativeHealth()`, `nativeImport(req)`, `nativePatterns()`.
- The extension's background worker (`src/lib/background-handler.ts`)
  routes two new MSG types via the deps-injected `sendNativeMessage`:
  `NATIVE_HEALTH` and `NATIVE_IMPORT`. This path is the same shape as
  the HTTP bridge path, just over a different transport.
- The host is useful when an agent wants the message to *originate from*
  the extension itself, or as a fallback when the bridge HTTP server
  is not running.

## Privacy

- All pattern matching happens in the page context (the content script).
- The bridge is loopback-only; no remote network exposure.
- The native host only forwards to the same loopback bridge.
- The extension makes no external HTTP calls on its own. The only
  outbound traffic is (a) the opt-in embeddings model download and
  (b) the Firebase AI Logic requests the user explicitly triggers —
  see `PRIVACY.md` for the exact split between what stays on the
  device (on-device explanations) and what goes to the cloud
  (page digest, and the fallback when the device has no on-device
  model).

## Permissions

- `storage`, `activeTab`, `clipboardWrite`, `scripting`, `nativeMessaging`.
- Host permissions: `127.0.0.1:3002/*` and `localhost:3002/*` (the local
  bridge only), the Hugging Face CDN + JSDelivr (the opt-in
  embeddings model), and the Firebase AI Logic endpoints
  (`firebasevertexai.googleapis.com` — the Gemini endpoint, which in
  `@firebase/ai` 3.x is the default domain for both backends —
  `content-firebaseappcheck.googleapis.com` — the App Check token
  exchange — and `www.google.com` — the reCAPTCHA Enterprise script
  used by the production App Check provider).
  Each of those was confirmed by grepping the built bundle for the
  literal hostname; hosts the SDK never contacts (such as
  `generativelanguage.googleapis.com` and
  `firebaseinstallations.googleapis.com`) are deliberately not
  declared.
  The on-device path talks to Chrome's Prompt API, not to any of
  these — so with "Offline only" turned on, no AI request leaves the
  machine.

## Local file download

Two paths converge on the same vault layout:

```
~/.local/share/nexus/vault/
├── imports/                          # metadata markdown (existing)
│   └── citation/2401.01234.md
└── papers/                           # actual downloaded files (new)
    ├── citation/2401.01234.pdf
    └── doi/10.1038_nature12373.pdf
```

- **Via the popup:** the [Save] button on a finding sends
  `DOWNLOAD_PAPER` to the background, which calls the native
  host's `download` action. Only high-confidence findings
  (`source !== 'text'`, i.e. meta tag / JSON-LD / canonical
  link) get the [Save] button — that's the "solo en las
  certificadas" rule. Text-body matches in random prose
  never trigger a save.
- **Via the bridge:** `POST /download` with a `{ url, category,
  filename, format }` body. Same vault, same write path.
  `POST /batch-download` for many in one call.

The downloader module (`src/patterns/downloader.ts`) is the
single source of truth for which patterns are downloadable
and what their vault filenames look like. Both paths consume
its `getDownloadInfo(finding)` output.
