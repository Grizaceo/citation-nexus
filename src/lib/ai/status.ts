// Citation Nexus — AI status chip mapping
//
// The popup's AI section shows a small chip that tells the user what
// just happened: "on-device", "cloud", "ready", "error", "off".
//
// The mapping lives here, outside the popup, because the popup module
// is DOM-bound (it reads `document.getElementById` at import time)
// and therefore not unit-testable. This is the part that actually
// has a bug worth testing: the chip used to claim "on-device" for
// every source that wasn't "cloud", so a response whose source the
// SDK didn't report was shown as if it had been produced locally.
//
// The rule the chip follows: never claim a source we cannot see.
// "unknown" means the SDK didn't tell us, and we say so.

import type { InferenceSource } from "./prompts";

/** The chip states the popup can paint. Mirrors the
 *  `[data-status="…"]` selectors in popup/style.css. */
export type StatusKind = "off" | "ready" | "on-device" | "cloud" | "error";

export interface StatusState {
  /** Value for the chip's `data-status` attribute. */
  kind: StatusKind;
  /** Text shown inside the chip. */
  text: string;
}

/**
 * Map an inference source to the chip state that describes it.
 *
 * - "on-device" → the green on-device chip.
 * - "cloud"     → the blue cloud chip.
 * - "unknown"   → a neutral "ready" chip reading "source unknown".
 *   We deliberately do NOT fall back to "on-device": an unreported
 *   source might well have been the cloud, and showing it as local
 *   would tell the user their page text stayed on the machine when
 *   it may not have.
 */
export function statusForSource(source: InferenceSource): StatusState {
  switch (source) {
    case "on-device":
      return { kind: "on-device", text: "on-device" };
    case "cloud":
      return { kind: "cloud", text: "cloud" };
    default:
      return { kind: "ready", text: "source unknown" };
  }
}
