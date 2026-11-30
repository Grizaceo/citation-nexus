// Citation Nexus — Firebase configuration resolution
//
// Where does the Firebase web config come from?
//
//   1. chrome.storage.local override — the user pastes their config
//      JSON into the Options page. Nothing secret lives in git, and
//      a reviewer can run the extension against their own project.
//
//   2. Build-time env vars (VITE_FIREBASE_*) — baked into the
//      published build. This is how the hackathon submission build
//      ships: the judge installs the hosted extension and it works
//      out of the box against our project.
//
//   3. Nothing → the AI section reports "not configured" and the rest
//      of the extension keeps working. The AI feature is opt-in, so
//      a missing config must never break the scanner.
//
// SECURITY NOTE: the App Check *debug token* is a secret. It is
// deliberately NOT committed to the repo (the config file and the
// .env are gitignored). The hackathon rules accept debug tokens in
// submissions, so the published build carries one — but only the
// built artifact, never the source tree.

export interface NexusFirebaseConfig {
  apiKey: string;
  /** Optional: defaults to `<projectId>.firebaseapp.com`. */
  authDomain: string;
  projectId: string;
  storageBucket?: string;
  messagingSenderId?: string;
  appId: string;
  /** App Check debug token. Never commit this. */
  appCheckDebugToken?: string;
  /** reCAPTCHA Enterprise site key — the production attestation path. */
  appCheckSiteKey?: string;
}

/** chrome.storage.local key holding the user-supplied config JSON. */
export const FIREBASE_CONFIG_STORAGE_KEY = "nx.firebase.config.v1";

/** Read a Firebase config out of an env bag (`import.meta.env`). */
export function firebaseConfigFromEnv(
  env: Record<string, unknown>
): Partial<NexusFirebaseConfig> {
  const pick = (key: string): string | undefined => {
    const v = env[key];
    return typeof v === "string" && v.length > 0 ? v : undefined;
  };
  return {
    apiKey: pick("VITE_FIREBASE_API_KEY"),
    authDomain: pick("VITE_FIREBASE_AUTH_DOMAIN"),
    projectId: pick("VITE_FIREBASE_PROJECT_ID"),
    storageBucket: pick("VITE_FIREBASE_STORAGE_BUCKET"),
    messagingSenderId: pick("VITE_FIREBASE_MESSAGING_SENDER_ID"),
    appId: pick("VITE_FIREBASE_APP_ID"),
    appCheckDebugToken: pick("VITE_FIREBASE_APPCHECK_DEBUG_TOKEN"),
    appCheckSiteKey: pick("VITE_FIREBASE_APPCHECK_SITE_KEY"),
  };
}

/** Read a Firebase config out of an arbitrary stored value. Tolerates
 *  the JSON object the Options page stores. */
export function firebaseConfigFromStorage(
  raw: unknown
): Partial<NexusFirebaseConfig> {
  if (!raw || typeof raw !== "object") return {};
  const o = raw as Record<string, unknown>;
  const pick = (key: string): string | undefined => {
    const v = o[key];
    return typeof v === "string" && v.length > 0 ? v : undefined;
  };
  return {
    apiKey: pick("apiKey"),
    authDomain: pick("authDomain"),
    projectId: pick("projectId"),
    storageBucket: pick("storageBucket"),
    messagingSenderId: pick("messagingSenderId"),
    appId: pick("appId"),
    appCheckDebugToken: pick("appCheckDebugToken"),
    appCheckSiteKey: pick("appCheckSiteKey"),
  };
}

/** Merge config layers, later layers winning. Returns null when the
 *  result is not usable (missing apiKey / projectId / appId).
 *
 *  Fields are merged one by one only WITHIN a Firebase project. A layer
 *  that names a different `projectId` replaces everything before it:
 *  otherwise a user who pastes their own project's config into the
 *  Options page would silently inherit the build's App Check debug
 *  token (or site key, bucket, sender id) — sending the build's secret
 *  to their project and getting App Check failures that are hard to
 *  explain. */
export function mergeFirebaseConfig(
  ...layers: Array<Partial<NexusFirebaseConfig> | undefined>
): NexusFirebaseConfig | null {
  let merged: Partial<NexusFirebaseConfig> = {};
  for (const layer of layers) {
    if (!layer) continue;
    if (layer.projectId && merged.projectId && layer.projectId !== merged.projectId) {
      merged = {};
    }
    for (const [k, v] of Object.entries(layer)) {
      if (typeof v === "string" && v.length > 0) {
        (merged as Record<string, string>)[k] = v;
      }
    }
  }
  if (!merged.apiKey || !merged.projectId || !merged.appId) return null;
  return {
    apiKey: merged.apiKey,
    authDomain: merged.authDomain ?? "",
    projectId: merged.projectId,
    appId: merged.appId,
    ...(merged.storageBucket ? { storageBucket: merged.storageBucket } : {}),
    ...(merged.messagingSenderId
      ? { messagingSenderId: merged.messagingSenderId }
      : {}),
    ...(merged.appCheckDebugToken
      ? { appCheckDebugToken: merged.appCheckDebugToken }
      : {}),
    ...(merged.appCheckSiteKey
      ? { appCheckSiteKey: merged.appCheckSiteKey }
      : {}),
  };
}

/** Is this config good enough to talk to Firebase AI Logic?
 *
 *  Same rule as `mergeFirebaseConfig`: apiKey, projectId and appId.
 *  `authDomain` is optional — the client derives
 *  `<projectId>.firebaseapp.com` when it is absent — so requiring it
 *  here made the Options page reject configs the popup accepts. */
export function isFirebaseConfigComplete(
  cfg: Partial<NexusFirebaseConfig> | null | undefined
): boolean {
  return Boolean(cfg && cfg.apiKey && cfg.projectId && cfg.appId);
}
