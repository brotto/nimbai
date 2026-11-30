/**
 * Rain-intensity classification.
 *
 * Pure functions, no I/O, no imports. A consumer that only has "7.3 mm/h" has
 * nothing defensible to call it, so it either stays literal or invents an
 * adjective. This module names the band and exposes the edges, so the label
 * is reproducible and the caller can show where it came from.
 *
 * Provenance of the scheme. Authorities disagree on the numbers, and this file
 * says so rather than picking silently. Every edge below is marked as
 * published by a named authority, conventional with an unverified citation, or
 * chosen by NimbAI:
 *  - AMS Glossary of Meteorology: light/moderate edge at about 2.5 mm/h and
 *    moderate/heavy edge at about 7.6 mm/h (0.10 and 0.30 in/h). The figures
 *    were written from the Glossary entry for rain and were not re-fetched when
 *    this file was last edited. The AMS scale has no "very heavy" band.
 *  - A 2.5 / 10 / 50 mm/h convention (moderate/heavy at 10, "violent" above 50),
 *    attributed in earlier drafts to "UK Met Office wording" and to
 *    "WMO/WWRP-style" scales. UNVERIFIED: no document establishing either
 *    attribution is cited or stored in this repository, so neither body is
 *    credited in the `wmo` scale and its 10 and 50 edges are labelled
 *    conventional.
 *  - CEMADEN-RJ publishes a different, operational scale in its Avisos
 *    Meteorologicos: 0-4.9 chuvisco/chuva fraca, 5-24.9 chuva moderada,
 *    25-49.9 chuva forte, 50 or more chuva muito forte. It is reproduced
 *    verbatim in municipal republications of those avisos (for example
 *    cantagalo.rj.gov.br, Avisos no. 02/2026, 05/2025 and 10/2026, each
 *    credited "Fonte: CEMADEN-RJ"). The original pages refuse automated
 *    clients, so this file cites the republications, which is where the
 *    numbers were actually read.
 *
 * Both scales ship here, as {@link RAIN_SCALES}, because they disagree by a
 * factor of two at the light/moderate edge and picking one silently would make
 * the label look more authoritative than it is. `wmo` is the default id and is
 * a CONVENTIONAL scale: despite the id it is not a table published by the WMO
 * or by any single body (see {@link RainScale.source}). `cemaden-rj` is the
 * right one to quote alongside a Brazilian official warning, and it carries the
 * Portuguese wording those warnings use. {@link RainBand.published} says per
 * band whether its label and edges come from the cited authority.
 *
 * LIQUID RAIN RATES ONLY - snow hazard. Snow and other frozen precipitation are
 * deliberately NOT classified here: no citation is available for a
 * liquid-equivalent rate scale for snow, and an invented one would be worse
 * than none. The module cannot tell what kind of precipitation a number
 * describes. Concretely: the Open-Meteo `precipitation` variable includes snow
 * water equivalent, so a snowfall passed in as `precipitation` is labelled as
 * rain (3 mm/h of snow water equivalent reads "moderate"). That is a caller
 * bug the module cannot detect; a caller that may be handling snow must
 * separate it out before calling.
 */

export type RainIntensity = 'none' | 'light' | 'moderate' | 'heavy' | 'very_heavy' | 'extreme';

/**
 * Below this rate (mm/h) a reading is a trace and classifies as `none`.
 * 0.1 mm is a common tipping-bucket gauge resolution (reported in WMO CIMO
 * Guide No. 8; citation UNVERIFIED, not re-checked against the Guide), so
 * anything below it is taken as indistinguishable from noise. It is a
 * NimbAI threshold for "no rain", a resolution rather than a norm, and is not
 * published by either authority as a rain-rate edge.
 */
export const TRACE_MM_H = 0.1;

