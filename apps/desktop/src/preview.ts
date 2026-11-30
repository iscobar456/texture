import * as pdfjs from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

// ---- zoom: a per-device factor on the page width; pages are drawn sharper to match on the next render ----
const ZOOM_KEY = "texture:preview-zoom";
const ZOOMS = [0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3];
let zoom = 1;

function applyZoom() {
  $("pages").style.setProperty("--zoom", String(zoom));
  $("zoom-label").textContent = `${Math.round(zoom * 100)}%`;
  $<HTMLButtonElement>("zoom-out").disabled = zoom <= ZOOMS[0];
  $<HTMLButtonElement>("zoom-in").disabled = zoom >= ZOOMS[ZOOMS.length - 1];
}

function setZoom(z: number) {
  zoom = z;
  try { localStorage.setItem(ZOOM_KEY, String(z)); } catch {}
  applyZoom();
}

/** Wires the zoom buttons in the compile bar (− / 100% / +; the label resets to 100%). */
export function initPreviewZoom() {
  try {
    const saved = Number(localStorage.getItem(ZOOM_KEY));
    if (ZOOMS.includes(saved)) zoom = saved;
  } catch {}
  const step = (d: number) => setZoom(ZOOMS[Math.min(ZOOMS.length - 1, Math.max(0, ZOOMS.indexOf(zoom) + d))]);
  $("zoom-out").addEventListener("click", () => step(-1));
  $("zoom-in").addEventListener("click", () => step(1));
  $("zoom-label").addEventListener("click", () => setZoom(1));
  applyZoom();
}

/** Pixels per PDF point: 2 is crisp at 100%; zoomed-in pages get more, up to a cap that keeps long documents affordable. */
const renderScale = () => Math.min(4, 2 * Math.max(1, zoom));

/** Each page drawn in the preview, with its size in PDF points (what SyncTeX positions are measured in). */
let shown: { box: HTMLElement; width: number; height: number }[] = [];

/** Draws every page into the preview pane. Returns the first page (for thumbnails) and the page count. */
export async function renderPdf(data: Uint8Array): Promise<{ first: HTMLCanvasElement | undefined; pages: number }> {
  const pdf = await pdfjs.getDocument({ data }).promise;
  const drawn: typeof shown = [];
  const canvases: HTMLCanvasElement[] = [];
  for (let n = 1; n <= pdf.numPages; n++) {
    const page = await pdf.getPage(n);
    const viewport = page.getViewport({ scale: renderScale() });
    const canvas = document.createElement("canvas");
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    await page.render({ canvas, viewport }).promise;
    const box = document.createElement("div");
    box.className = "page";
    box.append(canvas);
    const size = page.getViewport({ scale: 1 });
    drawn.push({ box, width: size.width, height: size.height });
    canvases.push(canvas);
  }
  shown = drawn;
  $("pages").replaceChildren(...drawn.map((p) => p.box)); // swap at the end to avoid flicker
  return { first: canvases[0], pages: canvases.length };
}

/** Empties the preview pane (switching documents). */
export function clearPreview() {
  shown = [];
  $("pages").replaceChildren();
}

/**
 * Marks where the editor's cursor is in the PDF: a tick in the left margin beside each span, placed in percentages
 * of the page so zooming needs nothing. `scroll` brings the first one into view, but only if it is off-screen.
 */
export function showSyncTicks(spans: { page: number; x: number; top: number; bottom: number }[], scroll: boolean) {
  for (const old of document.querySelectorAll("#pages .sync-tick")) old.remove();
  let first: HTMLElement | undefined;
  for (const s of spans) {
    const page = shown[s.page - 1];
    if (!page) continue;
    const tick = document.createElement("div");
    tick.className = "sync-tick";
    tick.style.left = `${(Math.max(2, s.x - 9) / page.width) * 100}%`;
    tick.style.top = `${(s.top / page.height) * 100}%`;
    tick.style.height = `${((s.bottom - s.top) / page.height) * 100}%`;
    page.box.append(tick);
    first ??= tick;
  }
  if (scroll && first) {
    const view = $("preview-scroll").getBoundingClientRect();
    const r = first.getBoundingClientRect();
    if (r.top < view.top || r.top > view.bottom - 16) first.scrollIntoView({ block: "center", behavior: "smooth" });
  }
}

/** A page canvas shrunk to a 360px-wide PNG, for thumbnails. */
export async function thumbPng(page: HTMLCanvasElement): Promise<Uint8Array | null> {
  const thumb = document.createElement("canvas");
  thumb.width = 360;
  thumb.height = Math.round((page.height / page.width) * 360);
  thumb.getContext("2d")!.drawImage(page, 0, 0, thumb.width, thumb.height);
  const blob = await new Promise<Blob | null>((r) => thumb.toBlob(r, "image/png"));
  return blob ? new Uint8Array(await blob.arrayBuffer()) : null;
}

/** Renders only page 1 of a PDF (for thumbnails; the preview pane uses `renderPdf`). */
export async function firstPageCanvas(data: Uint8Array): Promise<HTMLCanvasElement> {
  const pdf = await pdfjs.getDocument({ data }).promise;
  const page = await pdf.getPage(1);
  const viewport = page.getViewport({ scale: 2 });
  const canvas = document.createElement("canvas");
  canvas.width = viewport.width;
  canvas.height = viewport.height;
  await page.render({ canvas, viewport }).promise;
  return canvas;
}
