# Privacy policy

Citation Nexus does not collect, transmit, sell, or share user
data with any third party.

This page exists because the Chrome Web Store review requires
a privacy policy URL, and because the extension declares
permissions that warrant a public explanation.

## What the extension sees

- The content of the active web page, while the extension
  is installed and the user has not paused it. The content
  script reads meta tags, JSON-LD blocks, Schema.org
  microdata, Dublin Core tags, and text-body matches. This
  processing happens entirely in the browser.
- The URL of the active tab, when the user clicks the
  extension icon (to show the popup for that tab). This is
  the standard `activeTab` behavior; the URL is not stored
  or transmitted.
- **For the AI features only:** the term being explained, the single
  sentence it was found in (capped at ~500 characters), and the
  page's title — and, only when the user clicks [Summarize page],
  the first ~8,000 characters of the page's readable text. See "AI
  and the cloud" below.

## What the extension writes

- Settings to `chrome.storage.local` on the user's device:
  - Pause state (whether the content script is scanning)
  - Keyword highlight toggle
  - Embeddings opt-in flag
  - Offline-only flag for the AI feature
  - Firebase project config (only if the user pastes one into
    the Options page)
  - Last-known findings for the active tab (cache for the
    popup)
- A **study log** in IndexedDB (`citation-nexus-study`), created
  automatically: every successful [Explain], [Explain
  selection] or [Summarize page] answer is appended with its
  timestamp, the term or passage, the page title and URL, the
  answer text, which inference source produced it, and the
  resolved paper metadata when the term was an arXiv ID found
  in the bundled index. This database lives only inside the
  extension profile on the device. The popup's History section
  lists it, offers a JSON export (a file the user downloads),
  and a "Send to vault" action that writes markdown study
  notes into the user's local vault **only on explicit click**
  via the native messaging host — nothing is sent to any
  server.
- Files to the user's local filesystem, **only** when the
  user clicks the [Save] button on a high-confidence
  finding, or the [Send to vault] button in the History
  section. Destinations are the local vault directory
  configured in the bridge / `NEXUS_STUDY_ROOT`. No file is
  ever written without an explicit user click.

## Network requests the extension makes

The extension makes outbound network requests **only** in
the following cases:

1. **When the user clicks [Save] on a finding.** The bridge
   fetches the PDF from the URL the citation points to
   (e.g. `arxiv.org/pdf/...`, `europepmc.org/...`). The
   destination is a third-party publisher; what they collect
   is governed by their own privacy policies.

2. **When the user explicitly enables the embeddings feature
   in the popup.** One-time model file downloads from
   `huggingface.co` and `cdn.jsdelivr.net` happen when the
   user picks a model. The browser caches the files locally
   after first load. No analytics, no API calls to those
   domains after the initial fetch.

3. **When the user clicks [Find similar] in the dev tools
   section.** A POST to the local bridge on
   `127.0.0.1:3002`. Loopback only.

4. **When the user uses the AI features.** See the section
   below — this is the only path where page content can reach
   a remote service, and it is always the result of an explicit
   click.

## AI and the cloud

The extension has an optional AI feature built on **Firebase AI
Logic** (Google). It is off until the user configures a Firebase
project, and every request it makes is triggered by a click.

Two features, with deliberately different privacy profiles:

- **[Explain]** — explains one cited term *in the sentence it was
  found in*. The request carries three things: the term itself
  (e.g. `arXiv:2401.01234`), the label and category the scanner
  matched it as, the **single sentence it was found in**, and the
  page's title. When the identifier matches a paper in the
  bundled local index (7k+ arXiv papers shipped with the
  extension), the request also carries that paper's **public
  metadata** — title, authors, year and an abstract excerpt.
  This is public arXiv metadata resolved locally; it only
  reaches the cloud on the same fallback path as the rest of
  the prompt. The sentence is bounded: the scanner cuts it to a
  ~500-character window centred on the match, so a pathological
  "sentence" (minified markup in a `<p>`, a runaway caption) cannot
  turn an [Explain] click into a page upload.

  The request is issued with `InferenceMode.PREFER_ON_DEVICE`, so it
  runs on the **on-device model** (Gemini Nano, running locally
  through Chrome's Prompt API) whenever the device has it: in that
  case none of the above leaves the machine, the request is free,
  and it works offline. When the device has no on-device model, the
  Firebase AI Logic SDK falls back to the **cloud-hosted Gemini
  model**, and the term, the sentence and the title are then sent
  to Google's servers (through the Firebase AI Logic endpoint). The
  popup always shows a badge saying which of the two actually
  handled the request — and if the SDK does not report a source, the
  badge says "source unknown" rather than guessing that the answer
  was produced locally.

  A context longer than 1,500 characters would be routed to the
  cloud first instead of on-device. Because the scanner caps the
  context at ~500 characters, that does not happen for scanned
  pages; the rule remains as a guard for any other caller.

- **[Explain selection]** — the same explain path applied to a
  passage the user selects by hand. Selecting ~40+ characters of
  page text shows a small "Explain" chip; clicking it stores the
  passage (whitespace-collapsed, capped at ~6,000 characters) plus
  the page title and URL in `chrome.storage.session` and opens the
  popup, which offers to explain it. Session storage is memory-only
  — the text is never written to disk and dies with the browser
  session. The request itself carries the passage and the page
  title and follows the same routing as [Explain]: on-device first
  for short passages, cloud first when the passage exceeds ~1,500
  characters, and on-device only in offline-only mode.

- **[Summarize page]** — asks the **cloud-hosted model** for a
  digest of the page. This is a long-context request, which the
  on-device model cannot handle, so it always goes to the cloud.
  The user clicks the button explicitly; the extension then
  sends an excerpt of the page's readable text (up to ~8,000
  characters, whitespace-collapsed, with `script`, `style`,
  `noscript` and `template` content excluded) plus the page
  title to the Gemini endpoint.

  The excerpt is computed locally, in the content script, on every
  scan, and is kept in memory for the tab. It is never written to
  `chrome.storage.local`, and it is never sent anywhere except by
  this button — in particular, it is never sent in offline-only
  mode, where the button is disabled.

