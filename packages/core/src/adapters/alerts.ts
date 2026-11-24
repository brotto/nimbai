import { attributionOf } from '../sources.js';
import type { HttpClient } from '../http.js';
import { SourceError, sanitizeExternalText } from '../http.js';
import type { Alert, Bbox } from '../types.js';

const NWS_ACTIVE = 'https://api.weather.gov/alerts/active';
const INMET_ACTIVE = 'https://apiprevmet3.inmet.gov.br/avisos/ativos';

/**
 * Official texts carry the instruction at the end ("TAKE COVER NOW"), so the
 * default 8000-char cap of `sanitizeExternalText` is raised: truncating the
 * instruction of a long warning would be worse than a larger payload.
 */
const OFFICIAL_TEXT_MAX_CHARS = 20_000;

/** Parameters of NWS impact-based warnings (IBW) that are surfaced as tags. */
const IBW_KEYS = [
  'tornadoDetection',
  'tornadoDamageThreat',
  'thunderstormDamageThreat',
  'windThreat',
  'maxWindGust',
  'hailThreat',
  'maxHailSize',
  'flashFloodDetection',
  'flashFloodDamageThreat',
  'waterspoutDetection',
  'snowSquallDetection',
  'snowSquallImpact',
] as const;

const NWS_SEVERITIES = ['Extreme', 'Severe', 'Moderate', 'Minor', 'Unknown'] as const;

// ---------------------------------------------------------------------------
// Small geometry helpers (also used by severe.ts). GeoJSON order: [lon, lat].
// ---------------------------------------------------------------------------

export type Ring = [number, number][];
export interface GeoGeometry {
  type: string;
  coordinates?: unknown;
  geometries?: GeoGeometry[];
}

function toRing(raw: unknown): Ring {
  if (!Array.isArray(raw)) return [];
  const ring: Ring = [];
  for (const p of raw as unknown[]) {
    // `Number.isFinite`, not `typeof number`: JSON carries `1e999` as
    // `Infinity`, and a non-finite coordinate is not a coordinate. Letting one
    // through put `Infinity - Infinity` into a distance, and the resulting NaN
    // stuck in the running minimum and discarded the whole polygon — hiding an
    // official warning, which is the error this file exists to avoid. The bad
    // vertex is dropped rather than the ring, for the same reason.
    if (Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1])) {
      ring.push([p[0] as number, p[1] as number]);
    }
  }
  return ring;
}

/** Every polygon of a geometry as a list of rings (outer ring first, then holes). */
export function polygonsOf(geom: GeoGeometry | null | undefined): Ring[][] {
  if (!geom) return [];
  if (geom.type === 'Polygon' && Array.isArray(geom.coordinates)) {
    return [(geom.coordinates as unknown[]).map(toRing)];
  }
  if (geom.type === 'MultiPolygon' && Array.isArray(geom.coordinates)) {
    return (geom.coordinates as unknown[]).map((poly) =>
      Array.isArray(poly) ? (poly as unknown[]).map(toRing) : [],
    );
  }
  if (geom.type === 'GeometryCollection' && Array.isArray(geom.geometries)) {
    return geom.geometries.flatMap((g) => polygonsOf(g));
  }
  return [];
}

function inRing(lon: number, lat: number, ring: Ring): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i];
    const b = ring[j];
    if (a === undefined || b === undefined) continue;
    const crosses =
      a[1] > lat !== b[1] > lat && lon < ((b[0] - a[0]) * (lat - a[1])) / (b[1] - a[1]) + a[0];
    if (crosses) inside = !inside;
  }
  return inside;
}

/** True when the point is inside the outer ring and outside every hole. */
export function geometryContainsPoint(
  geom: GeoGeometry | null | undefined,
  lon: number,
  lat: number,
): boolean {
  for (const rings of polygonsOf(geom)) {
    const [outer, ...holes] = rings;
    if (outer === undefined || outer.length < 3) continue;
    if (inRing(lon, lat, outer) && !holes.some((h) => inRing(lon, lat, h))) return true;
  }
  return false;
}

/** Local equirectangular frame: degrees to kilometres around a reference. */
function toKm(lon: number, lat: number, refLon: number, refLat: number): [number, number] {
  return [(lon - refLon) * 111.32 * Math.cos((refLat * Math.PI) / 180), (lat - refLat) * 110.57];
}

/** Shortest distance from point `p` to segment `a`-`b`, all in the same km frame. */
function pointSegKm(p: [number, number], a: [number, number], b: [number, number]): number {
  const vx = b[0] - a[0];
  const vy = b[1] - a[1];
  const len2 = vx * vx + vy * vy;
  const t =
    len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p[0] - a[0]) * vx + (p[1] - a[1]) * vy) / len2));
  return Math.hypot(p[0] - (a[0] + t * vx), p[1] - (a[1] + t * vy));
}

/**
 * Distance in kilometres from a point to the nearest edge of a geometry; `0`
 * when the point is inside, `null` when there is no usable ring.
 *
 * Every ring is walked, holes included: a point inside a hole is outside the
 * area, and the edge nearest to it is the hole's, not the outer boundary's.
 *
 * Equirectangular around the point itself. The scale is therefore right at the
 * point, and any edge close enough to matter is a fraction of a degree away,
 * so the number that decides the tolerance is accurate. The figures it returns
 * for far-off edges are not, and nothing reads them: they only lose a `min`.
 */
