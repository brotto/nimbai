import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import {
  APPROX_AREA_LABEL_PREFIX,
  HttpClient,
  SourceError,
  attributionOf,
  getAlerts,
  getCurrentConditions,
  getForecast,
  getObservedConditions,
  getImageryLoop,
  getLightning,
  getRadarLatest,
  getRiverLevel,
  getSatelliteLatest,
  getSevereRisk,
  getSounding,
  getSourcesStatus,
  rainBandOf,
  searchLocation,
  type Attribution,
  type Bbox,
  type ConsultedSource,
  type ForecastSeries,
  type GaugeReading,
  type HydroConsulted,
  type Location,
  type ModelledDischarge,
  type Sounding,
} from '@nimbai/core';
import { fail, ok, type ToolResult } from './response.js';

export const VERSION = '0.1.0';

/**
 * The NWS API rejects requests that do not identify their caller, so a
 * contact string is mandatory rather than cosmetic. Operators set
 * NWS_USER_AGENT; the fallback keeps `npx` usable out of the box while still
 * identifying the software.
 */
function userAgent(): string {
  const configured = process.env.NWS_USER_AGENT?.trim();
  return configured !== undefined && configured.length > 0
    ? configured
    : `NimbAI/${VERSION} (+https://github.com/brotto/nimbai)`;
}

const BboxSchema = z
  .tuple([z.number(), z.number(), z.number(), z.number()])
  .describe('[west, south, east, north] in degrees');

const PlaceSchema = z.object({
  lat: z.number().min(-90).max(90).optional().describe('Latitude in degrees'),
  lon: z.number().min(-180).max(180).optional().describe('Longitude in degrees'),
  bbox: BboxSchema.optional(),
});

/**
 * Said with every precipitation band: the model's `precipitation` includes snow
 * as water equivalent, and the bands classify rain rates, so where it is
 * freezing the label is about liquid equivalent and not about rain.
 */
const SNOW_CAVEAT =
  ', and model precipitation counts snow as its water equivalent, so where it is freezing the band describes the liquid equivalent rather than rain';

/**
 * Peak hourly PRECIPITATION rate in a forecast series, named on both published
 * scales. The series is hourly and `precipitation` is millimetres in the hour,
 * so the value IS a mm/h rate. Null when the series has no precipitation
 * variable or no finite value in it.
 *
 * Open-Meteo's `precipitation` is TOTAL precipitation: it includes snow as
 * water equivalent, while the bands are rain-rate bands. The sentence says so
 * rather than calling snow rain.
 */
export function rainOutlook(forecast: ForecastSeries | null): {
  peakMmH: number;
  peakAt: string | undefined;
  wmo: string;
  cemadenRj: string;
  text: string;
} | null {
  const series = forecast?.variables['precipitation'];
  if (forecast === undefined || forecast === null || series === undefined) return null;
  let peak = -1;
  let at: string | undefined;
  series.values.forEach((v, i) => {
    if (v !== null && Number.isFinite(v) && v > peak) {
      peak = v;
      at = forecast.times[i];
    }
  });
  if (peak < 0) return null;
  const wmo = rainBandOf(peak, 'wmo');
  const cemaden = rainBandOf(peak, 'cemaden-rj');
  if (wmo === null || cemaden === null) return null;
  // Both scales are named because they disagree by a factor of two in the
  // middle: 20 mm/h is `heavy` on the conventional scale and still `chuva
  // moderada` to CEMADEN-RJ. Neither name is an international standard - see
  // RAIN_SCALES, where each band says whether its edge is published.
  const text =
    peak === 0
      ? 'The model has no precipitation in this window.'
      : `Peak modelled precipitation rate in this window is ${peak} mm/h${at === undefined ? '' : ` at ${at}`}: ${wmo.label} on the conventional five-band scale (\`wmo\`${wmo.published ? '' : ', a band whose edges are conventional rather than published'}), ${cemaden.label} on the CEMADEN-RJ scale (\`cemaden-rj\`${cemaden.published ? '' : ', a band NimbAI added'}). A modelled rate, not a measurement${SNOW_CAVEAT}.`;
  return { peakMmH: peak, peakAt: at, wmo: wmo.intensity, cemadenRj: cemaden.intensity, text };
}

/**
 * The GloFAS series spans past days AND forecast days, so the LAST element is a
 * forecast about a week out, not "now". This returns the entry for today's UTC
 * date with that date attached, because an unlabelled number taken from the end
 * of the array was being presented as the current discharge.
 */
function todaysDischarge(modelled: ModelledDischarge): { value: number; date: string } | undefined {
  const today = new Date().toISOString().slice(0, 10);
  const i = modelled.times.indexOf(today);
  if (i >= 0) {
    const v = modelled.discharge[i];
    if (v !== null && v !== undefined) return { value: v, date: today };
  }
  // No usable entry for today: fall back to the most recent entry that is not
  // in the future, and name its date so it cannot read as "now".
  for (let k = modelled.times.length - 1; k >= 0; k--) {
    const t = modelled.times[k];
    const v = modelled.discharge[k];
    if (t !== undefined && t <= today && v !== null && v !== undefined) {
      return { value: v, date: t };
    }
  }
  return undefined;
}