/**
 * Band edges in mm/h, lower bound inclusive, upper bound exclusive, so a value
 * exactly on an edge belongs to the higher band. Provenance, edge by edge:
 *  - none/light 0.1: NimbAI threshold, a gauge resolution (see
 *    {@link TRACE_MM_H}); not published as a rain-rate edge.
 *  - light/moderate 2.5: published, AMS Glossary of Meteorology (0.10 in/h).
 *  - moderate/heavy 10: conventional, citation unverified. The AMS Glossary
 *    uses about 7.6 mm/h (0.30 in/h) here, so a rate from 7.6 to below 10 mm/h
 *    is heavy under AMS and moderate here. 10 is kept to match the 2.5/10/50
 *    convention.
 *  - heavy/very_heavy 25: NimbAI choice. 25 mm/h is a published edge of the
 *    CEMADEN-RJ scale (moderada/forte), but no international table is known
 *    to fix it here; it is carried over to obtain a five-band split.
 *  - very_heavy/extreme 50: conventional "violent" edge, citation unverified;
 *    it is also the top edge CEMADEN-RJ publishes.
 *
 * This is the `wmo` scale of {@link RAIN_SCALES} (a conventional scale, not a
 * WMO table), kept as its own export because it is the default.
 */
export const RAIN_RATE_BANDS_MM_H: readonly {
  intensity: RainIntensity;
  fromMmH: number;
  toMmH: number | null;
}[] = [
  { intensity: 'none', fromMmH: 0, toMmH: 0.1 },
  { intensity: 'light', fromMmH: 0.1, toMmH: 2.5 },
  { intensity: 'moderate', fromMmH: 2.5, toMmH: 10 },
  { intensity: 'heavy', fromMmH: 10, toMmH: 25 },
  { intensity: 'very_heavy', fromMmH: 25, toMmH: 50 },
  { intensity: 'extreme', fromMmH: 50, toMmH: null },
];

/** Which scale to classify against. `wmo` is a conventional scale, not a published WMO table. */
export type RainScaleId = 'wmo' | 'cemaden-rj';

export interface RainBand {
  intensity: RainIntensity;
  fromMmH: number;
  toMmH: number | null;
  /**
   * The label the scale uses, in its language. Wording of the cited authority
   * only when `published` is true.
   */
  label: string;
  /**
   * True when this band's label and its edges are published by the authority
   * the scale cites (the lower edge of the CEMADEN-RJ `light` band is the one
   * exception, see {@link RainScale.source}). False when the label or an edge
   * is NimbAI wording or NimbAI's choice. Every `wmo` band is false: no single
   * authority publishes that five-band scale.
   */
  published: boolean;
}

export interface RainScale {
  id: RainScaleId;
  name: string;
  /** Where the edges were read, so a caller can show it. */
  source: string;
  bands: readonly RainBand[];
}

/**
 * CEMADEN-RJ's operational scale, verbatim from its Avisos Meteorologicos.
 * Four named bands, so `extreme` is never produced here: 50 mm/h or more is
 * their open-ended top band, "chuva muito forte". The 0.1 mm/h trace floor is
 * NOT theirs - their lowest band starts at 0 - and is added only so that a
 * gauge reading of zero is not called "chuva fraca". That addition is ours:
 * the `none` band and its label "sem chuva" are NimbAI's (`published: false`),
 * and the 0.1 lower edge of `light` is ours too, although that band's label
 * and its 5 mm/h upper edge are theirs.
 */
const CEMADEN_RJ_BANDS: readonly RainBand[] = [
  { intensity: 'none', fromMmH: 0, toMmH: TRACE_MM_H, label: 'sem chuva', published: false },
  {
    intensity: 'light',
    fromMmH: TRACE_MM_H,
    toMmH: 5,
    label: 'chuvisco e chuva fraca',
    published: true,
  },
  { intensity: 'moderate', fromMmH: 5, toMmH: 25, label: 'chuva moderada', published: true },
  { intensity: 'heavy', fromMmH: 25, toMmH: 50, label: 'chuva forte', published: true },
  {
    intensity: 'very_heavy',
    fromMmH: 50,
    toMmH: null,
    label: 'chuva muito forte',
    published: true,
  },
];

