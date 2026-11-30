import type { HttpClient } from '../http.js';
import { SOURCES, type SourceId } from '../sources.js';
import type { SourceStatus } from '../types.js';

/**
 * A cheap, representative URL per source. Probing the real product path (not
 * just the origin) is the point: an origin that answers while its product path
 * 404s is still a broken source for us.
 */
const PROBES: Partial<Record<SourceId, string>> = {
  // `?limit=1` alone is a 400 from this endpoint; a point query is the
  // cheapest request it actually accepts (~230 bytes).
  nws: 'https://api.weather.gov/alerts/active?point=35.47,-97.52',
  spc: 'https://www.spc.noaa.gov/products/outlook/',
  'noaa-star': 'https://cdn.star.nesdis.noaa.gov/GOES19/ABI/CONUS/GEOCOLOR/',
  // WMTSCapabilities.xml is 5+ MB and takes ~9 s, which trips the probe
  // timeout even when GIBS is healthy. An 8x8 GetMap answers in <1 s.
  gibs: 'https://gibs.earthdata.nasa.gov/wms/epsg4326/best/wms.cgi?SERVICE=WMS&REQUEST=GetMap&VERSION=1.1.1&LAYERS=GOES-East_ABI_Band13_Clean_Infrared&STYLES=&SRS=EPSG:4326&BBOX=-10,-10,10,10&WIDTH=8&HEIGHT=8&FORMAT=image/jpeg',
  // Covers api.open-meteo.com only. The Flood API that nimbai_get_river_level
  // uses is a different host on the same source entry and is NOT probed here,
  // so this status can be ok while modelled discharge is unavailable.
  'open-meteo':
    'https://api.open-meteo.com/v1/forecast?latitude=0&longitude=0&current=temperature_2m',
  inmet: 'https://apiprevmet3.inmet.gov.br/avisos/ativos',
  aviationweather: 'https://aviationweather.gov/api/data/metar?ids=KJFK&format=json',
  'nws-radar': 'https://radar.weather.gov/ridge/standard/CONUS_0.gif',
  // One named site, not a bbox: a box query returns thousands of series on a
  // wide box and takes 20-35 s even on a narrow one. This is ~2.4 kB and still
  // ~5 s; see PROBE_TIMEOUT_MS for why it gets a longer deadline than the rest.
  usgs: 'https://waterservices.usgs.gov/nwis/iv/?format=json&sites=08017300&parameterCd=00060',
  // The variables list is the cheapest thing INA serves (~23 kB) and needs no
  // parameters. Note the `path&param` separator: with a `?` this service
  // answers 200 with an empty payload, so a `?` probe would pass while the
  // real queries silently returned nothing.
  ina: 'https://alerta.ina.gob.ar/pub/datos/variables&format=json',
};

/**
 * Per-source override of the probe deadline, in milliseconds. `probe` defaults
 * to 6 s, which is right for every source here except one.
 *
 * Measured for USGS: the SAME single-site query takes 4.88, 4.92 and 4.94 s on
 * three consecutive calls, and a 1.2 kB response is no faster than a 2.4 kB one
 * — about 5 s is a floor in their service, not a payload cost — with spikes to
 * 16.8 s. At the 6 s default this probe fails more often than it passes, and
 * `nimbai_get_sources_status` would report a working service as unreachable.
 * Reporting "down" for "slow" is the same lie as reporting "none" for "failed".
 */
const PROBE_TIMEOUT_MS: Partial<Record<SourceId, number>> = {
  usgs: 20_000,
};

/**
 * Sources whose normal response time is far outside the rest of the catalogue,
 * so a model can say "slow, not broken" instead of reading the latency as a
 * fault. Stated only where it was measured.
 */
const SLOW_SOURCE_NOTE: Partial<Record<SourceId, string>> = {
  usgs: ' This service is slow by nature: about 5 s is its floor, with spikes past 15 s.',
};

/**
 * Typical end-to-end delay from observation to availability, in minutes, as
 * documented by each provider. Reported so a model can explain to a user why
 * an image looks older than "now" instead of guessing.
 */
const TYPICAL_LATENCY_MIN: Partial<Record<SourceId, number>> = {
  nws: 1,
  spc: 30,
  'noaa-star': 15,
  gibs: 40,
  'open-meteo': 60,
  'nws-radar': 5,
  meteoalarm: 10,
  inmet: 15,
  aviationweather: 10,
  // USGS instantaneous values are telemetered on a 15-minute cycle, so a
  // reading is typically a few tens of minutes old by the time it is served.
  usgs: 20,
  // INA's networks report anywhere from hourly to once a day (many of its
  // gauges are read by hand), so this is a floor, not a promise.
  ina: 60,
};

export async function getSourcesStatus(
  http: HttpClient,
  ids?: SourceId[],
): Promise<{ statuses: SourceStatus[]; checkedAt: string }> {
  const targets = (ids ?? (Object.keys(PROBES) as SourceId[])).filter((id) => id in PROBES);

  const statuses = await Promise.all(
    targets.map(async (id): Promise<SourceStatus> => {
      const url = PROBES[id];
      if (url === undefined) {
        return { source: id, ok: false, note: 'No probe URL configured for this source.' };
      }
      const deadline = PROBE_TIMEOUT_MS[id];
      const { ok, latencyMs } =
        deadline === undefined ? await http.probe(url) : await http.probe(url, deadline);
      const latency = TYPICAL_LATENCY_MIN[id];
      const base: SourceStatus = { source: id, ok, latencyMs };
      const slow = SLOW_SOURCE_NOTE[id] ?? '';
      const note = ok
        ? `${SOURCES[id].name} reachable.${slow}`
        : `${SOURCES[id].name} did not answer; data from it may be stale or missing.${slow}`;
      return latency === undefined
        ? { ...base, note }
        : { ...base, typicalLatencyMin: latency, note };
    }),
  );

  return { statuses, checkedAt: new Date().toISOString() };
}
