import { describe, expect, it } from 'vitest';
import {
  RAIN_RATE_BANDS_MM_H,
  RAIN_SCALES,
  classifyRainAccumulation,
  classifyRainRate,
  describeRainRate,
  rainBandOf,
} from './intensity.js';

describe('classifyRainRate', () => {
  it('puts a value exactly on each edge in the higher band, and just below in the lower', () => {
    const cases: [number, number, string, string][] = [
      [0.1, 0.0999, 'light', 'none'],
      [2.5, 2.4999, 'moderate', 'light'],
      [10, 9.9999, 'heavy', 'moderate'],
      [25, 24.9999, 'very_heavy', 'heavy'],
      [50, 49.9999, 'extreme', 'very_heavy'],
    ];
    for (const [edge, below, upper, lower] of cases) {
      expect(classifyRainRate(edge)).toBe(upper);
      expect(classifyRainRate(below)).toBe(lower);
    }
  });

  it('classifies zero and traces as none, never light', () => {
    expect(classifyRainRate(0)).toBe('none');
    expect(classifyRainRate(0.05)).toBe('none');
    expect(classifyRainRate(Number.MIN_VALUE)).toBe('none');
  });

  it('classifies representative values in the middle of each band', () => {
    expect(classifyRainRate(1)).toBe('light');
    expect(classifyRainRate(5)).toBe('moderate');
    expect(classifyRainRate(15)).toBe('heavy');
    expect(classifyRainRate(35)).toBe('very_heavy');
    expect(classifyRainRate(120)).toBe('extreme');
    expect(classifyRainRate(1e6)).toBe('extreme');
  });

  it('returns null for null, negative and non-finite input without throwing', () => {
    expect(classifyRainRate(null)).toBeNull();
    expect(classifyRainRate(-0.1)).toBeNull();
    expect(classifyRainRate(-100)).toBeNull();
    expect(classifyRainRate(Number.NaN)).toBeNull();
    expect(classifyRainRate(Number.POSITIVE_INFINITY)).toBeNull();
    expect(classifyRainRate(Number.NEGATIVE_INFINITY)).toBeNull();
  });

  it('treats negative zero as zero', () => {
    expect(classifyRainRate(-0)).toBe('none');
  });
});

describe('RAIN_RATE_BANDS_MM_H', () => {
  it('is contiguous, starts at zero and ends open', () => {
    expect(RAIN_RATE_BANDS_MM_H[0]!.fromMmH).toBe(0);
    for (let i = 1; i < RAIN_RATE_BANDS_MM_H.length; i++) {
      expect(RAIN_RATE_BANDS_MM_H[i]!.fromMmH).toBe(RAIN_RATE_BANDS_MM_H[i - 1]!.toMmH);
    }
    expect(RAIN_RATE_BANDS_MM_H.at(-1)!.toMmH).toBeNull();
    expect(RAIN_RATE_BANDS_MM_H.map((b) => b.intensity)).toEqual([
      'none',
      'light',
      'moderate',
      'heavy',
      'very_heavy',
      'extreme',
    ]);
  });

  it('agrees with classifyRainRate at every lower bound', () => {
    for (const b of RAIN_RATE_BANDS_MM_H) expect(classifyRainRate(b.fromMmH)).toBe(b.intensity);
  });
});