const WMO_LABELS: Record<RainIntensity, string> = {
  none: 'no rain',
  light: 'light rain',
  moderate: 'moderate rain',
  heavy: 'heavy rain',
  very_heavy: 'very heavy rain',
  extreme: 'violent rain',
};

export const RAIN_SCALES: Readonly<Record<RainScaleId, RainScale>> = {
  wmo: {
    id: 'wmo',
    name: 'Conventional five-band scale (light/moderate edge after the AMS Glossary; other edges conventional or NimbAI choice)',
    source:
      'Edge by edge. 0.1 mm/h none/light: NimbAI threshold (gauge resolution), not published. ' +
      '2.5 mm/h light/moderate: published, AMS Glossary of Meteorology. ' +
      '10 mm/h moderate/heavy: conventional, citation unverified; the AMS Glossary publishes about 7.6 mm/h ' +
      '(0.30 in/h) here, so 7.6 to below 10 mm/h is heavy under AMS and moderate on this scale. ' +
      '25 mm/h heavy/very_heavy: NimbAI choice, borrowed from the CEMADEN-RJ moderada/forte edge to obtain ' +
      'five bands; no international table is known to set it. ' +
      '50 mm/h very_heavy/extreme: conventional "violent" edge, citation unverified. ' +
      'The band labels are NimbAI wording. The id is `wmo` for compatibility; this is not a WMO table.',
    bands: RAIN_RATE_BANDS_MM_H.map((b) => ({
      ...b,
      label: WMO_LABELS[b.intensity],
      published: false,
    })),
  },
  'cemaden-rj': {
    id: 'cemaden-rj',
    name: 'CEMADEN-RJ (Brazil), Aviso Meteorologico scale',
    source:
      'CEMADEN-RJ Avisos Meteorologicos, read from municipal republications that credit them ' +
      '(cantagalo.rj.gov.br, Avisos no. 02/2026, 05/2025, 10/2026): 0-4,9 chuvisco e chuva fraca; ' +
      '5-24,9 chuva moderada; 25-49,9 chuva forte; 50 ou mais chuva muito forte. The 0,1 mm/h trace ' +
      'floor is added by NimbAI and is not theirs: it is the lower edge of chuvisco e chuva fraca and the ' +
      'whole sem chuva band, which is NimbAI wording.',
    bands: CEMADEN_RJ_BANDS,
  },
};

/** Shortest window (minutes) accepted by the accumulation reducer. */
export const MIN_ACCUMULATION_WINDOW_MIN = 5;
/** Longest window (minutes) accepted: seven days. Beyond it a mean rate says nothing about intensity. */
export const MAX_ACCUMULATION_WINDOW_MIN = 7 * 24 * 60;

const validRate = (v: number | null): v is number => v !== null && Number.isFinite(v) && v >= 0;

/**
 * Classify an instantaneous or hourly rain rate in millimetres per hour,
 * against the chosen scale (default `wmo`, a conventional scale). The two scales disagree:
 * 7 mm/h is `moderate` on both, but 20 mm/h is `heavy` on `wmo` and still
 * `moderate` on `cemaden-rj`. Say which scale you used.
 */
export function classifyRainRate(
  mmPerHour: number | null,
  scale: RainScaleId = 'wmo',
): RainIntensity | null {
  if (!validRate(mmPerHour)) return null;
  const bands = RAIN_SCALES[scale].bands;
  for (let i = bands.length - 1; i >= 0; i--) {
    const band = bands[i]!;
    if (mmPerHour >= band.fromMmH) return band.intensity;
  }
  return null;
}