/**
 * One sentence for a river reading: the level, and what the source says it
 * means. `consulted` is required rather than optional: without it the sentence
 * cannot tell "no gauge here" from "the gauge lookup broke", and reporting the
 * second as the first is a false all-clear. Measured case that forced this: a
 * USGS request for Dallas aborted on timeout, `consulted` said `failed`, and
 * this line still read "No measured gauge for this point."
 */
export function riverLine(
  gauge: GaugeReading | null,
  modelled: ModelledDischarge | null,
  consulted: HydroConsulted[],
): string {
  const failed = consulted.filter((c) => c.state === 'failed');
  const unknown =
    failed.length === 0
      ? ''
      : ` NOT an all-clear: ${failed.map((c) => c.network.toUpperCase()).join(' and ')} could not be reached, so a gauge or series may exist that is not shown here.`;

  if (gauge !== null) {
    const level = gauge.levelM === null ? 'no level reported' : `${gauge.levelM} m measured`;
    const status =
      gauge.status !== undefined
        ? `status ${gauge.status.replace('_', ' ')} against the thresholds the source publishes`
        : gauge.thresholds === undefined
          ? 'the source publishes no threshold to judge it against'
          : // Thresholds exist and a status was still withheld: the level is
            // implausible, or the published levels contradict each other. Saying
            // "publishes no threshold" here was simply false.
            'no status given although the source does publish thresholds — see the quality notes';
    const trend =
      gauge.changeM24h === null
        ? ''
        : ` ${gauge.changeM24h >= 0 ? 'Up' : 'Down'} ${Math.abs(gauge.changeM24h)} m in 24 h.`;
    // The age belongs in this sentence: several of these gauges are read by
    // hand once a day, so a level with no age attached reads as "now".
    const age = ` Read ${gauge.ageMin} min ago.`;
    const notes = gauge.qc.length > 0 ? ` ${gauge.qc.length} quality note(s) on this reading.` : '';
    return `${gauge.gauge.name} (${gauge.gauge.distanceKm} km away): ${level}, ${status}.${trend}${age}${notes}${unknown}`;
  }

  const none = consulted.filter((c) => c.state === 'none');
  // A `none` whose reason mentions an error is a MIXED outcome: some candidate
  // stations errored and the rest were empty. "Had none in range" alone would
  // hide that, so the caveat travels with it into the summary.
  const mixed = none.some((c) => /fail|error|abort|unexpected|cannot read/i.test(c.reason ?? ''));
  const noGauge =
    none.length > 0
      ? `No gauge reading: ${none.map((c) => c.network.toUpperCase()).join(' and ')} had none in range.${mixed ? ' Some stations there errored rather than being empty, so a reading may exist that was not seen — read `coverage`.' : ''}`
      : 'No measured gauge for this point.';

  if (modelled !== null) {
    const today = todaysDischarge(modelled);
    const value =
      today === undefined ? '' : `, about ${today.value} ${modelled.unit} on ${today.date}`;
    return `${noGauge} Modelled discharge only${value} — a model value for a river cell ${modelled.cell.distanceKm} km away, not a measurement here.${unknown}`;
  }
  const floodFailed = failed.some((c) => c.network === 'glofas');
  return `${noGauge} ${floodFailed ? 'The modelled series could not be fetched either, so modelled discharge is unknown rather than absent.' : 'No modelled discharge either.'}${unknown}`;
}

/** Every tool is a read of public data: nothing it does changes the world. */
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: true } as const;

type Place = { lat?: number | undefined; lon?: number | undefined; bbox?: Bbox | undefined };

/** A point is needed by most tools; a bbox centre is an acceptable stand-in. */
function requirePoint(input: Place): { lat: number; lon: number } | null {
  if (input.lat !== undefined && input.lon !== undefined) return { lat: input.lat, lon: input.lon };
  if (input.bbox !== undefined) {
    const [w, s, e, n] = input.bbox;
    return { lat: (s + n) / 2, lon: (w + e) / 2 };
  }
  return null;
}

const NEEDS_POINT =
  'Call nimbai_search_location first to turn a place name into lat/lon, or pass a bbox.';

/** Turns any thrown value into a result the model can act on. */
async function guard(fn: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof SourceError) {
      return fail(
        err.message,
        err.nextSteps ??
          'The upstream source failed. Call nimbai_get_sources_status to see whether it is down, then retry or tell the user the data is unavailable.',
      );
    }
    return fail(
      err instanceof Error ? err.message : 'Unknown error',
      'Retry once; if it fails again, tell the user NimbAI could not reach the data source.',
    );
  }
}

/**
 * Said only when an INMET warning is among those described: INMET areas are
 * matched by an approximate polygon. An NWS point query is resolved to zones by
 * NWS itself, so the caveat would misdescribe those matches.
 */
