// Citation Nexus — Options page
// Renders the available pattern sets, persists user toggles, exposes
// the local bridge URL, and accepts a Firebase web config for the
// hybrid AI features.

import {
  FIREBASE_CONFIG_STORAGE_KEY,
  firebaseConfigFromStorage,
  isFirebaseConfigComplete,
} from "@/lib/ai/config";

const STORAGE_KEY = "nx.settings.v1";

interface Settings {
  enabledSets: string[];
  bridgeUrl: string;
}

const DEFAULT: Settings = {
  enabledSets: ["citations", "science"],
  bridgeUrl: "http://127.0.0.1:3002",
};

const SETS: { id: string; name: string; description: string }[] = [
  {
    id: "citations",
    name: "Citations",
    description: "arXiv, DOI, PubMed, GitHub, PMC, bioRxiv, medRxiv.",
  },
  {
    id: "science",
    name: "Science (English)",
    description: "Math, physics, biology, CS/ML, chemistry concepts in English.",
  },
];

async function loadSettings(): Promise<Settings> {
  // Cast through `unknown` — chrome.storage typing returns `any` from
  // dynamic key access and we want strict typing inside this module.
  const stored = (await chrome.storage.local.get(STORAGE_KEY)) as unknown as
    | Record<string, Settings | undefined>
    | undefined;
  const value = stored?.[STORAGE_KEY];
  return { ...DEFAULT, ...(value ?? {}) };
}

async function save(s: Settings): Promise<void> {
  await chrome.storage.local.set({ [STORAGE_KEY]: s });
}

async function paintOptions(): Promise<void> {
  const settings = await loadSettings();

  const list = document.getElementById("nx-sets");
  if (!list) return;
  list.innerHTML = "";
  for (const set of SETS) {
    const li = document.createElement("li");
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = settings.enabledSets.includes(set.id);
    cb.addEventListener("change", async () => {
      const s = await loadSettings();
      s.enabledSets = cb.checked
        ? Array.from(new Set([...s.enabledSets, set.id]))
        : s.enabledSets.filter((x: string) => x !== set.id);
      await save(s);
    });
    const lbl = document.createElement("label");
    const strong = document.createElement("strong");
    strong.textContent = set.name;
    const small = document.createElement("small");
    small.textContent = set.description;
    lbl.append(strong, small);
    li.append(cb, lbl);
    list.append(li);
  }

  const urlInput = document.getElementById("nx-bridge-url") as HTMLInputElement;
  urlInput.value = settings.bridgeUrl;
  urlInput.addEventListener("change", async () => {
    const s = await loadSettings();
    s.bridgeUrl = urlInput.value;
    await save(s);
  });
}

// ── Firebase config (hybrid AI) ───────────────────────────────
// Stored in chrome.storage.local — never in the repo, never sent
// anywhere. The popup reads it at startup and uses it to initialize
// the Firebase app + App Check.
const FIREBASE_TEXTAREA = document.getElementById(
  "nx-firebase-config"
) as HTMLTextAreaElement | null;
const FIREBASE_STATUS = document.getElementById("nx-firebase-status");

function paintFirebaseStatus(): void {
  if (!FIREBASE_STATUS || !FIREBASE_TEXTAREA) return;
  const raw = FIREBASE_TEXTAREA.value.trim();
  if (!raw) {
    FIREBASE_STATUS.textContent =
      "Not configured — the AI features stay disabled.";
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    FIREBASE_STATUS.textContent = "Invalid JSON — the saved config was left untouched.";
    return;
  }
  const cfg = firebaseConfigFromStorage(parsed);
  FIREBASE_STATUS.textContent = isFirebaseConfigComplete(cfg)
    ? "Config looks complete. Reopen the popup to use the AI features."
    : "Config is missing apiKey, projectId or appId.";
}

async function loadFirebaseConfig(): Promise<void> {
  const stored = (await chrome.storage.local.get(
    FIREBASE_CONFIG_STORAGE_KEY
  )) as Record<string, unknown>;
  const cfg = stored[FIREBASE_CONFIG_STORAGE_KEY];
  if (FIREBASE_TEXTAREA) {
    FIREBASE_TEXTAREA.value =
      cfg && typeof cfg === "object" ? JSON.stringify(cfg, null, 2) : "";
  }
  paintFirebaseStatus();
}

FIREBASE_TEXTAREA?.addEventListener("change", async () => {
  const raw = FIREBASE_TEXTAREA.value.trim();
  if (!raw) {
    await chrome.storage.local.remove(FIREBASE_CONFIG_STORAGE_KEY);
    paintFirebaseStatus();
    return;
  }
  try {
    const parsed = JSON.parse(raw);
    await chrome.storage.local.set({
      [FIREBASE_CONFIG_STORAGE_KEY]: parsed,
    });
  } catch {
    // Leave the previously saved config in place; the status line
    // explains why nothing changed.
  }
  paintFirebaseStatus();
});

paintOptions();
void loadFirebaseConfig();
