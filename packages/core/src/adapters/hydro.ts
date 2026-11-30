import { attributionOf } from '../sources.js';
import type { HttpClient } from '../http.js';
import { SourceError, sanitizeExternalText } from '../http.js';
import type { Attribution } from '../types.js';
import { distanceKm } from './satellite.js';

// ---------------------------------------------------------------- endpoints

/**
 * INA's router is `path&param=value`, NOT `path?param=value`. With a `?` the
 * station list silently comes back with an empty `data` array, which would read
 * as "no stations" — so the separator is built literally here and the empty
 * list is also refused below.
 */
const INA_STATIONS = 'https://alerta.ina.gob.ar/pub/datos/estaciones&type=H&format=json';
const INA_OBSERVATIONS = 'https://alerta.ina.gob.ar/pub/datos/datos';
/** INA variable 2 is "Altura hidrometrica" (gage height, metres). */
const INA_VAR_GAGE_HEIGHT = 2;
const USGS_IV = 'https://waterservices.usgs.gov/nwis/iv/';
const FLOOD_API = 'https://flood-api.open-meteo.com/v1/flood';

/**
 * A river gauge stays meaningful much further than an aerodrome METAR (a
 * river integrates its whole upstream basin), but not arbitrarily far.
 */
const DEFAULT_MAX_DISTANCE_KM = 150;
const DEFAULT_DAYS = 7;
const MAX_DAYS = 30;
/** Nearest INA stations tried in turn: many listed stations are dead. */
const MAX_INA_CANDIDATES = 4;
/** USGS box half-width. Large boxes return thousands of series; ~55 km is enough. */
const USGS_HALF_SPAN_DEG = 0.5;
const FORECAST_DAYS = 10;

/** INA is Argentina, UTC-3 all year (no daylight saving since 2009). */
const INA_UTC_OFFSET_H = -3;

// ------------------------------------------------------------------- types

export type GaugeNetwork = 'ina' | 'usgs';
export type HydroStatus = 'low_water' | 'normal' | 'alert' | 'evacuation';

export interface RiverGauge {
  network: GaugeNetwork;
  stationId: string;
  name: string;
  river?: string;
  lat: number;
  lon: number;
  /** Great-circle distance from the requested point to the station. */
  distanceKm: number;
  country?: string;
  operator?: string;
}

export interface HydroThresholds {
  alertM?: number;
  evacuationM?: number;
  lowWaterM?: number;
}

export interface GaugeReading {
  gauge: RiverGauge;
  /** UTC ISO-8601. */
  observedAt: string;
  ageMin: number;
  /** Gage height in metres, null when the network reported none. */
  levelM: number | null;
  /** Discharge in m3/s, null when the network does not publish it. */
  dischargeCms: number | null;
  /** Change over roughly the last day, metres. Null when the series is too short. */
  changeM24h: number | null;
  /** Change since the previous reading, metres, with the gap it covers. */
  changeM: number | null;
  changeOverMin: number | null;
  /** Official published thresholds in metres. ABSENT when the source publishes none. */
  thresholds?: HydroThresholds;
  /** Set ONLY when a threshold exists to compare against. */
  status?: HydroStatus;
  /** The source marked the value provisional / subject to revision. */
  provisional: boolean;
  /** Plain-language notes on anything suspicious about this reading. */
  qc: string[];
  attribution: Attribution;
}

export interface ModelledDischarge {
  model: string;
  /** The grid cell the model answered for, NOT the requested point. */
  cell: { lat: number; lon: number; distanceKm: number };
  times: string[];
  unit: string;
  discharge: (number | null)[];
  ensembleMean?: (number | null)[];
  ensembleMax?: (number | null)[];
  ensembleMin?: (number | null)[];
  attribution: Attribution;
}

export interface HydroConsulted {
  network: 'ina' | 'usgs' | 'glofas';
  state: 'ok' | 'outside' | 'none' | 'failed';
  reason?: string;
}

// ------------------------------------------------------------- small utils

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Third-party text: type-checked, sanitised, single-lined, length-capped. */
function str(value: unknown, maxChars: number): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = sanitizeExternalText(value, maxChars).replace(/\s+/g, ' ').trim();
  return cleaned === '' ? null : cleaned;
}

