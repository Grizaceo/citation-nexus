import { describe, it, expect, vi } from "vitest";
import { AiError, HybridAiClient, classifyAiError, type AiDeps, type ModelHandle } from "./client";
import type { RouteMode } from "./prompts";

/** Fake model that records the prompts it was asked and the mode it
 *  was created with, and answers with a canned inference source.
 *  `source: null` simulates an SDK that reports no inferenceSource. */
function fakeDeps(opts: {
  source?: "on_device" | "in_cloud" | "ON_DEVICE" | "IN_CLOUD" | null;
  text?: string;
  fail?: Error;
  modes?: RouteMode[];
} = {}): { deps: AiDeps; prompts: string[]; modes: RouteMode[] } {
  const prompts: string[] = [];
  const modes: RouteMode[] = [];
  const deps: AiDeps = {
    async createModel(mode: RouteMode): Promise<ModelHandle> {
      modes.push(mode);
      return {
        async initializeDeviceModel() {
          /* no-op */
        },
        async generateContent(prompt: string) {
          if (opts.fail) throw opts.fail;
          prompts.push(prompt);
          return {
            text: opts.text ?? "an explanation",
            inferenceSource: opts.source === undefined ? "on_device" : opts.source,
          };
        },
      };
    },
  };
  return { deps, prompts, modes };
}

const request = {
  term: "arXiv:2401.01234",
  label: "arXiv ID",
  category: "citation",
  context: "A sentence with arXiv:2401.01234 in it.",
};

describe("HybridAiClient.explain", () => {
  it("issues the request in the on-device-first mode for a short context", async () => {
    const { deps, modes } = fakeDeps({ source: "on_device" });
    const client = new HybridAiClient(deps);
    const result = await client.explain(request, { offlineOnly: false });
    expect(modes[0]).toBe("prefer_on_device");
    expect(result.source).toBe("on-device");
    expect(result.mode).toBe("prefer_on_device");
    expect(result.text).toBe("an explanation");
  });

  it("reports the cloud when the SDK fell back", async () => {
    const { deps } = fakeDeps({ source: "in_cloud" });
    const client = new HybridAiClient(deps);
    const result = await client.explain(request, { offlineOnly: false });
    expect(result.source).toBe("cloud");
  });

  it("still understands the uppercase enum names from the docs", async () => {
    const onDevice = new HybridAiClient(fakeDeps({ source: "ON_DEVICE" }).deps);
    expect((await onDevice.explain(request, { offlineOnly: false })).source).toBe(
      "on-device"
    );
    const cloud = new HybridAiClient(fakeDeps({ source: "IN_CLOUD" }).deps);
    expect((await cloud.explain(request, { offlineOnly: false })).source).toBe(
      "cloud"
    );
  });

  it("reports 'unknown' — never a guess — when the SDK gives no inferenceSource", async () => {
    const { deps } = fakeDeps({ source: null });
    const client = new HybridAiClient(deps);
    const result = await client.explain(request, { offlineOnly: false });
    expect(result.source).toBe("unknown");
    expect(result.text).toBe("an explanation");
  });

  it("sends the prompt built from the request", async () => {
    const { deps, prompts } = fakeDeps();
    const client = new HybridAiClient(deps);
    await client.explain(request, { offlineOnly: false });
    expect(prompts[0]).toContain("arXiv:2401.01234");
    expect(prompts[0]).toContain("A sentence with arXiv:2401.01234 in it.");
  });

  it("never asks the cloud in offline-only mode", async () => {
    const { deps, modes } = fakeDeps();
    const client = new HybridAiClient(deps);
    await client.explain(request, { offlineOnly: true });
    expect(modes[0]).toBe("only_on_device");
    expect(modes).not.toContain("prefer_in_cloud");
    expect(modes).not.toContain("only_in_cloud");
  });

  it("does not retry in the cloud when on-device fails in offline-only mode", async () => {
    const { deps, modes } = fakeDeps({
      fail: new Error("on-device model not available"),
    });
    const client = new HybridAiClient(deps);
    await expect(
      client.explain(request, { offlineOnly: true })
    ).rejects.toBeInstanceOf(AiError);
    // Exactly one model was created, and it was the on-device-only one.
    expect(modes).toEqual(["only_on_device"]);
  });

  it("routes a long context to the cloud", async () => {
    const { deps, modes } = fakeDeps({ source: "in_cloud" });
    const client = new HybridAiClient(deps);
    await client.explain(
      { ...request, context: "x".repeat(2000) },
      { offlineOnly: false }
    );
    expect(modes[0]).toBe("prefer_in_cloud");
  });
});

