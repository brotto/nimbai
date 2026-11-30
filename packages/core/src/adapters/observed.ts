import { attributionOf } from '../sources.js';
import type { HttpClient } from '../http.js';
import { SourceError, sanitizeExternalText } from '../http.js';
import type { Attribution } from '../types.js';
import { distanceKm } from './satellite.js';

const METAR_ENDPOINT = 'https://aviationweather.gov/api/data/metar';

/**
 * Half-width of the search box around the point, in degrees. ~1.5° keeps the
 * query small (the API slows markedly on wide boxes) while still reaching a
 * station in most inhabited areas.
 */
const SEARCH_HALF_SPAN_DEG = 1.5;

/**
 * Beyond this, an aerodrome observation says little about the user's weather:
 * a METAR 200 km away is a different airmass, not "current conditions here".
 */
const DEFAULT_MAX_DISTANCE_KM = 100;

interface MetarRecord {
  icaoId?: string;
  name?: string;
  lat?: number;
  lon?: number;
  elev?: number;
  obsTime?: number;
  reportTime?: string;
  temp?: number | null;
  dewp?: number | null;
  wdir?: number | string | null;
  wspd?: number | null;
  wgst?: number | null;
  visib?: number | string | null;
  altim?: number | null;
  cover?: string | null;
  rawOb?: string;
}

/** One thing that looks wrong about this report. */
export interface QcFlag {
  /** Stable machine id, e.g. 'dewpoint-above-temperature'. */
  code: string;
  /** The field it concerns, when it concerns one. */
  field?: string;
  /** Plain-language explanation a model can quote. */
  note: string;
  /**
   * 'suspect' = the value is implausible and must not be quoted as fact.
   * 'caution' = the value is usable but the reader must be told something.
   */
  level: 'suspect' | 'caution';
}

