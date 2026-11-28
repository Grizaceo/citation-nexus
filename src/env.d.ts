// Ambient Chrome / WXT types
/// <reference types="chrome" />
declare module "*.css" {
  const content: string;
  export default content;
}

// Build-time configuration for Firebase AI Logic. Vite only exposes
// `VITE_`-prefixed variables to client code, and the values are
// inlined into the bundle at build time. The App Check debug token
// is the only sensitive one — it lives in `.env`, which is
// gitignored, and never in the source tree.
interface ImportMetaEnv {
  readonly VITE_FIREBASE_API_KEY?: string;
  readonly VITE_FIREBASE_AUTH_DOMAIN?: string;
  readonly VITE_FIREBASE_PROJECT_ID?: string;
  readonly VITE_FIREBASE_STORAGE_BUCKET?: string;
  readonly VITE_FIREBASE_MESSAGING_SENDER_ID?: string;
  readonly VITE_FIREBASE_APP_ID?: string;
  readonly VITE_FIREBASE_APPCHECK_DEBUG_TOKEN?: string;
  readonly VITE_FIREBASE_APPCHECK_SITE_KEY?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