const INMET_POLYGON_CAVEAT =
  ' (the INMET ones are matched by an approximate polygon and may not apply to the exact spot)';

/**
 * Said when a described warning was matched by the polygon tolerance, i.e. the
 * place is OUTSIDE the area INMET drew. Without this the alert reads as if the
 * place were inside it, which is the one thing it is known not to be.
 */
const OUTSIDE_POLYGON_CAVEAT =
  ' WARNING: at least one of these is an APPROXIMATE area match — the place is OUTSIDE the polygon INMET drew and its municipality was not resolved. Say so, and send the user to the official municipality list at the alert `url`.';

/**
 * An empty alert list means three different things depending on which sources
 * answered, and saying "no alert found" for all three is a false all-clear.
 * The sentence always names what was actually consulted.
 */
export function alertSummary(
  count: number,
  consulted: ConsultedSource[],
  upcomingCount: number,
  inmetUpcoming: boolean,
  /**
   * True when any warning described here — in force or not — was matched by
   * the INMET polygon tolerance. It has to reach every branch: the caveat
   * matters just as much when nothing is in force yet.
   */
  outsidePolygon = false,
): string {
  const outside = outsidePolygon ? OUTSIDE_POLYGON_CAVEAT : '';
  const failed = consulted.filter((c) => c.state === 'failed').map((c) => c.source);
  const answered = consulted.filter((c) => c.state === 'ok').map((c) => c.source);
  // Warnings that have not begun are announced, never folded into the count of
  // those in force: "3 alerts" and "none yet, 3 coming" are different answers.
  const later =
    upcomingCount > 0
      ? ` ${upcomingCount} official warning(s) matched to this area${inmetUpcoming ? INMET_POLYGON_CAVEAT : ''} start LATER and are NOT in force yet: see \`upcoming\`. Tell the user they are coming, not active.`
      : '';
  if (count > 0) {
    const base = `${count} active official alert(s). Reproduce the official text verbatim, with its source and time.${later}`;
    // A partial list is still a short list: say so, or the user reads it as complete.
    return failed.length > 0
      ? `${base} ${failed.join(', ')} FAILED, so this list may be incomplete.${outside}`
      : `${base}${outside}`;
  }
  if (failed.length > 0) {
    return (
      `No alert from the sources that answered, but ${failed.join(', ')} FAILED — ` +
      `this is NOT an all-clear.${later} Tell the user the source is unavailable and point them at their official authority.${outside}`
    );
  }
  if (answered.length === 0) {
    return (
      'No alert source covers this location, so NimbAI cannot say whether a warning is in force. ' +
      `Tell the user to check their national weather service.${outside}`
    );
  }
  return `No active official alert from ${answered.join(', ')}.${later} Absence of an alert is not absence of risk.${outside}`;
}

/**
 * One sentence a model can read out. It names which parcel the CAPE belongs
 * to and puts the model's own value next to NimbAI's, because quoting one as
 * if it were the other is the easiest mistake to make with this tool.
 */
export function soundingSummary(sounding: Sounding): string {
  const sb = sounding.thermodynamics.surfaceParcel;
  const k = sounding.kinematics;
  const n = (v: number | null | undefined, unit: string, digits = 0): string =>
    v === null || v === undefined ? 'n/a' : `${v.toFixed(digits)} ${unit}`;

  const parcel =
    sb === null
      ? 'No parcel could be lifted from this profile.'
      : `Surface parcel: CAPE ${n(sb.capeJkg, 'J/kg')}${sb.capeTruncated ? ' (LOWER BOUND — still buoyant at the profile top)' : ''}, ` +
        `CIN ${n(sb.cinJkg, 'J/kg')} (negative by convention), ` +
        `LCL ${n(sb.lclHeightAglM, 'm AGL')}, LFC ${n(sb.lfcHeightAglM, 'm AGL')}.`;
  const mlCape = sounding.thermodynamics.mixedLayerParcel?.capeJkg;
  const mixed = mlCape === undefined ? '' : ` Mixed-layer CAPE ${n(mlCape, 'J/kg')}.`;
  const mover = k.cyclonicMover === 'left' ? 'LEFT (cyclonic here)' : 'right (cyclonic here)';
  // The flipped value is the one quoted, so the sentence has to say it is
  // flipped and carry the raw integral; otherwise the reader cannot tell
  // which convention the number is in.
  const flipped =
    k.hemisphere === 'southern' && k.srh0to3kmRawM2S2 !== null
      ? ` (sign-flipped for the Southern Hemisphere; raw integral ${n(k.srh0to3kmRawM2S2, 'm²/s²')})`
      : '';

  return (
    `Model sounding valid ${sounding.validTime}. ${parcel}${mixed} ` +
    `0-6 km shear ${n(k.bulkShear0to6kmMs, 'm/s', 1)}, 0-3 km SRH ` +
    `${n(k.srh0to3kmM2S2, 'm²/s²')}${flipped} relative to the ${mover} Bunkers mover. ` +
    `The model's own CAPE for this cell is ${n(sounding.model.capeJkg, 'J/kg')} ` +
    '(its own parcel and resolution, not a correction of the above). ' +
    'No radiosonde was launched here.'
  );
}