describe("HybridAiClient.digest", () => {
  it("is cloud-only", async () => {
    const { deps, modes } = fakeDeps({ source: "in_cloud" });
    const client = new HybridAiClient(deps);
    const result = await client.digest("page text", "Title", {
      offlineOnly: false,
    });
    expect(modes[0]).toBe("only_in_cloud");
    expect(result.source).toBe("cloud");
  });

  it("refuses to run in offline-only mode", async () => {
    const { deps, prompts, modes } = fakeDeps();
    const client = new HybridAiClient(deps);
    await expect(
      client.digest("page text", "Title", { offlineOnly: true })
    ).rejects.toBeInstanceOf(AiError);
    // Nothing was sent, and no model was even created.
    expect(prompts).toHaveLength(0);
    expect(modes).toHaveLength(0);
  });
});

describe("HybridAiClient.prepareOnDevice", () => {
  it("reports download progress", async () => {
    const progress = vi.fn();
    const deps: AiDeps = {
      async createModel() {
        return {
          async initializeDeviceModel(cb: (p: number) => void) {
            cb(0.5);
            cb(1);
          },
          async generateContent() {
            return { text: "" };
          },
        };
      },
    };
    const client = new HybridAiClient(deps);
    await client.prepareOnDevice(progress);
    expect(progress).toHaveBeenCalledWith(0.5);
    expect(progress).toHaveBeenCalledWith(1);
  });

  it("asks for an on-device-only model so no cloud setup runs", async () => {
    const modes: string[] = [];
    const deps: AiDeps = {
      async createModel(mode) {
        modes.push(mode);
        return {
          async initializeDeviceModel() {},
          async generateContent() {
            return { text: "" };
          },
        };
      },
    };
    await new HybridAiClient(deps).prepareOnDevice(() => {});
    expect(modes).toEqual(["only_on_device"]);
  });
});

describe("classifyAiError", () => {
  it("keeps an AiError as-is", () => {
    const e = new AiError("boom", "network");
    expect(classifyAiError(e)).toBe(e);
  });

  it("recognises App Check failures", () => {
    expect(classifyAiError(new Error("App Check failed")).kind).toBe("app_check");
  });

  it("recognises network failures", () => {
    expect(classifyAiError(new Error("Failed to fetch")).kind).toBe("network");
  });

  it("recognises a missing on-device model", () => {
    expect(classifyAiError(new Error("on-device model not available")).kind).toBe(
      "no_on_device"
    );
  });

  it("falls back to unknown", () => {
    expect(classifyAiError(new Error("something else")).kind).toBe("unknown");
  });
});

describe("HybridAiClient.explainPassage", () => {
  const passage = {
    text: "The selected passage about transformers and attention.",
    pageTitle: "A paper",
  };

  it("issues the request in the on-device-first mode for a short selection", async () => {
    const { deps, modes, prompts } = fakeDeps({ source: "on_device" });
    const client = new HybridAiClient(deps);
    const result = await client.explainPassage(passage, { offlineOnly: false });
    expect(modes[0]).toBe("prefer_on_device");
    expect(result.source).toBe("on-device");
    expect(prompts[0]).toContain("The selected passage about transformers");
  });

  it("routes a long selection to the cloud", async () => {
    const { deps, modes } = fakeDeps({ source: "in_cloud" });
    const client = new HybridAiClient(deps);
    const result = await client.explainPassage(
      { text: "x".repeat(2_000) },
      { offlineOnly: false }
    );
    expect(modes[0]).toBe("prefer_in_cloud");
    expect(result.source).toBe("cloud");
  });

  it("reports no_on_device when offline-only and the model is missing", async () => {
    const { deps } = fakeDeps({
      fail: new Error("on-device model not available"),
    });
    const client = new HybridAiClient(deps);
    await expect(
      client.explainPassage(passage, { offlineOnly: true })
    ).rejects.toMatchObject({ kind: "no_on_device" });
  });
});
