import { InMemoryTransport, type JSONRPCMessage } from '@modelcontextprotocol/server';
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  alertSummary,
  createServer,
  rainOutlook,
  riverLine,
  soundingSummary,
  type CreateServerOptions,
} from './server.js';

const EXPECTED_TOOLS = [
  'nimbai_get_alerts',
  'nimbai_get_forecast',
  'nimbai_get_imagery_loop',
  'nimbai_get_lightning',
  'nimbai_get_radar_latest',
  'nimbai_get_river_level',
  'nimbai_get_satellite_latest',
  'nimbai_get_severe_risk',
  'nimbai_get_sounding',
  'nimbai_get_sources_status',
  'nimbai_get_summary',
  'nimbai_search_location',
];

/**
 * Drives a real MCP session over linked in-memory transports: the handshake
 * and tools/list go through the actual protocol code, not a stub. No network.
 */
async function session(options: CreateServerOptions = {}): Promise<{
  call: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  close: () => Promise<void>;
}> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = createServer(options);
  await server.connect(serverSide);

  const pending = new Map<number, (value: Record<string, unknown>) => void>();
  clientSide.onmessage = (message: JSONRPCMessage) => {
    const m = message as { id?: number; result?: Record<string, unknown>; error?: unknown };
    if (m.id === undefined) return;
    const resolve = pending.get(m.id);
    if (resolve === undefined) return;
    pending.delete(m.id);
    resolve(m.error !== undefined ? { error: m.error } : (m.result ?? {}));
  };
  await clientSide.start();

  let nextId = 1;
  const call = async (method: string, params: Record<string, unknown> = {}) => {
    const id = nextId++;
    const result = new Promise<Record<string, unknown>>((resolve) => pending.set(id, resolve));
    await clientSide.send({ jsonrpc: '2.0', id, method, params } as JSONRPCMessage);
    return await result;
  };

  await call('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'nimbai-test', version: '0' },
  });
  await clientSide.send({
    jsonrpc: '2.0',
    method: 'notifications/initialized',
  } as JSONRPCMessage);

  return { call, close: () => server.close() };
}

describe('NimbAI MCP server', () => {
  it('completes a handshake and advertises exactly the twelve nimbai_ tools', async () => {
    const { call, close } = await session();
    try {
      const listed = (await call('tools/list')) as {
        tools?: { name: string; description?: string; inputSchema?: unknown }[];
      };
      const names = (listed.tools ?? []).map((t) => t.name).sort();
      expect(names).toEqual(EXPECTED_TOOLS);
    } finally {
      await close();
    }
  });

  it('gives every tool a description, an input schema and read-only annotations', async () => {
    const { call, close } = await session();
    try {
      const listed = (await call('tools/list')) as {
        tools?: {
          name: string;
          description?: string;
          inputSchema?: unknown;
          annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
        }[];
      };
      for (const tool of listed.tools ?? []) {
        expect(tool.description, `${tool.name} has no description`).toBeTruthy();
        expect(tool.inputSchema, `${tool.name} has no inputSchema`).toBeTruthy();
        expect(tool.annotations?.readOnlyHint, `${tool.name} is not read-only`).toBe(true);
        expect(tool.annotations?.destructiveHint, `${tool.name} is not non-destructive`).toBe(
          false,
        );
      }
    } finally {
      await close();
    }
  });

  it('fails a point-requiring tool with actionable next steps instead of throwing', async () => {
    const { call, close } = await session();
    try {
      const result = (await call('tools/call', {
        name: 'nimbai_get_severe_risk',
        arguments: {},
      })) as { isError?: boolean; structuredContent?: { next_steps?: string } };
      expect(result.isError).toBe(true);
      expect(result.structuredContent?.next_steps).toContain('nimbai_search_location');
    } finally {
      await close();
    }
  });
});

describe('alertSummary — an empty list must never read as an all-clear', () => {
  it('names the failing source and refuses to call it clear', () => {
    const text = alertSummary(
      0,
      [
        { source: 'nws', state: 'failed', reason: 'boom' },
        { source: 'inmet', state: 'outside' },
      ],
      0,
      false,
    );
    expect(text).toContain('FAILED');
    expect(text).toContain('NOT an all-clear');
    expect(text).not.toMatch(/^No active official alert/);
  });

  it('says no source covers the place when none was consulted', () => {
    const text = alertSummary(
      0,
      [
        { source: 'nws', state: 'outside' },
        { source: 'inmet', state: 'outside' },
      ],
      0,
      false,
    );
    expect(text).toContain('No alert source covers this location');
    expect(text).toContain('national weather service');
  });

  it('reports a genuine empty result, still warning that risk may exist', () => {
    const text = alertSummary(
      0,
      [
        { source: 'nws', state: 'ok' },
        { source: 'inmet', state: 'outside' },
      ],
      0,
      false,
    );
    expect(text).toContain('No active official alert from nws');
    expect(text).toContain('Absence of an alert is not absence of risk');
  });

  it('leads with the count and the verbatim rule when alerts exist', () => {
    const text = alertSummary(2, [{ source: 'nws', state: 'ok' }], 0, false);
    expect(text).toContain('2 active official alert(s)');
    expect(text).toContain('verbatim');
  });
});