describe('classifyRainAccumulation', () => {
  it('reduces to a mean mm/h over several windows', () => {
    expect(classifyRainAccumulation(2.5, 60)).toBe('moderate'); // 2.5 mm/h, on the edge
    expect(classifyRainAccumulation(5, 120)).toBe('moderate'); // 2.5 mm/h
    expect(classifyRainAccumulation(4.9, 120)).toBe('light'); // 2.45 mm/h
    expect(classifyRainAccumulation(120, 1440)).toBe('moderate'); // 5 mm/h over a day
    expect(classifyRainAccumulation(5, 10)).toBe('very_heavy'); // 30 mm/h burst
    expect(classifyRainAccumulation(5, 5)).toBe('extreme'); // 60 mm/h
    expect(classifyRainAccumulation(0, 60)).toBe('none');
  });

  it('accepts the window limits', () => {
    expect(classifyRainAccumulation(1, 5)).toBe('heavy'); // 12 mm/h
    expect(classifyRainAccumulation(100, 7 * 24 * 60)).toBe('light'); // ~0.6 mm/h
  });

  it('refuses a bad window instead of dividing by zero', () => {
    expect(classifyRainAccumulation(5, 0)).toBeNull();
    expect(classifyRainAccumulation(5, -60)).toBeNull();
    expect(classifyRainAccumulation(5, 4.99)).toBeNull();
    expect(classifyRainAccumulation(5, 7 * 24 * 60 + 1)).toBeNull();
    expect(classifyRainAccumulation(5, Number.NaN)).toBeNull();
    expect(classifyRainAccumulation(5, Number.POSITIVE_INFINITY)).toBeNull();
  });

  it('refuses a bad depth', () => {
    expect(classifyRainAccumulation(null, 60)).toBeNull();
    expect(classifyRainAccumulation(-1, 60)).toBeNull();
    expect(classifyRainAccumulation(Number.NaN, 60)).toBeNull();
    expect(classifyRainAccumulation(Number.POSITIVE_INFINITY, 60)).toBeNull();
  });
});

describe('describeRainRate', () => {
  const W = 'conventional scale wmo, not an official table';

  it('states the number, the band and the band range, one value per band', () => {
    expect(describeRainRate(0)).toBe(`Rain rate 0 mm/h: none (below 0.1 mm/h; ${W}).`);
    expect(describeRainRate(1.2)).toBe(`Rain rate 1.2 mm/h: light (0.1 to below 2.5 mm/h; ${W}).`);
    expect(describeRainRate(5)).toBe(`Rain rate 5 mm/h: moderate (2.5 to below 10 mm/h; ${W}).`);
    expect(describeRainRate(12.34)).toBe(
      `Rain rate 12.34 mm/h: heavy (10 to below 25 mm/h; ${W}).`,
    );
    expect(describeRainRate(30)).toBe(`Rain rate 30 mm/h: very heavy (25 to below 50 mm/h; ${W}).`);
    expect(describeRainRate(50)).toBe(`Rain rate 50 mm/h: extreme (50 mm/h or more; ${W}).`);
  });

  it('states one value per band on the CEMADEN-RJ scale, marking what is not theirs', () => {
    const T = '0.1 mm/h trace floor added by NimbAI';
    expect(describeRainRate(0, 'cemaden-rj')).toBe(
      `Rain rate 0 mm/h: none (below 0.1 mm/h; cemaden-rj scale, ${T}).`,
    );
    expect(describeRainRate(2, 'cemaden-rj')).toBe(
      `Rain rate 2 mm/h: light / chuvisco e chuva fraca (0.1 to below 5 mm/h; cemaden-rj scale, ${T}).`,
    );
    expect(describeRainRate(10, 'cemaden-rj')).toBe(
      'Rain rate 10 mm/h: moderate / chuva moderada (5 to below 25 mm/h; cemaden-rj scale).',
    );
    expect(describeRainRate(30, 'cemaden-rj')).toBe(
      'Rain rate 30 mm/h: heavy / chuva forte (25 to below 50 mm/h; cemaden-rj scale).',
    );
    expect(describeRainRate(60, 'cemaden-rj')).toBe(
      'Rain rate 60 mm/h: very heavy / chuva muito forte (50 mm/h or more; cemaden-rj scale).',
    );
  });

  it('never attributes the sentence to the WMO or AMS', () => {
    for (const v of [0, 1, 5, 15, 30, 80])
      expect(describeRainRate(v)).not.toMatch(/WMO|AMS|[Ii]nternational/);
  });

  it('never prints a number that contradicts the band it names', () => {
    // Rounding to 2 decimals would give 10 and 0.1, equal to the edges the band is "below".
    expect(describeRainRate(9.999)).toBe(
      `Rain rate 9.99 mm/h: moderate (2.5 to below 10 mm/h; ${W}).`,
    );
    expect(describeRainRate(0.0999)).toBe(`Rain rate 0.09 mm/h: none (below 0.1 mm/h; ${W}).`);
    expect(describeRainRate(2.499999)).toBe(
      `Rain rate 2.49 mm/h: light (0.1 to below 2.5 mm/h; ${W}).`,
    );
    // Sweep: the printed number must lie inside the printed band on both scales.
    for (const scale of ['wmo', 'cemaden-rj'] as const) {
      for (const edge of [0.1, 2.5, 5, 10, 25, 50]) {
        for (const v of [edge - 1e-9, edge - 0.001, edge - 0.0049, edge, edge + 0.001]) {
          const printed = Number(/Rain rate ([\d.]+) mm\/h/.exec(describeRainRate(v, scale))![1]);
          const band = rainBandOf(v, scale)!;
          expect(printed).toBeGreaterThanOrEqual(band.fromMmH);
          if (band.toMmH !== null) expect(printed).toBeLessThan(band.toMmH);
        }
      }
    }
  });

  it('rounds the number to two decimals and says unavailable for bad input', () => {
    expect(describeRainRate(12.3456)).toBe(
      `Rain rate 12.35 mm/h: heavy (10 to below 25 mm/h; ${W}).`,
    );
    expect(describeRainRate(null)).toBe('Rain rate unavailable.');
    expect(describeRainRate(-1)).toBe('Rain rate unavailable.');
    expect(describeRainRate(Number.NaN)).toBe('Rain rate unavailable.');
  });

  it('carries no emoji, exclamation or advice', () => {
    for (const scale of ['wmo', 'cemaden-rj'] as const) {
      for (const v of [0, 1, 5, 15, 30, 80]) {
        const s = describeRainRate(v, scale);
        expect(s).not.toMatch(/[!\p{Extended_Pictographic}]/u);
        expect(s).not.toMatch(/\b(avoid|should|warning|danger|take)\b/i);
      }
    }
  });
});

