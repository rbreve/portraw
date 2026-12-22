// Bootstrap + wiring. The whole app is: one editState object, one renderer,
// one render() closure. UI events mutate editState then call render().
import { GlRenderer } from './gl';
import {
  makeBoundSlider,
  makeToggle,
  type SliderAppearance,
  type SliderHandle,
} from './controls';
import { ColorGradePanel } from './colorGrade';
import { ColorMixerPanel } from './colorMixer';
import { CropOverlay } from './crop';
import { ExportPanel } from './exportPanel';
import { FilmPanel, loadFilmLut } from './film';
import { FolderPanel } from './folderPanel';
import { PresetPanel } from './presetPanel';
import { PresetStore } from './preset';
import { CurveEditor } from './curve';
import { editCacheKey, loadEditCache, saveEditCache } from './editCache';
import {
  applyPresetSettings,
  applySidecarSettings,
  captureSidecarSettings,
  createDefaultEditState,
  loadSessionEditState,
  persistSessionEditState,
  resetDevelopSettings,
  resetEditState,
  type EditState,
  type SidecarSettings,
} from './state';
import type { DecodeRequest, DecodeResponse } from './decode.worker';
import { RAW_ACCEPT } from './rawFormats';

const canvas = document.querySelector<HTMLCanvasElement>('#view')!;
const viewport = document.querySelector<HTMLElement>('#viewport')!;
const dropOverlay = document.querySelector<HTMLElement>('#drop-overlay')!;
const statusLine = document.querySelector<HTMLElement>('#status')!;
const fileInput = document.querySelector<HTMLInputElement>('#file-input')!;
fileInput.accept = RAW_ACCEPT;

const editState: EditState = loadSessionEditState() ?? createDefaultEditState();
const renderer = new GlRenderer(canvas);

// Cache key for the currently open photo's edits (see editCache.ts) — null
// until the first photo is loaded.
let currentEditCacheKey: string | null = null;

function persistCurrentPhoto(): void {
  persistSessionEditState(editState);
  if (currentEditCacheKey) void saveEditCache(currentEditCacheKey, editState);
}

// Debounced so a slider drag (many render() calls/sec) doesn't hammer
// localStorage/IndexedDB — only the settled value after a short pause gets written.
let persistTimer: ReturnType<typeof setTimeout> | undefined;
function schedulePersist(): void {
  clearTimeout(persistTimer);
  persistTimer = setTimeout(persistCurrentPhoto, 400);
}
window.addEventListener('beforeunload', persistCurrentPhoto);

const render = () => {
  renderer.render(editState);
  schedulePersist();
};

// Base image pixel dimensions (either decode stage — preview/full share the same
// aspect ratio) — used to compute the (possibly cropped) content aspect for the
// export frame preview.
let imgWidth = 0;
let imgHeight = 0;
function currentContentAspect(): number {
  if (!imgWidth || !imgHeight) return 1;
  const crop = editState.crop;
  const w = crop ? crop.width * imgWidth : imgWidth;
  const h = crop ? crop.height * imgHeight : imgHeight;
  return w / h;
}

function currentContentWidth(): number {
  if (!imgWidth) return 0;
  return (editState.crop?.width ?? 1) * imgWidth;
}

/** Re-sync the export preview's aspect ratio + thumbnail with the current photo/crop/edits. */
function refreshExportPreview(): void {
  if (imgWidth) exportPanel.setOriginalWidth(currentContentWidth());
  exportPanel.setPhotoAspect(currentContentAspect());
  exportPanel.setPhotoThumbnail(renderer.hasImage ? renderer.renderThumbnail(editState, 200) : null);
}

// --- decode worker (stage 1) -------------------------------------------------

const decodeWorker = new Worker(new URL('./decode.worker.ts', import.meta.url), {
  type: 'module',
});

// Set whenever a new file starts loading, consumed by the first 'image' message
// that arrives for it (the preview-stage decode) — NOT the second, full-res
// 'image' message for that same file, which must not clobber edits made while
// the preview was up. Resetting is deferred to that message (rather than
// firing immediately in loadFile) so the old photo's edits never flash back to
// defaults while the new file is still being read/decoded — a RAW preview with
// every adjustment zeroed can look dark/flat, which read as "the image reset".
let resetOnNextImage = false;
// The incoming photo's cached edits (loaded in loadFile, before decode
// starts), consumed by resetControlsForNewFile alongside resetOnNextImage.
// Null means "nothing saved for this photo" — fall back to defaults.
let pendingCachedEdits: SidecarSettings | null = null;

