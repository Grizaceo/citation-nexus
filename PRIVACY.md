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
- **For the AI features only:** the sentence a cited term was
  found in (one sentence, not the whole page), and — only when
  the user clicks [Summarize page] — the first ~8,000
  characters of the page's readable text. See "AI and the
  cloud" below.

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
- Files to the user's local filesystem, **only** when the
  user clicks the [Save] button on a high-confidence
  finding. The destination is the local vault directory
  configured in the bridge. No file is ever written without
  an explicit user click.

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
  found in*. The request is sent to the **on-device model**
  (Gemini Nano, running locally through Chrome's Prompt API)
  whenever the device has it: in that case the sentence never
  leaves the machine, the request is free, and it works offline.
  When the device has no on-device model, the Firebase AI Logic
  SDK falls back to the **cloud-hosted Gemini model**, and the
  sentence is then sent to Google's servers (through the
  Firebase AI Logic endpoint). The popup always shows a badge
  saying which of the two actually handled the request.

- **[Summarize page]** — asks the **cloud-hosted model** for a
  digest of the page. This is a long-context request, which the
  on-device model cannot handle, so it always goes to the cloud.
  The user clicks the button explicitly; the extension then
  sends an excerpt of the page's readable text (up to ~8,000
  characters, whitespace-collapsed) to the Gemini endpoint.

- **[Offline only]** — a toggle that switches the extension into
  a mode where nothing may leave the device: [Explain] runs
  against the on-device model only and fails loudly if the
  device does not have one, and [Summarize page] is disabled
  rather than silently falling back to the cloud.

Data handled by the cloud requests is limited to the prompt text
described above plus the page title. The extension does not send
browsing history, and it does not store the AI responses
anywhere: they live in the popup until it closes.

Firebase AI Logic requires [App Check](https://firebase.google.com/docs/app-check),
which is enabled for the AI Logic API on all Firebase projects
since 2 November 2026. The extension uses App Check to prove it
is the app it claims to be.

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
  `generativelanguage.googleapis.com`,
  `firebasevertexai.googleapis.com`,
  `firebaseappcheck.googleapis.com`,
  `firebaseinstallations.googleapis.com`).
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
to the `v0.2.0.0` release.

## Contact

For privacy questions or requests: [FILL IN before
submitting the Chrome Web Store listing].

Repository: https://github.com/Grizaceo/citation-nexus