describe('RAIN_SCALES', () => {
  it('ships both published scales, each saying where its edges came from', () => {
    expect(Object.keys(RAIN_SCALES).sort()).toEqual(['cemaden-rj', 'wmo']);
    expect(RAIN_SCALES['cemaden-rj'].source).toContain('CEMADEN-RJ');
    // The trace floor is ours, not theirs, and the citation must admit it.
    expect(RAIN_SCALES['cemaden-rj'].source).toContain('added by NimbAI');
    expect(RAIN_SCALES.wmo.source).toContain('AMS');
  });

  it('does not attribute the conventional wmo scale to the WMO or a single body', () => {
    expect(RAIN_SCALES.wmo.id).toBe('wmo');
    expect(RAIN_SCALES.wmo.name).not.toMatch(/WMO|International/);
    expect(RAIN_SCALES.wmo.source).toContain('7.6');
    expect(RAIN_SCALES.wmo.source).toContain('not a WMO table');
    expect(RAIN_SCALES.wmo.source).toContain('NimbAI choice');
    expect(RAIN_SCALES.wmo.source).toContain('citation unverified');
  });

  it('marks which bands are the authority own: none for wmo, all but sem chuva for cemaden-rj', () => {
    expect(RAIN_SCALES.wmo.bands.map((b) => b.published)).toEqual([
      false,
      false,
      false,
      false,
      false,
      false,
    ]);
    expect(RAIN_SCALES['cemaden-rj'].bands.map((b) => [b.label, b.published])).toEqual([
      ['sem chuva', false],
      ['chuvisco e chuva fraca', true],
      ['chuva moderada', true],
      ['chuva forte', true],
      ['chuva muito forte', true],
    ]);
    expect(rainBandOf(0, 'cemaden-rj')?.published).toBe(false);
    expect(rainBandOf(30, 'cemaden-rj')?.published).toBe(true);
  });

  it('has contiguous bands with no gap or overlap, in both scales', () => {
    for (const scale of Object.values(RAIN_SCALES)) {
      expect(scale.bands[0]!.fromMmH).toBe(0);
      expect(scale.bands[scale.bands.length - 1]!.toMmH).toBeNull();
      for (let i = 1; i < scale.bands.length; i++) {
        expect(scale.bands[i]!.fromMmH).toBe(scale.bands[i - 1]!.toMmH);
      }
    }
  });
});