// Bumped on every loadFile() call and echoed by the worker on every response
// (see DecodeRequest.requestId) — lets us drop messages from a photo that got
// superseded by a newer load before its two decode passes finished, instead
// of momentarily rendering the wrong pixels/edits pairing.
let latestRequestId = 0;

decodeWorker.onmessage = ({ data }: MessageEvent<DecodeResponse>) => {
  if (data.requestId !== latestRequestId) return; // superseded by a newer loadFile() call
  switch (data.type) {
    case 'status':
      statusLine.textContent = data.message;
      break;
    case 'image':
      if (resetOnNextImage) {
        resetOnNextImage = false;
        resetControlsForNewFile();
      }
      renderer.setImage(data.width, data.height, data.pixels);
      cropOverlay.setImageSize(data.width, data.height);
      if (activeTab === 'crop') cropOverlay.startArranging();
      imgWidth = data.width;
      imgHeight = data.height;
      exportPanel.setOriginalWidth(currentContentWidth(), data.stage === 'preview');
      curveEditor.setHistogram(data.histogram);
      render();
      refreshExportPreview();
      statusLine.textContent =
        data.stage === 'preview'
          ? 'Preview (half size) — decoding full resolution…'
          : `${data.width} × ${data.height}`;
      setExportEnabled(data.stage === 'full');
      break;
    case 'error':
      statusLine.textContent = `Decode failed: ${data.message}`;
      break;
  }
};

/** Reset every develop/crop/debug control back to defaults for the incoming photo. */
function resetControlsForNewFile(): void {
  cropOverlay.finishArranging(); // commit (harmlessly overwritten below) rather than leave arranging mid-drag
  resetEditState(editState); // also clears debug toggles, which cached edits have no opinion on
  if (pendingCachedEdits) applySidecarSettings(editState, pendingCachedEdits);
  cropOverlay.syncFromState();
  for (const [key, slider] of developSliders) slider.setValue(editState[key]);
  syncFilm();
  colorMixerPanel.syncFromState();
  colorGradePanel.syncFromState();
  if (pendingCachedEdits) curveEditor.setToneCurves(editState.toneCurves);
  else curveEditor.resetAll();
  for (const input of document.querySelectorAll<HTMLInputElement>('#debug-panel input[type=checkbox]')) {
    input.checked = false;
  }
}

async function loadFile(file: File, dirName = ''): Promise<void> {
  const requestId = ++latestRequestId; // supersedes any in-flight decode immediately
  const cacheKey = editCacheKey(dirName, file);
  const cachedEdits = (await loadEditCache(cacheKey)) ?? null;
  if (requestId !== latestRequestId) return; // another loadFile() started while we awaited the cache read
  currentEditCacheKey = cacheKey;
  pendingCachedEdits = cachedEdits;
  resetOnNextImage = true;
  dropOverlay.classList.add('hidden');
  statusLine.textContent = `Reading ${file.name}…`;
  setExportEnabled(false);
  const fileBuffer = await file.arrayBuffer();
  if (requestId !== latestRequestId) return; // ditto, while we awaited reading the file bytes
  const request: DecodeRequest = { requestId, fileBuffer };
  decodeWorker.postMessage(request, [fileBuffer]);
}

// --- file input + drag & drop ---------------------------------------------------

fileInput.addEventListener('change', () => {
  const file = fileInput.files?.[0];
  if (file) void loadFile(file);
});

// --- folder browser ----------------------------------------------------------

const folderPanel = new FolderPanel((file, _name, dirName) => void loadFile(file, dirName));
document.querySelector('#folder-panel')!.append(folderPanel.element);

const fileBrowser = document.querySelector<HTMLElement>('#file-browser')!;
const fileBrowserToggle = document.querySelector<HTMLButtonElement>('#file-browser-toggle')!;
fileBrowserToggle.addEventListener('click', () => {
  const collapsed = fileBrowser.classList.toggle('collapsed');
  fileBrowserToggle.title = collapsed ? 'Show file browser' : 'Hide file browser';
  fileBrowserToggle.setAttribute('aria-expanded', String(!collapsed));
});

