import { describe, it, expect, vi } from "vitest";
import { AiError, HybridAiClient, classifyAiError, type AiDeps, type ModelHandle } from "./client";
import type { RouteMode } from "./prompts";

/** Fake model that records the prompts it was asked and the mode it
 *  was created with, and answers with a canned inference source. */
function fakeDeps(opts: {
  source?: "ON_DEVICE" | "IN_CLOUD";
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
            inferenceSource: opts.source ?? "ON_DEVICE",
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
    const { deps, modes } = fakeDeps({ source: "ON_DEVICE" });
    const client = new HybridAiClient(deps);
    const result = await client.explain(request, { offlineOnly: false });
    expect(modes[0]).toBe("prefer_on_device");
    expect(result.source).toBe("on-device");
    expect(result.mode).toBe("prefer_on_device");
    expect(result.text).toBe("an explanation");
  });

  it("reports the cloud when the SDK fell back", async () => {
    const { deps } = fakeDeps({ source: "IN_CLOUD" });
    const client = new HybridAiClient(deps);
    const result = await client.explain(request, { offlineOnly: false });
    expect(result.source).toBe("cloud");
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
  });

  it("routes a long context to the cloud", async () => {
    const { deps, modes } = fakeDeps({ source: "IN_CLOUD" });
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
    const { deps, modes } = fakeDeps({ source: "IN_CLOUD" });
    const client = new HybridAiClient(deps);
    const result = await client.digest("page text", "Title", {
      offlineOnly: false,
    });
    expect(modes[0]).toBe("only_in_cloud");
    expect(result.source).toBe("cloud");
  });

  it("refuses to run in offline-only mode", async () => {
    const { deps, prompts } = fakeDeps();
    const client = new HybridAiClient(deps);
    await expect(
      client.digest("page text", "Title", { offlineOnly: true })
    ).rejects.toBeInstanceOf(AiError);
    // Nothing was sent.
    expect(prompts).toHaveLength(0);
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
