// Tests for the Firebase wiring's network discipline.
//
// The SDK is mocked: what matters here is WHEN App Check is attached,
// because initializing it is network traffic (a token exchange, or the
// reCAPTCHA Enterprise script). Offline-only mode promises that nothing
// leaves the device, so the on-device path must never touch App Check.

import { beforeEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({
  initializeAppCheck: [] as Array<{ app: string; options: unknown }>,
  getAI: [] as string[],
  apps: [] as Array<{ name: string }>,
}));

vi.mock("firebase/app", () => ({
  getApps: () => calls.apps,
  initializeApp: (_options: unknown, name = "[DEFAULT]") => {
    const app = { name };
    calls.apps.push(app);
    return app;
  },
}));

vi.mock("firebase/app-check", () => ({
  initializeAppCheck: (app: { name: string }, options: unknown) => {
    calls.initializeAppCheck.push({ app: app.name, options });
  },
  CustomProvider: class {
    constructor(public opts: unknown) {}
  },
  ReCaptchaEnterpriseProvider: class {
    constructor(public siteKey: string) {}
  },
}));

vi.mock("firebase/ai", () => ({
  GoogleAIBackend: class {},
  InferenceMode: {
    PREFER_ON_DEVICE: "prefer_on_device",
    ONLY_ON_DEVICE: "only_on_device",
    PREFER_IN_CLOUD: "prefer_in_cloud",
    ONLY_IN_CLOUD: "only_in_cloud",
  },
  getAI: (app: { name: string }) => {
    calls.getAI.push(app.name);
    return { app };
  },
  getGenerativeModel: () => ({
    initializeDeviceModel: async () => {},
    generateContent: async () => ({
      response: { text: () => "ok", inferenceSource: "on_device" },
    }),
  }),
}));

const CONFIG = {
  apiKey: "k",
  authDomain: "p.firebaseapp.com",
  projectId: "p",
  appId: "a",
  appCheckDebugToken: "debug-token",
};

async function freshModule() {
  vi.resetModules();
  return import("./firebase");
}

beforeEach(() => {
  calls.initializeAppCheck.length = 0;
  calls.getAI.length = 0;
  calls.apps.length = 0;
});

describe("createFirebaseDeps", () => {
  it("does not attach App Check when the deps are created", async () => {
    const { createFirebaseDeps } = await freshModule();
    await createFirebaseDeps(CONFIG);
    expect(calls.initializeAppCheck).toHaveLength(0);
    expect(calls.getAI).toHaveLength(0);
  });

  it("never attaches App Check on the on-device-only path", async () => {
    const { createFirebaseDeps } = await freshModule();
    const deps = await createFirebaseDeps(CONFIG);
    const model = await deps.createModel("only_on_device");
    await model.initializeDeviceModel(() => {});
    await model.generateContent("hi");
    expect(calls.initializeAppCheck).toHaveLength(0);
    // Served by a dedicated app, not the default (cloud) one.
    expect(calls.getAI).toEqual(["nexus-on-device"]);
  });

  it("attaches App Check once, without auto-refresh, before the first cloud-capable model", async () => {
    const { createFirebaseDeps } = await freshModule();
    const deps = await createFirebaseDeps(CONFIG);
    await deps.createModel("prefer_on_device");
    await deps.createModel("prefer_in_cloud");
    expect(calls.initializeAppCheck).toHaveLength(1);
    expect(calls.initializeAppCheck[0]?.app).toBe("[DEFAULT]");
    expect(calls.initializeAppCheck[0]?.options).toMatchObject({
      isTokenAutoRefreshEnabled: false,
    });
    expect(calls.getAI).toEqual(["[DEFAULT]"]);
  });

  it("reuses the default app when only the on-device app exists yet", async () => {
    const { createFirebaseDeps } = await freshModule();
    const deps = await createFirebaseDeps(CONFIG);
    await deps.createModel("only_on_device");
    await deps.createModel("prefer_on_device");
    expect(calls.apps.map((a) => a.name)).toEqual([
      "nexus-on-device",
      "[DEFAULT]",
    ]);
  });
});