let activeTab = 'edit';

window.addEventListener('dragover', (e) => {
  e.preventDefault();
  dropOverlay.classList.remove('hidden');
  dropOverlay.classList.add('drag-active');
});
window.addEventListener('dragleave', () => {
  dropOverlay.classList.toggle('hidden', renderer.hasImage);
  dropOverlay.classList.remove('drag-active');
});
window.addEventListener('drop', (e) => {
  e.preventDefault();
  dropOverlay.classList.remove('drag-active');
  const file = e.dataTransfer?.files[0];
  if (file) void loadFile(file);
  else dropOverlay.classList.toggle('hidden', renderer.hasImage);
});

// --- develop sliders ---------------------------------------------------------

type NumericKey = 'exposureEv' | 'highlights' | 'shadows' | 'temperature' | 'tint' | 'saturation';

interface DevelopSliderConfig {
  key: NumericKey;
  label: string;
  min: number;
  max: number;
  step: number;
  appearance?: SliderAppearance;
}

const sliderConfigs: DevelopSliderConfig[] = [
  { key: 'exposureEv', label: 'Exposure', min: -5, max: 5, step: 0.1, appearance: 'exposure' },
  { key: 'highlights', label: 'Highlights', min: -100, max: 100, step: 0.1 },
  { key: 'shadows', label: 'Shadows', min: -100, max: 100, step: 0.1 },
  {
    key: 'temperature',
    label: 'Temperature',
    min: -100,
    max: 100,
    step: 0.1,
    appearance: 'temperature',
  },
  { key: 'tint', label: 'Tint', min: -100, max: 100, step: 0.1, appearance: 'tint' },
  {
    key: 'saturation',
    label: 'Saturation',
    min: -100,
    max: 100,
    step: 0.1,
    appearance: 'saturation',
  },
];

// Keep each slider's handle keyed by state field so applying a preset can push
// new values back into the slider positions.
const developSliders = new Map<NumericKey, SliderHandle>();
document.querySelector('#sliders')!.append(
  ...sliderConfigs.map((config) => {
    const slider = makeBoundSlider({
      label: config.label,
      min: config.min,
      max: config.max,
      step: config.step,
      value: editState[config.key],
      appearance: config.appearance,
      onInput: (value) => {
        editState[config.key] = value;
        render();
      },
    });
    developSliders.set(config.key, slider);
    return slider.element;
  }),
);

// --- film simulation -------------------------------------------------------------
// LUTs load on demand. The renderer ignores the film until its LUT is uploaded.

/** Load the current film's LUT into the renderer. Rejects if it can't be loaded. */
async function ensureFilmLut(): Promise<void> {
  const film = editState.film;
  if (!film) return;
  const lut = await loadFilmLut(film);
  if (editState.film === film) renderer.setFilmLut(film, lut); // else: switched away while loading
}

function updateFilm(): void {
  render(); // show "None" (or the unfiltered photo) right away
  ensureFilmLut().then(
    () => {
      render();
      if (activeTab === 'export') refreshExportPreview();
    },
    (error) => {
      statusLine.textContent = `Film failed: ${error instanceof Error ? error.message : error}`;
    },
  );
}

const filmPanel = new FilmPanel(editState, { onFilmChange: updateFilm, onStrengthChange: render });
document.querySelector('#film-panel')!.append(filmPanel.element);
if (editState.film) updateFilm(); // restored from the last session

/** Push a film set by a preset, paste, reset or cached edits into the panel and renderer. */
function syncFilm(): void {
  filmPanel.syncFromState();
  updateFilm();
}

// --- crop ----------------------------------------------------------------------
// Arranging always shows the full image (see setCropPreviewActive) so the
// overlay's coordinate space matches what's on screen regardless of any
// already-applied crop.
// A single flip reverses which way a rotation looks on screen (two cancel out).
const mirrorSign = () => (editState.flipHorizontal !== editState.flipVertical ? -1 : 1);