describe('classifyRainRate with the CEMADEN-RJ scale', () => {
  it('uses the edges CEMADEN-RJ publishes: 5, 25 and 50 mm/h', () => {
    expect(classifyRainRate(0, 'cemaden-rj')).toBe('none');
    expect(classifyRainRate(0.1, 'cemaden-rj')).toBe('light');
    expect(classifyRainRate(4.9, 'cemaden-rj')).toBe('light');
    expect(classifyRainRate(5, 'cemaden-rj')).toBe('moderate');
    expect(classifyRainRate(24.9, 'cemaden-rj')).toBe('moderate');
    expect(classifyRainRate(25, 'cemaden-rj')).toBe('heavy');
    expect(classifyRainRate(49.9, 'cemaden-rj')).toBe('heavy');
    expect(classifyRainRate(50, 'cemaden-rj')).toBe('very_heavy');
    expect(classifyRainRate(500, 'cemaden-rj')).toBe('very_heavy');
  });

  it('never returns extreme, because their top band is open-ended', () => {
    const got = [0, 1, 7, 30, 60, 1000].map((r) => classifyRainRate(r, 'cemaden-rj'));
    expect(got).not.toContain('extreme');
  });

  it('disagrees with the international scale where the authorities disagree', () => {
    // 20 mm/h is the clearest case: heavy internationally, still moderate in Rio.
    expect(classifyRainRate(20, 'wmo')).toBe('heavy');
    expect(classifyRainRate(20, 'cemaden-rj')).toBe('moderate');
    // 3 mm/h: moderate internationally, still light in Rio.
    expect(classifyRainRate(3, 'wmo')).toBe('moderate');
    expect(classifyRainRate(3, 'cemaden-rj')).toBe('light');
  });

  it('keeps null-safety and the accumulation reducer on the other scale', () => {
    expect(classifyRainRate(null, 'cemaden-rj')).toBeNull();
    expect(classifyRainRate(-1, 'cemaden-rj')).toBeNull();
    expect(classifyRainRate(Number.NaN, 'cemaden-rj')).toBeNull();
    // 5 mm in 30 min = 10 mm/h: heavy on wmo, moderate in Rio.
    expect(classifyRainAccumulation(5, 30, 'wmo')).toBe('heavy');
    expect(classifyRainAccumulation(5, 30, 'cemaden-rj')).toBe('moderate');
  });
});

describe('rainBandOf and the Portuguese wording', () => {
  it('returns the authority own label, so a warning can be quoted in its words', () => {
    expect(rainBandOf(30, 'cemaden-rj')?.label).toBe('chuva forte');
    expect(rainBandOf(60, 'cemaden-rj')?.label).toBe('chuva muito forte');
    expect(rainBandOf(30, 'wmo')?.label).toBe('very heavy rain');
    expect(rainBandOf(null)).toBeNull();
    expect(rainBandOf(-5)).toBeNull();
  });

  it('names the scale and the label in the sentence', () => {
    expect(describeRainRate(30, 'cemaden-rj')).toBe(
      'Rain rate 30 mm/h: heavy / chuva forte (25 to below 50 mm/h; cemaden-rj scale).',
    );
  });
});
