# #BuildHybridAI 2026 — submission playbook

Everything needed to turn this repo into a Firebase AI Logic hybrid
submission. Written against the official brief:

- Challenge: <https://firebasehybridaihackathon.devpost.com/>
- Deadline: **Monday 30 November 2026, 5:00 PM EST** (22:00 UTC)
- Platform: **Web (Chrome)** — "a web app or a Chrome extension"
  using Gemini Nano 4 via Firebase AI Logic
- Prize pool: $30,000 — Grand Prize $10k, 1st $7k, 2nd $4k, and
  $3k each for best iOS / Android / Web-Chrome app
- Rules: the repo must be **public**, carry an **open source
  license**, and **demonstrate Firebase AI Logic at runtime**
  (imported and actually called — not just named in the README)
- Deliverables: working demo, public repo, **≤3 minute video on
  YouTube**, text description

Eligibility: open worldwide except Belarus, Brazil, Crimea, Cuba,
Iran, Italy, North Korea, Quebec, Russia, Sudan and Syria. Chile is
not excluded.

## The pitch

**Citation Nexus** is a Chrome extension that finds academic
citations (arXiv, DOI, PubMed, GitHub) and science concepts on any
page and highlights them for diagonal reading. The hybrid addition
gives the reader the one thing the scanner cannot: an explanation
of *why this reference matters here*.