const cropOverlay = new CropOverlay(viewport, {
  getCrop: () => editState.crop,
  onApply: (crop) => {
    editState.crop = crop;
    render();
    refreshExportPreview();
  },
  onReset: () => {
    editState.crop = null;
    render();
    refreshExportPreview();
  },
  onModeChange: (arranging) => {
    renderer.setCropPreviewActive(arranging);
    render();
  },
  getFlip: () => ({ horizontal: editState.flipHorizontal, vertical: editState.flipVertical }),
  onToggleFlip: (axis) => {
    if (axis === 'horizontal') editState.flipHorizontal = !editState.flipHorizontal;
    else editState.flipVertical = !editState.flipVertical;
    render();
    refreshExportPreview();
  },
  getRotation: () => editState.rotation * mirrorSign(),
  onRotate: (degrees) => {
    editState.rotation = degrees * mirrorSign();
    render();
  },
});
document.querySelector('#crop-panel')!.append(cropOverlay.element);

// --- color mixer -----------------------------------------------------------------

const colorMixerPanel = new ColorMixerPanel(editState.colorMix, render);
document.querySelector('#color-mixer-panel')!.append(colorMixerPanel.element);

// --- color grading ---------------------------------------------------------------

const colorGradePanel = new ColorGradePanel(editState.colorGrade, render);
document.querySelector('#color-grade-panel')!.append(colorGradePanel.element);

// --- presets -----------------------------------------------------------------------
// Applying a preset mutates editState in place, then we sync every control's
// DOM to the new values and re-render once.
const presetPanel = new PresetPanel(new PresetStore(), {
  getCurrentState: () => editState,
  onApply: (preset) => {
    applyPresetSettings(editState, preset.settings);
    for (const [key, slider] of developSliders) slider.setValue(editState[key]);
    syncFilm();
  colorMixerPanel.syncFromState();
    colorGradePanel.syncFromState();
    curveEditor.setToneCurves(editState.toneCurves);
    render();
  },
});
document.querySelector('#preset-panel')!.append(presetPanel.element);

// --- tone curves ---------------------------------------------------------------

const curveEditor = new CurveEditor((luts, curves) => {
  editState.toneCurves = curves;
  renderer.setCurveLuts(luts);
  render();
});
curveEditor.setToneCurves(editState.toneCurves);
document.querySelector('#curve-panel')!.append(curveEditor.element);

// --- debug toggles ---------------------------------------------------------------

type DebugKey = 'bypassCurve' | 'showLinear' | 'showClipping';

const debugConfigs: Array<{ key: DebugKey; label: string }> = [
  { key: 'bypassCurve', label: 'Bypass tone curves' },
  { key: 'showLinear', label: 'Show linear (pre-gamma)' },
  { key: 'showClipping', label: 'Show clipping overlay' },
];

document.querySelector('#debug-panel')!.append(
  ...debugConfigs.map(({ key, label }) =>
    makeToggle(
      label,
      (enabled) => {
        editState[key] = enabled;
        render();
      },
      editState[key],
    ),
  ),
);

// --- reset edits ---------------------------------------------------------------
// Clears develop sliders, film simulation, color mixer, color grading, and all tone curves back to
// defaults — mirrors what applying a preset would touch, so crop and debug
// toggles (outside that set) are left alone.

function resetEdits(): void {
  resetDevelopSettings(editState);
  for (const [key, slider] of developSliders) slider.setValue(editState[key]);
  syncFilm();
  colorMixerPanel.syncFromState();
  colorGradePanel.syncFromState();
  curveEditor.setToneCurves(editState.toneCurves);
  render();
}

document.querySelector<HTMLButtonElement>('#reset-edits')!.addEventListener('click', resetEdits);
document.querySelector<HTMLButtonElement>('#reset-edits-rail')!.addEventListener('click', resetEdits);

// --- copy settings ---------------------------------------------------------------
// Puts the current photo's develop settings + crop/flip/rotation on the OS clipboard as
// JSON, e.g. to paste into a text file or share — same shape as a sidecar.

document.querySelector<HTMLButtonElement>('#copy-settings')!.addEventListener('click', () => {
  void (async () => {
    try {
      const json = JSON.stringify(captureSidecarSettings(editState), null, 2);
      await navigator.clipboard.writeText(json);
      statusLine.textContent = 'Settings copied';
    } catch (error) {
      statusLine.textContent = `Copy failed: ${error instanceof Error ? error.message : error}`;
    }
  })();
});

