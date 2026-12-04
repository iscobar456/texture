import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { toast } from "./toast";

/** Mirrors `Setup` in src-tauri/src/latex.rs. */
type Setup = { state: "idle" | "running" | "done" | "error" | "skipped"; files: number; total: number | null; detail: string };

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

let running = false;

/** True while the first-run download is going; compiles started meanwhile wait for it. */
export const latexSetupRunning = () => running;

/** Begins the download (a no-op when it already ran). */
export const startLatexSetup = () => invoke("start_latex_setup");

/**
 * The first-run LaTeX download (see latex.rs): main.ts starts it right after sign-in (`startLatexSetup`), and this
 * shows its progress, or why it failed, in the preview pane while there is no PDF there. `onRetry` runs once a
 * retried download has started.
 */
export function initLatexSetup(onChange: () => void, onRetry: () => void) {
  const note = $("latex-note");
  const title = $("latex-title");
  const msg = $("latex-msg");
  const progress = $<HTMLProgressElement>("latex-progress");
  const detail = $("latex-detail");
  const error = $("latex-error");
  const retry = $<HTMLButtonElement>("latex-retry");
  let last: Setup["state"] = "idle";

  function render(s: Setup) {
    const before = last;
    last = s.state;
    const wasRunning = running;
    running = s.state === "running";
    // Only on a change: progress arrives per file, and redrawing the compile bar would restart its spinner each time.
    if (running !== wasRunning) onChange();
    const failed = s.state === "error";
    note.hidden = !running && !failed;
    progress.hidden = detail.hidden = !running;
    retry.hidden = !failed;
    error.hidden = !failed || !s.detail;

    if (running) {
      title.textContent = "Setting up LaTeX";
      msg.textContent = "Downloading fonts and packages. This happens once and needs an internet connection.";
      if (s.total && s.files) {
        // Held below 100% until the engine exits: the total is a prediction.
        const percent = Math.min(99, Math.floor((s.files / s.total) * 100));
        progress.value = percent;
        detail.textContent = `${percent}% · ${s.detail}`;
      } else {
        progress.removeAttribute("value"); // indeterminate
        detail.textContent = s.files ? `Downloaded ${s.files} files · ${s.detail}` : "Starting…";
      }
    } else if (failed) {
      title.textContent = "Couldn't set up LaTeX";
      msg.textContent = "The download didn't finish. Check your internet connection and try again.";
      error.textContent = s.detail;
    } else if (s.state === "done" && before === "running") {
      toast("LaTeX is ready");
    }
  }

  retry.addEventListener("click", async () => {
    retry.disabled = true;
    try {
      await invoke("retry_latex_setup");
      onRetry();
    } finally {
      retry.disabled = false;
    }
  });
  void listen<Setup>("latex-setup", (e) => render(e.payload));
  void invoke<Setup>("latex_setup_status").then(render);
}