describe('alertSummary — warnings that have not begun are announced, never counted as active', () => {
  const inmetOk = [{ source: 'inmet' as const, state: 'ok' as const }];

  it('does not say "no alert" without mentioning the incoming ones', () => {
    const text = alertSummary(0, inmetOk, 3, true);
    expect(text).toContain('3 official warning(s)');
    expect(text).toContain('NOT in force yet');
    expect(text).toContain('`upcoming`');
    expect(text).toContain('Absence of an alert is not absence of risk');
  });

  it('keeps the active count apart from the upcoming one', () => {
    const text = alertSummary(1, inmetOk, 2, true);
    expect(text).toContain('1 active official alert(s)');
    expect(text).toContain('2 official warning(s)');
    expect(text).not.toContain('3 active');
  });

  it('is unchanged when nothing is coming', () => {
    expect(alertSummary(0, inmetOk, 0, false)).toBe(
      'No active official alert from inmet. Absence of an alert is not absence of risk.',
    );
    expect(alertSummary(0, inmetOk, 0, false)).not.toContain('LATER');
  });

  it('still refuses an all-clear when a source failed and warnings are incoming', () => {
    const text = alertSummary(0, [{ source: 'nws', state: 'failed', reason: 'x' }], 1, false);
    expect(text).toContain('NOT an all-clear');
    expect(text).toContain('LATER');
  });
});

describe('nimbai_get_alerts and nimbai_get_summary with an upcoming INMET warning', () => {
  const polygon = JSON.stringify({
    type: 'Polygon',
    coordinates: [
      [
        [-55, -26],
        [-54, -26],
        [-54, -25],
        [-55, -25],
        [-55, -26],
      ],
    ],
  });
  const feed = {
    hoje: [],
    futuro: [
      {
        id: 77,
        descricao: 'Tempestade',
        severidade: 'Perigo',
        inicio: '2026-10-14 06:00',
        fim: '2026-10-14 23:59',
        encerrado: false,
        poligono: polygon,
      },
    ],
  };
  const fakeFetch: typeof globalThis.fetch = async (input) => {
    const u = String(input);
    if (u.includes('apiprevmet3')) {
      return new Response(JSON.stringify(feed), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response('nope', { status: 500 });
  };
  type R = {
    isError?: boolean;
    structuredContent?: {
      alerts?: { id: string }[];
      upcoming?: { id: string }[];
      alerts_upcoming?: { id: string }[];
    };
    content?: { text?: string }[];
  };

  it('nimbai_get_alerts: headline says warnings are coming and `upcoming` holds them', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-13T15:00:00Z'));
    const { call, close } = await session({ fetch: fakeFetch });
    try {
      const result = (await call('tools/call', {
        name: 'nimbai_get_alerts',
        arguments: { lat: -25.54, lon: -54.58 },
      })) as R;
      expect(result.isError).toBeFalsy();
      const text = result.content?.map((c) => c.text ?? '').join('\n') ?? '';
      expect(text).toContain('start LATER');
      expect(text).toContain('NOT in force yet');
      expect(text).not.toMatch(/\d active official alert/);
      expect(result.structuredContent?.alerts).toEqual([]);
      expect(result.structuredContent?.upcoming?.map((a) => a.id)).toEqual(['inmet:77']);
    } finally {
      await close();
      vi.useRealTimers();
    }
  });

  it('nimbai_get_summary: alerts stay empty, alerts_upcoming carries the warning', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-13T15:00:00Z'));
    const { call, close } = await session({ fetch: fakeFetch });
    try {
      const result = (await call('tools/call', {
        name: 'nimbai_get_summary',
        arguments: { lat: -25.54, lon: -54.58 },
      })) as R;
      expect(result.isError).toBeFalsy();
      const text = result.content?.map((c) => c.text ?? '').join('\n') ?? '';
      expect(text).toContain('start LATER');
      expect(result.structuredContent?.alerts).toEqual([]);
      expect(result.structuredContent?.alerts_upcoming?.map((a) => a.id)).toEqual(['inmet:77']);
    } finally {
      await close();
      vi.useRealTimers();
    }
  });
});