export interface ObservedConditions {
  /** Where the instrument is, not where the user asked. */
  station: { id: string; name?: string; lat: number; lon: number; elevationM?: number };
  /** Great-circle distance from the requested point to the station. */
  distanceKm: number;
  /** Observation time in UTC ISO-8601, from the report itself. */
  observedAt: string;
  /** Minutes between the observation and now. */
  ageMin: number;
  temperatureC: number | null;
  dewPointC: number | null;
  /** Derived from temperature and dew point (Magnus), not reported directly. */
  humidityPct: number | null;
  windSpeedKmh: number | null;
  windGustKmh: number | null;
  /** Null when the report says VRB (variable). */
  windDirectionDeg: number | null;
  pressureHpa: number | null;
  cloudCover: string | null;
  visibility: string | null;
  /** The untouched METAR, so a reader can check every derived value. */
  raw: string;
  attribution: Attribution;
  /** Empty when nothing looks wrong. Never undefined. */
  qc: QcFlag[];
  /** True when at least one flag is level 'suspect'. */
  suspect: boolean;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function str(value: unknown, maxChars: number): string | null {
  return typeof value === 'string' && value.trim() !== ''
    ? sanitizeExternalText(value, maxChars)
    : null;
}

/** ICAO identifiers are four alphanumerics; anything else is not a station id. */
const ICAO = /^[A-Z0-9]{3,5}$/;

/** Magnus formula; the same approximation aviation and surface analyses use. */
export function relativeHumidity(
  temperatureC: number | null,
  dewPointC: number | null,
): number | null {
  if (temperatureC === null || dewPointC === null) return null;
  const e = (t: number): number => 6.112 * Math.exp((17.67 * t) / (t + 243.5));
  const rh = (e(dewPointC) / e(temperatureC)) * 100;
  return Math.round(Math.min(100, Math.max(0, rh)));
}

const KT_TO_KMH = 1.852;

// ---------------------------------------------------------------------------
// Quality control
//
// Every limit below is a plausibility bound, not a forecast of what weather
// "should" be. A bound that fires on real severe weather is worse than no bound
// at all, because it teaches a reader to ignore the flag; so each one sits
// outside the recorded world extreme, and where no record could be cited the
// bound is loose on purpose and says so.
// ---------------------------------------------------------------------------

/**
 * How far a dew point may exceed the temperature before it is a fault. METARs
 * report whole degrees, each rounded independently, so a physically saturated
 * air mass (dew point equal to temperature) can read up to 1 °C apart; 1.5 °C
 * allows that plus half a degree of sensor lag. A 2 °C or larger excess cannot
 * come from rounding, and 3 °C certainly cannot.
 */
const DEW_POINT_TOLERANCE_C = 1.5;

/**
 * Plausible air-temperature range. The recorded extremes are -89.2 °C (Vostok,
 * Antarctica, 1983) and 56.7 °C (Death Valley, 1913, disputed; 54.4 °C is the
 * modern verified figure). The bounds sit about 6 °C below and 3 °C above
 * those records: loose on purpose, so only an instrument fault or a sentinel
 * such as -99 or 999 fires, never a real cold snap or heat wave. Also used for
 * the dew point, which is bounded above by the temperature and below by the
 * same physical floor.
 */
const TEMP_MIN_C = -95;
const TEMP_MAX_C = 60;

/**
 * Plausible sea-level (altimeter) pressure. The recorded extremes are about
 * 870 hPa (Typhoon Tip, 1979) and 1084.8 hPa (Agata, Siberia, 1968). The bounds
 * leave a margin of about 20 hPa below and 15 hPa above, so a deep tropical
 * cyclone or a Siberian high passes. Loose on purpose.
 */
const PRESSURE_MIN_HPA = 850;
const PRESSURE_MAX_HPA = 1100;

/**
 * Strongest surface wind. The highest gust ever measured at the surface is
 * 408 km/h (Barrow Island, Australia, during Cyclone Olivia, 1996); sustained
 * winds are lower. 450 km/h is used for both speed and gust, with margin, so
 * only a sensor or unit fault fires. A 150 km/h hurricane gust is nowhere near.
 */
const WIND_MAX_KMH = 450;

/**
 * Age at which a report starts to need a warning. METARs are issued at least
 * hourly (half-hourly at many aerodromes), so 90 minutes is "one report
 * missed". Unchanged from the sentence that already existed in coverage.
 */
const STALE_CAUTION_MIN = 90;

/**
 * Age at which a report is no longer a current observation at all: 6 hours is
 * six consecutive hourly reports missing, which means the station is down, not
 * late, and the airmass has had time to change entirely (a convective day goes
 * from clear to storm in less). Chosen as a judgement call, not a standard.
 */
const STALE_SUSPECT_MIN = 360;

/**
 * Looks for values that are physically impossible or implausible. Pure: the
 * same input gives the same flags. A flag never changes the value; it only
 * tells the reader not to quote it (suspect) or to qualify it (caution).
 */
export function qcFlags(o: Omit<ObservedConditions, 'qc' | 'suspect'>): QcFlag[] {
  const flags: QcFlag[] = [];
  const t = o.temperatureC;
  const td = o.dewPointC;
  // Inputs to relative humidity that this report has already shown to be wrong.
  let humidityInputBad = false;

  if (t !== null && (t < TEMP_MIN_C || t > TEMP_MAX_C)) {
    flags.push({
      code: 'temperature-out-of-range',
      field: 'temperatureC',
      level: 'suspect',
      note: `Temperature ${t} °C is outside what has ever been recorded on Earth (about -89 to 57 °C); this is almost certainly a sensor fault or a missing-value code.`,
    });
    humidityInputBad = true;
  }
  if (td !== null && (td < TEMP_MIN_C || td > TEMP_MAX_C)) {
    flags.push({
      code: 'dewpoint-out-of-range',
      field: 'dewPointC',
      level: 'suspect',
      note: `Dew point ${td} °C is outside what has ever been recorded on Earth; this is almost certainly a sensor fault or a missing-value code.`,
    });
    humidityInputBad = true;
  }
  if (t !== null && td !== null && td - t > DEW_POINT_TOLERANCE_C) {
    flags.push({
      code: 'dewpoint-above-temperature',
      field: 'dewPointC',
      level: 'suspect',
      note: `Dew point ${td} °C is above the air temperature ${t} °C, which is physically impossible beyond rounding; the dew point is unreliable.`,
    });
    humidityInputBad = true;
  }
  // Relative humidity is computed here, not reported, so it inherits every
  // fault of its inputs. Without this flag a bad dew point would still yield a
  // confident-looking percentage (the formula clamps it to 100).
  if (humidityInputBad && o.humidityPct !== null) {
    flags.push({
      code: 'humidity-from-suspect-input',
      field: 'humidityPct',
      level: 'suspect',
      note: `Relative humidity (${o.humidityPct}%) is derived from a temperature or dew point flagged as suspect, so it is unreliable too.`,
    });
  }

  const p = o.pressureHpa;
  if (p === 0) {
    // Exactly zero is the classic missing value written as a number.
    flags.push({
      code: 'pressure-zero',
      field: 'pressureHpa',
      level: 'suspect',
      note: 'Pressure is exactly 0 hPa, which is a missing value stored as zero, not a measurement.',
    });
  } else if (p !== null && (p < PRESSURE_MIN_HPA || p > PRESSURE_MAX_HPA)) {
    flags.push({
      code: 'pressure-out-of-range',
      field: 'pressureHpa',
      level: 'suspect',
      note: `Sea-level pressure ${p} hPa is outside what has ever been recorded (about 870 to 1085 hPa); it is a sensor fault or a unit error.`,
    });
  }

  const w = o.windSpeedKmh;
  const g = o.windGustKmh;
  if (w !== null && w < 0) {
    flags.push({
      code: 'wind-speed-negative',
      field: 'windSpeedKmh',
      level: 'suspect',
      note: `Wind speed ${w} km/h is negative, which is impossible.`,
    });
  } else if (w !== null && w > WIND_MAX_KMH) {
    flags.push({
      code: 'wind-speed-out-of-range',
      field: 'windSpeedKmh',
      level: 'suspect',
      note: `Wind speed ${w} km/h exceeds the strongest surface wind ever measured (about 408 km/h); it is a sensor fault or a unit error.`,
    });
  }
  if (g !== null && g < 0) {
    flags.push({
      code: 'wind-gust-negative',
      field: 'windGustKmh',
      level: 'suspect',
      note: `Wind gust ${g} km/h is negative, which is impossible.`,
    });
  } else if (g !== null && g > WIND_MAX_KMH) {
    flags.push({
      code: 'wind-gust-out-of-range',
      field: 'windGustKmh',
      level: 'suspect',
      note: `Wind gust ${g} km/h exceeds the strongest surface gust ever measured (about 408 km/h); it is a sensor fault or a unit error.`,
    });
  }
  // Both values come from whole knots converted the same way, so rounding
  // cannot put a real gust below the sustained wind: strict comparison.
  if (w !== null && g !== null && g < w) {
    flags.push({
      code: 'gust-below-sustained',
      field: 'windGustKmh',
      level: 'suspect',
      note: `Wind gust ${g} km/h is below the sustained wind ${w} km/h, which is impossible by definition.`,
    });
  }
  const dir = o.windDirectionDeg;
  if (dir !== null && (dir < 0 || dir > 360)) {
    flags.push({
      code: 'wind-direction-out-of-range',
      field: 'windDirectionDeg',
      level: 'suspect',
      note: `Wind direction ${dir}° is outside 0 to 360.`,
    });
  }

  if (o.ageMin > STALE_SUSPECT_MIN) {
    flags.push({
      code: 'stale-report',
      field: 'ageMin',
      level: 'suspect',
      note: `This report is ${o.ageMin} min old (over ${STALE_SUSPECT_MIN / 60} hours); the station has probably stopped reporting and this does not describe current conditions.`,
    });
  } else if (o.ageMin > STALE_CAUTION_MIN) {
    flags.push({
      code: 'stale-report',
      field: 'ageMin',
      level: 'caution',
      note: `This report is ${o.ageMin} min old, so it may no longer describe current conditions; say its age when you quote it.`,
    });
  }

  return flags;
}

export function toObserved(
  record: MetarRecord,
  lat: number,
  lon: number,
): ObservedConditions | null {
  // Everything here is third-party text that ends up in model-facing output
  // (the id is interpolated into the summary sentence), so each field is
  // type-checked and sanitised rather than trusted.
  const id = str(record.icaoId, 8);
  const sLat = num(record.lat);
  const sLon = num(record.lon);
  const raw = str(record.rawOb, 600);
  const obsTime = num(record.obsTime);
  if (id === null || !ICAO.test(id) || sLat === null || sLon === null || raw === null) {
    return null;
  }
  if (obsTime === null || sLat < -90 || sLat > 90 || sLon < -180 || sLon > 180) return null;

  const temperatureC = num(record.temp);
  const dewPointC = num(record.dewp);
  const windKt = num(record.wspd);
  const gustKt = num(record.wgst);
  const observedAt = new Date(obsTime * 1000).toISOString();

  const station: ObservedConditions['station'] = { id, lat: sLat, lon: sLon };
  const name = str(record.name, 120);
  if (name !== null) station.name = name;
  const elev = num(record.elev);
  if (elev !== null) station.elevationM = elev;

  const reading: Omit<ObservedConditions, 'qc' | 'suspect'> = {
    station,
    distanceKm: Math.round(distanceKm(lat, lon, sLat, sLon) * 10) / 10,
    observedAt,
    ageMin: Math.max(0, Math.round((Date.now() - obsTime * 1000) / 60_000)),
    temperatureC,
    dewPointC,
    humidityPct: relativeHumidity(temperatureC, dewPointC),
    windSpeedKmh: windKt === null ? null : Math.round(windKt * KT_TO_KMH * 10) / 10,
    windGustKmh: gustKt === null ? null : Math.round(gustKt * KT_TO_KMH * 10) / 10,
    // `wdir` is "VRB" on a variable wind; a number would invent a direction.
    windDirectionDeg: num(record.wdir),
    pressureHpa: num(record.altim),
    cloudCover: str(record.cover, 16),
    visibility: typeof record.visib === 'number' ? String(record.visib) : str(record.visib, 16),
    raw,
    attribution: attributionOf('aviationweather'),
  };
  const qc = qcFlags(reading);
  return { ...reading, qc, suspect: qc.some((f) => f.level === 'suspect') };
}

/**
 * Nearest surface observation to a point. This is what instruments measured,
 * as opposed to what a model computed for the grid cell — the two disagree
 * often enough that presenting a model value as "current conditions" without
 * saying so is misleading.
 */
export async function getObservedConditions(
  http: HttpClient,
  input: { lat: number; lon: number; maxDistanceKm?: number },
): Promise<{ observed: ObservedConditions | null; coverage: string }> {
  const { lat, lon } = input;
  const maxDistance = input.maxDistanceKm ?? DEFAULT_MAX_DISTANCE_KM;
  // Clamped, not wrapped: within ~1.5° of the antimeridian the box is cut
  // short and may miss stations on the far side. Rare enough to accept, and
  // a truncated box under-reports rather than returning a wrong station.
  const d = SEARCH_HALF_SPAN_DEG;
  const bbox = [
    Math.max(-90, lat - d),
    Math.max(-180, lon - d),
    Math.min(90, lat + d),
    Math.min(180, lon + d),
  ].join(',');

  const url = `${METAR_ENDPOINT}?${new URLSearchParams({ bbox, format: 'json' }).toString()}`;
  // The API answers 204 with an empty body when no station is in the box, and
  // JSON-parsing that throws. An area with no aerodrome is an ordinary answer,
  // not a failed lookup, so it is read as text and treated as an empty list.
  const text = (await http.text(url)).trim();
  let records: MetarRecord[] = [];
  if (text !== '') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new SourceError(
        'The METAR service returned a body that is not valid JSON.',
        undefined,
        'Treat surface observations as unavailable for now and say so; do not report this as "no station nearby".',
      );
    }
    if (!Array.isArray(parsed)) {
      // A 200 carrying an error object is a source failure. Letting it fall
      // through as an empty list would report it to the user as "no station
      // reported", which is a failure disguised as an absence.
      throw new SourceError(
        'The METAR service answered with an unexpected shape instead of a list of reports.',
        undefined,
        'Treat surface observations as unavailable and say so; do not report this as "no station nearby".',
      );
    }
    records = parsed as MetarRecord[];
  }

  const candidates = records
    .map((r) => toObserved(r, lat, lon))
    .filter((o): o is ObservedConditions => o !== null)
    .sort((a, b) => a.distanceKm - b.distanceKm);

  const nearest = candidates[0];
  if (nearest === undefined) {
    return {
      observed: null,
      coverage: `No METAR station reported within about ${Math.round(d * 111)} km of this point. Surface observations are aerodrome reports, so they are sparse away from airports.`,
    };
  }
  if (nearest.distanceKm > maxDistance) {
    return {
      observed: null,
      coverage: `The nearest reporting station (${nearest.station.id}) is ${nearest.distanceKm} km away, beyond the ${maxDistance} km limit for calling it local. Use the model forecast for this point instead.`,
    };
  }
  const stale =
    nearest.ageMin > 90
      ? ` This report is ${nearest.ageMin} min old, so it may no longer describe current conditions — say the age when you quote it.`
      : '';
  // The structured flags are not enough: a reader that only sees this sentence
  // must still be told, in capitals, that something should not be quoted. The
  // two cases are kept apart because they mean different things — a wrong value
  // must not be quoted at all, while a merely old report has correct values
  // that no longer describe now.
  const badValueNotes = nearest.qc
    .filter((f) => f.level === 'suspect' && f.code !== 'stale-report')
    .map((f) => f.note);
  const staleNotes = nearest.qc
    .filter((f) => f.level === 'suspect' && f.code === 'stale-report')
    .map((f) => f.note);
  const warning =
    (badValueNotes.length > 0
      ? ` WARNING: this report contains values that look wrong and must not be quoted as fact. ${badValueNotes.join(' ')}`
      : '') +
    (staleNotes.length > 0
      ? ` WARNING: this report is too old to describe current conditions. ${staleNotes.join(' ')}`
      : '');
  return {
    observed: nearest,
    coverage: `Observed at ${nearest.station.id}${nearest.station.name === undefined ? '' : ` (${nearest.station.name})`}, ${nearest.distanceKm} km from the point, ${nearest.ageMin} min ago. This is a measurement at the station, not at the exact location asked about, and the two can differ in altitude.${stale}${warning}`,
  };
}