export function geometryDistanceKm(
  geom: GeoGeometry | null | undefined,
  lon: number,
  lat: number,
): number | null {
  if (geometryContainsPoint(geom, lon, lat)) return 0;
  let best: number | null = null;
  for (const ring of polygonsOf(geom).flat()) {
    // Same threshold as `geometryContainsPoint`: a ring with fewer than three
    // vertices has no area, and a distance to one the containment test ignores
    // would make the two disagree about the same place.
    if (ring.length < 3) continue;
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i];
      const b = ring[(i + 1) % ring.length];
      if (a === undefined || b === undefined) continue;
      const d = pointSegKm([0, 0], toKm(a[0], a[1], lon, lat), toKm(b[0], b[1], lon, lat));
      if (best === null || d < best) best = d;
    }
  }
  return best;
}

/**
 * Distance in kilometres from a box to the nearest edge of a geometry; `0`
 * when they overlap, `null` when there is no usable ring.
 *
 * Measured rather than approximated by growing the box: a box grown by `k` on
 * every side reaches k*sqrt(2) at its corners, and more than that when it
 * spans latitudes, so a tolerance built that way could not state the distance
 * it had actually allowed.
 *
 * The only thing the frame changes is the longitude scale, `cos(refLat)`, and
 * the INMET rings have edges hundreds of kilometres long: anchoring on an
 * edge's midpoint would scale a southern gap by a tropical cosine. So each
 * edge is measured at the latitudes where it and the box can actually come
 * closest — both ends of their latitude overlap, and the box's middle — and
 * the smallest result wins. A pair far apart comes out imprecise and far,
 * which is all the caller needs to know.
 *
 * Measured against haversine over 169 generated cases with edges 12 to 38
 * degrees long and boxes placed 8 to 45 km off them: the overstatement never
 * passed 0.11% (about 30 m at 25 km) and no case flipped the 25 km decision.
 * A box spanning many degrees of latitude is understated instead, because the
 * pole-ward frame under-scales longitude for the part of the pair nearer the
 * equator; that errs towards showing the warning, and the boxes this is called
 * with are small. How far it understates was not measured.
 */
export function geometryDistanceToBboxKm(
  geom: GeoGeometry | null | undefined,
  bbox: Bbox,
): number | null {
  if (geometryIntersectsBbox(geom, bbox)) return 0;
  const [w, s, e, n] = bbox;
  const corners: [number, number][] = [
    [w, s],
    [e, s],
    [e, n],
    [w, n],
  ];
  let best: number | null = null;
  for (const ring of polygonsOf(geom).flat()) {
    // `geometryIntersectsBbox` above ignores rings shorter than three, so this
    // must too: otherwise a degenerate ring crossing the box reports a long
    // distance while the overlap test says it does not overlap at all.
    if (ring.length < 3) continue;
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i];
      const b = ring[(i + 1) % ring.length];
      if (a === undefined || b === undefined) continue;
      const segLo = Math.min(a[1], b[1]);
      const segHi = Math.max(a[1], b[1]);
      const clamp = (v: number): number => Math.min(segHi, Math.max(segLo, v));
      for (const refLat of [clamp(s), clamp(n), clamp((s + n) / 2)]) {
        // Only the latitude matters: a different reference longitude just
        // translates the frame, and translation does not change a distance.
        const pa = toKm(a[0], a[1], 0, refLat);
        const pb = toKm(b[0], b[1], 0, refLat);
        const box = corners.map(([x, y]) => toKm(x, y, 0, refLat));
        for (let k = 0; k < 4; k++) {
          const c = box[k] as [number, number];
          const d = box[(k + 1) % 4] as [number, number];
          // Non-overlapping segments: the minimum is at one of the four endpoints.
          const dist = Math.min(
            pointSegKm(pa, c, d),
            pointSegKm(pb, c, d),
            pointSegKm(c, pa, pb),
            pointSegKm(d, pa, pb),
          );
          if (best === null || dist < best) best = dist;
        }
      }
    }
  }
  return best;
}

function segmentsIntersect(
  p1: [number, number],
  p2: [number, number],
  p3: [number, number],
  p4: [number, number],
): boolean {
  const d = (a: [number, number], b: [number, number], c: [number, number]): number =>
    (c[0] - a[0]) * (b[1] - a[1]) - (b[0] - a[0]) * (c[1] - a[1]);
  const d1 = d(p3, p4, p1);
  const d2 = d(p3, p4, p2);
  const d3 = d(p1, p2, p3);
  const d4 = d(p1, p2, p4);
  return d1 * d2 < 0 && d3 * d4 < 0;
}