describe('upcoming warnings: summaries when active and upcoming coexist, and severe risk', () => {
  const polygon = JSON.stringify({
    type: 'Polygon',
    coordinates: [
      [
        [-55, -26],
        [-54, -26],
        [-54, -25],
        [-55, -25],
        [-55, -26],
      ],
    ],
  });
  const aviso = (id: number, inicio: string, fim: string) => ({
    id,
    descricao: 'Tempestade',
    severidade: 'Perigo',
    inicio,
    fim,
    encerrado: false,
    poligono: polygon,
  });
  const feed = {
    hoje: [aviso(10, '2026-10-13 00:00', '2026-10-13 23:59')],
    futuro: [aviso(11, '2026-10-14 06:00', '2026-10-14 23:59')],
  };
  const fakeFetch: typeof globalThis.fetch = async (input) =>
    String(input).includes('apiprevmet3')
      ? new Response(JSON.stringify(feed), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      : new Response('nope', { status: 500 });
  type R = {
    isError?: boolean;
    structuredContent?: { items?: { label: string }[]; upcoming?: { label: string }[] };
    content?: { text?: string }[];
  };
  const textOf = (r: R): string => r.content?.map((c) => c.text ?? '').join('\n') ?? '';

  it('nimbai_get_alerts: leads with the active count and still announces the later one', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-13T15:00:00Z'));
    const { call, close } = await session({ fetch: fakeFetch });
    try {
      const r = (await call('tools/call', {
        name: 'nimbai_get_alerts',
        arguments: { lat: -25.54, lon: -54.58 },
      })) as R;
      const text = textOf(r);
      expect(text).toContain('1 active official alert(s)');
      expect(text).toContain('1 official warning(s)');
      expect(text).toContain('start LATER');
      expect(text).not.toContain('2 active');
    } finally {
      await close();
      vi.useRealTimers();
    }
  });

  it('nimbai_get_severe_risk: counts only the one in force and says the other starts LATER', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-13T15:00:00Z'));
    const { call, close } = await session({ fetch: fakeFetch });
    try {
      const r = (await call('tools/call', {
        name: 'nimbai_get_severe_risk',
        arguments: { lat: -25.54, lon: -54.58 },
      })) as R;
      expect(r.isError).toBeFalsy();
      const text = textOf(r);
      expect(text).toContain('1 official warning(s) in force');
      expect(text).toContain('1 more official warning(s)');
      expect(text).toContain('start LATER');
      expect(text).toContain('NOT in force yet');
      expect(text).not.toContain('2 official warning(s) in force');
      expect(r.structuredContent?.items).toHaveLength(1);
      expect(r.structuredContent?.upcoming).toHaveLength(1);
      expect(r.structuredContent?.upcoming?.[0]?.label).toContain('[AINDA NÃO EM VIGOR');
      expect(r.structuredContent?.items?.[0]?.label).not.toContain('AINDA NÃO');
    } finally {
      await close();
      vi.useRealTimers();
    }
  });

  it('nimbai_get_severe_risk: with nothing in force, still announces the later one', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-12T15:00:00Z'));
    const { call, close } = await session({ fetch: fakeFetch });
    try {
      const r = (await call('tools/call', {
        name: 'nimbai_get_severe_risk',
        arguments: { lat: -25.54, lon: -54.58 },
      })) as R;
      const text = textOf(r);
      expect(text).toContain('No official warning in force');
      expect(text).toContain('start LATER');
    } finally {
      await close();
      vi.useRealTimers();
    }
  });

  it('describes `upcoming` in the nimbai_get_severe_risk tool description', async () => {
    const { call, close } = await session();
    try {
      const listed = (await call('tools/list')) as {
        tools: { name: string; description?: string }[];
      };
      const tool = listed.tools.find((t) => t.name === 'nimbai_get_severe_risk');
      expect(tool?.description).toContain('`upcoming`');
    } finally {
      await close();
    }
  });
});

