import { call } from "./commands";
import { OCR_PROVIDERS, type OcrProvider } from "./settings";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

/**
 * The API key part of Settings → Photo OCR: save, test and remove the key for the chosen model's provider. Keys are
 * stored by the Rust side and never come back to the page, so this only ever knows whether one is saved.
 */
export function initOcrKeyUi(user: () => string, provider: () => OcrProvider) {
  // -- OCR API key (stored by the Rust side; the key itself never comes back to the page) --
  const ocrKey = $<HTMLInputElement>("set-ocr-key");
  const ocrStatus = $("set-ocr-status");
  const ocrBadge = $("set-ocr-badge");
  const ocrSave = $<HTMLButtonElement>("set-ocr-save");
  const ocrTest = $<HTMLButtonElement>("set-ocr-test");
  const ocrRemove = $<HTMLButtonElement>("set-ocr-remove");
  const ocrShow = $<HTMLButtonElement>("set-ocr-show");
  let keySaved = false;
  /** Bumped when the section is reset, so a result for the provider shown before is dropped. */
  let generation = 0;

  function keyNote(text: string, kind: "" | "ok" | "err" = "") {
    ocrStatus.textContent = text;
    ocrStatus.className = `muted ${kind}`.trim();
  }

  /** Save needs something typed; Test and Remove need a saved key. */
  function syncKeyButtons(busy = false) {
    ocrSave.disabled = busy || !ocrKey.value.trim();
    ocrTest.disabled = busy || !keySaved;
    ocrRemove.disabled = busy || !keySaved;
  }

  async function refreshKeyStatus() {
    const run = generation;
    const p = provider();
    const saved = await call("has_api_key", { user: user(), provider: p });
    if (run !== generation) return;
    keySaved = saved;
    ocrBadge.textContent = saved ? "Key saved on this device" : "No key saved";
    ocrBadge.classList.toggle("saved", saved);
    ocrKey.placeholder = saved ? "Paste a new key to replace the saved one" : OCR_PROVIDERS[p].keyPlaceholder;
    syncKeyButtons();
  }

  /** Runs one key operation; `fn` returns the note to show, if it is still about the provider on screen. */
  async function keyAction(label: string, fn: (p: OcrProvider) => Promise<[string, "" | "ok"]>) {
    const run = generation;
    keyNote(`${label}…`);
    syncKeyButtons(true);
    try {
      const [text, kind] = await fn(provider());
      if (run === generation) keyNote(text, kind);
    } catch (e) {
      if (run === generation) keyNote(String(e), "err");
    }
    if (run === generation) syncKeyButtons();
  }

  ocrKey.addEventListener("input", () => {
    syncKeyButtons();
    keyNote("");
  });
  ocrKey.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !ocrSave.disabled) {
      e.preventDefault();
      ocrSave.click();
    }
  });
  ocrShow.addEventListener("click", () => {
    const show = ocrKey.type === "password";
    ocrKey.type = show ? "text" : "password";
    ocrShow.textContent = show ? "Hide" : "Show";
    ocrShow.setAttribute("aria-pressed", String(show));
  });

  ocrSave.addEventListener("click", () =>
    keyAction("Saving", async (p) => {
      if (!ocrKey.value.trim()) throw new Error("Paste a key first.");
      const run = generation;
      await call("set_api_key", { user: user(), provider: p, key: ocrKey.value });
      if (run === generation) ocrKey.value = "";
      await refreshKeyStatus();
      return ["Saved. Use Test key to check it works.", "ok"];
    }),
  );
  ocrTest.addEventListener("click", () =>
    keyAction("Testing", async (p) => {
      await call("test_api_key", { user: user(), provider: p });
      return ["✓ The key works.", "ok"];
    }),
  );
  ocrRemove.addEventListener("click", () =>
    keyAction("Removing", async (p) => {
      await call("set_api_key", { user: user(), provider: p, key: "" });
      await refreshKeyStatus();
      return ["Key removed.", ""];
    }),
  );

  return {
    /** Called when Settings opens or the provider changes: an empty field and that provider's saved state. */
    reset() {
      generation++;
      const { name } = OCR_PROVIDERS[provider()];
      $("set-ocr-key-label").textContent = `${name} API key`;
      $("set-ocr-footnote").textContent =
        `Uses your own ${name} API key, so usage is billed to your ${name} account. The key stays on this device, is never synced, and is sent only to ${name}.`;
      ocrKey.value = "";
      ocrKey.type = "password";
      ocrShow.textContent = "Show";
      ocrShow.setAttribute("aria-pressed", "false");
      ocrBadge.textContent = "Checking…";
      ocrBadge.classList.remove("saved");
      ocrKey.placeholder = OCR_PROVIDERS[provider()].keyPlaceholder;
      keySaved = false;
      keyNote("");
      syncKeyButtons();
      void refreshKeyStatus();
    },
  };
}