- **[Offline only]** — a toggle that switches the extension into
  a mode where nothing may leave the device: [Explain] and
  [Explain selection] run against the on-device model only and fail
  loudly if the device does not have one, and [Summarize page] is
  disabled rather than silently falling back to the cloud.

Data handled by the cloud requests is limited to the prompt text
described above plus the page title. The extension does not send
browsing history.

AI responses are kept in two places, both local: in the popup
until it closes, and — once an answer succeeds — appended to the
IndexedDB study log described above so the user can review,
export or send them to their vault. Entries can be deleted at
any time from the History section's "Clear" action, and the
whole database can be wiped by uninstalling the extension.

Firebase AI Logic requires [App Check](https://firebase.google.com/docs/app-check),
which is enabled for the AI Logic API on all Firebase projects
since 2 November 2026. The extension uses App Check to prove it
is the app it claims to be. App Check is set up lazily: only right
before the first request that may reach the cloud, and never in
offline-only mode. Opening the popup, preparing the on-device model
or running an on-device-only request does not contact App Check.
The token exchange itself carries no page content — only the
App Check credential.

The remaining parts of the extension — the scanner, the popup,
the local vault, the bridge — stay local. The extension itself
never sends page content or user data to a remote server
outside the AI feature described above.

## Telemetry

There is no telemetry, no analytics, no crash reporting, no
usage tracking. The extension does not phone home.

## Third-party services

The extension uses four runtime dependencies; none of them
receive user data except where explicitly described under "AI
and the cloud":

- `@huggingface/transformers` (Apache 2.0) — the ONNX
  embedding model runtime. Runs entirely in the browser
  service worker.
- The Firebase JavaScript SDK (Apache 2.0) — the Firebase AI
  Logic client used for the optional AI feature. It talks to
  the Gemini endpoint and to Firebase App Check.
- The native messaging host Python script (MIT) — runs
  locally. Talks to the extension over Chrome's native
  messaging channel and to the local bridge on
  `127.0.0.1:3002`.
- The local bridge (MIT) — runs on `127.0.0.1:3002`. Does
  not bind to external interfaces.

## What the extension does NOT do

- It does not track browsing history.
- It does not collect page content for any purpose other
  than the in-browser scan that drives the popup, and the
  explicit AI requests the user asks for.
- It does not contact any server other than the host
  permissions in the manifest (`127.0.0.1:3002`,
  `localhost:3002`, `huggingface.co`, `cdn.jsdelivr.net`,
  `firebasevertexai.googleapis.com` — the Gemini endpoint,
  `content-firebaseappcheck.googleapis.com` — the App Check
  token exchange — and `www.google.com` — the reCAPTCHA
  Enterprise script used by the production App Check provider).
- It does not read clipboard, history, bookmarks, or any
  storage outside `chrome.storage.local`.
- It does not modify page content other than the visual
  highlight spans the user opted into.

## Children's privacy

The extension does not target children and does not
knowingly collect data from anyone. The single-purpose
function (highlighting academic citations and science
concepts) is general-audience, not directed at minors.

## Changes to this policy

Material changes will be committed to the public repository
with a clear changelog entry. The current version is pinned
to the `v0.3.2.0` release.

## Contact

For privacy questions or requests: [FILL IN before
submitting the Chrome Web Store listing].

Repository: https://github.com/Grizaceo/citation-nexus
