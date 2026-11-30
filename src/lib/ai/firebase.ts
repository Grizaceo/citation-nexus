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
//      reCAPTCHA Enterprise provider otherwise. Lazily: only before
//      the first request that may reach the cloud, never in
//      offline-only mode.
//   3. Creates the hybrid generative model for a given inference mode
//      and adapts it to the `ModelHandle` interface.
//
// Docs:
//   - https://firebase.google.com/docs/ai-logic/hybrid
//   - https://firebase.google.com/docs/ai-logic/hybrid/web/get-started
//   - https://firebase.google.com/docs/ai-logic/hybrid/web/configuration-options

import {
  getAI,
  getGenerativeModel,
  GoogleAIBackend,
  InferenceMode,
  type AI,
} from "firebase/ai";
import {
  getApps,
  initializeApp,
  type FirebaseApp,
  type FirebaseOptions,
} from "firebase/app";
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
 * Name of the secondary Firebase app used for on-device-only requests.
 *
 * App Check has to be initialized BEFORE `getAI()` on an app — the AI
 * service reads it once, at construction. But initializing App Check
 * is itself network traffic (a token exchange with
 * content-firebaseappcheck.googleapis.com, or the reCAPTCHA Enterprise
 * script from www.google.com). Offline-only mode must not cause any of
 * that, so the `only_on_device` path gets its own app instance that
 * never has App Check attached: it only ever talks to Chrome's
 * built-in model, which needs no token.
 */
const ON_DEVICE_APP_NAME = "nexus-on-device";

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

/** The default app if it exists, otherwise a fresh one. Looked up by
 *  name: `getApps().length > 0` is not enough because the on-device
 *  app may be the only one initialized so far. */
function appNamed(options: FirebaseOptions, name?: string): FirebaseApp {
  const wanted = name ?? "[DEFAULT]";
  const existing = getApps().find((a) => a.name === wanted);
  if (existing) return existing;
  return name ? initializeApp(options, name) : initializeApp(options);
}

/**
 * Attach App Check to the cloud app. Runs at most once per page, and
 * only right before the first request that may reach the cloud.
 *
 * `isTokenAutoRefreshEnabled: false` keeps the SDK from fetching (and
 * then periodically refreshing) a token in the background: a token is
 * requested only when a cloud request actually needs one.
 */
function ensureAppCheck(app: FirebaseApp, config: NexusFirebaseConfig): void {
  if (appCheckInitialized) return;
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
    isTokenAutoRefreshEnabled: false,
  });
  appCheckInitialized = true;
}

/**
 * Create the Firebase-backed dependencies for the hybrid client.
 *
 * Creating the deps performs no network I/O: it only registers the
 * Firebase app (a synchronous, in-memory step). App Check and the
 * cloud-capable AI instance are created lazily by `createModel()` the
 * first time a mode other than `only_on_device` is requested, so a
 * popup opened in offline-only mode never contacts Google.
 *
 * The model instances are cached per inference mode: the SDK docs
 * recommend reusing a `GenerativeModel` for its lifetime, and
 * re-creating one on every click would re-read the configuration
 * each time.
 */
export async function createFirebaseDeps(
  config: NexusFirebaseConfig
): Promise<AiDeps> {
  const options = toFirebaseOptions(config);
  const cache = new Map<RouteMode, ModelHandle>();
  let cloudAi: AI | null = null;
  let onDeviceAi: AI | null = null;

  function aiFor(mode: RouteMode): AI {
    if (mode === "only_on_device") {
      if (!onDeviceAi) {
        onDeviceAi = getAI(appNamed(options, ON_DEVICE_APP_NAME), {
          backend: new GoogleAIBackend(),
        });
      }
      return onDeviceAi;
    }
    if (!cloudAi) {
      const app = appNamed(options);
      ensureAppCheck(app, config);
      cloudAi = getAI(app, { backend: new GoogleAIBackend() });
    }
    return cloudAi;
  }

  return {
    async createModel(mode: RouteMode): Promise<ModelHandle> {
      const cached = cache.get(mode);
      if (cached) return cached;

      const model = getGenerativeModel(aiFor(mode), { mode: MODE_MAP[mode] });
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
