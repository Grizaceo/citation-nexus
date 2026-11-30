// Citation Nexus — Hybrid AI client
//
// Thin, dependency-injected wrapper around the Firebase AI Logic
// hybrid model. The Firebase SDK lives behind the `AiDeps` seam, so:
//
//   - the popup wires the real Firebase implementation (firebase.ts)
//   - the unit tests wire a fake and assert on routing, prompts, and
//     the on-device / cloud badge — no network, no SDK, no DOM.
//
// The client is deliberately *stateless* between calls: each request
// picks a mode, issues one prompt, and reports back where the answer
// actually came from (the SDK tells us via `inferenceSource`).

import {
  buildDigestPrompt,
  buildExplainPrompt,
  buildPassagePrompt,
  chooseDigestMode,
  chooseExplainMode,
  choosePassageMode,
  toInferenceSource,
  type ExplainRequest,
  type InferenceSource,
  type PassageExplainRequest,
  type RouteMode,
  type RoutingDecision,
  type RoutingOptions,
} from "./prompts";

/** What the model gave back. Mirrors the SDK's response shape. */
export interface AiResponse {
  text: string;
  /** "ON_DEVICE" | "IN_CLOUD" — present since JS SDK v12.5.0. */
  inferenceSource?: string | null;
}

/** The subset of `GenerativeModel` this app uses. */
export interface ModelHandle {
  /** Downloads / warms the on-device model. Must be called after a
   *  user gesture — the Chrome Prompt API requires it. */
  initializeDeviceModel(onProgress: (progress: number) => void): Promise<void>;
  generateContent(prompt: string): Promise<AiResponse>;
}

/** The seam between this app and the Firebase SDK. */
export interface AiDeps {
  createModel(mode: RouteMode): Promise<ModelHandle>;
}

export interface AiResult {
  text: string;
  /** Where the answer was produced. */
  source: InferenceSource;
  /** The mode the request was issued with. */
  mode: RouteMode;
  /** Why that mode was chosen — shown to the user in the popup. */
  reason: string;
}

export class AiError extends Error {
  constructor(
    message: string,
    readonly kind:
      | "not_configured"
      | "no_on_device"
      | "network"
      | "app_check"
      | "unknown"
  ) {
    super(message);
    this.name = "AiError";
  }
}

/**
 * Classify a failure so the popup can say something useful instead of
 * dumping a stack trace on the user.
 *
 * The interesting one is "no_on_device": in offline-only mode the
 * on-device model may simply not be installed on this machine, and
 * the honest answer is "this device has no Gemini Nano" — NOT a
 * silent fallback to the cloud, which would break the promise the
 * mode makes.
 */
export function classifyAiError(err: unknown): AiError {
  if (err instanceof AiError) return err;
  const msg = err instanceof Error ? err.message : String(err);
  const lower = msg.toLowerCase();
  if (
    lower.includes("app check") ||
    lower.includes("appcheck") ||
    lower.includes("attestation")
  ) {
    return new AiError(msg, "app_check");
  }
  if (
    lower.includes("network") ||
    lower.includes("failed to fetch") ||
    lower.includes("offline")
  ) {
    return new AiError(msg, "network");
  }
  if (
    lower.includes("on-device") ||
    lower.includes("on device") ||
    lower.includes("not available") ||
    lower.includes("unavailable")
  ) {
    return new AiError(msg, "no_on_device");
  }
  return new AiError(msg, "unknown");
}

export class HybridAiClient {
  constructor(private readonly deps: AiDeps) {}

  /**
   * Warm the on-device model. Chrome's Prompt API requires a user
   * gesture before the model may be created, so this must be called
   * from a click handler — the popup's "Prepare on-device model"
   * button does exactly that.
   *
   * The progress callback receives a 0..1 fraction.
   *
   * Uses `only_on_device`: preparing the local model has nothing to do
   * with the cloud, so it must not attach App Check (network traffic)
   * — that matters in offline-only mode. It also makes the SDK throw
   * when Gemini Nano is unavailable instead of silently reporting
   * success, as it does in the `prefer_*` modes.
   */
  async prepareOnDevice(
    onProgress: (progress: number) => void
  ): Promise<void> {
    try {
      const model = await this.deps.createModel("only_on_device");
      await model.initializeDeviceModel(onProgress);
    } catch (err) {
      throw classifyAiError(err);
    }
  }

  /**
   * Explain a citation / concept in the sentence it was found in.
   *
   * Short context runs on-device when Gemini Nano is available and
   * silently falls back to the cloud when it isn't (that fallback is
   * the SDK's job — we only choose the preferred mode). Long context
   * goes straight to the cloud.
   */
  async explain(
    req: ExplainRequest,
    opts: RoutingOptions
  ): Promise<AiResult> {
    const decision: RoutingDecision = chooseExplainMode(req, opts);
    return this.run(decision, buildExplainPrompt(req));
  }

  /**
   * Explain a passage the user selected on the page. Same routing
   * policy as explain(): short selections prefer on-device, long
   * ones go to the cloud, offline-only forces on-device.
   */
  async explainPassage(
    req: PassageExplainRequest,
    opts: RoutingOptions
  ): Promise<AiResult> {
    const decision = choosePassageMode(req, opts);
    return this.run(decision, buildPassagePrompt(req));
  }

  /**
   * Digest the page. Always cloud-side — the input is too long for
   * the on-device model. Blocked entirely in offline-only mode.
   */
  async digest(
    excerpt: string,
    pageTitle: string | undefined,
    opts: RoutingOptions
  ): Promise<AiResult> {
    const decision = chooseDigestMode(opts);
    if (decision.blocked) {
      throw new AiError(decision.reason, "unknown");
    }
    return this.run(decision, buildDigestPrompt(excerpt, pageTitle));
  }

  /** Shared request path: pick the mode, ask the model, report the
   *  source the SDK actually used. */
  private async run(
    decision: RoutingDecision,
    prompt: string
  ): Promise<AiResult> {
    let response: AiResponse;
    try {
      const model = await this.deps.createModel(decision.mode);
      response = await model.generateContent(prompt);
    } catch (err) {
      throw classifyAiError(err);
    }
    return {
      text: response.text,
      source: toInferenceSource(response.inferenceSource),
      mode: decision.mode,
      reason: decision.reason,
    };
  }
}