| Feature | Where it runs | Why |
|---|---|---|
| **[Explain]** — explain one cited term in the sentence it was found in | **on-device first** (Gemini Nano via Chrome's Prompt API), cloud fallback | One sentence is short enough for the local model: no network, no cost, works offline, and the sentence never leaves the machine |
| **[Summarize page]** — digest of the page's readable text | **cloud only** | Long context; the on-device model caps at 9,216 input tokens and has no multi-turn chat |
| **[Offline only]** toggle | — | Guarantees nothing leaves the device: [Explain] runs on-device only (and fails loudly if there is no local model), [Summarize page] is disabled rather than silently falling back to the cloud |

The badge next to every answer says **on-device** or **cloud** —
that is the demo's proof that the hybrid routing is real and not
a claim in the README. (If the SDK reports no source at all, the
badge says "source unknown" rather than guessing — a badge that
claims "on-device" when the answer may have come from the cloud is
worse than no badge at all.)

Why this fits the challenge's judging criteria:

- *Technological implementation* — one Firebase AI Logic SDK call
  site, two inference modes, an explicit mode badge, and an
  offline-only guarantee.
- *Design* — a mature, tested extension (353 unit + integration
  tests, CI, goldset) rather than a one-off demo.
- *Potential impact* — researchers reading papers; the citation
  graph and the prose around it are exactly what an on-device
  model can summarize cheaply and privately.
- *Quality of the idea* — not "a chatbot in an extension": the
  split between on-device and cloud follows the shape of the
  request (one sentence vs. a whole page).

Submit it as an **existing app significantly updated during the
competition** (explicitly allowed by the brief). The submission
form asks for a summary of what you built during the submission
period — see "Submission description" below.

## One-time Firebase setup

1. Create a project: <https://console.firebase.google.com/>.
2. **AI Services → AI Logic → Get started.** Choose the *Gemini
   Developer API* as the provider (free tier, no billing needed).
   The workflow enables the required APIs.
   *App Check is enforced automatically for AI Logic since
   2 November 2026* — this is expected, not an error.
3. **Project settings → Your apps → Web app** → register the app
   and copy the `firebaseConfig` snippet.
4. **Security → App Check → Apps → Manage debug tokens** → create a
   debug token, then copy the generated token.
   The hackathon rules explicitly accept debug tokens in
   submissions. The token is a secret: it never goes into git.
5. Put the config where the extension can read it — either:
   - **at build time**: copy `.env.example` to `.env.local` and
     fill it in (`.env*` is gitignored), or
   - **at runtime**: open the extension's Options page and paste
     the JSON into "Firebase web config".

   The runtime path is nicer for testing: no rebuild needed.
6. Build and load it:

   ```bash
   npm install
   npm run build          # → .output/chrome-mv3
   ```

   Load `.output/chrome-mv3` via `chrome://extensions` → Developer
   mode → *Load unpacked*.

## Running the demo locally

1. Open a paper (an arXiv abstract page, a PubMed article, a
   Wikipedia entry with citations).
2. Click the extension icon. The findings list shows each
   citation.
3. Click **Explain** on any row → the answer appears in the AI
   panel with an **on-device** badge (if the device has Gemini
   Nano) or a **cloud** badge.
4. Turn on **Offline only**, click **Explain** again → still
   on-device, and the page digest button is disabled.
5. Turn off **Offline only** and click **Summarize page** → the
   digest comes back with a **cloud** badge.

### Getting Gemini Nano onto the machine

On-device inference needs Chrome 139+ on desktop. Check
`chrome://flags/#prompt-api-for-gemini-multimodal-input` is
enabled, and warm the model from the extension's **Prepare
on-device model** button (Chrome requires a user gesture before
the model can be created — that button is the gesture). The
download takes a few minutes and shows progress in the popup.

**Fallback for the demo:** if the machine has no Gemini Nano, the
SDK falls back to the cloud and the badge says **cloud**. That is
correct behaviour, not a failure — but for the video, show the
on-device path, because that is the point of the challenge.

#### Linux notes (verified on Arch/Omarchy, Chromium 158)

Gemini Nano *does* run on Linux Chrome — the Prompt API docs list
Linux as supported. Two gotchas we hit and solved:

1. **Use branded Google Chrome, not distro Chromium.** Chromium
   ships the feature code but the on-device model service crashes
   (SIGTRAP) when creating a session even with the right flags.
   Google Chrome stable works out of the box.
2. **Profile volume needs ~20 GB free.** The model manifest
   refuses to install below that. If your `$HOME` is small, point
   `--user-data-dir` at a bigger disk — `/tmp` on a tmpfs system
   will silently fail this check.
3. **GPU path needs free VRAM; CPU path always works.** Chrome
   picks a GPU backend when a Vulkan adapter is available. On a
   busy GPU it fails with `VK_ERROR_OUT_OF_DEVICE_MEMORY`; force
   the CPU backend instead:

   ```bash
   google-chrome --enable-features=OnDeviceModelForceCpuBackend,OnDeviceModelCpuBackend ...
   ```

   The CPU variant is a separate ~4 GB download and inference is
   slower, but it is fully local. `chrome://on-device-internals`
   (enable debug pages via `chrome://chrome-urls` first) shows
   manifest criteria, per-asset state, and per-use-case
   availability — invaluable when `LanguageModel.availability()`
   returns `"unavailable"` and you need to know why.

## Submission checklist

- [ ] Public repo with an **open source license file** visible in
      the About section (MIT is already in place; Apache is
      preferred but any OSS license is accepted).
- [ ] The repo **calls Firebase AI Logic at runtime** —
      `src/lib/ai/firebase.ts` imports `firebase/ai` and calls
      `getGenerativeModel(...)` / `initializeDeviceModel(...)`.
      Keep that file in the repo; do not move the AI code into a
      private submodule.
- [ ] A **≤3 minute** video, public on YouTube, in English or with
      English subtitles. Script below.
- [ ] The text description (draft below).
- [ ] A URL the judges can install: publish the built extension
      where it can be downloaded and link it with "Load
      unpacked" instructions — a GitHub release asset or a
      GitHub Pages download works:

      ```bash
      npm run build
      npm run zip    # → .output/citation-nexus-<version>-chrome.zip
      ```

      The `.output/` directory is gitignored, so the zip has to be
      uploaded somewhere public (a GitHub release is the
      simplest). Judges unzip it and load the folder via
      `chrome://extensions` → Developer mode → *Load unpacked*.
- [ ] Platform selected: **Web / Chrome**.
- [ ] Register on Devpost and submit before the deadline.

### Video script (3 minutes)

| Time | Shot |
|---|---|
| 0:00–0:25 | The page with citations highlighted; open the popup, show the findings list. |
| 0:25–1:10 | Click **Explain** on a citation → the answer appears with the **on-device** badge. Say: this ran on Gemini Nano, in the browser, the sentence never left the machine. |
| 1:10–1:40 | Toggle **Offline only**, click **Explain** again → still on-device, and the cloud digest button is disabled. Say: nothing can leave the device in this mode. |
| 1:40–2:20 | Turn the toggle off, click **Summarize page** → the digest comes back with the **cloud** badge. Say: the page is too long for the local model, so the cloud handles it — the SDK decided. |
| 2:20–2:50 | Show the code: `src/lib/ai/firebase.ts` — `InferenceMode.PREFER_ON_DEVICE`, `initializeDeviceModel`, `inferenceSource` badge. Show the routing table in `src/lib/ai/prompts.ts`. |
| 2:50–3:00 | End card: repo URL + "Chrome extension, on-device first, cloud when it matters." |

### Submission description (draft, English)

> **Citation Nexus — hybrid explanations for academic reading.**
>
> Citation Nexus is a Chrome extension that detects academic
> citations (arXiv, DOI, PubMed, GitHub) and science concepts on
> any page and highlights them for diagonal reading. This
> submission adds a hybrid AI layer built on Firebase AI Logic.
>
> When a reader clicks **Explain** on a highlighted citation, the
> extension asks the model to explain that reference *in the
> sentence it was found in*. The request is routed on-device
> first: Gemini Nano runs locally through Chrome's Prompt API, so
> the sentence never leaves the machine, the request costs
> nothing, and it works offline. When the device has no on-device
> model, Firebase AI Logic falls back to the cloud-hosted Gemini
> model — and the extension always labels the answer with a badge
> saying which one actually handled it.
>
> A second feature deliberately goes the other way: **Summarize
> page** digests the page's readable text. The on-device model
> cannot take that context (9,216 input tokens, single-turn), so
> this request always runs in the cloud. An **Offline only**
> toggle guarantees the privacy story: the on-device path is
> forced to stay local (failing loudly if Gemini Nano is absent)
> and the cloud feature is disabled rather than silently
> downgrading the user's choice.
>
> The routing policy lives in one pure, unit-tested module
> (`src/lib/ai/prompts.ts`), the Firebase SDK is isolated behind a
> dependency-injection seam (`src/lib/ai/client.ts`), and the
> scanner ships the sentence context each citation was found in,
> so the model always answers about the prose the reader is
> actually looking at.
>
> What was built during the submission period: the whole hybrid AI
> layer (Firebase AI Logic integration, App Check, on-device model
> warm-up, routing policy, the popup's AI panel, the offline-only
> guarantee, and the privacy-policy updates) — the scanner, the
> pattern registry and the local bridge were already there.
>
> Platform: Web / Chrome.

## Risks and fallbacks

- **No Gemini Nano on the demo machine.** The cloud fallback keeps
  the app working, but the on-device shot in the video is the
  one that matters. Install Gemini Nano on a Chrome 139+ desktop
  before recording, and record the on-device badge.
- **App Check rejects the request.** Use a registered debug token
  (accepted by the rules). If the token is missing, the popup
  says "App Check is not configured" — that is the custom
  provider in `src/lib/ai/firebase.ts` failing loudly.
- **Judge's machine has no Gemini Nano either.** They see the
  cloud badge. Say so in the description: the badge is the proof,
  not the latency.
- **Deadline.** Multi-platform (Android / iOS) would score better
  with the Grand Prize judges, but it does not fit the remaining
  time. Ship one polished Chrome platform.