function rec(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

const round = (v: number, decimals: number): number => {
  const k = 10 ** decimals;
  return Math.round(v * k) / k;
};

const FT_TO_M = 0.3048;
const CFS_TO_CMS = 0.0283168466;

/** USGS reports feet; the rest of NimbAI is metric. */
export const feetToMetres = (ft: number): number => round(ft * FT_TO_M, 3);
/**
 * USGS reports cubic feet per second. Rounded to 4 significant figures, not a
 * fixed number of decimals: a fixed 3 decimals turned a real 0.01 ft3/s trickle
 * into exactly 0 m3/s, which reads as a dry riverbed. USGS itself publishes
 * discharge to at most 3-4 significant figures, so nothing is lost.
 */
export const cfsToCms = (cfs: number): number => Number((cfs * CFS_TO_CMS).toPrecision(4));

function isLatLon(lat: number, lon: number): boolean {
  return lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180;
}

// ------------------------------------------------------------ geography

/**
 * Networks are chosen by geography, not by trial: asking a network that
 * cannot cover a point and reporting "no station" would misstate coverage.
 */
export function inInaDomain(lat: number, lon: number): boolean {
  // The Plata-basin countries INA serves. Generous on purpose: a point just
  // inside gets a real "none within range", one outside is never asked.
  return lon >= -74 && lon <= -53 && lat >= -55 && lat <= -21;
}

export function inUsgsDomain(lat: number, lon: number): boolean {
  const conus = lat >= 24 && lat <= 50 && lon >= -125 && lon <= -66;
  const alaska = lat >= 51 && lat <= 72 && lon >= -170 && lon <= -129;
  const hawaii = lat >= 18.5 && lat <= 22.5 && lon >= -161 && lon <= -154.5;
  const puertoRico = lat >= 17.5 && lat <= 18.7 && lon >= -68 && lon <= -65;
  return conus || alaska || hawaii || puertoRico;
}

/** Coarse outline of Brazil as [lon, lat]. Good to tens of km, no better. */
const BRAZIL_OUTLINE: ReadonlyArray<readonly [number, number]> = [
  [-60.2, 5.2],
  [-59.8, 4.2],
  [-60.0, 2.8],
  [-58.9, 1.3],
  [-56.0, 2.0],
  [-54.6, 2.3],
  [-52.6, 2.2],
  [-51.6, 4.3],
  [-50.0, 1.8],
  [-50.0, 0.0],
  [-48.5, -1.0],
  [-44.5, -2.2],
  [-41.0, -2.9],
  [-38.5, -3.7],
  [-35.2, -5.3],
  [-34.8, -7.2],
  [-35.3, -9.5],
  [-37.0, -11.0],
  [-38.8, -13.5],
  [-39.0, -17.8],
  [-40.0, -20.3],
  [-41.0, -22.0],
  [-44.0, -23.0],
  [-48.0, -25.5],
  [-48.7, -26.8],
  [-48.5, -28.5],
  [-50.3, -30.3],
  [-52.0, -32.2],
  [-53.4, -33.7],
  [-53.5, -33.0],
  [-53.1, -32.7],
  [-54.3, -31.9],
  [-55.6, -30.9],
  [-57.6, -30.2],
  [-56.0, -28.6],
  [-55.2, -27.8],
  [-54.2, -27.2],
  [-53.7, -26.3],
  [-54.62, -25.6],
  [-54.62, -24.1],
  [-55.5, -24.0],
  [-55.8, -22.4],
  [-57.9, -22.1],
  [-57.9, -20.2],
  [-58.2, -17.9],
  [-60.1, -16.3],
  [-60.5, -13.7],
  [-62.0, -12.5],
  [-65.3, -9.8],
  [-66.6, -9.9],
  [-69.5, -10.9],
  [-70.6, -11.0],
  [-72.8, -9.4],
  [-73.5, -7.4],
  [-73.0, -6.0],
  [-70.0, -4.2],
  [-69.4, -1.1],
  [-70.0, -0.2],
  [-69.6, 1.2],
  [-67.0, 1.8],
  [-67.5, 2.3],
  [-65.5, 3.8],
  [-64.0, 4.1],
  [-62.7, 4.0],
  [-60.9, 5.2],
];

/**
 * Whether the point is (approximately) in Brazil. Used only to say, in the
 * coverage text, why no Brazilian gauge was consulted. It is deliberately
 * coarse; it never selects a data source. It has verified false positives just
 * across the border (Ciudad del Este, Puerto Iguazu, Pedro Juan Caballero, Paso
 * de los Libres, Rivera), so any prose built on it must hedge.
 */
export function isProbablyBrazil(lat: number, lon: number): boolean {
  let inside = false;
  for (let i = 0, j = BRAZIL_OUTLINE.length - 1; i < BRAZIL_OUTLINE.length; j = i++) {
    const a = BRAZIL_OUTLINE[i];
    const b = BRAZIL_OUTLINE[j];
    if (a === undefined || b === undefined) continue;
    const [xi, yi] = a;
    const [xj, yj] = b;
    if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

// ------------------------------------------------- thresholds & classifier

/**
 * Official thresholds must be ordered low water < alert < evacuation among the
 * ones present. A table that is not (alert >= evacuation, say) is a data error
 * at the source; classifying against it would present a guess as an official
 * status, so the caller gets the problems instead and no status is derived.
 */
export function thresholdProblems(t: HydroThresholds | undefined): string[] {
  if (t === undefined) return [];
  const problems: string[] = [];
  if (t.alertM !== undefined && t.evacuationM !== undefined && t.alertM >= t.evacuationM) {
    problems.push(
      `Published alert level (${t.alertM} m) is not below the evacuation level (${t.evacuationM} m); thresholds are inconsistent, so no status is given.`,
    );
  }
  if (t.lowWaterM !== undefined && t.alertM !== undefined && t.lowWaterM >= t.alertM) {
    problems.push(
      `Published low-water level (${t.lowWaterM} m) is not below the alert level (${t.alertM} m); thresholds are inconsistent, so no status is given.`,
    );
  }
  if (t.lowWaterM !== undefined && t.evacuationM !== undefined && t.lowWaterM >= t.evacuationM) {
    problems.push(
      `Published low-water level (${t.lowWaterM} m) is not below the evacuation level (${t.evacuationM} m); thresholds are inconsistent, so no status is given.`,
    );
  }
  return problems;
}

/**
 * evacuation when level >= evacuationM, else alert when >= alertM, else
 * low_water when <= lowWaterM, else normal. Returns null whenever the
 * thresholds cannot support the claim:
 *  - none published, or internally inconsistent;
 *  - "normal" is only said when an alert level exists to be below. With just a
 *    low-water level, being above it does not show the river is not in alert.
 */
export function classifyLevel(
  levelM: number,
  thresholds: HydroThresholds | undefined,
): HydroStatus | null {
  if (thresholds === undefined || thresholdProblems(thresholds).length > 0) return null;
  const { alertM, evacuationM, lowWaterM } = thresholds;
  if (evacuationM !== undefined && levelM >= evacuationM) return 'evacuation';
  if (alertM !== undefined && levelM >= alertM) return 'alert';
  if (lowWaterM !== undefined && levelM <= lowWaterM) return 'low_water';
  return alertM !== undefined ? 'normal' : null;
}

// -------------------------------------------------------------------- QC

/**
 * Gage heights are relative to a local datum; beyond these it is not a river
 * stage. The limits are generous on purpose (the datum is arbitrary, and the
 * deepest big-river gauges read tens of metres), and they exist to catch
 * sentinels such as 9999 or -999, not to second-guess a high river. No source
 * publishes these exact figures, so they are judgement, biased outward — but
 * the ceiling is checked against data: across all 431 stations on INA's live
 * hydrological list the HIGHEST published threshold of any kind is 36 m (Salto
 * Grande Arriba), and the highest evacuation level after it is 31 m. So a river
 * at its own network's worst published flood level still reads 14 m below this
 * ceiling. USGS gage height (parameter 00065) is stage above a local datum and
 * is smaller again.
 */
const LEVEL_MIN_M = -10;
const LEVEL_MAX_M = 50;

/**
 * The single test for "this level is not a real river stage". `levelQc` (to
 * explain it) and the status decision (to refuse a verdict on it) both call
 * this, so they cannot disagree: a sentinel `9999` used to be called implausible
 * in qc and still classified as `evacuation`.
 */
export function isImplausibleLevel(levelM: number | null): boolean {
  return levelM !== null && (levelM < LEVEL_MIN_M || levelM > LEVEL_MAX_M);
}

/**
 * Change between two consecutive readings, in metres, beyond which the pair is
 * flagged as a possible datum shift or sentinel jump. Deliberately a size test
 * and not a rate test, and deliberately loose: real flash floods have raised
 * rivers by several metres in under an hour (the Guadalupe River, Texas, July
 * 2025 is the commonly cited case; that figure could NOT be verified here and
 * no number is asserted from it), so any m/h bound low enough to be useful
 * would fire on the very events this tool exists for and teach the reader to
 * ignore the flag. 15 m between two readings is the one thing only a sentinel,
 * a unit slip or a datum change produces. The cut-off itself is a judgement,
 * not a published figure.
 */
const JUMP_ANY_GAP_M = 15;
/** Older than a day, a "current" level is history. */
const STALE_MIN = 24 * 60;

/**
 * Status policy for flagged readings. An implausible level (sentinel, out of
 * range) never gets a status: the number is not a river stage, so comparing it
 * to flood thresholds would be a verdict on nothing. A STALE or JUMPED reading
 * keeps its status: the level is a plausible measurement, the age and the jump
 * are stated next to it in qc, and hiding "alert" on a real, high, slightly old
 * level is the worse error. Those two stay caution-grade notes, not suppression.
 */
export function levelQc(opts: {
  levelM: number | null;
  ageMin: number;
  step: { deltaM: number; overMin: number } | null;
  stationName?: string;
}): string[] {
  const qc: string[] = [];
  const { levelM, ageMin, step } = opts;
  if (levelM === null) qc.push('The network reported no gage height for this reading.');
  else if (isImplausibleLevel(levelM)) {
    qc.push(
      `Gage height ${levelM} m is outside the physically plausible range (${LEVEL_MIN_M} to ${LEVEL_MAX_M} m); treat it as an instrument or datum error. No flood status is given for it.`,
    );
  }
  if (step !== null && Math.abs(step.deltaM) >= JUMP_ANY_GAP_M) {
    qc.push(
      `The level moved ${Math.abs(step.deltaM).toFixed(2)} m between two readings ${Math.round(step.overMin)} min apart, far more than rivers normally show; it may be a datum shift or instrument fault rather than a real change, though a violent flash flood cannot be ruled out, so verify before acting on it.`,
    );
  }
  if (ageMin > STALE_MIN) {
    qc.push(
      `This reading is ${Math.round(ageMin / 60)} h old and may no longer describe the river now.`,
    );
  }
  // INA's list includes placeholder entries; the real flag is checked when the
  // list is read, this catches test-named stations that slip through.
  if (opts.stationName !== undefined && /\b(prueba|test|ensayo)\b/i.test(opts.stationName)) {
    qc.push('The station name suggests a test or placeholder entry; do not rely on it.');
  }
  return qc;
}

// --------------------------------------------------------------------- INA

/**
 * INA timestamps carry no UTC offset. They are Argentine local time, UTC-3
 * year-round, so reading them in the host's zone (as `new Date('2026-11-30T00:00:00')`
 * would) would shift every value by an amount that depends on where the server
 * runs. Interpreted as UTC-3 explicitly and returned as UTC ISO-8601. A string
 * that already carries an offset is trusted as written.
 */
export function parseInaTimestamp(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const m =
    /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/.exec(
      value.trim(),
    );
  if (m === null) return null;
  const [, y, mo, d, h, mi, s, , zone] = m;
  const year = Number(y);
  const month = Number(mo);
  const day = Number(d);
  const hour = Number(h);
  const minute = Number(mi);
  const second = Number(s);
  // Range-checked, not trusted to Date.UTC, which rolls 2026-02-31 over to
  // 03-03 and 13:45 over into next year, and maps years 0-99 to 1900-1999. A
  // corrupt timestamp must drop the reading, not date it wrongly. The year
  // window is a plausibility bound (no gauge reading predates 1900).
  if (year < 1900 || year > 2200) return null;
  if (month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) return null;
  if (day > new Date(Date.UTC(year, month, 0)).getUTCDate()) return null;

  let offsetH = INA_UTC_OFFSET_H;
  if (zone !== undefined) {
    if (zone === 'Z') offsetH = 0;
    else {
      const z = /^([+-])(\d{2}):?(\d{2})$/.exec(zone);
      if (z === null) return null;
      const zh = Number(z[2]);
      const zm = Number(z[3]);
      if (zh > 23 || zm > 59) return null;
      offsetH = (z[1] === '-' ? -1 : 1) * (zh + zm / 60);
    }
  }
  // Local time = UTC + offset, hence UTC = local - offset.
  const ms = Date.UTC(year, month - 1, day, hour, minute, second) - offsetH * 3_600_000;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export interface InaStation {
  id: number;
  name: string;
  lat: number;
  lon: number;
  river?: string;
  country?: string;
  operator?: string;
  thresholds?: HydroThresholds;
  /** Why a published threshold was ignored; surfaced in the reading's qc. */
  thresholdNotes?: string[];
}

function thresholdFrom(value: unknown): number | undefined {
  // INA publishes null where it has no official figure. Never filled in.
  const n = num(value);
  return n === null ? undefined : n;
}

function toInaStation(raw: unknown): InaStation | null {
  const r = rec(raw);
  if (r === null) return null;
  // Gage height only, and only real stations: `real: false` / null marks
  // placeholders and test entries in INA's catalogue.
  if (r.var !== 'H' || r.real !== true) return null;
  const id = num(r.sitecode);
  const lat = num(r.lat);
  const lon = num(r.lon);
  const name = str(r.nombre, 120);
  if (id === null || !Number.isInteger(id) || lat === null || lon === null || name === null) {
    return null;
  }
  if (!isLatLon(lat, lon)) return null;
  const station: InaStation = { id, name, lat, lon };
  const river = str(r.rio, 80);
  if (river !== null) station.river = river;
  const country = str(r.pais, 40);
  if (country !== null) station.country = country;
  const operator = str(r.propietario, 80) ?? str(r.nombre_red, 80);
  if (operator !== null) station.operator = operator;

  const thresholds: HydroThresholds = {};
  const notes: string[] = [];
  // Measured on the live INA list (431 records, 2026-11-30): INA marks an absent
  // threshold with null, not 0. nivel_de_alerta: 349 null, 82 positive, 0 zero,
  // 0 negative. nivel_de_evacuacion: 356 null, 75 positive, 0 zero, 0 negative.
  // nivel_de_aguas_bajas: 359 null, 67 positive, 5 zero, 0 negative. So an alert
  // or evacuation level of 0 or below never occurs in real data and is treated as
  // implausible: it is dropped with a qc note, because keeping it would classify
  // every level as alert or evacuation. The low-water level is kept as published:
  // the 5 zeros are real records, and 0 m is a plausible low-water datum for a
  // gauge whose zero is set at the low-water reference. Whether those five are a
  // real datum or a placeholder is UNVERIFIED, so the code accepts them; a level
  // at or below 0 m on such a station then reads `low_water`.
  const alert = thresholdFrom(r.nivel_de_alerta);
  const evac = thresholdFrom(r.nivel_de_evacuacion);
  const low = thresholdFrom(r.nivel_de_aguas_bajas);
  const ignore = (label: string, v: number): void => {
    notes.push(
      `INA lists a ${label} level of ${v} m, which is not usable as a threshold (it may be a placeholder for "none"); it is ignored and no status is derived from it.`,
    );
  };
  if (alert !== undefined) {
    if (alert > 0) thresholds.alertM = alert;
    else ignore('alert', alert);
  }
  if (evac !== undefined) {
    if (evac > 0) thresholds.evacuationM = evac;
    else ignore('evacuation', evac);
  }
  if (low !== undefined) thresholds.lowWaterM = low;
  if (Object.keys(thresholds).length > 0) station.thresholds = thresholds;
  if (notes.length > 0) station.thresholdNotes = notes;
  return station;
}

function inaFailure(what: string): SourceError {
  return new SourceError(
    `INA answered with ${what}.`,
    undefined,
    'Treat the Argentine gauge network as unavailable for now and say so; do not report this as "no gauge nearby".',
  );
}

export function parseInaStations(payload: unknown): InaStation[] {
  const body = rec(payload);
  const data = body?.data;
  if (!Array.isArray(data)) throw inaFailure('an unexpected shape instead of a station list');
  // The real list has hundreds of entries. An empty one is what the router
  // returns when the URL uses `?` instead of `&`, i.e. a failure that looks
  // like "no stations", so it is refused rather than read as absence.
  if (data.length === 0) throw inaFailure('an empty station list');
  const usable = data.map(toInaStation).filter((s): s is InaStation => s !== null);
  // A non-empty list that yields nothing is not "no stations": the real list
  // has hundreds of gage-height entries, so zero readable ones means `var`,
  // `real` or the coordinates changed shape. That is an unparseable answer.
  if (usable.length === 0) {
    throw inaFailure(
      `a station list of ${data.length} entries none of which could be read as a gage-height station`,
    );
  }
  return usable;
}

interface InaPoint {
  atMs: number;
  levelM: number;
}

export function parseInaObservations(payload: unknown): InaPoint[] {
  const body = rec(payload);
  const data = body?.data;
  if (!Array.isArray(data)) {
    // A station with nothing in the window is an ANSWER, not a failure. INA
    // replies with no `data` key at all and a `mensaje` such as "No se
    // encontraron resultados"; treating that as a source failure is the same
    // mislabel as reporting a failure as an absence, only in reverse, and it
    // made four consecutive empty stations throw "all INA gauges failed".
    if (data === undefined && typeof body?.mensaje === 'string') return [];
    throw inaFailure('an unexpected shape instead of observations');
  }
  const points: InaPoint[] = [];
  let unreadable = 0;
  for (const item of data) {
    const r = rec(item);
    if (r === null) {
      unreadable++;
      continue;
    }
    const level = num(r.valor);
    const iso = parseInaTimestamp(r.timestart);
    if (level === null || iso === null) {
      unreadable++;
      continue;
    }
    points.push({ atMs: Date.parse(iso), levelM: level });
  }
  // Rows were served and NONE could be read: that is a format we do not
  // understand, not a station with no readings. Saying "reported no readings"
  // here would turn a schema change into a false absence.
  if (points.length === 0 && unreadable > 0) {
    throw inaFailure(`${unreadable} observation row(s) in a shape this version cannot read`);
  }
  return points.sort((a, b) => a.atMs - b.atMs);
}

/** Tolerance when looking for "the reading a day earlier": covers 3-hourly series. */
const DAY_TOLERANCE_MS = 6 * 3_600_000;

function buildInaReading(
  station: InaStation,
  gauge: RiverGauge,
  points: InaPoint[],
  now: number,
): GaugeReading | null {
  const latest = points[points.length - 1];
  if (latest === undefined) return null;
  const prev = points[points.length - 2];

  let changeM: number | null = null;
  let changeOverMin: number | null = null;
  if (prev !== undefined) {
    changeM = round(latest.levelM - prev.levelM, 3);
    changeOverMin = Math.round((latest.atMs - prev.atMs) / 60_000);
  }

  let changeM24h: number | null = null;
  const target = latest.atMs - 24 * 3_600_000;
  let best: InaPoint | undefined;
  for (const p of points) {
    if (p === latest) continue;
    if (Math.abs(p.atMs - target) <= DAY_TOLERANCE_MS) {
      if (best === undefined || Math.abs(p.atMs - target) < Math.abs(best.atMs - target)) best = p;
    }
  }
  if (best !== undefined) changeM24h = round(latest.levelM - best.levelM, 3);

  const ageMin = Math.max(0, Math.round((now - latest.atMs) / 60_000));
  const thresholdQc = thresholdProblems(station.thresholds);
  const qc = [
    ...levelQc({
      levelM: latest.levelM,
      ageMin,
      step:
        changeM !== null && changeOverMin !== null
          ? { deltaM: changeM, overMin: changeOverMin }
          : null,
      stationName: station.name,
    }),
    ...thresholdQc,
    ...(station.thresholdNotes ?? []),
  ];

  const reading: GaugeReading = {
    gauge,
    observedAt: new Date(latest.atMs).toISOString(),
    ageMin,
    levelM: latest.levelM,
    dischargeCms: null,
    changeM24h,
    changeM,
    changeOverMin,
    provisional: false,
    qc,
    attribution: attributionOf('ina'),
  };
  if (station.thresholds !== undefined) {
    reading.thresholds = station.thresholds;
    // Never a verdict on a level QC has already called implausible (9999, -999).
    const status = isImplausibleLevel(latest.levelM)
      ? null
      : classifyLevel(latest.levelM, station.thresholds);
    if (status !== null) reading.status = status;
  }
  return reading;
}

/** `YYYY-MM-DD` in Argentine local time, which is what INA's date filters use. */
function inaDate(ms: number): string {
  return new Date(ms + INA_UTC_OFFSET_H * 3_600_000).toISOString().slice(0, 10);
}

interface GaugeLookup {
  reading: GaugeReading | null;
  reason?: string;
}

async function lookupIna(
  http: HttpClient,
  lat: number,
  lon: number,
  maxDistance: number,
  days: number,
): Promise<GaugeLookup> {
  const stations = parseInaStations(await http.json<unknown>(INA_STATIONS));
  const ranked = stations
    .map((s) => ({ s, d: distanceKm(lat, lon, s.lat, s.lon) }))
    .sort((a, b) => a.d - b.d);
  const within = ranked.filter((c) => c.d <= maxDistance);
  const nearest = ranked[0];
  if (nearest === undefined)
    return { reading: null, reason: 'INA listed no usable gauge stations.' };
  if (within.length === 0) {
    return {
      reading: null,
      reason: `The nearest INA gauge (${nearest.s.name}) is ${round(nearest.d, 1)} km away, beyond the ${maxDistance} km limit.`,
    };
  }

  const now = Date.now();
  const timeEnd = inaDate(now);
  const timeStart = inaDate(now - days * 86_400_000);
  const tried = within.slice(0, MAX_INA_CANDIDATES);
  const failures: string[] = [];
  for (const { s, d } of tried) {
    const url =
      `${INA_OBSERVATIONS}&timeStart=${timeStart}&timeEnd=${timeEnd}` +
      `&siteCode=${s.id}&varId=${INA_VAR_GAGE_HEIGHT}&format=json`;
    // Per candidate: one rejected request or odd payload must not cost the
    // other nearby stations.
    let points: InaPoint[];
    try {
      points = parseInaObservations(await http.json<unknown>(url));
    } catch (err) {
      failures.push(`${s.name}: ${reasonOf(err)}`);
      continue;
    }
    const gauge: RiverGauge = {
      network: 'ina',
      stationId: String(s.id),
      name: s.name,
      lat: s.lat,
      lon: s.lon,
      distanceKm: round(d, 1),
    };
    if (s.river !== undefined) gauge.river = s.river;
    if (s.country !== undefined) gauge.country = s.country;
    if (s.operator !== undefined) gauge.operator = s.operator;
    const reading = buildInaReading(s, gauge, points, now);
    if (reading !== null) return { reading };
  }
  // Every candidate errored: the answer is unknown, which is a failure, not "none".
  if (failures.length === tried.length) {
    throw new SourceError(
      `All ${tried.length} nearest INA gauges failed: ${failures.join('; ')}`,
      undefined,
      'Treat the Argentine gauge network as unavailable for now and say so; do not report this as "no gauge nearby".',
    );
  }
  const failedBit =
    failures.length > 0
      ? ` ${failures.length} of them errored (${failures.join('; ')}), so the absence of readings may not be real.`
      : '';
  return {
    reading: null,
    reason: `${within.length} INA gauge(s) lie within ${maxDistance} km, but the ${tried.length} nearest reported no readings in the last ${days} day(s).${failedBit}`,
  };
}

// -------------------------------------------------------------------- USGS

interface UsgsSite {
  code: string;
  name: string;
  lat: number;
  lon: number;
  level?: { atMs: number; ft: number; qualifiers: string[] };
  discharge?: { atMs: number; cfs: number; qualifiers: string[] };
}

/** Qualifiers worth surfacing beyond "provisional". Anything else is ignored. */
// A Map, not an object: the qualifier comes from the network, and `constructor`
// or `__proto__` must not resolve to something on Object.prototype.
const USGS_QUALIFIER_NOTES: ReadonlyMap<string, string> = new Map([
  ['e', 'USGS marks the value as estimated.'],
  ['Eqp', 'USGS flags an equipment malfunction.'],
  ['Ice', 'USGS flags ice affecting the measurement.'],
  ['Mnt', 'USGS flags the station as under maintenance.'],
  ['Dis', 'USGS flags the station as discontinued.'],
  ['Ssn', 'USGS flags the station as seasonal, outside its season.'],
]);

/** A plain decimal number; rejects '', whitespace, hex and 'Infinity' that Number() would accept. */
const DECIMAL = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

export function parseUsgs(payload: unknown): UsgsSite[] {
  const series = rec(rec(payload)?.value)?.timeSeries;
  if (!Array.isArray(series)) {
    throw new SourceError(
      'USGS answered with an unexpected shape instead of a list of time series.',
      undefined,
      'Treat the US gauge network as unavailable for now and say so; do not report this as "no gauge nearby".',
    );
  }
  const sites = new Map<string, UsgsSite>();
  let understood = 0;
  for (const item of series) {
    const ts = rec(item);
    const info = rec(ts?.sourceInfo);
    const variable = rec(ts?.variable);
    if (ts === null || info === null || variable === null) continue;

    const siteCodeEntry = Array.isArray(info.siteCode) ? rec(info.siteCode[0]) : null;
    const code = typeof siteCodeEntry?.value === 'string' ? siteCodeEntry.value : null;
    // USGS site numbers are 8 to 15 digits; the code is interpolated into text.
    if (code === null || !/^\d{8,15}$/.test(code)) continue;
    const geo = rec(rec(info.geoLocation)?.geogLocation);
    const lat = num(geo?.latitude);
    const lon = num(geo?.longitude);
    const name = str(info.siteName, 120);
    if (lat === null || lon === null || name === null || !isLatLon(lat, lon)) continue;

    const varEntry = Array.isArray(variable.variableCode) ? rec(variable.variableCode[0]) : null;
    const param = varEntry?.value;
    const unit = rec(variable.unit)?.unitCode;
    // noDataValue is a number in the feed, but a numeric string is tolerated.
    const noDataRaw = variable.noDataValue;
    const noData =
      num(noDataRaw) ??
      (typeof noDataRaw === 'string' && DECIMAL.test(noDataRaw.trim()) ? Number(noDataRaw) : null);
    understood++;

    const valueBlock = Array.isArray(ts.values) ? rec(ts.values[0]) : null;
    const points = Array.isArray(valueBlock?.value) ? valueBlock.value : [];
    let last: { atMs: number; v: number; qualifiers: string[] } | undefined;
    for (const p of points) {
      const pr = rec(p);
      if (pr === null || typeof pr.value !== 'string' || typeof pr.dateTime !== 'string') continue;
      // Unlike INA, USGS timestamps carry an offset; one that does not is
      // refused rather than guessed.
      if (!/(Z|[+-]\d{2}:\d{2})$/.test(pr.dateTime)) continue;
      const atMs = Date.parse(pr.dateTime);
      // Number('') is 0: a blank value would read as a dry river.
      const text = pr.value.trim();
      if (!DECIMAL.test(text)) continue;
      const v = Number(text);
      if (!Number.isFinite(atMs) || !Number.isFinite(v)) continue;
      if (noData !== null && v === noData) continue;
      const qualifiers = Array.isArray(pr.qualifiers)
        ? pr.qualifiers.filter((q): q is string => typeof q === 'string').slice(0, 10)
        : [];
      if (last === undefined || atMs >= last.atMs) last = { atMs, v, qualifiers };
    }
    if (last === undefined) continue;

    let site = sites.get(code);
    if (site === undefined) {
      site = { code, name, lat, lon };
      sites.set(code, site);
    }
    // Units are checked, not assumed: a series in anything but feet / ft3/s is
    // skipped rather than converted with the wrong factor.
    if (param === '00065' && unit === 'ft') {
      site.level = { atMs: last.atMs, ft: last.v, qualifiers: last.qualifiers };
    } else if (param === '00060' && unit === 'ft3/s') {
      site.discharge = { atMs: last.atMs, cfs: last.v, qualifiers: last.qualifiers };
    }
  }
  // Series were listed but none passed validation: we could not understand the
  // answer, which is not the same as there being no gauge.
  if (series.length > 0 && understood === 0) {
    throw new SourceError(
      `USGS listed ${series.length} time series, none of which could be read.`,
      undefined,
      'Treat the US gauge network as unavailable for now and say so; do not report this as "no gauge nearby".',
    );
  }
  return [...sites.values()].filter((s) => s.level !== undefined || s.discharge !== undefined);
}

/**
 * Real extent of the USGS search box at a latitude. The box is +-0.5 degrees
 * in BOTH axes, but a degree of longitude shrinks with cos(latitude): about 89
 * km east-west at 37N and about 49 km at 64N, against a constant ~111 km
 * north-south. It is a rectangle, not a circle, so a gauge just outside an edge
 * is missed while one in a corner (farther than the half-width) is returned.
 */
function usgsBoxKm(lat: number): { eastWestKm: number; northSouthKm: number } {
  const full = 2 * USGS_HALF_SPAN_DEG;
  return {
    eastWestKm: Math.round(full * 111.32 * Math.max(0, Math.cos((lat * Math.PI) / 180))),
    northSouthKm: Math.round(full * 111),
  };
}

function describeUsgsBox(lat: number): string {
  const { eastWestKm, northSouthKm } = usgsBoxKm(lat);
  return `a box ${2 * USGS_HALF_SPAN_DEG} degree wide and high centred on the point (about ${eastWestKm} km east-west by ${northSouthKm} km north-south at latitude ${round(lat, 1)})`;
}

/**
 * The USGS instantaneous-values service is slow and its payload large: measured
 * on 2026-11-30 for a +-0.5 degree box around Dallas, 126 KB took 27 s on one
 * call and 35 s on another, 12-14 s on others, and one call was still going at
 * 30 s. The 12 s default aborted a good share of them, so this one request
 * gets 60 s (about twice the slowest completed response seen). No retry: a
 * retry after a 60 s timeout would double the wall time of an already slow
 * call, and the failure is reported as `failed` either way.
 */
const USGS_TIMEOUT_MS = 60_000;

async function lookupUsgs(
  http: HttpClient,
  lat: number,
  lon: number,
  maxDistance: number,
): Promise<GaugeLookup> {
  const d = USGS_HALF_SPAN_DEG;
  // bBox order is west,south,east,north, at most 7 decimals each.
  const bBox = [lon - d, lat - d, lon + d, lat + d].map((v) => round(v, 7)).join(',');
  const url = `${USGS_IV}?${new URLSearchParams({
    format: 'json',
    bBox,
    parameterCd: '00065,00060',
    siteStatus: 'active',
    // Stream sites only: a river query does not want wells, springs or lakes.
    // Checked live (HTTP 200, same gauges returned), but it barely shrinks the
    // payload around Dallas (126180 vs 126125 bytes) because that box is
    // already almost all stream sites; it only helps in mixed areas. Filters
    // that did cut size (modifiedSince) would hide stale gauges, so none is used.
    siteType: 'ST',
  }).toString()}`;
  const sites = parseUsgs(
    await http.json<unknown>(url, { timeoutMs: USGS_TIMEOUT_MS, retries: 0 }),
  );

  const ranked = sites
    .map((s) => ({ s, d: distanceKm(lat, lon, s.lat, s.lon) }))
    .sort((a, b) => a.d - b.d);
  const nearest = ranked[0];
  if (nearest === undefined) {
    return {
      reading: null,
      reason: `No active USGS gauge reported inside ${describeUsgsBox(lat)}.`,
    };
  }
  if (nearest.d > maxDistance) {
    return {
      reading: null,
      reason: `The nearest USGS gauge in the searched box (${nearest.s.name}) is ${round(nearest.d, 1)} km away, beyond the ${maxDistance} km limit.`,
    };
  }

  const { s } = nearest;
  const parts = [s.level, s.discharge].filter((p) => p !== undefined);
  // Age and observedAt describe the value reported as the level; a fresh
  // discharge must not mask a dead stage sensor. Discharge-only gauges use it.
  const atMs = (s.level ?? s.discharge)?.atMs ?? Date.now();
  const qualifiers = new Set(parts.flatMap((p) => p.qualifiers));
  const levelM = s.level === undefined ? null : feetToMetres(s.level.ft);
  const ageMin = Math.max(0, Math.round((Date.now() - atMs) / 60_000));
  const qc = levelQc({ levelM, ageMin, step: null, stationName: s.name }).filter(
    // A discharge-only gauge is normal for USGS; "no gage height" is not suspicious there.
    (note) => !(levelM === null && s.discharge !== undefined && note.startsWith('The network')),
  );
  for (const q of qualifiers) {
    const note = USGS_QUALIFIER_NOTES.get(q);
    if (note !== undefined) qc.push(note);
  }
  if (s.level !== undefined && s.discharge !== undefined && s.level.atMs !== s.discharge.atMs) {
    qc.push('Gage height and discharge come from different timestamps.');
  }
  // "No trend" and "discharge only" are facts about the feed, not suspicion:
  // they are said in `coverage`, and qc stays for things that look wrong.

  const gauge: RiverGauge = {
    network: 'usgs',
    stationId: s.code,
    name: s.name,
    lat: s.lat,
    lon: s.lon,
    distanceKm: round(nearest.d, 1),
    country: 'United States',
    operator: 'USGS',
  };
  return {
    reading: {
      gauge,
      observedAt: new Date(atMs).toISOString(),
      ageMin,
      levelM,
      dischargeCms: s.discharge === undefined ? null : cfsToCms(s.discharge.cfs),
      changeM24h: null,
      changeM: null,
      changeOverMin: null,
      // No `thresholds` and no `status`: this feed publishes no flood levels,
      // and an absent key is not the same as a threshold of zero.
      provisional: qualifiers.has('P'),
      qc,
      attribution: attributionOf('usgs'),
    },
  };
}

// ------------------------------------------------------------------ GloFAS

function series(daily: Record<string, unknown>, key: string, length: number) {
  const v = daily[key];
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length !== length) {
    throw new SourceError(
      `The flood API's "${key}" series does not match its time axis.`,
      undefined,
      'Treat modelled river discharge as unavailable and say so.',
    );
  }
  return v.map(num);
}

const MAX_FLOOD_TIMES = 200;
const FLOOD_TIME = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?)?$/;

export function parseFlood(payload: unknown, lat: number, lon: number): ModelledDischarge | null {
  const body = rec(payload);
  const daily = rec(body?.daily);
  const cellLat = num(body?.latitude);
  const cellLon = num(body?.longitude);
  const times = daily?.time;
  if (
    body === null ||
    daily === null ||
    cellLat === null ||
    cellLon === null ||
    !isLatLon(cellLat, cellLon) ||
    !Array.isArray(times) ||
    // The request asks for at most 30 past + 10 forecast days; 200 is generous.
    // Each label must look like a date, which also keeps free text out of the
    // model-facing JSON.
    times.length > MAX_FLOOD_TIMES ||
    !times.every((t) => typeof t === 'string' && FLOOD_TIME.test(t))
  ) {
    throw new SourceError(
      'The flood API answered with an unexpected shape.',
      undefined,
      'Treat modelled river discharge as unavailable and say so.',
    );
  }
  const discharge = series(daily, 'river_discharge', times.length);
  if (discharge === undefined || discharge.every((v) => v === null)) return null;

  const units = rec(body.daily_units);
  const unit =
    units?.river_discharge === 'm³/s' ? 'm3/s' : (str(units?.river_discharge, 16) ?? 'm3/s');
  const out: ModelledDischarge = {
    model: 'GloFAS (Open-Meteo Flood API)',
    cell: {
      lat: cellLat,
      lon: cellLon,
      distanceKm: round(distanceKm(lat, lon, cellLat, cellLon), 1),
    },
    times: times as string[],
    unit,
    discharge,
    attribution: attributionOf('open-meteo'),
  };
  const mean = series(daily, 'river_discharge_mean', times.length);
  const max = series(daily, 'river_discharge_max', times.length);
  const min = series(daily, 'river_discharge_min', times.length);
  if (mean !== undefined) out.ensembleMean = mean;
  if (max !== undefined) out.ensembleMax = max;
  if (min !== undefined) out.ensembleMin = min;
  return out;
}

async function lookupFlood(
  http: HttpClient,
  lat: number,
  lon: number,
  days: number,
): Promise<ModelledDischarge | null> {
  const url = `${FLOOD_API}?${new URLSearchParams({
    latitude: String(lat),
    longitude: String(lon),
    daily: 'river_discharge,river_discharge_mean,river_discharge_max,river_discharge_min',
    past_days: String(days),
    forecast_days: String(FORECAST_DAYS),
  }).toString()}`;
  return parseFlood(await http.json<unknown>(url), lat, lon);
}

// ---------------------------------------------------------------- coverage

const reasonOf = (err: unknown): string =>
  err instanceof Error ? sanitizeExternalText(err.message, 300) : 'unknown error';

const NETWORK_LABEL: Record<GaugeNetwork, string> = { ina: 'INA', usgs: 'USGS' };

function describeThresholds(reading: GaugeReading): string {
  const t = reading.thresholds;
  const network = NETWORK_LABEL[reading.gauge.network];
  if (t === undefined) {
    return `${network} publishes no alert or flood thresholds for this station, so no flood status is given: a level on its own does not say whether the river is high, and NimbAI does not invent a threshold.`;
  }
  const bits: string[] = [];
  if (t.lowWaterM !== undefined) bits.push(`low water ${t.lowWaterM} m`);
  if (t.alertM !== undefined) bits.push(`alert ${t.alertM} m`);
  if (t.evacuationM !== undefined) bits.push(`evacuation ${t.evacuationM} m`);
  const missing: string[] = [];
  if (t.lowWaterM === undefined) missing.push('low water');
  if (t.alertM === undefined) missing.push('alert');
  if (t.evacuationM === undefined) missing.push('evacuation');
  const gap =
    missing.length > 0 ? ` It publishes no ${missing.join(' or ')} level for this station.` : '';
  const status =
    reading.status !== undefined
      ? ''
      : isImplausibleLevel(reading.levelM)
        ? ' No status is given because the reported level is physically implausible (see the quality notes).'
        : ' No status is given because the published levels cannot support one.';
  return `Thresholds (${bits.join(', ')}) are the ones ${network} itself publishes for this station; NimbAI adds none.${gap}${status}`;
}

/**
 * Said for a point that falls inside the coarse Brazil outline. The outline is
 * good to tens of km, so the sentence says "falls inside an approximate outline"
 * and not "is in Brazil": Puerto Iguazu (Argentina) and Ciudad del Este
 * (Paraguay) both test positive. The gauge found, if any, may be the point's own
 * national gauge or a cross-border one, and the text offers both readings. Near
 * the border an INA station can be the nearest gauge to a Brazilian town
 * (Puerto Iguazu is 7.7 km from Foz do Iguacu), so a gauge-found variant exists
 * rather than telling the reader there is none while handing them one.
 */
function describeBrazil(gauge: GaugeReading | null): string {
  const gap =
    "This point falls inside an approximate outline of Brazil (good to tens of km, so near a border it may actually be in a neighbouring country). If it is in Brazil, no BRAZILIAN gauge network is in the NimbAI catalogue: ANA's modern HidroWebService requires registered credentials (HTTP 401 without them), and its legacy telemetry service is unreliable and would need a 4 MB station download per call.";
  if (gauge === null) {
    return `${gap} The modelled series below is not a substitute for a gauge.`;
  }
  const country = gauge.gauge.country;
  const own = country === undefined ? "a neighbouring country's" : `${country}'s`;
  return `${gap} The gauge above comes from ${own} network. If the point really is in Brazil it is a cross-border station measuring its own river at its own site; if the point is actually on that side of the border it is simply the local national gauge. Either way, check that it is the water body you mean.`;
}

function describeModel(modelled: ModelledDischarge): string {
  return `The modelled discharge is GloFAS river-network output served by Open-Meteo, a model and not a measurement. It answers for the model's cell at ${modelled.cell.lat}, ${modelled.cell.lon}, ${modelled.cell.distanceKm} km from the requested point, not for the point itself. At about 0.05 degrees (roughly 5 km) the nearest cell can be a small tributary rather than the river you mean: measured in testing, this model answers about 1.7 m3/s at Foz do Iguacu, where the Parana runs in the thousands. Check the magnitude against the river you have in mind before relying on the numbers.`;
}

// --------------------------------------------------------------- main API

export async function getRiverLevel(
  http: HttpClient,
  input: { lat: number; lon: number; maxDistanceKm?: number; days?: number },
): Promise<{
  gauge: GaugeReading | null;
  modelled: ModelledDischarge | null;
  coverage: string;
  consulted: HydroConsulted[];
}> {
  const { lat, lon } = input;
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || !isLatLon(lat, lon)) {
    throw new RangeError('lat must be within -90..90 and lon within -180..180.');
  }
  const maxDistance =
    input.maxDistanceKm !== undefined &&
    Number.isFinite(input.maxDistanceKm) &&
    input.maxDistanceKm > 0
      ? input.maxDistanceKm
      : DEFAULT_MAX_DISTANCE_KM;
  const days = Math.min(MAX_DAYS, Math.max(1, Math.round(input.days ?? DEFAULT_DAYS)));

  const useIna = inInaDomain(lat, lon);
  const useUsgs = inUsgsDomain(lat, lon);

  // allSettled, never all: one network failing must not lose the others.
  const [inaRes, usgsRes, floodRes] = await Promise.allSettled([
    useIna ? lookupIna(http, lat, lon, maxDistance, days) : Promise.resolve(null),
    useUsgs ? lookupUsgs(http, lat, lon, maxDistance) : Promise.resolve(null),
    lookupFlood(http, lat, lon, days),
  ]);

  const consulted: HydroConsulted[] = [];
  let gauge: GaugeReading | null = null;

  const gaugeEntry = (
    network: 'ina' | 'usgs',
    used: boolean,
    res: PromiseSettledResult<GaugeLookup | null>,
    outsideReason: string,
  ): void => {
    if (!used) {
      consulted.push({ network, state: 'outside', reason: outsideReason });
    } else if (res.status === 'rejected') {
      consulted.push({ network, state: 'failed', reason: reasonOf(res.reason) });
    } else if (res.value?.reading != null) {
      consulted.push({ network, state: 'ok' });
      if (gauge === null || res.value.reading.gauge.distanceKm < gauge.gauge.distanceKm) {
        gauge = res.value.reading;
      }
    } else {
      consulted.push({
        network,
        state: 'none',
        reason: res.value?.reason ?? 'No gauge found.',
      });
    }
  };
  gaugeEntry(
    'ina',
    useIna,
    inaRes,
    "The point is outside INA's domain (the Plata-basin countries, roughly 74W-53W and 55S-21S).",
  );
  gaugeEntry('usgs', useUsgs, usgsRes, 'The point is not within the United States.');

  let modelled: ModelledDischarge | null = null;
  if (floodRes.status === 'rejected') {
    consulted.push({ network: 'glofas', state: 'failed', reason: reasonOf(floodRes.reason) });
  } else if (floodRes.value === null) {
    consulted.push({
      network: 'glofas',
      state: 'none',
      reason: 'The model has no river discharge for this location (not on its river network).',
    });
  } else {
    modelled = floodRes.value;
    consulted.push({ network: 'glofas', state: 'ok' });
  }

  // Every source we were entitled to ask failed: that is a source failure, not
  // an answer. Throwing keeps it from reading as "no river, no gauge".
  const attempted = consulted.filter((c) => c.state !== 'outside');
  if (attempted.length > 0 && attempted.every((c) => c.state === 'failed')) {
    throw new SourceError(
      `Every hydrology source failed: ${attempted.map((c) => `${c.network}: ${c.reason ?? 'failed'}`).join('; ')}`,
      undefined,
      'Say that river data is unavailable right now; do not report it as "no gauge nearby" or "river normal".',
    );
  }

  const parts: string[] = [];
  const picked = gauge as GaugeReading | null;
  if (picked !== null) {
    const g = picked.gauge;
    const riverBit = g.river === undefined ? '' : ` on ${g.river}`;
    const provisional = picked.provisional
      ? ` ${NETWORK_LABEL[g.network]} marks these values provisional and subject to revision; say so when you quote them.`
      : '';
    parts.push(
      `Gauge reading from ${g.name}${riverBit} (${NETWORK_LABEL[g.network]} station ${g.stationId}), ${g.distanceKm} km from the requested point and ${picked.ageMin} min old. A gauge measures the river at the station, not at the requested point: the level differs upstream and downstream, and the station may be on a different river from the one you mean.${provisional}`,
    );
    parts.push(describeThresholds(picked));
    if (g.network === 'usgs') {
      parts.push(
        'USGS offers only the latest value from this feed, so no trend (change since the previous reading or over 24 h) is given.' +
          (picked.levelM === null
            ? ' This gauge reports discharge only; no gage height is available.'
            : ''),
      );
    }
  } else {
    const failed = consulted.filter((c) => c.state === 'failed' && c.network !== 'glofas');
    const empty = consulted.filter((c) => c.state === 'none' && c.network !== 'glofas');
    const outside = consulted.filter((c) => c.state === 'outside');
    for (const c of empty) {
      parts.push(
        `No ${NETWORK_LABEL[c.network as GaugeNetwork]} gauge reading: ${c.reason ?? 'none found'}`,
      );
    }
    for (const c of failed) {
      parts.push(
        `The ${NETWORK_LABEL[c.network as GaugeNetwork]} lookup failed (${c.reason ?? 'unknown error'}). That is not the same as having no gauge nearby: the answer is unknown.`,
      );
    }
    if (outside.length === consulted.filter((c) => c.network !== 'glofas').length) {
      parts.push(
        'No gauge network in the NimbAI catalogue covers this location (INA for Argentina, USGS for the United States), so there is no measured river level to report.',
      );
    }
  }
  if (isProbablyBrazil(lat, lon)) parts.push(describeBrazil(picked));

  if (modelled !== null) {
    parts.push(describeModel(modelled));
  } else {
    const flood = consulted.find((c) => c.network === 'glofas');
    parts.push(
      flood?.state === 'failed'
        ? `The GloFAS modelled-discharge lookup failed (${flood.reason ?? 'unknown error'}); modelled discharge is unavailable, which is not the same as there being no river.`
        : `GloFAS has no modelled discharge for this point (${flood?.reason ?? 'no river cell'}).`,
    );
  }
  // Stated whenever USGS was asked, not only when it answered: "no USGS gauge"
  // means nothing until the reader knows how far was searched.
  if (consulted.some((c) => c.network === 'usgs' && c.state !== 'outside')) {
    parts.push(
      `USGS was searched in ${describeUsgsBox(lat)}. That is a rectangle, not a circle: a gauge just outside an edge was not seen, while one in a corner can be returned although it is farther away than the edge gauge that was missed, so "nearest" means nearest inside the box, and a gauge beyond the box would not have been seen whatever maxDistanceKm was asked for.`,
    );
  }

  return { gauge: picked, modelled, coverage: parts.join(' '), consulted };
}
