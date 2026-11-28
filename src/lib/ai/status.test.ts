import { describe, it, expect } from "vitest";
import { statusForSource } from "./status";
import type { InferenceSource } from "./prompts";

describe("statusForSource", () => {
  it("shows the on-device chip for a locally produced answer", () => {
    expect(statusForSource("on-device")).toEqual({
      kind: "on-device",
      text: "on-device",
    });
  });

  it("shows the cloud chip for a cloud-produced answer", () => {
    expect(statusForSource("cloud")).toEqual({
      kind: "cloud",
      text: "cloud",
    });
  });

  it("never claims on-device when the source is unknown", () => {
    // The bug this guards: an unreported source used to be painted
    // as "on-device", which told the user their text stayed local
    // when it might have gone to the cloud.
    const state = statusForSource("unknown");
    expect(state.kind).not.toBe("on-device");
    expect(state.kind).not.toBe("cloud");
    expect(state).toEqual({ kind: "ready", text: "source unknown" });
  });

  it("covers every InferenceSource the layer can produce", () => {
    const sources: InferenceSource[] = ["on-device", "cloud", "unknown"];
    for (const s of sources) {
      const state = statusForSource(s);
      expect(state.kind).toBeTruthy();
      expect(state.text).toBeTruthy();
    }
  });
});