describe('an INMET warning matched by the polygon tolerance says so in the text', () => {
  // The place sits 5 km outside the ring of a warning that lists it. The
  // response must never read as if the place were inside the drawn area.
  const polygon = JSON.stringify({
    type: 'Polygon',
    coordinates: [
      [
        [-55, -26],
        [-54, -26],
        [-54, -25],
        [-55, -25],
        [-55, -26],
      ],
    ],
  });
  const feed = {
    hoje: [
      {
        id: 20,
        descricao: 'Tempestade',
        severidade: 'Grande Perigo',
        inicio: '2026-10-13 00:00',
        fim: '2026-10-13 23:59',
        encerrado: false,
        municipios: 'Foz do Iguaçu',
        poligono: polygon,
      },
    ],
    futuro: [],
  };
  const fakeFetch: typeof globalThis.fetch = async (input) =>
    String(input).includes('apiprevmet3')
      ? new Response(JSON.stringify(feed), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      : new Response('nope', { status: 500 });
  type R = {
    isError?: boolean;
    structuredContent?: { items?: { label: string }[] };
    content?: { text?: string }[];
  };
  const textOf = (r: R): string => r.content?.map((c) => c.text ?? '').join('\n') ?? '';
  const ask = async (name: string, lat: number, lon: number): Promise<R> => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-13T15:00:00Z'));
    const { call, close } = await session({ fetch: fakeFetch });
    try {
      return (await call('tools/call', { name, arguments: { lat, lon } })) as R;
    } finally {
      await close();
      vi.useRealTimers();
    }
  };

  it('nimbai_get_summary warns that the place is OUTSIDE the polygon', async () => {
    const r = await ask('nimbai_get_summary', -25.5, -55.05);
    expect(r.isError).toBeFalsy();
    expect(textOf(r)).toContain('APPROXIMATE area match');
    expect(textOf(r)).toContain('OUTSIDE the polygon');
  });

  it('nimbai_get_severe_risk warns, and the item label carries the marker', async () => {
    const r = await ask('nimbai_get_severe_risk', -25.5, -55.05);
    expect(r.isError).toBeFalsy();
    expect(textOf(r)).toContain('APPROXIMATE area match');
    expect(r.structuredContent?.items?.[0]?.label).toContain('[ÁREA APROXIMADA');
  });

  it('warns even when nothing is in force and only an upcoming warning is approximate', async () => {
    const later = {
      hoje: [],
      futuro: [{ ...feed.hoje[0], id: 21, inicio: '2026-10-14 00:00', fim: '2026-10-14 23:59' }],
    };
    const laterFetch: typeof globalThis.fetch = async (input) =>
      String(input).includes('apiprevmet3')
        ? new Response(JSON.stringify(later), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        : new Response('nope', { status: 500 });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-13T15:00:00Z'));
    const { call, close } = await session({ fetch: laterFetch });
    try {
      const r = (await call('tools/call', {
        name: 'nimbai_get_summary',
        arguments: { lat: -25.5, lon: -55.05 },
      })) as R;
      const text = textOf(r);
      expect(text).toContain('NOT in force yet');
      expect(text).toContain('APPROXIMATE area match');
    } finally {
      await close();
      vi.useRealTimers();
    }
  });

  it('nimbai_get_alerts warns too, in its own lead sentence', async () => {
    const r = await ask('nimbai_get_alerts', -25.5, -55.05);
    expect(r.isError).toBeFalsy();
    const text = textOf(r);
    expect(text).toContain('active official alert(s)');
    expect(text).toContain('APPROXIMATE area match');
  });

  it('nimbai_get_severe_risk warns when only the upcoming warning is approximate', async () => {
    const later = {
      hoje: [],
      futuro: [{ ...feed.hoje[0], id: 22, inicio: '2026-10-14 00:00', fim: '2026-10-14 23:59' }],
    };
    const laterFetch: typeof globalThis.fetch = async (input) =>
      String(input).includes('apiprevmet3')
        ? new Response(JSON.stringify(later), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        : new Response('nope', { status: 500 });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-13T15:00:00Z'));
    const { call, close } = await session({ fetch: laterFetch });
    try {
      const r = (await call('tools/call', {
        name: 'nimbai_get_severe_risk',
        arguments: { lat: -25.5, lon: -55.05 },
      })) as R;
      const text = textOf(r);
      expect(text).toContain('No official warning in force');
      expect(text).toContain('APPROXIMATE area match');
    } finally {
      await close();
      vi.useRealTimers();
    }
  });

  it('says none of it when the place really is inside the polygon', async () => {
    const summary = await ask('nimbai_get_summary', -25.5, -54.5);
    expect(textOf(summary)).toContain('active official alert(s)');
    expect(textOf(summary)).not.toContain('APPROXIMATE area match');
    const severe = await ask('nimbai_get_severe_risk', -25.5, -54.5);
    expect(textOf(severe)).not.toContain('APPROXIMATE area match');
    const plain = await ask('nimbai_get_alerts', -25.5, -54.5);
    expect(textOf(plain)).not.toContain('APPROXIMATE area match');
    expect(severe.structuredContent?.items?.[0]?.label).toBe('Tempestade');
  });
});

describe('nimbai_get_alerts with a bbox', () => {
  it('queries the bbox instead of collapsing it to its centre point', async () => {
    const seen: string[] = [];
    const fakeFetch: typeof globalThis.fetch = async (input) => {
      seen.push(String(input));
      return new Response(JSON.stringify({ type: 'FeatureCollection', features: [] }), {
        status: 200,
        headers: { 'content-type': 'application/geo+json' },
      });
    };
    const { call, close } = await session({ fetch: fakeFetch });
    try {
      await call('tools/call', {
        name: 'nimbai_get_alerts',
        arguments: { bbox: [-98, 35, -96, 37] },
      });
      const nws = seen.filter((u) => u.includes('api.weather.gov'));
      expect(nws.length).toBeGreaterThan(0);
      for (const url of nws) {
        expect(new URL(url).searchParams.has('point'), `${url} collapsed the bbox`).toBe(false);
      }
    } finally {
      await close();
    }
  });
});

describe('nimbai_get_sounding', () => {
  const fixture = readFileSync(
    new URL('../../core/src/adapters/__fixtures__/open-meteo-sounding-foz.json', import.meta.url),
    'utf8',
  );
  const fakeFetch: typeof globalThis.fetch = async () =>
    new Response(fixture, { status: 200, headers: { 'content-type': 'application/json' } });

  it('leads with the parcel it used and puts the model’s own CAPE next to it', async () => {
    const { call, close } = await session({ fetch: fakeFetch });
    try {
      const result = (await call('tools/call', {
        name: 'nimbai_get_sounding',
        arguments: { lat: -25.54, lon: -54.58 },
      })) as {
        isError?: boolean;
        structuredContent?: { sounding?: { kinematics?: { cyclonicMover?: string } } };
        content?: { text?: string }[];
      };
      expect(result.isError).toBeFalsy();
      const text = result.content?.[0]?.text ?? '';
      expect(text).toContain('Surface parcel');
      expect(text).toContain("The model's own CAPE");
      expect(text).toContain('No radiosonde was launched here');
      // Brazil: the cyclonic member is the left mover, and the summary says so.
      expect(text).toContain('LEFT (cyclonic here)');
      // The quoted SRH is the flipped one, so the sentence has to admit it
      // and carry the raw integral — the reader cannot otherwise tell which
      // convention the number is in.
      expect(text).toContain('sign-flipped for the Southern Hemisphere');
      expect(text).toContain('raw integral');
      // CIN is negative here and positive in `model`: say which is which.
      expect(text).toContain('negative by convention');
      expect(result.structuredContent?.sounding?.kinematics?.cyclonicMover).toBe('left');
    } finally {
      await close();
    }
  });

  it('carries the safety notice and the Open-Meteo attribution', async () => {
    const { call, close } = await session({ fetch: fakeFetch });
    try {
      const result = (await call('tools/call', {
        name: 'nimbai_get_sounding',
        arguments: { lat: -25.54, lon: -54.58 },
      })) as { content?: { text?: string }[] };
      const text = result.content?.[0]?.text ?? '';
      expect(text).toContain('Weather data by Open-Meteo.com');
      expect(text).toContain('Not for protection of life or property');
    } finally {
      await close();
    }
  });
});

describe('soundingSummary', () => {
  const base = {
    validTime: '2026-10-29T18:00:00Z',
    thermodynamics: { surfaceParcel: null, mixedLayerParcel: null },
    kinematics: {
      hemisphere: 'northern',
      cyclonicMover: 'right',
      bulkShear0to6kmMs: null,
      srh0to3kmM2S2: null,
      srh0to3kmRawM2S2: null,
    },
    model: { capeJkg: null },
  };

  it('does not claim a sign flip in the Northern Hemisphere', () => {
    const north = {
      ...base,
      kinematics: { ...base.kinematics, hemisphere: 'northern', srh0to3kmRawM2S2: 120 },
    };
    const text = soundingSummary(north as unknown as Parameters<typeof soundingSummary>[0]);
    expect(text).not.toContain('sign-flipped');
  });

  it('says n/a rather than printing a missing number as zero', () => {
    const text = soundingSummary(base as unknown as Parameters<typeof soundingSummary>[0]);
    expect(text).toContain('No parcel could be lifted');
    expect(text).toContain('n/a');
    expect(text).not.toContain('0 J/kg');
  });
});

describe('an NWS alert whose onset is in the future is announced as coming, not active', () => {
  const feed = {
    features: [
      {
        geometry: null,
        properties: {
          id: 'urn:oid:winter',
          event: 'Winter Storm Warning',
          severity: 'Severe',
          status: 'Actual',
          headline: 'Winter Storm Warning',
          description: 'Heavy snow.',
          onset: '2026-11-25T04:00:00-05:00',
          effective: '2026-11-20T10:00:00-05:00',
          ends: '2026-11-26T04:00:00-05:00',
        },
      },
    ],
  };
  const fakeFetch: typeof globalThis.fetch = async (input) => {
    if (String(input).includes('api.weather.gov/alerts/active')) {
      return new Response(JSON.stringify(feed), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response('nope', { status: 500 });
  };
  type R = {
    isError?: boolean;
    structuredContent?: {
      alerts?: { id: string }[];
      upcoming?: { id: string; onset?: string }[];
      alerts_upcoming?: { id: string }[];
    };
    content?: { text?: string }[];
  };

  it('nimbai_get_alerts: `alerts` is empty, `upcoming` holds it, the headline says so', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-22T12:00:00Z'));
    const { call, close } = await session({ fetch: fakeFetch });
    try {
      const result = (await call('tools/call', {
        name: 'nimbai_get_alerts',
        arguments: { lat: 40.7, lon: -74 },
      })) as R;
      expect(result.isError).toBeFalsy();
      const text = result.content?.map((c) => c.text ?? '').join('\n') ?? '';
      expect(text).toContain('NOT in force yet');
      expect(text).not.toMatch(/\d active official alert/);
      expect(result.structuredContent?.alerts).toEqual([]);
      expect(result.structuredContent?.upcoming?.map((a) => a.id)).toEqual(['urn:oid:winter']);
      expect(result.structuredContent?.upcoming?.[0]?.onset).toBe('2026-11-25T04:00:00-05:00');
    } finally {
      await close();
      vi.useRealTimers();
    }
  });

  it('nimbai_get_summary: it is in alerts_upcoming, not in alerts', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-22T12:00:00Z'));
    const { call, close } = await session({ fetch: fakeFetch });
    try {
      const result = (await call('tools/call', {
        name: 'nimbai_get_summary',
        arguments: { lat: 40.7, lon: -74 },
      })) as R;
      expect(result.structuredContent?.alerts).toEqual([]);
      expect(result.structuredContent?.alerts_upcoming?.map((a) => a.id)).toEqual([
        'urn:oid:winter',
      ]);
    } finally {
      await close();
      vi.useRealTimers();
    }
  });

  it('tool descriptions no longer say `upcoming` is Brazil-only, and name both time conventions', async () => {
    const { call, close } = await session();
    try {
      const listed = (await call('tools/list')) as {
        tools: { name: string; description?: string }[];
      };
      for (const name of ['nimbai_get_alerts', 'nimbai_get_severe_risk']) {
        const d = listed.tools.find((t) => t.name === name)?.description ?? '';
        expect(d).not.toContain('Brazil/INMET only');
        expect(d).not.toContain('Only INMET');
        expect(d).toContain('NWS');
        expect(d).toContain('UTC offset');
        expect(d).toContain('Brasília time (UTC-3) with no marker');
      }
    } finally {
      await close();
    }
  });

  it('the approximate-polygon caveat appears only when INMET is among the upcoming warnings', () => {
    const consulted = [
      { source: 'nws' as const, state: 'ok' as const },
      { source: 'inmet' as const, state: 'ok' as const },
    ];
    const caveat = 'matched by an approximate polygon';
    // INMET-only upcoming, NWS-only upcoming, both (the flag is true whenever any is INMET), neither.
    expect(alertSummary(0, consulted, 2, true)).toContain(caveat);
    expect(alertSummary(0, consulted, 2, false)).not.toContain(caveat);
    expect(alertSummary(0, consulted, 0, false)).not.toContain(caveat);
    expect(alertSummary(1, consulted, 2, true)).toContain(caveat);
    expect(alertSummary(1, consulted, 2, false)).not.toContain(caveat);
    expect(alertSummary(0, consulted, 0, true)).not.toContain('LATER');
  });

  it('an NWS-only result never mentions INMET polygons, in either tool', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-22T12:00:00Z'));
    const { call, close } = await session({ fetch: fakeFetch });
    try {
      const a = (await call('tools/call', {
        name: 'nimbai_get_alerts',
        arguments: { lat: 40.7, lon: -74 },
      })) as R;
      const sev = (await call('tools/call', {
        name: 'nimbai_get_severe_risk',
        arguments: { lat: 40.7, lon: -74 },
      })) as R;
      for (const r of [a, sev]) {
        const text = r.content?.map((c) => c.text ?? '').join('\n') ?? '';
        expect(text).not.toContain('approximate polygon');
      }
    } finally {
      await close();
      vi.useRealTimers();
    }
  });
});

describe('the INMET polygon caveat tracks which sources contributed to `upcoming`', () => {
  const polygon = JSON.stringify({
    type: 'Polygon',
    coordinates: [
      [
        [-55, -26],
        [-54, -26],
        [-54, -25],
        [-55, -25],
        [-55, -26],
      ],
    ],
  });
  const inmetFeed = {
    hoje: [],
    futuro: [
      {
        id: 5,
        descricao: 'Tempestade',
        severidade: 'Perigo',
        inicio: '2026-11-23 06:00',
        fim: '2026-11-23 23:59',
        encerrado: false,
        poligono: polygon,
      },
    ],
  };
  const nwsFeed = {
    features: [
      {
        geometry: {
          type: 'Polygon',
          coordinates: [
            [
              [-78, 34],
              [-76, 34],
              [-76, 36],
              [-78, 36],
              [-78, 34],
            ],
          ],
        },
        properties: {
          id: 'n1',
          event: 'Tornado Watch',
          severity: 'Severe',
          status: 'Actual',
          headline: 'Tornado Watch',
          description: 'x',
          onset: '2026-11-25T04:00:00-05:00',
          ends: '2026-11-26T04:00:00-05:00',
        },
      },
    ],
  };
  const fetchWith =
    (nws: boolean, inmet: boolean): typeof globalThis.fetch =>
    async (input) => {
      const u = String(input);
      const json = (b: unknown) =>
        new Response(JSON.stringify(b), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      if (u.includes('api.weather.gov/alerts/active'))
        return json(nws ? nwsFeed : { features: [] });
      if (u.includes('apiprevmet3')) return json(inmet ? inmetFeed : { hoje: [], futuro: [] });
      return new Response('nope', { status: 500 });
    };
  const BBOX = [-80, -27, -53, 36];
  const headline = async (nws: boolean, inmet: boolean): Promise<string> => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-22T12:00:00Z'));
    const { call, close } = await session({ fetch: fetchWith(nws, inmet) });
    try {
      const r = (await call('tools/call', {
        name: 'nimbai_get_alerts',
        arguments: { bbox: BBOX },
      })) as { content?: { text?: string }[] };
      return r.content?.map((c) => c.text ?? '').join('\n') ?? '';
    } finally {
      await close();
      vi.useRealTimers();
    }
  };

  it('INMET-only upcoming: says it', async () => {
    const t = await headline(false, true);
    expect(t).toContain('1 official warning(s)');
    expect(t).toContain('approximate polygon');
  });
  it('NWS-only upcoming: does not say it', async () => {
    const t = await headline(true, false);
    expect(t).toContain('1 official warning(s)');
    expect(t).not.toContain('approximate polygon');
  });
  it('both upcoming: says it', async () => {
    const t = await headline(true, true);
    expect(t).toContain('2 official warning(s)');
    expect(t).toContain('approximate polygon');
  });
  it('neither: no upcoming sentence at all', async () => {
    const t = await headline(false, false);
    expect(t).not.toContain('LATER');
    expect(t).not.toContain('approximate polygon');
  });

  const severeText = async (nws: boolean, inmet: boolean, lat: number, lon: number) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-22T12:00:00Z'));
    const { call, close } = await session({ fetch: fetchWith(nws, inmet) });
    try {
      const r = (await call('tools/call', {
        name: 'nimbai_get_severe_risk',
        arguments: { lat, lon },
      })) as { content?: { text?: string }[]; structuredContent?: { upcoming?: unknown[] } };
      return {
        text: r.content?.map((c) => c.text ?? '').join('\n') ?? '',
        upcoming: r.structuredContent?.upcoming ?? [],
      };
    } finally {
      await close();
      vi.useRealTimers();
    }
  };

  it('nimbai_get_severe_risk, NWS-only upcoming: no INMET caveat', async () => {
    const { text, upcoming } = await severeText(true, false, 35, -77);
    expect(upcoming).toHaveLength(1);
    expect(text).toContain('start LATER');
    expect(text).not.toContain('approximate polygon');
  });
  it('nimbai_get_severe_risk, INMET-only upcoming: says it', async () => {
    const { text, upcoming } = await severeText(false, true, -25.54, -54.58);
    expect(upcoming).toHaveLength(1);
    expect(text).toContain('approximate polygon');
  });
  it('nimbai_get_severe_risk, neither: no upcoming sentence', async () => {
    const { text } = await severeText(false, false, 35, -77);
    expect(text).not.toContain('LATER');
  });
});

