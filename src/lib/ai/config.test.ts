import { describe, it, expect } from "vitest";
import {
  firebaseConfigFromEnv,
  firebaseConfigFromStorage,
  isFirebaseConfigComplete,
  mergeFirebaseConfig,
} from "./config";

const COMPLETE = {
  apiKey: "key",
  authDomain: "proj.firebaseapp.com",
  projectId: "proj",
  appId: "app",
};

describe("firebaseConfigFromEnv", () => {
  it("reads the VITE_-prefixed variables", () => {
    const cfg = firebaseConfigFromEnv({
      VITE_FIREBASE_API_KEY: "key",
      VITE_FIREBASE_PROJECT_ID: "proj",
      VITE_FIREBASE_APP_ID: "app",
      VITE_FIREBASE_APPCHECK_DEBUG_TOKEN: "debug-token",
    });
    expect(cfg.apiKey).toBe("key");
    expect(cfg.projectId).toBe("proj");
    expect(cfg.appId).toBe("app");
    expect(cfg.appCheckDebugToken).toBe("debug-token");
  });

  it("ignores empty and non-string values", () => {
    const cfg = firebaseConfigFromEnv({
      VITE_FIREBASE_API_KEY: "",
      VITE_FIREBASE_PROJECT_ID: 42,
    });
    expect(cfg.apiKey).toBeUndefined();
    expect(cfg.projectId).toBeUndefined();
  });
});

describe("firebaseConfigFromStorage", () => {
  it("reads a pasted Firebase web config object", () => {
    const cfg = firebaseConfigFromStorage({
      apiKey: "key",
      authDomain: "proj.firebaseapp.com",
      projectId: "proj",
      appId: "app",
      storageBucket: "proj.appspot.com",
    });
    expect(cfg.apiKey).toBe("key");
    expect(cfg.storageBucket).toBe("proj.appspot.com");
  });

  it("tolerates junk", () => {
    expect(firebaseConfigFromStorage(null)).toEqual({});
    expect(firebaseConfigFromStorage("nope")).toEqual({});
    expect(firebaseConfigFromStorage(7)).toEqual({});
  });
});

describe("mergeFirebaseConfig", () => {
  it("merges layers, later ones winning", () => {
    const merged = mergeFirebaseConfig(
      { apiKey: "env", projectId: "p", appId: "a" },
      { apiKey: "stored" }
    );
    expect(merged?.apiKey).toBe("stored");
    expect(merged?.projectId).toBe("p");
  });

  it("returns null when a required field is missing", () => {
    expect(mergeFirebaseConfig({ apiKey: "k" })).toBeNull();
    expect(mergeFirebaseConfig({ apiKey: "k", projectId: "p" })).toBeNull();
  });

  it("ignores empty strings", () => {
    const merged = mergeFirebaseConfig(
      { apiKey: "k", projectId: "p", appId: "a", authDomain: "x" },
      { apiKey: "" }
    );
    expect(merged?.apiKey).toBe("k");
  });
});

describe("isFirebaseConfigComplete", () => {
  it("requires apiKey, projectId and appId", () => {
    expect(isFirebaseConfigComplete(COMPLETE)).toBe(true);
    expect(isFirebaseConfigComplete({ ...COMPLETE, appId: undefined })).toBe(false);
    expect(isFirebaseConfigComplete(null)).toBe(false);
  });

  it("agrees with mergeFirebaseConfig: authDomain is optional", () => {
    const noDomain = { ...COMPLETE, authDomain: undefined };
    expect(isFirebaseConfigComplete(noDomain)).toBe(true);
    expect(mergeFirebaseConfig(noDomain)).not.toBeNull();
  });
});

describe("mergeFirebaseConfig — project boundaries", () => {
  const build = {
    apiKey: "build-key",
    projectId: "build-project",
    appId: "build-app",
    appCheckDebugToken: "build-debug-token",
    storageBucket: "build-bucket",
  };

  it("a stored config for another project does not inherit the build's secrets", () => {
    const merged = mergeFirebaseConfig(build, {
      apiKey: "my-key",
      projectId: "my-project",
      appId: "my-app",
    });
    expect(merged?.projectId).toBe("my-project");
    expect(merged?.appCheckDebugToken).toBeUndefined();
    expect(merged?.storageBucket).toBeUndefined();
  });

  it("a partial override for the same project still merges field by field", () => {
    const merged = mergeFirebaseConfig(build, {
      projectId: "build-project",
      appCheckSiteKey: "my-site-key",
    });
    expect(merged?.apiKey).toBe("build-key");
    expect(merged?.appCheckSiteKey).toBe("my-site-key");
  });
});
