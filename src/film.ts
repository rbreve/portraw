// Film simulation: one 33³ color LUT per film stock, baked offline from the
// spektrafilm engine (see public/film-luts/CHANGELOG.txt for how, and the
// license + credit those files must keep). This module owns the film list, LUT
// loading and the panel UI; the shader applies the LUT (step 4).
import { makeBoundSlider, type SliderHandle } from './controls';
import { DEFAULT_FILM_STRENGTH, type EditState } from './state';

export const FILM_LUT_SIZE = 33;

interface FilmGroup {
  label: string;
  /** [id, label] — the id is both the saved value and the LUT file name. */
  films: Array<[id: string, label: string]>;
}

const FILM_GROUPS: FilmGroup[] = [
  {
    label: 'Color negative',
    films: [
      ['kodak_portra_160', 'Kodak Portra 160'],
      ['kodak_portra_400', 'Kodak Portra 400'],
      ['kodak_portra_800', 'Kodak Portra 800'],
      ['kodak_ektar_100', 'Kodak Ektar 100'],
      ['kodak_gold_200', 'Kodak Gold 200'],
      ['kodak_ultramax_400', 'Kodak Ultramax 400'],
      ['fujifilm_c200', 'Fujifilm C200'],
      ['fujifilm_pro_400h', 'Fujifilm Pro 400H'],
      ['fujifilm_xtra_400', 'Fujifilm X-Tra 400'],
    ],
  },
  {
    label: 'Slide',
    films: [
      ['kodak_kodachrome_64', 'Kodak Kodachrome 64'],
      ['kodak_ektachrome_100', 'Kodak Ektachrome 100'],
      ['fujifilm_provia_100f', 'Fujifilm Provia 100F'],
      ['fujifilm_velvia_100', 'Fujifilm Velvia 100'],
    ],
  },
  {
    label: 'Cinema',
    films: [
      ['kodak_vision3_50d', 'Kodak Vision3 50D'],
      ['kodak_vision3_250d', 'Kodak Vision3 250D'],
      ['kodak_vision3_200t', 'Kodak Vision3 200T'],
      ['kodak_vision3_500t', 'Kodak Vision3 500T'],
      ['kodak_verita_200d', 'Kodak Verita 200D'],
    ],
  },
];

const FILM_IDS = new Set(FILM_GROUPS.flatMap((group) => group.films.map(([id]) => id)));

const lutCache = new Map<string, Promise<Float32Array>>();

/** Fetch a film's LUT as RGBA floats, red index fastest. Cached; a failed load can be retried. */
export function loadFilmLut(id: string): Promise<Float32Array> {
  let lut = lutCache.get(id);
  if (!lut) {
    lut = fetchFilmLut(id);
    lutCache.set(id, lut);
    lut.catch(() => lutCache.delete(id));
  }
  return lut;
}

async function fetchFilmLut(id: string): Promise<Float32Array> {
  if (!FILM_IDS.has(id)) throw new Error(`unknown film "${id}"`);
  const response = await fetch(`${import.meta.env.BASE_URL}film-luts/${id}.bin`);
  if (!response.ok) throw new Error(`film "${id}" failed to load (HTTP ${response.status})`);
  const buffer = await response.arrayBuffer();
  const texels = FILM_LUT_SIZE ** 3;
  // Also catches hosts that answer a missing file with an HTML page and a 200.
  if (buffer.byteLength !== texels * 3 * 2) throw new Error(`film "${id}" has a damaged LUT file`);
  const rgb = new Uint16Array(buffer);
  const rgba = new Float32Array(texels * 4);
  for (let i = 0; i < texels; i++) {
    rgba[i * 4] = rgb[i * 3] / 65535;
    rgba[i * 4 + 1] = rgb[i * 3 + 1] / 65535;
    rgba[i * 4 + 2] = rgb[i * 3 + 2] / 65535;
    rgba[i * 4 + 3] = 1;
  }
  return rgba;
}

export class FilmPanel {
  readonly element: HTMLElement;

  private readonly select: HTMLSelectElement;
  private readonly strengthSlider: SliderHandle;

  constructor(
    private readonly state: EditState,
    callbacks: { onFilmChange: () => void; onStrengthChange: () => void },
  ) {
    this.select = document.createElement('select');
    this.select.className = 'film-select';
    this.select.setAttribute('aria-label', 'Film simulation');
    this.select.append(new Option('None', ''));
    for (const { label, films } of FILM_GROUPS) {
      const group = document.createElement('optgroup');
      group.label = label;
      group.append(...films.map(([id, name]) => new Option(name, id)));
      this.select.append(group);
    }
    this.select.addEventListener('change', () => {
      this.state.film = this.select.value || null;
      this.syncFromState();
      callbacks.onFilmChange();
    });

    // makeBoundSlider fires onInput once while it is being built; ignore that
    // call so it can't overwrite a restored strength.
    let ready = false;
    this.strengthSlider = makeBoundSlider({
      label: 'Strength',
      min: 0,
      max: 100,
      step: 1,
      value: DEFAULT_FILM_STRENGTH,
      onInput: (value) => {
        if (!ready) return;
        this.state.filmStrength = value;
        callbacks.onStrengthChange();
      },
    });
    ready = true;

    const credit = document.createElement('p');
    credit.className = 'film-credit';
    const link = document.createElement('a');
    link.href = 'https://github.com/andreavolpato/spektrafilm';
    link.target = '_blank';
    link.rel = 'noopener';
    link.textContent = 'spektrafilm';
    const license = document.createElement('a');
    license.href = `${import.meta.env.BASE_URL}film-luts/SPEKTRAFILM_LICENSE.txt`;
    license.target = '_blank';
    license.rel = 'noopener';
    license.textContent = 'CC BY-SA 4.0';
    credit.append('Film looks from ', link, ' by Andrea Volpato, ', license);

    this.element = document.createElement('div');
    this.element.append(this.select, this.strengthSlider.element, credit);
    this.syncFromState();
  }

  /** Re-sync the controls after the state changed elsewhere (preset, paste, new photo). */
  syncFromState(): void {
    this.select.value = this.state.film ?? '';
    this.strengthSlider.setValue(this.state.filmStrength);
    this.strengthSlider.element.classList.toggle('hidden', !this.state.film);
  }
}