describe('rainOutlook', () => {
  const series = (precip: (number | null)[]) => ({
    model: 'test',
    times: precip.map((_, i) => `2026-11-30T${String(i).padStart(2, '0')}:00:00Z`),
    variables: { precipitation: { unit: 'mm', values: precip } },
    attribution: { source: 'open-meteo', text: 'x', license: 'y' },
  });

  it('names the peak hourly rate on both scales, because they disagree', () => {
    // 20 mm/h is the clearest disagreement: heavy internationally, moderada in Rio.
    const out = rainOutlook(series([0, 2, 20, 1]));
    expect(out?.peakMmH).toBe(20);
    expect(out?.peakAt).toBe('2026-11-30T02:00:00Z');
    expect(out?.wmo).toBe('heavy');
    expect(out?.cemadenRj).toBe('moderate');
    expect(out?.text).toContain('heavy rain');
    expect(out?.text).toContain('chuva moderada');
    // It must never read as a measurement.
    expect(out?.text).toContain('not a measurement');
    // Nor claim an authority for an edge nobody published: 20 mm/h sits in the
    // wmo `heavy` band, whose 10 mm/h lower edge is conventional, not WMO's.
    expect(out?.text).toContain('conventional five-band scale');
    expect(out?.text).not.toContain('international scale');
    // Open-Meteo `precipitation` counts snow as water equivalent.
    expect(out?.text).toContain('counts snow as its water equivalent');
  });

  it('says plainly that there is no precipitation rather than calling zero a band', () => {
    const out = rainOutlook(series([0, 0, 0]));
    expect(out?.peakMmH).toBe(0);
    expect(out?.text).toBe('The model has no precipitation in this window.');
  });

  it('returns null when there is no series, no precipitation variable, or no value', () => {
    expect(rainOutlook(null)).toBeNull();
    expect(
      rainOutlook({
        model: 'test',
        times: [],
        variables: {},
        attribution: { source: 'open-meteo', text: 'x', license: 'y' },
      }),
    ).toBeNull();
    expect(rainOutlook(series([null, null]))).toBeNull();
  });
});