function locationLine(l: Location): string {
  return [l.name, l.admin, l.country].filter((p) => p !== undefined && p !== '').join(', ');
}

export interface CreateServerOptions {
  /** Injected in tests so tool calls can be driven without network access. */
  fetch?: typeof globalThis.fetch;
}

export function createServer(options: CreateServerOptions = {}): McpServer {
  const http = new HttpClient({
    userAgent: userAgent(),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });
  const server = new McpServer(
    { name: 'nimbai', version: VERSION },
    {
      capabilities: { tools: {} },
      instructions:
        'NimbAI serves weather intelligence from official public sources: forecasts, official ' +
        'alerts (verbatim), satellite and radar imagery, satellite lightning density, vertical ' +
        'soundings, river level and severe-weather risk. Start with nimbai_search_location to resolve a place name, then ' +
        'nimbai_get_summary. Always show the attribution returned with every result, state the ' +
        'image time, and never present a favourable environment as an official warning.',
    },
  );

  server.registerTool(
    'nimbai_search_location',
    {
      title: 'Search location',
      description:
        'Resolve a place name (or coordinates) into candidates with lat/lon and timezone. ' +
        'Call this first whenever the user names a place; pass the chosen lat/lon to the other tools.',
      inputSchema: z.object({
        query: z.string().min(1).optional().describe('Place name, e.g. "Foz do Iguaçu"'),
        lat: z.number().min(-90).max(90).optional(),
        lon: z.number().min(-180).max(180).optional(),
        limit: z.number().int().min(1).max(10).optional(),
      }),
      annotations: READ_ONLY,
    },
    async (input) =>
      guard(async () => {
        if (input.query === undefined && (input.lat === undefined || input.lon === undefined)) {
          return fail('Give either `query` or both `lat` and `lon`.', 'Retry with a place name.');
        }
        const candidates = await searchLocation(http, compact(input));
        if (candidates.length === 0) {
          return fail(
            `No location matched ${JSON.stringify(input.query)}.`,
            'Try a shorter name, add the country ("Springfield, Illinois"), or pass lat/lon directly.',
          );
        }
        return ok({
          summary: `${candidates.length} candidate(s); best match ${locationLine(candidates[0]!)}.`,
          data: { candidates },
          attributions: [attributionOf('open-meteo')],
        });
      }),
  );

  server.registerTool(
    'nimbai_get_summary',
    {
      title: 'Weather summary',
      description:
        'Current conditions, the next hours of forecast and any active official alerts for one ' +
        'point. The usual second call after nimbai_search_location. Returns `observed` (a real ' +
        'METAR measurement from the nearest station, with its distance and age) separately from ' +
        '`modelled` (what the model computed for this cell) — tell the user which one you are ' +
        'quoting. Use detail="summary" unless the user asks for depth.',
      inputSchema: PlaceSchema.extend({
        detail: z.enum(['summary', 'standard', 'full']).default('summary'),
      }),
      annotations: READ_ONLY,
    },
    async (input) =>
      guard(async () => {
        const point = requirePoint(input);
        if (point === null) return fail('A point is required.', NEEDS_POINT);

        const hours = input.detail === 'summary' ? 12 : input.detail === 'standard' ? 48 : 120;
        // allSettled, not all: one source failing must not take the whole
        // summary down, least of all the alerts.
        const [currentR, forecastR, alertsR, observedR] = await Promise.allSettled([
          getCurrentConditions(http, point),
          getForecast(http, { ...point, hours }),
          getAlerts(http, point),
          getObservedConditions(http, point),
        ]);
        // Only give up when nothing at all came back. If the weather failed but
        // the alerts resolved, the alerts are the part that matters most.
        if (
          currentR.status === 'rejected' &&
          forecastR.status === 'rejected' &&
          alertsR.status === 'rejected'
        ) {
          throw currentR.reason;
        }

        const observed = observedR.status === 'fulfilled' ? observedR.value : null;
        const obs = observed?.observed ?? null;
        const current = currentR.status === 'fulfilled' ? currentR.value : null;
        const forecast = forecastR.status === 'fulfilled' ? forecastR.value : null;
        const alerts = alertsR.status === 'fulfilled' ? alertsR.value : null;

        const attributions: Attribution[] = [];
        if (current !== null) attributions.push(current.attribution);
        if (forecast !== null) attributions.push(forecast.attribution);
        if (alerts !== null) {
          attributions.push(...alerts.alerts.map((a) => a.attribution));
          attributions.push(...alerts.upcoming.map((a) => a.attribution));
        }
        if (obs !== null) attributions.push(obs.attribution);

        const unavailable: string[] = [];
        if (current === null) unavailable.push('model current conditions');
        if (obs === null) unavailable.push('surface observation (METAR)');
        if (forecast === null) unavailable.push('forecast');
        if (alerts === null) unavailable.push('official alerts');

        // Two warnings, not one, because they mean different things: a value
        // that is wrong must not be quoted at all, while a report that is only
        // old has correct values that no longer describe now. Calling staleness
        // "values that look wrong" misdescribed both.
        const badValues =
          obs === null
            ? []
            : obs.qc.filter((f) => f.level === 'suspect' && f.code !== 'stale-report');
        const staleSuspect =
          obs !== null && obs.qc.some((f) => f.level === 'suspect' && f.code === 'stale-report');
        const suspectWarning =
          (badValues.length > 0
            ? ` WARNING: this report has values that look wrong (${badValues.map((f) => f.code).join(', ')}); do not quote them as fact.`
            : '') +
          (staleSuspect
            ? ` WARNING: this report is ${obs.ageMin} min old — the station has probably stopped reporting, so do not present it as current conditions.`
            : '');
        const conditionLine =
          obs !== null
            ? `Observed ${obs.temperatureC ?? '?'}°C at ${obs.station.id}, ${obs.distanceKm} km away, ${obs.ageMin} min ago.${suspectWarning}`
            : current === null
              ? 'Current conditions unavailable.'
              : `${current.weatherText}, ${current.temperatureC ?? '?'}°C (model analysis, not a measurement).`;
        const alertLine =
          alerts === null
            ? 'Official alerts could NOT be checked — this is not an all-clear.'
            : alerts.alerts.length > 0
              ? `${alerts.alerts.length} active official alert(s): ${alerts.alerts.map((a) => a.event).join(', ')}.` +
                (alerts.upcoming.length > 0
                  ? ` ${alerts.upcoming.length} more start LATER and are NOT in force yet (see alerts_upcoming): ${alerts.upcoming.map((a) => a.event).join(', ')}.`
                  : '') +
                ([...alerts.alerts, ...alerts.upcoming].some((a) => a.areaMatch !== undefined)
                  ? OUTSIDE_POLYGON_CAVEAT
                  : '')
              : alertSummary(
                  0,
                  alerts.consulted,
                  alerts.upcoming.length,
                  alerts.upcoming.some((a) => a.attribution.source === 'inmet'),
                  // Nothing in force, but an upcoming warning can still be an
                  // approximate match, and that is just as misleading unsaid.
                  alerts.upcoming.some((a) => a.areaMatch !== undefined),
                );

        const rain = rainOutlook(forecast);
        return ok({
          summary: `${conditionLine} ${alertLine}${rain === null ? '' : ` ${rain.text}`}`,
          data: {
            // Kept apart on purpose: `observed` is what an instrument
            // measured at a station some distance away; `modelled` is what a
            // model computed for this grid cell. Reporting the second as the
            // first is the kind of quiet dishonesty this project exists to avoid.
            observed: obs,
            observed_coverage: observed?.coverage ?? 'Surface observation lookup failed.',
            modelled: current,
            forecast:
              forecast === null
                ? null
                : input.detail === 'summary'
                  ? trimSeries(forecast, 12)
                  : forecast,
            alerts: alerts?.alerts ?? null,
            // Not in force yet: never merge with `alerts`.
            alerts_upcoming: alerts?.upcoming ?? null,
            alerts_coverage: alerts?.coverage ?? null,
            alerts_consulted: alerts?.consulted ?? null,
            // The peak rate named on both published scales, because they
            // disagree; see rainOutlook.
            rain_outlook: rain,
            unavailable,
            ...(input.bbox !== undefined && input.lat === undefined
              ? { note: 'A bbox was given; its centre was used as the point for this summary.' }
              : {}),
          },
          attributions,
          safetyNotice: true,
        });
      }),
  );

  server.registerTool(
    'nimbai_get_forecast',
    {
      title: 'Forecast series',
      description:
        'Hourly forecast series (temperature, precipitation, wind, cloud, CAPE) for one point. ' +
        'Use when the user asks about specific hours or variables. The source names the model; it ' +
        'does not always publish a run time, so `run` may be absent — do not invent one.',
      inputSchema: PlaceSchema.extend({
        hours: z.number().int().min(1).max(384).optional(),
        days: z.number().int().min(1).max(16).optional(),
      }),
      annotations: READ_ONLY,
    },
    async (input) =>
      guard(async () => {
        const point = requirePoint(input);
        if (point === null) return fail('A point is required.', NEEDS_POINT);
        const series = await getForecast(http, { ...point, ...numeric(input, ['hours', 'days']) });
        return ok({
          summary: `${series.model} forecast, ${series.times.length} hourly steps, ${Object.keys(series.variables).length} variables.`,
          data: { forecast: series },
          attributions: [series.attribution],
        });
      }),
  );

  server.registerTool(
    'nimbai_get_alerts',
    {
      title: 'Official alerts',
      description:
        'Active official warnings and watches for a point or bbox, with the issuing authority’s ' +
        'text reproduced verbatim. Reproduce that text to the user without paraphrasing it, and ' +
        'read `coverage` — it says which countries this call actually checked. `upcoming` lists ' +
        'warnings for the same place that start later (NWS by `onset`, else `effective`; INMET by ' +
        '`inicio`): they are NOT in force, so present them as coming, never as active. An NWS alert ' +
        'whose start cannot be read stays in `alerts`. An NWS timestamp carries its own UTC offset; ' +
        'an INMET one is Brasília time (UTC-3) with no marker.',
      inputSchema: PlaceSchema.extend({
        severity: z.array(z.string()).optional().describe('Filter by official severity labels'),
      }),
      annotations: READ_ONLY,
    },
    async (input) =>
      guard(async () => {
        // A bbox must be queried as a bbox: deriving its centre would shrink
        // the query to one point and silently drop alerts elsewhere in it.
        const geo =
          input.bbox !== undefined
            ? { bbox: input.bbox }
            : input.lat !== undefined && input.lon !== undefined
              ? { lat: input.lat, lon: input.lon }
              : null;
        if (geo === null) return fail('A point or bbox is required.', NEEDS_POINT);

        const result = await getAlerts(http, {
          ...geo,
          ...(input.severity === undefined ? {} : { severity: input.severity }),
        });
        return ok({
          summary: alertSummary(
            result.alerts.length,
            result.consulted,
            result.upcoming.length,
            result.upcoming.some((a) => a.attribution.source === 'inmet'),
            [...result.alerts, ...result.upcoming].some((a) => a.areaMatch !== undefined),
          ),
          data: {
            alerts: result.alerts,
            // Warnings whose window has not begun: NOT in force.
            upcoming: result.upcoming,
            coverage: result.coverage,
            consulted: result.consulted,
          },
          attributions: [...result.alerts, ...result.upcoming].map((a) => a.attribution),
          safetyNotice: true,
        });
      }),
  );

  server.registerTool(
    'nimbai_get_satellite_latest',
    {
      title: 'Latest satellite image',
      description:
        'Newest satellite image covering a point or bbox (GeoColor, infrared or water vapour). ' +
        'Returns a URL and a legend. These "latest" feeds carry no machine-readable timestamp, so ' +
        '`validTime` is usually absent: use `sourceLatencyMin` to say how stale it typically is, ' +
        'and never state an observation time the result does not contain.',
      inputSchema: PlaceSchema.extend({
        product: z.enum(['geocolor', 'ir', 'wv', 'visible']).optional(),
      }),
      annotations: READ_ONLY,
    },
    async (input) =>
      guard(async () => {
        const result = await getSatelliteLatest(http, compact(input));
        return ok({
          summary: `${result.satellite} ${result.image.layer}${result.image.validTime === undefined ? '' : ` valid ${result.image.validTime}`}.`,
          data: result,
          attributions: [result.image.attribution],
        });
      }),
  );

  server.registerTool(
    'nimbai_get_radar_latest',
    {
      title: 'Latest radar image',
      description:
        'Newest weather-radar image for a point or bbox, plus the radar sites covering it. ' +
        'Radar coverage is national, not global: read `gaps` before telling the user anything.',
      inputSchema: PlaceSchema,
      annotations: READ_ONLY,
    },
    async (input) =>
      guard(async () => {
        const result = await getRadarLatest(http, compact(input));
        return ok({
          summary: `Radar ${result.image.layer}; ${result.sites.length} site(s) in range. ${result.coverage}`,
          data: result,
          attributions: [result.image.attribution],
        });
      }),
  );

  server.registerTool(
    'nimbai_get_lightning',
    {
      title: 'Lightning activity',
      description:
        'Satellite-detected lightning activity near a point, as gridded flash density imagery. ' +
        'These are optical satellite detections aggregated on a grid, not individual ' +
        'cloud-to-ground strikes, and must never be presented as a lightning-safety service.',
      inputSchema: PlaceSchema.extend({
        minutes: z.number().int().min(5).max(1440).optional(),
      }),
      annotations: READ_ONLY,
    },
    async (input) =>
      guard(async () => {
        const result = await getLightning(http, compact(input));
        return ok({
          summary:
            result.image === null
              ? `No lightning imagery available for this point. ${result.coverage}`
              : `Lightning flash density imagery. ${result.caveat}`,
          data: result,
          attributions: result.image === null ? [] : [result.image.attribution],
          safetyNotice: true,
        });
      }),
  );

  server.registerTool(
    'nimbai_get_imagery_loop',
    {
      title: 'Imagery loop',
      description:
        'A chronological list of image frames for satellite or radar, for showing how a system ' +
        'moved. Returns frame URLs, oldest first, not a video; at most 24 frames. Satellite frames ' +
        'carry a real `validTime`; radar frames come from a positional feed and do not.',
      inputSchema: PlaceSchema.extend({
        layer: z.enum(['satellite', 'radar']),
        frames: z.number().int().min(2).max(24).optional(),
      }),
      annotations: READ_ONLY,
    },
    async (input) =>
      guard(async () => {
        const result = await getImageryLoop(http, { layer: input.layer, ...compact(input) });
        if (result.frames.length === 0) {
          return fail(
            `No frames available for layer ${input.layer} at this location.`,
            'Try the other layer, or call nimbai_get_satellite_latest for a single current image.',
          );
        }
        return ok({
          summary: `${result.frames.length} ${input.layer} frames, oldest first.`,
          data: result,
          attributions: result.frames.map((f) => f.attribution),
        });
      }),
  );

  server.registerTool(
    'nimbai_get_sounding',
    {
      title: 'Vertical sounding (Skew-T)',
      description:
        'Vertical profile for one point and hour — pressure, height, temperature, dew point and ' +
        'wind at every model level — plus the parameters derived from it: CAPE, CIN, LCL, LFC, ' +
        'EL, precipitable water, lapse rates, bulk shear, Bunkers storm motion and storm-relative ' +
        'helicity. This is a MODEL sounding: no balloon was launched. `thermodynamics` and ' +
        '`kinematics` are computed by NimbAI from the levels; `model` holds the forecast ' +
        'model\u2019s own diagnostics. They will differ, and neither corrects the other. South of ' +
        'the equator the cyclonic supercell is the LEFT mover and the helicity sign is inverted; ' +
        'read `kinematics.signConvention` before quoting a number.',
      inputSchema: PlaceSchema.extend({
        hours_ahead: z
          .number()
          .int()
          .min(0)
          .max(120)
          .optional()
          .describe('Hours from now; 0 (default) is the current hour'),
      }),
      annotations: READ_ONLY,
    },
    async (input) =>
      guard(async () => {
        const point = requirePoint(input);
        if (point === null) return fail('A point is required.', NEEDS_POINT);
        const sounding = await getSounding(http, {
          ...point,
          ...(input.hours_ahead === undefined ? {} : { hoursAhead: input.hours_ahead }),
        });
        return ok({
          summary: soundingSummary(sounding),
          data: {
            sounding,
            ...(input.bbox !== undefined && input.lat === undefined
              ? { note: 'A bbox was given; its centre was used as the point.' }
              : {}),
          },
          attributions: [sounding.attribution],
          safetyNotice: true,
        });
      }),
  );

  server.registerTool(
    'nimbai_get_severe_risk',
    {
      title: 'Severe weather risk',
      description:
        'Severe-weather risk for a point, split by kind: official_warning, official_outlook, ' +
        'favourable_environment and automated_guidance. These are NOT interchangeable — an ' +
        'environment favourable to tornadoes is a forecast of potential, never a warning. ' +
        'Official warnings (NWS and INMET) that have NOT started yet are returned separately in ' +
        '`upcoming` (label starts "[AINDA NÃO EM VIGOR"): they are not in force and never appear in ' +
        '`items`. When the source published a readable start, the label continues "; início …" and ' +
        '`validFrom` carries it in the source’s own form: an NWS one with its UTC offset, an INMET ' +
        'one as Brasília time (UTC-3) with no marker. An NWS alert with no readable published start ' +
        'has a bare label and no `validFrom`. ' +
        'Always read `gaps`: it says what does not exist for that location.',
      inputSchema: PlaceSchema,
      annotations: READ_ONLY,
    },
    async (input) =>
      guard(async () => {
        const point = requirePoint(input);
        if (point === null) return fail('A point is required.', NEEDS_POINT);
        const result = await getSevereRisk(http, point);
        const warnings = result.items.filter((i) => i.kind === 'official_warning');
        const others = result.items.length - warnings.length;
        const laterNote =
          result.upcoming.length > 0
            ? ` ${result.upcoming.length} more official warning(s) matched to this area${result.upcoming.some((i) => i.attribution.source === 'inmet') ? INMET_POLYGON_CAVEAT : ''} start LATER and are NOT in force yet: see \`upcoming\`.`
            : '';
        const approxNote = [...result.items, ...result.upcoming].some((i) =>
          i.label.includes(APPROX_AREA_LABEL_PREFIX),
        )
          ? OUTSIDE_POLYGON_CAVEAT
          : '';
        // `approxNote` goes on every branch: an approximate match can be the
        // upcoming warning alone, and "nothing in force" is exactly when a
        // reader is least likely to go look at the labels.
        const summary =
          warnings.length > 0
            ? `${warnings.length} official warning(s) in force. Lead with them and cite the authority.${laterNote}${approxNote}`
            : result.warnings === 'failed'
              ? `The official-warning lookup FAILED, so NimbAI cannot say whether a warning is in force — this is NOT an all-clear. ${others} other risk signal(s); read gaps.${laterNote}${approxNote}`
              : result.warnings === 'outside'
                ? `No warning source covers this point, so NimbAI cannot say whether a warning is in force. ${others} other risk signal(s); read gaps.${approxNote}`
                : `No official warning in force per the sources that answered.${laterNote} ${others} other risk signal(s). Absence of a warning is not absence of risk.${approxNote}`;
        return ok({
          summary,
          data: {
            ...result,
            ...(input.bbox !== undefined && input.lat === undefined
              ? { note: 'A bbox was given; its centre was used as the point.' }
              : {}),
          },
          attributions: [...result.items, ...result.upcoming].map((i) => i.attribution),
          safetyNotice: true,
        });
      }),
  );

  server.registerTool(
    'nimbai_get_river_level',
    {
      title: 'River level',
      description:
        'River state for one point, in two separate layers. `gauge` is a MEASURED level from a ' +
        'real river gauge, with its distance, its age and — only where the operator publishes ' +
        'them — the official alert, evacuation and low-water thresholds. `modelled` is GloFAS ' +
        'discharge from a model, for the model river cell and not for your point. Gauge networks ' +
        'in the catalogue: INA (Argentina) and USGS (United States). Brazil has none ' +
        'yet, so in Brazil only the modelled layer answers — say so rather than reading it as a ' +
        'measurement. Never call a river high without a threshold from the source.',
      inputSchema: PlaceSchema.extend({
        maxDistanceKm: z
          .number()
          .min(1)
          .max(500)
          .optional()
          .describe('How far a gauge may be and still count as local. Default 150.'),
        days: z
          .number()
          .int()
          .min(1)
          .max(30)
          .optional()
          .describe(
            'Days of past record to read. Sets the gauge history used for the trend (INA only; ' +
              'USGS serves only its latest value) and the past days of the modelled series. Default 7.',
          ),
      }),
      annotations: READ_ONLY,
    },
    async (input) =>
      guard(async () => {
        const point = requirePoint(input);
        if (point === null) return fail('A point is required.', NEEDS_POINT);
        const result = await getRiverLevel(http, {
          ...point,
          ...numeric(input, ['maxDistanceKm', 'days']),
        });
        const attributions: Attribution[] = [];
        if (result.gauge !== null) attributions.push(result.gauge.attribution);
        if (result.modelled !== null) attributions.push(result.modelled.attribution);
        return ok({
          summary: riverLine(result.gauge, result.modelled, result.consulted),
          data: {
            // Kept apart for the same reason as observed/modelled in the
            // summary: one is an instrument, the other is a model.
            gauge: result.gauge,
            modelled: result.modelled,
            coverage: result.coverage,
            consulted: result.consulted,
            ...(input.bbox !== undefined && input.lat === undefined
              ? { note: 'A bbox was given; its centre was used as the point.' }
              : {}),
          },
          attributions,
          safetyNotice: true,
        });
      }),
  );

  server.registerTool(
    'nimbai_get_sources_status',
    {
      title: 'Source status',
      description:
        'Reachability and typical latency of each upstream data source. Call this when an image ' +
        'or dataset looks stale or a tool failed, so you can tell the user why.',
      inputSchema: z.object({}),
      annotations: READ_ONLY,
    },
    async () =>
      guard(async () => {
        const result = await getSourcesStatus(http);
        const down = result.statuses.filter((s) => !s.ok);
        return ok({
          summary:
            down.length === 0
              ? `All ${result.statuses.length} probed sources reachable.`
              : `${down.length} of ${result.statuses.length} sources unreachable: ${down.map((d) => d.source).join(', ')}.`,
          data: result,
          attributions: [],
        });
      }),
  );

  return server;
}