/** The band a rate falls in, with the authority's own label. Null on bad input. */
export function rainBandOf(mmPerHour: number | null, scale: RainScaleId = 'wmo'): RainBand | null {
  const intensity = classifyRainRate(mmPerHour, scale);
  if (intensity === null) return null;
  return RAIN_SCALES[scale].bands.find((b) => b.intensity === intensity) ?? null;
}

/**
 * Classify an accumulation over an arbitrary window by reducing it to a mean
 * rate (mm / hours).
 *
 * Returns null for a non-finite or negative depth, for a window that is not
 * finite, is shorter than {@link MIN_ACCUMULATION_WINDOW_MIN} or is longer than
 * {@link MAX_ACCUMULATION_WINDOW_MIN}.
 *
 * Honesty about what this is: a MEAN rate. For windows shorter than an hour it
 * extrapolates a burst to an hourly rate and therefore overstates a rate that
 * will not be sustained (5 mm in 10 min reads as 30 mm/h). For long windows
 * (a day) the mean hides the peak and understates it. Treat the result as the
 * intensity the window averaged, not as the peak intensity within it. The 5
 * minute floor exists because extrapolating a shorter window by 12x or more is
 * noise.
 */
export function classifyRainAccumulation(
  mm: number | null,
  overMinutes: number,
  scale: RainScaleId = 'wmo',
): RainIntensity | null {
  if (!validRate(mm)) return null;
  if (!Number.isFinite(overMinutes)) return null;
  if (overMinutes < MIN_ACCUMULATION_WINDOW_MIN || overMinutes > MAX_ACCUMULATION_WINDOW_MIN) {
    return null;
  }
  return classifyRainRate(mm / (overMinutes / 60), scale);
}

const fmt = (n: number): string => String(Number(n.toFixed(2)));

/**
 * Print a rate so the number never contradicts the band printed next to it.
 * Rounding to two decimals can push 9.999 up to "10" or 0.0999 up to "0.1",
 * which would sit on or beyond the edge the sentence says the value is below.
 * In that case the value is truncated to two decimals instead (9.99, 0.09).
 * Display only: classification always uses the unrounded value.
 */
function fmtWithin(n: number, band: RainBand): string {
  const rounded = Number(n.toFixed(2));
  const inBand = rounded >= band.fromMmH && (band.toMmH === null || rounded < band.toMmH);
  return String(inBand ? rounded : Math.floor(n * 100) / 100);
}

/**
 * One short sentence a model can quote, naming the rate, the band and the
 * band's range. The sentence names the scale, because the band alone is
 * ambiguous between the two, and it says when the scale is conventional
 * rather than a published table or when part of the band is NimbAI's.
 */
export function describeRainRate(mmPerHour: number | null, scale: RainScaleId = 'wmo'): string {
  const intensity = classifyRainRate(mmPerHour, scale);
  if (intensity === null || mmPerHour === null) return 'Rain rate unavailable.';
  const band = RAIN_SCALES[scale].bands.find((b) => b.intensity === intensity)!;
  const name = intensity.replace('_', ' ');
  const range =
    band.toMmH === null
      ? `${fmt(band.fromMmH)} mm/h or more`
      : intensity === 'none'
        ? `below ${fmt(band.toMmH)} mm/h`
        : `${fmt(band.fromMmH)} to below ${fmt(band.toMmH)} mm/h`;
  // Only a published band may show the authority's label next to the generic name.
  const named = scale === 'wmo' || !band.published ? name : `${name} / ${band.label}`;
  let scaleText: string;
  if (scale === 'wmo') {
    scaleText = 'conventional scale wmo, not an official table';
  } else if (intensity === 'none' || intensity === 'light') {
    scaleText = `${scale} scale, 0.1 mm/h trace floor added by NimbAI`;
  } else {
    scaleText = `${scale} scale`;
  }
  return `Rain rate ${fmtWithin(mmPerHour, band)} mm/h: ${named} (${range}; ${scaleText}).`;
}
