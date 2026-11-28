// Citation Nexus — Firebase AI Logic wiring
//
// The only file that imports the Firebase SDK. Everything else in
// `src/lib/ai/` talks to the `AiDeps` seam, which keeps the unit
// tests free of the SDK.
//
// What this module does:
//
//   1. Initializes the Firebase web app from the resolved config.
//   2. Initializes App Check — the debug provider when a debug token
//      is configured (accepted for hackathon submissions), the
//      reCAPTCHA Enterprise provider otherwise.
//   3. Creates the hybrid generative model for a given inference mode
//      and adapts it to the `ModelHandle` interface.
//
// Docs:
//   - https://firebase.google.com/docs/ai-logic/hybrid
//   - https://firebase.google.com/docs/ai-logic/hybrid/web/get-started
//   - https://firebase.google.com/docs/ai-logic/hybrid/web/configuration-options

import { getAI, getGenerativeModel, GoogleAIBackend, InferenceMode } from "firebase/ai";
import { getApp, getApps, initializeApp, type FirebaseOptions } from "firebase/app";
import {
  initializeAppCheck,
  CustomProvider,
  ReCaptchaEnterpriseProvider,
  type AppCheckOptions,
} from "firebase/app-check";

import type { AiDeps, ModelHandle } from "./client";
import type { NexusFirebaseConfig } from "./config";
import type { RouteMode } from "./prompts";

/** Firebase's enum values, keyed by our own mode names. */
const MODE_MAP: Record<RouteMode, InferenceMode> = {
  prefer_on_device: InferenceMode.PREFER_ON_DEVICE,
  only_on_device: InferenceMode.ONLY_ON_DEVICE,
  prefer_in_cloud: InferenceMode.PREFER_IN_CLOUD,
  only_in_cloud: InferenceMode.ONLY_IN_CLOUD,
};

/** App Check can only be initialized once per JS context (the popup
 *  page is a fresh context on every open, so this guard is per-page,
 *  not per-extension). */
let appCheckInitialized = false;

/**
 * Build the Firebase web options from our config.
 *
 * `authDomain` and `storageBucket` are optional for the AI Logic
 * path, but we pass them when present so the same config can also
 * drive Firestore / Storage later without a second setup.
 */
function toFirebaseOptions(config: NexusFirebaseConfig): FirebaseOptions {
  return {
    apiKey: config.apiKey,
    authDomain: config.authDomain || `${config.projectId}.firebaseapp.com`,
    projectId: config.projectId,
    ...(config.storageBucket ? { storageBucket: config.storageBucket } : {}),
    ...(config.messagingSenderId
      ? { messagingSenderId: config.messagingSenderId }
      : {}),
    appId: config.appId,
  };
}

/**
 * The App Check provider.
 *
 * - With a debug token: the SDK swaps in its debug provider as soon
 *   as `self.FIREBASE_APPCHECK_DEBUG_TOKEN` is set (to the token
 *   string), so the provider we hand over is never actually used. We
 *   still pass a real one so the types line up.
 * - With a site key: reCAPTCHA Enterprise, the production path.
 * - With neither: a stub provider that fails loudly on first use.
 */
function providerFor(siteKey?: string): AppCheckOptions["provider"] {
  if (siteKey) return new ReCaptchaEnterpriseProvider(siteKey);
  // No site key: a custom provider that fails loudly on first use,
  // so the user sees "App Check is not configured" instead of a
  // cryptic 401 from the Gemini endpoint.
  return new CustomProvider({
    getToken: async () => {
      throw new Error(
        "App Check is not configured: add a debug token or a reCAPTCHA Enterprise site key."
      );
    },
  });
}

/**
 * Create the Firebase-backed dependencies for the hybrid client.
 *
 * The model instances are cached per inference mode: the SDK docs
 * recommend reusing a `GenerativeModel` for its lifetime, and
 * re-creating one on every click would re-read the configuration
 * each time.
 */
export async function createFirebaseDeps(
  config: NexusFirebaseConfig
): Promise<AiDeps> {
  const app = getApps().length > 0 ? getApp() : initializeApp(toFirebaseOptions(config));

  if (!appCheckInitialized) {
    // The debug provider is opt-in via this global; it must be set
    // BEFORE initializeAppCheck() runs. Passing the token STRING makes
    // the SDK use that exact token (the one registered in the Firebase
    // console). Passing `true` would make it mint a new, unregistered
    // token and every request would fail App Check.
    if (config.appCheckDebugToken) {
      (
        self as unknown as { FIREBASE_APPCHECK_DEBUG_TOKEN: string | boolean }
      ).FIREBASE_APPCHECK_DEBUG_TOKEN = config.appCheckDebugToken;
    }
    initializeAppCheck(app, {
      provider: providerFor(config.appCheckSiteKey),
      isTokenAutoRefreshEnabled: true,
    });
    appCheckInitialized = true;
  }

  const ai = getAI(app, { backend: new GoogleAIBackend() });
  const cache = new Map<RouteMode, ModelHandle>();

  return {
    async createModel(mode: RouteMode): Promise<ModelHandle> {
      const cached = cache.get(mode);
      if (cached) return cached;

      const model = getGenerativeModel(ai, { mode: MODE_MAP[mode] });
      const handle: ModelHandle = {
        async initializeDeviceModel(onProgress: (progress: number) => void) {
          await model.initializeDeviceModel(onProgress);
        },
        async generateContent(prompt: string) {
          const result = await model.generateContent(prompt);
          const response = result.response as {
            text: () => string;
            inferenceSource?: string;
          };
          return {
            text: response.text(),
            inferenceSource: response.inferenceSource ?? null,
          };
        },
      };
      cache.set(mode, handle);
      return handle;
    },
  };
}