// --- paste settings ---------------------------------------------------------------
// The inverse of copy: reads JSON off the OS clipboard and applies it to the
// live photo, same mutate-then-sync-controls pattern as applying a preset.

document.querySelector<HTMLButtonElement>('#paste-settings')!.addEventListener('click', () => {
  void (async () => {
    try {
      const text = await navigator.clipboard.readText();
      const settings = JSON.parse(text) as SidecarSettings;
      cropOverlay.finishArranging();
      applySidecarSettings(editState, settings);
      cropOverlay.syncFromState();
      for (const [key, slider] of developSliders) slider.setValue(editState[key]);
      syncFilm();
  colorMixerPanel.syncFromState();
      colorGradePanel.syncFromState();
      curveEditor.setToneCurves(editState.toneCurves);
      render();
      refreshExportPreview();
      statusLine.textContent = 'Settings pasted';
    } catch (error) {
      statusLine.textContent = `Paste failed: ${error instanceof Error ? error.message : error}`;
    }
  })();
});

// --- export frame (Instagram formats + border) ------------------------------------

const exportPanel = new ExportPanel();
document.querySelector('#export-frame-panel')!.append(exportPanel.element);

// --- export -----------------------------------------------------------------------

const exportButtons: Array<{ id: string; mime: string; quality?: number; ext: string }> = [
  { id: '#export-jpeg', mime: 'image/jpeg', quality: 0.92, ext: 'jpg' },
  { id: '#export-png', mime: 'image/png', ext: 'png' },
];

for (const { id, mime, quality, ext } of exportButtons) {
  document.querySelector<HTMLButtonElement>(id)!.addEventListener('click', async () => {
    statusLine.textContent = 'Exporting…';
    try {
      await ensureFilmLut(); // never export without the chosen film
      const blob = await renderer.exportBlob(editState, mime, quality, exportPanel.getSettings());
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `portraw-export.${ext}`;
      link.click();
      URL.revokeObjectURL(url);
      statusLine.textContent = 'Exported';
    } catch (error) {
      statusLine.textContent = `Export failed: ${error instanceof Error ? error.message : error}`;
    }
  });
}

// --- tool rail tabs ------------------------------------------------------------

// Scoped to [data-tab] so the copy-settings/reset-edits action buttons further
// down the rail (no associated tab-panel) aren't swept into tab-switching.
const toolRailButtons = document.querySelectorAll<HTMLButtonElement>('.tool-rail-button[data-tab]');
const tabPanels = document.querySelectorAll<HTMLElement>('.tab-panel');

function selectTab(tab: string): void {
  activeTab = tab;
  for (const button of toolRailButtons) {
    const selected = button.dataset.tab === tab;
    button.classList.toggle('selected', selected);
    button.setAttribute('aria-pressed', String(selected));
  }
  for (const panel of tabPanels) {
    panel.classList.toggle('active', panel.dataset.tab === tab);
  }
  if (tab === 'crop') {
    if (renderer.hasImage) cropOverlay.startArranging();
  } else {
    cropOverlay.finishArranging();
  }
  if (tab === 'export') {
    exportPanel.refreshLayout();
    refreshExportPreview();
  }
}

for (const button of toolRailButtons) {
  button.addEventListener('click', () => selectTab(button.dataset.tab!));
}

selectTab('edit');

function setExportEnabled(enabled: boolean): void {
  for (const { id } of exportButtons) {
    document.querySelector<HTMLButtonElement>(id)!.disabled = !enabled;
  }
}
setExportEnabled(false);

// --- keep the canvas buffer matched to its on-screen size -------------------------

new ResizeObserver(() => {
  render();
  cropOverlay.refreshLayout();
}).observe(canvas);

// --- dev-only: load a RAW from a URL via ?load=… (testing convenience) -------------

if (import.meta.env.DEV) {
  const loadUrl = new URLSearchParams(location.search).get('load');
  if (loadUrl) {
    void fetch(loadUrl)
      .then((response) => response.blob())
      .then((blob) => loadFile(new File([blob], loadUrl.split('/').pop() ?? 'image.dng')));
  }
}