describe('riverLine', () => {
  const OK: Parameters<typeof riverLine>[2] = [
    { network: 'ina', state: 'ok' },
    { network: 'glofas', state: 'ok' },
  ];
  const gauge = (over: Record<string, unknown> = {}) =>
    ({
      gauge: {
        network: 'ina',
        stationId: '9',
        name: 'Puerto Iguazú',
        river: 'PARANAMED',
        lat: -25.58,
        lon: -54.57,
        distanceKm: 8,
      },
      observedAt: '2026-11-30T03:00:00.000Z',
      ageMin: 10,
      levelM: 24.2,
      dischargeCms: null,
      changeM24h: 0.9,
      changeM: 0.9,
      changeOverMin: 1440,
      thresholds: { alertM: 25, evacuationM: 28, lowWaterM: 9.4 },
      status: 'normal',
      provisional: false,
      qc: [],
      attribution: { source: 'ina', text: 'x', license: 'y' },
      ...over,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    }) as any;

  const model = (over: Record<string, unknown> = {}) =>
    ({
      model: 'GloFAS',
      cell: { lat: -25.52, lon: -54.57, distanceKm: 2 },
      times: ['2026-11-29', '2026-11-30', '2026-12-01', '2026-12-09'],
      unit: 'm3/s',
      discharge: [2.1, 1.7, 1.8, 9.9],
      attribution: { source: 'open-meteo', text: 'x', license: 'y' },
      ...over,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    }) as any;

  it('states the level, that it is measured, the threshold verdict, the trend and the age', () => {
    const line = riverLine(gauge(), null, OK);
    expect(line).toContain('Puerto Iguazú (8 km away): 24.2 m measured');
    expect(line).toContain('status normal against the thresholds the source publishes');
    expect(line).toContain('Up 0.9 m in 24 h.');
    // Several of these gauges are read by hand once a day; a level with no age
    // attached reads as "now".
    expect(line).toContain('Read 10 min ago.');
  });

  it('refuses to judge a level when the source publishes no threshold', () => {
    const line = riverLine(gauge({ status: undefined, thresholds: undefined }), null, OK);
    expect(line).toContain('publishes no threshold to judge it against');
    expect(line).not.toContain('normal');
  });

  it('never reports a failed lookup as an absence — this is the Dallas case', () => {
    // Measured: a USGS request aborted on timeout, consulted said `failed`, and
    // the summary still read "No measured gauge for this point."
    const consulted: Parameters<typeof riverLine>[2] = [
      { network: 'usgs', state: 'failed', reason: 'This operation was aborted' },
      { network: 'glofas', state: 'ok' },
    ];
    const line = riverLine(null, model(), consulted);
    expect(line).toContain('NOT an all-clear');
    expect(line).toContain('USGS could not be reached');
    expect(line).toContain('may exist that is not shown here');
  });

  it('carries the not-an-all-clear warning even when a gauge was found elsewhere', () => {
    const line = riverLine(gauge(), model(), [
      { network: 'ina', state: 'ok' },
      { network: 'usgs', state: 'failed', reason: 'boom' },
      { network: 'glofas', state: 'ok' },
    ]);
    expect(line).toContain('Puerto Iguazú');
    expect(line).toContain('NOT an all-clear');
  });

  it('names which network had nothing, instead of a bare "no gauge"', () => {
    const line = riverLine(null, model(), [
      { network: 'ina', state: 'none', reason: 'nothing in range' },
      { network: 'glofas', state: 'ok' },
    ]);
    expect(line).toContain('INA had none in range');
    expect(line).not.toContain('NOT an all-clear');
  });

  it("reports today's modelled value with its date, not the last forecast day", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-30T18:00:00Z'));
    try {
      const line = riverLine(null, model(), OK);
      // 1.7 is 11-30; 9.9 is the 12-09 forecast that the old code reported.
      expect(line).toContain('about 1.7 m3/s on 2026-11-30');
      expect(line).not.toContain('9.9');
    } finally {
      vi.useRealTimers();
    }
  });

  it('falls back to the most recent past day, named, when today is missing', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-05T06:00:00Z'));
    try {
      const line = riverLine(null, model(), OK);
      // 12-01 is the newest entry that is not in the future on 12-05.
      expect(line).toContain('about 1.8 m3/s on 2026-12-01');
    } finally {
      vi.useRealTimers();
    }
  });

  it('says so when there is neither a gauge nor a model', () => {
    expect(riverLine(null, null, OK)).toBe(
      'No measured gauge for this point. No modelled discharge either.',
    );
  });
});