/** Keeps only the first `n` steps of a series, for the cheap `summary` detail level. */
function trimSeries<
  T extends {
    times: string[];
    variables: Record<string, { unit: string; values: (number | null)[] }>;
  },
>(series: T, n: number): T {
  const variables: Record<string, { unit: string; values: (number | null)[] }> = {};
  for (const [key, v] of Object.entries(series.variables)) {
    variables[key] = { unit: v.unit, values: v.values.slice(0, n) };
  }
  return { ...series, times: series.times.slice(0, n), variables };
}

/**
 * Zod infers an optional field as `T | undefined`, which
 * `exactOptionalPropertyTypes` refuses to pass to an adapter declared `T?`.
 * Dropping the undefined-valued keys makes the object assignable, and the
 * return type says so.
 */
type Compacted<T> = { [K in keyof T]?: Exclude<T[K], undefined> };

function compact<T extends Record<string, unknown>>(obj: T): Compacted<T> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) out[key] = value;
  }
  return out as Compacted<T>;
}

/** Copies only the defined numeric keys, so exactOptionalPropertyTypes stays happy. */
function numeric<K extends string>(
  input: Partial<Record<K, number | undefined>>,
  keys: K[],
): Partial<Record<K, number>> {
  const out: Partial<Record<K, number>> = {};
  for (const k of keys) {
    const v = input[k];
    if (v !== undefined) out[k] = v;
  }
  return out;
}