/** True when any polygon of the geometry overlaps the box (outer rings only). */
export function geometryIntersectsBbox(geom: GeoGeometry | null | undefined, bbox: Bbox): boolean {
  const [w, s, e, n] = bbox;
  const corners: Ring = [
    [w, s],
    [e, s],
    [e, n],
    [w, n],
  ];
  for (const rings of polygonsOf(geom)) {
    const outer = rings[0];
    if (outer === undefined || outer.length < 3) continue;
    if (outer.some(([x, y]) => x >= w && x <= e && y >= s && y <= n)) return true;
    if (corners.some(([x, y]) => inRing(x, y, outer))) return true;
    for (let i = 0; i < outer.length; i++) {
      const a = outer[i];
      const b = outer[(i + 1) % outer.length];
      if (a === undefined || b === undefined) continue;
      for (let k = 0; k < 4; k++) {
        const c = corners[k];
        const dd = corners[(k + 1) % 4];
        if (c !== undefined && dd !== undefined && segmentsIntersect(a, b, c, dd)) return true;
      }
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Coverage gates. Cheap pre-checks that avoid pointless requests; the
// authoritative answer still comes from the source (NWS answers 400 for
// points outside its area).
// ---------------------------------------------------------------------------

function nwsMayCover(lat: number, lon: number): boolean {
  // US states, territories and adjacent waters: Atlantic/Caribbean/Gulf side up to
  // -60, Pacific side from Guam eastwards across the antimeridian, American Samoa.
  const north = lat >= 10 && lat <= 72 && (lon <= -60 || lon >= 144);
  const samoa = lat >= -15 && lat <= -10 && lon <= -165;
  return north || samoa;
}

function nwsMayCoverBbox(b: Bbox): boolean {
  const [w, s, e, n] = b;
  const latOk = n >= 10 && s <= 72;
  const lonOk = w <= -60 || e >= 144;
  return (latOk && lonOk) || (s <= -10 && n >= -15 && w <= -165);
}

/** South America with margin. The INMET feed is Brazilian; polygons decide the rest. */
function inmetMayCover(lat: number, lon: number): boolean {
  return lat >= -35 && lat <= 6 && lon >= -75 && lon <= -33;
}

function inmetMayCoverBbox(b: Bbox): boolean {
  return b[3] >= -35 && b[1] <= 6 && b[2] >= -75 && b[0] <= -33;
}

// ---------------------------------------------------------------------------
// NWS
// ---------------------------------------------------------------------------

interface NwsProperties {
  id?: string;
  '@id'?: string;
  event?: string;
  severity?: string | null;
  urgency?: string | null;
  certainty?: string | null;
  headline?: string | null;
  description?: string | null;
  instruction?: string | null;
  areaDesc?: string | null;
  onset?: string | null;
  effective?: string | null;
  expires?: string | null;
  ends?: string | null;
  status?: string | null;
  affectedZones?: string[];
  parameters?: Record<string, unknown>;
}

interface NwsFeature {
  geometry?: GeoGeometry | null;
  properties?: NwsProperties;
}

interface NwsCollection {
  features?: NwsFeature[];
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v : undefined;
}

function joinOfficialText(parts: (string | undefined)[], fallback: string): string {
  const text = parts.filter((p): p is string => p !== undefined).join('\n\n');
  return sanitizeExternalText(text === '' ? fallback : text, OFFICIAL_TEXT_MAX_CHARS);
}

function paramValue(
  parameters: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const raw = parameters?.[key];
  if (Array.isArray(raw)) {
    const parts = raw.filter((x): x is string => typeof x === 'string' && x.trim() !== '');
    return parts.length > 0 ? parts.join(', ') : undefined;
  }
  return str(raw);
}

export function nwsFeatureToAlert(feature: NwsFeature): Alert | null {
  const p = feature.properties;
  if (p === undefined) return null;
  // `Test`, `Exercise`, `System`, `Draft` messages are not warnings.
  if (p.status !== undefined && p.status !== null && p.status !== 'Actual') return null;
  const event = str(p.event);
  const id = str(p.id) ?? str(p['@id']);
  if (event === undefined || id === undefined) return null;

  const tags: string[] = [];
  for (const key of IBW_KEYS) {
    const value = paramValue(p.parameters, key);
    if (value !== undefined) tags.push(`${key}: ${sanitizeExternalText(value, 120)}`);
  }

  const alert: Alert = {
    id,
    event: sanitizeExternalText(event, 200),
    tags,
    text: joinOfficialText(
      [str(p.headline), str(p.description), str(p.instruction)],
      paramValue(p.parameters, 'NWSheadline') ?? event,
    ),
    attribution: attributionOf('nws'),
  };
  const severity = str(p.severity);
  if (severity !== undefined) alert.severity = severity;
  const urgency = str(p.urgency);
  if (urgency !== undefined) alert.urgency = urgency;
  const certainty = str(p.certainty);
  if (certainty !== undefined) alert.certainty = certainty;
  const area = str(p.areaDesc);
  if (area !== undefined) alert.areaDescription = sanitizeExternalText(area, 1000);
  const onset = str(p.onset);
  if (onset !== undefined) alert.onset = onset;
  // `ends` is when the hazard ends; `expires` only when this message lapses.
  const expires = str(p.ends) ?? str(p.expires);
  if (expires !== undefined) alert.expires = expires;
  const url = str(p['@id']);
  if (url !== undefined && url.startsWith('https://')) alert.url = url;
  return alert;
}

/**
 * Checked against the live feed (116 of 352 active messages, 33%, began later;
 * lead times from 0.1 h to 124 h): the NWS endpoint means "issued and not yet
 * expired", not "the hazard has begun". `queryNws` therefore splits on the
 * hazard start, exactly as INMET is split.
 */
const NWS_UPCOMING_NOTE =
  ' Alertas do NWS cujo início (`onset`; `effective` se `onset` faltar ou não for legível) ainda não chegou vêm separados em `upcoming` e AINDA NÃO estão em vigor; `alerts` traz os que já começaram. ' +
  'O início é lido apenas se trouxer deslocamento de fuso explícito (p.ex. -05:00), e então é um instante absoluto, sem conversão; sem deslocamento conta como ilegível. `expires` não é interpretado: que também traga deslocamento é o que o feed publica, não algo que este código verifica. ' +
  'Um alerta do NWS sem nenhum início legível fica em `alerts` (não se esconde um aviso oficial por não saber quando começa), então nesse caso confira o texto.';

const SEVERITY_RANK: Record<string, number> = {
  extreme: 0,
  severe: 1,
  moderate: 2,
  minor: 3,
};

function nwsSeverityParam(severity: string[] | undefined): string | undefined {
  if (severity === undefined || severity.length === 0) return undefined;
  const mapped: string[] = [];
  for (const s of severity) {
    const hit = NWS_SEVERITIES.find((x) => x.toLowerCase() === s.trim().toLowerCase());
    if (hit === undefined) return undefined; // a non-NWS label would make the API answer 400
    mapped.push(hit);
  }
  return mapped.join(',');
}

/** An alert that has not begun, with its start instant (null if unreadable). */
interface UpcomingEntry {
  alert: Alert;
  start: number | null;
}

type SourceOutcome =
  | {
      state: 'ok';
      alerts: Alert[];
      /**
       * Warnings matched to the same place whose validity window has not begun.
       * Filled by both sources (NWS by `onset`/`effective`, INMET by `inicio`).
       * Each carries its start instant beside the alert, as computed where the
       * source's own convention is known; the alert's published fields are
       * never rewritten to make a sort key.
       */
      upcoming?: UpcomingEntry[];
      note?: string;
    }
  | { state: 'outside' }
  | { state: 'failed'; reason: string };

/**
 * Per-source result, so a caller can tell an empty list that means "nobody
 * issued a warning" from one that means "the source that would have told us
 * is down". Reporting the second as the first is a false all-clear.
 */
export interface ConsultedSource {
  source: 'nws' | 'inmet' | 'meteoalarm';
  state: 'ok' | 'outside' | 'failed';
  reason?: string;
}

/**
 * NWS publishes ISO 8601 with an explicit offset, so the string already names
 * an absolute instant: no correction, unlike INMET. A string without an offset
 * is refused rather than read in the host's zone.
 */
const NWS_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

export function parseNwsInstant(value: unknown): number | null {
  // Feed data: anything may arrive. Like `str()`, accept strings only, so a
  // malformed field cannot throw out of the loop and take the other source down.
  if (typeof value !== 'string') return null;
  const v = value.trim();
  if (!NWS_INSTANT.test(v)) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

/** Hazard start of an NWS message: `onset`, else `effective`; null if neither reads. */
function nwsHazardStart(p: NwsProperties | undefined): { instant: number } | null {
  for (const raw of [p?.onset, p?.effective]) {
    const instant = parseNwsInstant(raw);
    if (instant !== null) return { instant };
  }
  return null;
}

async function queryNws(
  http: HttpClient,
  input: { lat?: number; lon?: number; bbox?: Bbox; severity?: string[] },
): Promise<SourceOutcome> {
  const params = new URLSearchParams();
  const hasPoint = input.lat !== undefined && input.lon !== undefined;
  if (hasPoint) {
    params.set('point', `${(input.lat as number).toFixed(4)},${(input.lon as number).toFixed(4)}`);
  }
  const sev = nwsSeverityParam(input.severity);
  if (sev !== undefined) params.set('severity', sev);
  const qs = params.toString();

  let body: NwsCollection;
  try {
    body = await http.json<NwsCollection>(qs === '' ? NWS_ACTIVE : `${NWS_ACTIVE}?${qs}`);
  } catch (err) {
    if (hasPoint && err instanceof SourceError && err.status === 400) return { state: 'outside' };
    return { state: 'failed', reason: err instanceof Error ? err.message : String(err) };
  }

  const alerts: Alert[] = [];
  const upcoming: UpcomingEntry[] = [];
  const now = Date.now();
  let zoneOnly = 0;
  for (const feature of body.features ?? []) {
    const alert = nwsFeatureToAlert(feature);
    if (alert === null) continue;
    if (!hasPoint && input.bbox !== undefined) {
      // The API has no bbox filter, so geometry is matched here. Alerts defined
      // only by zone (watches, marine, most advisories) carry no polygon.
      if (feature.geometry === null || feature.geometry === undefined) {
        zoneOnly++;
        continue;
      }
      if (!geometryIntersectsBbox(feature.geometry, input.bbox)) continue;
    }
    // Geometry first, then the start: both lists get the same matching.
    const start = nwsHazardStart(feature.properties);
    if (start !== null && start.instant > now) {
      // `onset` stays as NWS published it, absent or not: `effective` is the
      // issue time, not the hazard start, and is never written into it.
      upcoming.push({ alert, start: start.instant });
      continue;
    }
    // In force, or the start is unknown. Deliberately fail-open: not knowing
    // when an official warning begins is no reason to hide it.
    alerts.push(alert);
  }
  return {
    state: 'ok',
    alerts,
    upcoming,
    ...(zoneOnly > 0 ? { note: `${zoneOnly}` } : {}),
  };
}

// ---------------------------------------------------------------------------
// INMET (Brazil)
// ---------------------------------------------------------------------------

interface InmetAviso {
  id?: number;
  descricao?: string;
  severidade?: string;
  inicio?: string;
  fim?: string;
  poligono?: string | null;
  municipios?: string | null;
  estados?: string | null;
  riscos?: string[] | null;
  instrucoes?: string[] | null;
  encerrado?: boolean | null;
}

interface InmetResponse {
  hoje?: InmetAviso[];
  futuro?: InmetAviso[];
}

/**
 * How far outside the published `poligono` a point still counts as covered.
 *
 * INMET's own area is the municipality list (`geocodes`/`municipios`); the
 * polygon is a simplified envelope drawn around it, and the simplification
 * clips municipalities at the edge. Measured on the 2026-11-24 feed, Foz do
 * Iguaçu sat 2.1 km outside the ring of a "Grande Perigo" storm warning that
 * listed its geocode (4108304), and 2.7-7.4 km outside three others that also
 * listed it: matching on the ring alone hid every one of them.
 *
 * The fix is a bounded tolerance, not the polygon's bounding box: those boxes
 * span 500 to 3400 km on the same feed and would have warned most of Brazil.
 *
 * 25 km was measured, not guessed. Scoring the 5 distinct warnings of that
 * feed against an interior point of each of the 1915 municipalities of PR, SC,
 * RS, MS and SP (9575 pairs), with each warning's own `geocodes` list as the
 * truth:
 *
 *   tolerance   covered and shown   COVERED AND HIDDEN   not covered, shown
 *      0 km            5239                 173                   0
 *     10 km            5363                  49                  18
 *     25 km            5401                  11                 136
 *     50 km            5409                   3                 337
 *
 * 25 km removes 94% of the hidden official warnings (173 to 11) while showing
 * a warning to 136 of the 9575 pairs it does not cover, and is where the curve
 * turns: 50 km recovers 8 more of the hidden cases and raises that to 337, two
 * and a half times as many.
 *
 * The 11 that stay hidden at 25 km are almost all very large Mato Grosso do
 * Sul municipalities, whose interior lies tens to hundreds of kilometres from
 * the envelope — one at 211 km. No tolerance small enough to keep the
 * over-warning bounded reaches those, which is why the exact test is resolving
 * the place's IBGE municipality and matching `geocodes`. This server does not
 * resolve it yet, so a place matched by the tolerance is labelled as such, and
 * over-warning near an edge stays the better error.
 *
 * The table is reproducible from two public feeds, and was produced by this
 * file's own `geometryDistanceKm`: take `INMET_ACTIVE`, de-duplicate by `id`,
 * take an interior point of each municipality from the IBGE meshes
 * (`servicodados.ibge.gov.br/api/v3/malhas/estados/{41,42,43,50,35}` with
 * `intrarregiao=municipio`), and score each pair against that warning's own
 * `geocodes`.
 */
export const INMET_POLYGON_TOLERANCE_KM = 25;

/**
 * How a warning got in when the polygon did not contain the place: which kind
 * of place was asked about, and its measured distance to the polygon.
 */
type ApproxMatch = { kind: 'point' | 'bbox'; km: number };

function parsePolygon(raw: string | null | undefined): GeoGeometry | null {
  if (raw === null || raw === undefined || raw === '') return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === 'object' && parsed !== null && 'type' in parsed) {
      return parsed as GeoGeometry;
    }
  } catch {
    // A malformed polygon means we cannot place the warning; it is dropped.
  }
  return null;
}

function inmetToAlert(a: InmetAviso, approx: ApproxMatch | null): Alert | null {
  const event = str(a.descricao);
  if (event === undefined || typeof a.id !== 'number') return null;
  const riscos = (a.riscos ?? []).filter((x) => typeof x === 'string').join('\n');
  // Instruction sentences already end with their own trailing space.
  const instrucoes = (a.instrucoes ?? []).filter((x) => typeof x === 'string').join('');
  const alert: Alert = {
    id: `inmet:${a.id}`,
    event: sanitizeExternalText(event, 200),
    tags: [],
    text: joinOfficialText([str(riscos), str(instrucoes)], event),
    attribution: attributionOf('inmet'),
    url: `https://apiprevmet3.inmet.gov.br/avisos/rss/${a.id}`,
  };
  const severity = str(a.severidade);
  if (severity !== undefined) alert.severity = severity;

  const muni = str(a.municipios);
  const states = str(a.estados);
  if (muni !== undefined || states !== undefined) {
    const list = muni?.split(',') ?? [];
    const shown = list.slice(0, 15).join(',');
    const more = list.length > 15 ? ` … (${list.length} municípios no total)` : '';
    const parts = [
      states !== undefined ? `Estados: ${states}` : undefined,
      muni !== undefined ? `Municípios: ${shown}${more}` : undefined,
    ].filter((x): x is string => x !== undefined);
    alert.areaDescription = sanitizeExternalText(parts.join('. '), 1500);
  }
  if (approx !== null) {
    // Our own sentence, not the source's: it states what was actually tested.
    const how =
      approx.kind === 'point'
        ? `o ponto consultado está ${approx.km.toFixed(1)} km FORA do polígono publicado`
        : `o bbox consultado está FORA do polígono publicado, a ${approx.km.toFixed(1)} km dele`;
    const note =
      `CASAMENTO APROXIMADO (NimbAI): ${how}. O polígono é um envelope aproximado; a área ` +
      'oficial é a lista de municípios, e este servidor não resolve em qual município o local ' +
      'está. Este aviso é mostrado porque omitir um aviso oficial é o pior erro — o `url` traz ' +
      'o documento CAP oficial, com a lista de municípios completa; confira o seu lá.';
    alert.areaDescription =
      alert.areaDescription === undefined ? note : `${note} ${alert.areaDescription}`;
    alert.areaMatch = {
      kind: 'inmet-polygon-tolerance',
      distanceKm: approx.km,
      toleranceKm: INMET_POLYGON_TOLERANCE_KM,
    };
  }
  // Published as local time without a zone; deliberately not converted.
  const onset = str(a.inicio);
  if (onset !== undefined) alert.onset = onset;
  const expires = str(a.fim);
  if (expires !== undefined) alert.expires = expires;
  return alert;
}

/**
 * INMET publishes `inicio`/`fim` as "YYYY-MM-DD HH:MM" with no zone; they are
 * Brasília time (UTC-3). Parsed explicitly rather than handed to `new Date()`,
 * which would read them in the host's zone and shift the window.
 */
export function parseInmetInstant(value: string | undefined): number | null {
  if (value === undefined) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/.exec(value.trim());
  if (m === null) return null;
  const [y, mo, d, h, mi] = m.slice(1, 6).map(Number) as [number, number, number, number, number];
  return Date.UTC(y, mo - 1, d, h + 3, mi);
}

/** True when `now` falls inside the published validity window. */
export function inmetInForce(
  aviso: { inicio?: string; fim?: string },
  now: number,
): { inForce: boolean; upcoming: boolean } {
  const start = parseInmetInstant(aviso.inicio);
  const end = parseInmetInstant(aviso.fim);
  if (end !== null && end < now) return { inForce: false, upcoming: false };
  if (start !== null && start > now) return { inForce: false, upcoming: true };
  return { inForce: true, upcoming: false };
}

async function queryInmet(
  http: HttpClient,
  input: { lat?: number; lon?: number; bbox?: Bbox },
): Promise<SourceOutcome> {
  let body: InmetResponse;
  try {
    body = await http.json<InmetResponse>(INMET_ACTIVE);
  } catch (err) {
    return { state: 'failed', reason: err instanceof Error ? err.message : String(err) };
  }
  const alerts: Alert[] = [];
  const upcomingAlerts: UpcomingEntry[] = [];
  const seenActive = new Set<string>();
  const seenUpcoming = new Set<string>();
  const now = Date.now();
  for (const aviso of [...(body.hoje ?? []), ...(body.futuro ?? [])]) {
    if (aviso.encerrado === true) continue;
    // `encerrado` alone is not vigência: the feed carries tomorrow's warnings
    // in `futuro`, and counting those as in force is a false present-tense
    // warning. Expired ones are dropped; upcoming ones go to a separate list
    // that is never merged into the in-force one.
    const { inForce, upcoming } = inmetInForce(aviso, now);
    if (!inForce && !upcoming) continue;
    // The feed is Brazil-wide: the geometry test must run before anything is
    // kept or counted, for upcoming warnings exactly as for active ones.
    const geom = parsePolygon(aviso.poligono);
    if (geom === null) continue; // no geometry: cannot say the place is inside
    // Inside the ring is a plain hit; within INMET_POLYGON_TOLERANCE_KM of it
    // is kept too, but labelled, because the ring clips listed municipalities.
    let approx: ApproxMatch | null = null;
    let hit = false;
    if (input.lat !== undefined && input.lon !== undefined) {
      if (geometryContainsPoint(geom, input.lon, input.lat)) {
        hit = true;
      } else {
        const d = geometryDistanceKm(geom, input.lon, input.lat);
        if (d !== null && d <= INMET_POLYGON_TOLERANCE_KM) {
          hit = true;
          approx = { kind: 'point', km: d };
        }
      }
    } else if (input.bbox !== undefined) {
      if (geometryIntersectsBbox(geom, input.bbox)) {
        hit = true;
      } else {
        const d = geometryDistanceToBboxKm(geom, input.bbox);
        if (d !== null && d <= INMET_POLYGON_TOLERANCE_KM) {
          hit = true;
          approx = { kind: 'bbox', km: d };
        }
      }
    }
    if (!hit) continue;
    const alert = inmetToAlert(aviso, approx);
    if (alert === null) continue;
    const seen = inForce ? seenActive : seenUpcoming;
    if (seen.has(alert.id)) continue;
    seen.add(alert.id);
    if (inForce) alerts.push(alert);
    else upcomingAlerts.push({ alert, start: parseInmetInstant(alert.onset) });
  }
  // An id already in force must not also be listed as upcoming.
  const upcomingOnly = upcomingAlerts.filter((e) => !seenActive.has(e.alert.id));
  return { state: 'ok', alerts, upcoming: upcomingOnly };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

function validate(input: { lat?: number; lon?: number; bbox?: Bbox }): void {
  const { lat, lon, bbox } = input;
  if ((lat === undefined) !== (lon === undefined)) {
    throw new RangeError('Provide both lat and lon, or a bbox.');
  }
  if (lat !== undefined && lon !== undefined) {
    if (!Number.isFinite(lat) || lat < -90 || lat > 90)
      throw new RangeError('lat must be in [-90, 90].');
    if (!Number.isFinite(lon) || lon < -180 || lon > 180)
      throw new RangeError('lon must be in [-180, 180].');
    return;
  }
  if (bbox === undefined) throw new RangeError('Provide lat/lon or a bbox.');
  const [w, s, e, n] = bbox;
  if (
    ![w, s, e, n].every(Number.isFinite) ||
    s < -90 ||
    n > 90 ||
    w < -180 ||
    e > 180 ||
    s > n ||
    w > e
  ) {
    throw new RangeError(
      'bbox must be [west, south, east, north] in degrees with west <= east and south <= north.',
    );
  }
}

/**
 * Active official alerts for a point or a box. If both are given, the point wins.
 *
 * Sources actually queried: NWS (US) and INMET (Brazil). MeteoAlarm (Europe)
 * is deliberately NOT queried: its feeds identify areas by name/EMMA_ID and
 * carry no geometry, so a coordinate cannot be matched to a warning.
 *
 * `severity` filters on each source's own published label (case-insensitive);
 * labels are not mapped between countries.
 */
export async function getAlerts(
  http: HttpClient,
  input: { lat?: number; lon?: number; bbox?: Bbox; severity?: string[] },
): Promise<{
  alerts: Alert[];
  /**
   * Warnings for the same place whose validity window has NOT begun. They are
   * not in force: never count, render or sort them with `alerts`. Sorted by
   * start time, soonest first.
   *
   * Both sources are split this way: INMET by `inicio`, NWS by `onset` (else
   * `effective`). An NWS alert with no readable start stays in `alerts`. An
   * empty list here is still never "nothing is coming".
   *
   * An NWS `onset` carries its own UTC offset; an INMET one is Brasília time
   * (UTC-3) with no marker.
   */
  upcoming: Alert[];
  coverage: string;
  consulted: ConsultedSource[];
}> {
  validate(input);
  const point =
    input.lat !== undefined && input.lon !== undefined
      ? { lat: input.lat, lon: input.lon }
      : undefined;
  const bbox = point === undefined ? input.bbox : undefined;
  const scope = point !== undefined ? 'o ponto' : 'o bbox';

  const nwsRelevant =
    point !== undefined ? nwsMayCover(point.lat, point.lon) : nwsMayCoverBbox(bbox as Bbox);
  const inmetRelevant =
    point !== undefined ? inmetMayCover(point.lat, point.lon) : inmetMayCoverBbox(bbox as Bbox);

  const geo = point !== undefined ? { lat: point.lat, lon: point.lon } : { bbox: bbox as Bbox };
  const [nws, inmet] = await Promise.all([
    nwsRelevant
      ? queryNws(http, {
          ...geo,
          ...(input.severity !== undefined ? { severity: input.severity } : {}),
        })
      : Promise.resolve<SourceOutcome>({ state: 'outside' }),
    inmetRelevant ? queryInmet(http, geo) : Promise.resolve<SourceOutcome>({ state: 'outside' }),
  ]);

  const parts: string[] = [];
  const notCovered: string[] = ['MeteoAlarm (Europa)'];
  const failures: string[] = [];
  let queried = 0;
  let succeeded = 0;

  if (nws.state === 'ok') {
    queried++;
    succeeded++;
    parts.push(
      point !== undefined
        ? `NWS (EUA) consultado: alertas por polígono/zona oficial para o ponto.${NWS_UPCOMING_NOTE}`
        : 'NWS (EUA) consultado para o bbox: só alertas com polígono foram casados' +
            (nws.note !== undefined
              ? `; ${nws.note} alerta(s) definidos apenas por zona (sem polígono, p.ex. vigilâncias/watches e avisos marítimos) NÃO puderam ser casados com o bbox e foram omitidos.`
              : '.') +
            NWS_UPCOMING_NOTE,
    );
  } else if (nws.state === 'failed') {
    queried++;
    failures.push(`NWS (EUA): ${nws.reason}`);
    parts.push(
      'NWS (EUA) FALHOU: os alertas dos EUA estão indisponíveis nesta resposta, o que NÃO significa que não existam.',
    );
  } else {
    notCovered.unshift('EUA (NWS; fora da cobertura da API)');
  }

  if (inmet.state === 'ok') {
    queried++;
    succeeded++;
    parts.push(
      'INMET (Brasil) consultado: avisos EM VIGOR agora em `alerts`; os que começam mais tarde vêm separados em `upcoming` e AINDA NÃO estão em vigor. O INMET define a área oficial por municípios; ' +
        `o casamento com ${scope}, em ambas as listas, usa o mesmo polígono publicado, que é um envelope aproximado, e este servidor não resolve em qual município o ponto está. ` +
        `Como esse envelope corta municípios que o aviso lista, o casamento aceita também ${INMET_POLYGON_TOLERANCE_KM} km de folga em volta do polígono; os avisos aceitos por essa folga trazem \`areaMatch\` e se identificam no \`areaDescription\`. ` +
        'Um aviso listado pode não valer para o local exato; um local fora do polígono não é garantia de ausência de aviso. ' +
        'Os campos `onset`/`expires` do INMET saem como o feed publica: horário de BRASÍLIA (UTC-3), sem marcador de fuso. ' +
        'Não os leia como UTC — `upcoming` é ordenado pelo instante já convertido, mas o texto do campo não é.',
    );
  } else if (inmet.state === 'failed') {
    queried++;
    failures.push(`INMET (Brasil): ${inmet.reason}`);
    parts.push(
      'INMET (Brasil) FALHOU: os avisos brasileiros estão indisponíveis nesta resposta, o que NÃO significa que não existam.',
    );
  } else {
    notCovered.unshift('Brasil (INMET)');
  }

  parts.push(
    `Não cobertos por esta consulta: ${notCovered.join('; ')}. ` +
      'O feed do MeteoAlarm responde, mas só identifica áreas por nome/código (sem geometria), então não é possível dizer se um ponto está dentro de um aviso europeu.',
  );

  const wantedSeverity = input.severity?.map((s) => s.trim().toLowerCase()).filter((s) => s !== '');
  let alerts = [
    ...(nws.state === 'ok' ? nws.alerts : []),
    ...(inmet.state === 'ok' ? inmet.alerts : []),
  ];
  if (wantedSeverity !== undefined && wantedSeverity.length > 0) {
    alerts = alerts.filter(
      (a) => a.severity !== undefined && wantedSeverity.includes(a.severity.toLowerCase()),
    );
    parts.push(
      'Filtro de severidade aplicado ao rótulo oficial publicado por cada fonte (NWS: Extreme/Severe/Moderate/Minor/Unknown; ' +
        'INMET usa outra escala, Perigo Potencial/Perigo/Grande Perigo, que não é equivalente).',
    );
  }
  parts.push('Ausência de alertas neste resultado não é ausência de risco.');

  let upcoming = [
    ...(nws.state === 'ok' ? (nws.upcoming ?? []) : []),
    ...(inmet.state === 'ok' ? (inmet.upcoming ?? []) : []),
  ];
  if (wantedSeverity !== undefined && wantedSeverity.length > 0) {
    upcoming = upcoming.filter(
      (e) =>
        e.alert.severity !== undefined && wantedSeverity.includes(e.alert.severity.toLowerCase()),
    );
  }
  upcoming.sort(
    (a, b) => (a.start ?? Number.MAX_SAFE_INTEGER) - (b.start ?? Number.MAX_SAFE_INTEGER),
  );

  // Read off the alerts the response actually carries, after filtering, so the
  // sentence is never about a warning that was dropped. Scoped to the matching
  // rather than to "this response", because `getSevereRisk` embeds this string
  // verbatim after dropping every non-convective warning: a claim about "this
  // response" would be false there. Deliberately no count: a number in
  // `coverage` reads as the count of what is in force.
  if ([...alerts, ...upcoming.map((e) => e.alert)].some((a) => a.areaMatch !== undefined)) {
    parts.push(
      `ATENÇÃO (INMET): pelo menos um dos avisos casados para ${scope} entrou pela folga de ${INMET_POLYGON_TOLERANCE_KM} km em volta do polígono — ` +
        `${scope} está FORA da área desenhada e o município não foi resolvido. Esses avisos trazem \`areaMatch\`; o \`areaDescription\` deles explica o casamento, e no \`nimbai_get_severe_risk\` o \`label\` começa por \`[ÁREA APROXIMADA\`. ` +
        'Confira a sua cidade na lista de municípios do documento oficial em `url`.',
    );
  }

  if (queried > 0 && succeeded === 0) {
    throw new SourceError(
      `Every official alert source consulted failed (${failures.join(' | ')}).`,
      undefined,
      'Retry shortly, or consult the local weather authority directly. An empty result would have been misleading, so none is returned.',
    );
  }

  alerts.sort(
    (a, b) =>
      (SEVERITY_RANK[a.severity?.toLowerCase() ?? ''] ?? 9) -
      (SEVERITY_RANK[b.severity?.toLowerCase() ?? ''] ?? 9),
  );
  const consulted: ConsultedSource[] = [
    toConsulted('nws', nws),
    toConsulted('inmet', inmet),
    // The feed answers but identifies areas by name/code only, with no
    // geometry, so a point can never be matched against a European warning.
    {
      source: 'meteoalarm',
      state: 'outside',
      reason: 'Feed has no geometry; point match impossible.',
    },
  ];
  return { alerts, upcoming: upcoming.map((e) => e.alert), coverage: parts.join(' '), consulted };
}

function toConsulted(source: ConsultedSource['source'], outcome: SourceOutcome): ConsultedSource {
  if (outcome.state === 'failed') return { source, state: 'failed', reason: outcome.reason };
  return { source, state: outcome.state };
}
