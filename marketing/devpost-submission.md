# Devpost submission — Citation Nexus (#BuildHybridAI 2026)

Paste-ready English description. Keep under the platform's character
limit; trim the "how it works" section first if needed.

---

## Title

**Citation Nexus — on-device-first research assistant for the hybrid web**

## Inspiration

Reading scientific papers on the web means constantly hitting identifiers —
arXiv IDs, DOIs, PMIDs, theorem names — and either leaving the page to look
them up or trusting a cloud LLM with the page's text. We wanted an
assistant that explains what you're looking at *in context*, without
every short question becoming a network round-trip — and without page
text leaving the device unless the user explicitly asks for it.

## What it does

Citation Nexus is a Chrome MV3 extension (WXT + TypeScript) that:

- **Scans every page** for 60+ citation and science patterns (arXiv,
  DOI, PubMed, PMCID, GitHub, math theorems, physics, chemistry, …)
  and highlights the sentence each match appears in — quiet,
  diagonal-reading friendly.
- **[Explain]** answers "what is this term, in this sentence?" using
  Firebase AI Logic *hybrid* inference: it prefers the **on-device
  model (Gemini Nano via Chrome's Prompt API)** — free, private,
  offline-capable — and falls back to the cloud Gemini model only
  when the device has no on-device model. Every answer carries a badge
  showing which side actually produced it (`on-device` / `cloud` /
  `source unknown` — never guessed).
- **[Summarize page]** digests the whole page — deliberately
  **cloud-only**, because the on-device model's ~9k-token single-turn
  limit can't hold an article. This is the *only* feature that sends
  page text to the cloud, and only on an explicit click.
- **[Offline only]** mode guarantees nothing leaves the device:
  Explain runs on-device or fails loudly; Summarize is disabled
  rather than silently degrading.

A local Python bridge + native messaging host expose the scanner to
any CLI agent, and a 24-pattern goldset keeps detection honest
(macro F1 = 1.000).

## How we built it

- **Hybrid routing as a product decision.** `src/lib/ai/prompts.ts`
  is a pure, unit-tested routing policy: short contextual asks go
  on-device first; long-context work goes cloud-first; offline-only
  hard-blocks cloud paths instead of silently falling back.
- **SDK behind a seam.** `src/lib/ai/client.ts` defines the request
  path; `src/lib/ai/firebase.ts` is the only file importing
  `firebase/ai` — app init, App Check (debug provider or reCAPTCHA
  Enterprise), one cached `GenerativeModel` per inference mode. The
  response's own `inferenceSource` drives the badge.
- **Privacy by construction.** The content script ships each match's
  containing sentence truncated to ~500 chars around the match, plus
  an 8k-char page excerpt computed locally with script/style/noscript
  pruned. The excerpt never leaves `chrome.storage`-free memory and
  is only transmitted by the Summarize click.
- **User activation preserved.** The Firebase client is prewarmed when
  the popup opens so `initializeDeviceModel()` runs inside the click's
  user gesture (Chrome's Prompt API requirement).
- **Honest failure modes.** No Gemini Nano + offline-only → explicit
  error, zero network calls. Unknown inference source → "source
  unknown" badge instead of a false "on-device" claim.

## Challenges

- Chrome's Prompt API requires `initializeDeviceModel()` inside a user
  gesture that expires in seconds — solving it meant restructuring
  popup init, not just calling the SDK.
- `inferenceSource` values differ between SDK docs and the shipped
  bundle; the badge maps the SDK's real enum defensively.
- Keeping page prose out of the cloud path by default while still
  offering a genuinely useful cloud digest required splitting one
  feature into two with different privacy profiles.

## Accomplishments

- Working hybrid inference: on-device first, cloud fallback, visible
  provenance badge — the core of the challenge, end to end.
- Offline-only guarantee enforced in code *and* UI, not just docs.
- 346 vitest tests + 16 bridge + 13 native-host tests, goldset F1
  1.000, CI green, typed end-to-end.
- Privacy policy and store permission justifications that describe
  exactly what the code does.

## What we learned

Firebase AI Logic's hybrid mode is less "one API call" and more a
routing problem: the interesting engineering is deciding *what may
leave the device*, preserving browser user-activation semantics, and
surfacing provenance honestly. The Firebase surface (AI Logic + App
Check) covered everything we needed; we deliberately skipped
Firestore/Remote Config to keep the privacy story airtight for a
2-day build.

## What's next

- Gemini Nano embeddings replacing the ONNX stack (drop 22 MB of
  WASM).
- Firestore-backed explanation history across sessions.
- Remote Config for routing thresholds.
- Android/iOS ports — the hybrid story is even stronger on mobile.

## Built with

`firebase/ai` (Firebase AI Logic hybrid), `firebase/app-check`,
WXT, TypeScript, Vitest, Chrome Prompt API / Gemini Nano,
Python (FastAPI bridge + native messaging host), ONNX Runtime
(@huggingface/transformers).
