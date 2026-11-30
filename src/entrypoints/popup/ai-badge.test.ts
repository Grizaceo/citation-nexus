import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// The popup's AI module, driven for real.
//
// This is the layer where the badge bug lived: the popup painted
// "on-device" for every source that was not "cloud". The pure
// mapping is unit-tested in src/lib/ai/status.test.ts; this file
// checks that the popup actually *uses* it -- i.e. that a real
// nx:explain event ends up with the right chip.
//
// The Firebase SDK is mocked out, so nothing here touches the
// network: the fake backend answers with a canned inferenceSource,
// exactly like the SDK does.
//
// The popup module reads its elements at import time, so the popup's
// HTML has to be in the document before it is imported -- hence the
// dynamic import in beforeAll.

const state = vi.hoisted(() => ({
  source: "on_device" as string | null,
  prompts: [] as string[],
}));

vi.mock("@/lib/ai/firebase", () => ({
  createFirebaseDeps: async () => ({
    async createModel() {
      return {
        async initializeDeviceModel() {
          /* no-op */
        },
        async generateContent(prompt: string) {
          state.prompts.push(prompt);
          return { text: "an explanation", inferenceSource: state.source };
        },
      };
    },
  }),
}));

const POPUP_HTML = readFileSync(
  resolve(process.cwd(), "src/entrypoints/popup/index.html"),
  "utf8"
);
// The <script type="module"> tags are stripped: happy-dom tries to
// load them when the HTML is injected and logs a NotSupportedError
// for each. The popup module under test is imported by vitest, not
// by the browser, so the tags have nothing to contribute here.
const BODY_HTML = POPUP_HTML.slice(
  POPUP_HTML.indexOf("<body>") + "<body>".length,
  POPUP_HTML.lastIndexOf("</body>")
).replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "");

/** What chrome.tabs.query reports as the active tab's URL. The fake
 *  background's stored scan state is always for example.com/paper. */
let tabUrl = "https://example.com/paper";

const CONFIG = {
  apiKey: "fake-api-key",
  authDomain: "fake.firebaseapp.com",
  projectId: "fake-project",
  appId: "fake-app-id",
};

function stubChrome(): void {
  const store: Record<string, unknown> = {
    "nx.firebase.config.v1": CONFIG,
  };
  (globalThis as unknown as { chrome: unknown }).chrome = {
    storage: {
      local: {
        get: async (keys?: string | string[]) => {
          const wanted = Array.isArray(keys) ? keys : keys ? [keys] : Object.keys(store);
          const out: Record<string, unknown> = {};
          for (const k of wanted) if (k in store) out[k] = store[k];
          return out;
        },
        set: async () => {},
      },
      onChanged: { addListener: () => {} },
    },
    tabs: {
      query: async () => [
        {
          id: 1,
          title: "A Paper About Transformers",
          url: tabUrl,
        },
      ],
    },
    runtime: {
      sendMessage: async (msg: { type: string }) => {
        if (msg.type === "GET_TAB_CITATIONS") {
          return {
            ok: true,
            state: {
              url: "https://example.com/paper",
              title: "A Paper About Transformers",
              findings: [],
              pageExcerpt: "The page text.",
              scannedAt: Date.now(),
            },
          };
        }
        return { ok: true };
      },
      onMessage: { addListener: () => {} },
    },
  };
}

function chip(): HTMLElement {
  const el = document.getElementById("nx-ai-status");
  if (!el) throw new Error("popup status chip not found");
  return el;
}

let initAiSection: () => void;

beforeAll(async () => {
  document.body.innerHTML = BODY_HTML;
  stubChrome();
  ({ initAiSection } = await import("./ai"));
  initAiSection();
  // initAiSection reads storage before enabling the buttons.
  await vi.waitFor(() => {
    expect(chip().dataset.status).toBeTruthy();
  });
});

beforeEach(() => {
  state.source = "on_device";
  state.prompts.length = 0;
});

async function explain(): Promise<void> {
  document.dispatchEvent(
    new CustomEvent("nx:explain", {
      detail: {
        term: "arXiv:2401.01234",
        label: "arXiv ID",
        category: "citation",
        context: "We build on arXiv:2401.01234 for the tokenizer.",
      },
    })
  );
}

describe("popup AI status chip", () => {
  it("shows on-device when the SDK says the answer was produced locally", async () => {
    state.source = "on_device";
    await explain();
    await vi.waitFor(() => {
      expect(chip().dataset.status).toBe("on-device");
    });
    expect(chip().textContent).toBe("on-device");
  });

  it("shows cloud when the SDK fell back to the cloud model", async () => {
    state.source = "in_cloud";
    await explain();
    await vi.waitFor(() => {
      expect(chip().dataset.status).toBe("cloud");
    });
    expect(chip().textContent).toBe("cloud");
  });

  it("never claims on-device when the SDK reports no source", async () => {
    // The bug this guards against: "unknown" used to be painted as
    // "on-device", telling the user their text stayed on the machine
    // when it might have been sent to the cloud.
    state.source = null;
    await explain();
    await vi.waitFor(() => {
      expect(chip().textContent).toBe("source unknown");
    });
    expect(chip().dataset.status).toBe("ready");
    expect(chip().dataset.status).not.toBe("on-device");
  });

  it("sends the term, its sentence and the page title", async () => {
    await explain();
    await vi.waitFor(() => {
      expect(state.prompts.length).toBeGreaterThan(0);
    });
    const prompt = state.prompts[0]!;
    expect(prompt).toContain("arXiv:2401.01234");
    expect(prompt).toContain("We build on arXiv:2401.01234 for the tokenizer.");
    expect(prompt).toContain("A Paper About Transformers");
  });
});

describe("popup AI page digest", () => {
  it("refuses to send an excerpt captured from a different page", async () => {
    const before = state.prompts.length;
    tabUrl = "https://arxiv.org/pdf/1706.03762";
    document.getElementById("nx-ai-digest")?.click();
    await vi.waitFor(() => {
      expect(chip().dataset.status).toBe("error");
    });
    expect(state.prompts.length).toBe(before);
    tabUrl = "https://example.com/paper";
  });

  it("reports the source the SDK returned rather than a hard-coded cloud", async () => {
    state.source = "in_cloud";
    document.getElementById("nx-ai-digest")?.click();
    await vi.waitFor(() => {
      expect(chip().dataset.status).toBe("cloud");
    });

    // Even when the SDK reports something else, the chip follows it.
    state.source = "on_device";
    document.getElementById("nx-ai-digest")?.click();
    await vi.waitFor(() => {
      expect(chip().dataset.status).toBe("on-device");
    });
  });
});
