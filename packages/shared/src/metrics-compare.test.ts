import { describe, expect, it } from 'vitest';
import { alignPrevSeries, doubleWindow, timeframeWindowSec } from './metrics-compare.js';

describe('doubleWindow (G3 #54)', () => {
  it('double les fenêtres des trois formats utilisés par TF_SQL', () => {
    expect(doubleWindow('5 minutes')).toBe('10 minutes');
    expect(doubleWindow('1 hour')).toBe('2 hours');
    expect(doubleWindow('24 hours')).toBe('48 hours');
    expect(doubleWindow('7 days')).toBe('14 days');
    expect(doubleWindow('365 days')).toBe('730 days');
    expect(doubleWindow('3650 days')).toBe('7300 days');
  });
  it('format inconnu → null (jamais de SQL inventé)', () => {
    expect(doubleWindow('1 week')).toBeNull();
    expect(doubleWindow('')).toBeNull();
    expect(doubleWindow('7days')).toBeNull();
    expect(doubleWindow('seconds')).toBeNull();
  });
});

describe('timeframeWindowSec (G3 #54)', () => {
  it('durées en secondes SYNCHRONES avec les fenêtres SQL de TF_SQL', () => {
    expect(timeframeWindowSec('5m')).toBe(300); // 5 minutes
    expect(timeframeWindowSec('hour')).toBe(3_600);
    expect(timeframeWindowSec('day')).toBe(86_400); // 24 hours
    expect(timeframeWindowSec('week')).toBe(604_800); // 7 days
    expect(timeframeWindowSec('month')).toBe(2_592_000); // 30 days
    expect(timeframeWindowSec('year')).toBe(31_536_000); // 365 days
    expect(timeframeWindowSec('all')).toBe(315_360_000); // 3650 days
  });
});

describe('alignPrevSeries (G3 #54)', () => {
  const pt = (time: number, v: number) => ({ time, cpuPct: v });

  it('longueurs égales : chaque point courant retrouve son équivalent précédent', () => {
    const shift = 86_400;
    const cur = [pt(1_000, 10), pt(2_000, 20), pt(3_000, 30)];
    const prev = [pt(1_000 - shift, 1), pt(2_000 - shift, 2), pt(3_000 - shift, 3)];
    const aligned = alignPrevSeries(prev, cur, shift);
    expect(aligned).toHaveLength(3);
    expect(aligned.map((p) => p?.cpuPct)).toEqual([1, 2, 3]);
  });

  it('bucket précédent manquant → null (trou légitime : VM éteinte, endpoint down)', () => {
    const shift = 300;
    const cur = [pt(1_000, 10), pt(2_000, 20)];
    const prev = [pt(1_000 - shift, 1)]; // seul le 1er bucket existe côté précédent
    const aligned = alignPrevSeries(prev, cur, shift);
    expect(aligned[0]?.cpuPct).toBe(1);
    expect(aligned[1]).toBeNull();
  });

  it('séries de longueurs inégales : alignement par timestamp, pas par index', () => {
    const shift = 600;
    const cur = [pt(2_000, 5), pt(2_600, 6), pt(3_200, 7)];
    // précédente plus courte et commençant ailleurs — seuls les timestamps
    // `cur.time - shift` comptent : 1400 → 98, 2000 → absent, 2600 → 42.
    const prev = [pt(500, 99), pt(1_400, 98), pt(2_600, 42)];
    const aligned = alignPrevSeries(prev, cur, shift);
    expect(aligned.map((p) => p?.cpuPct ?? null)).toEqual([98, null, 42]);
  });

  it('prev vide → tout null ; cur vide → tableau vide', () => {
    expect(alignPrevSeries([], [pt(1, 1)], 60)).toEqual([null]);
    expect(alignPrevSeries([pt(1, 1)], [], 60)).toEqual([]);
  });

  it('prev non trié ou doublon toléré (dernier écrit gagne)', () => {
    const shift = 100;
    const cur = [pt(500, 1)];
    const prev = [pt(400, 11), pt(400, 22), pt(300, 33)]; // non trié + doublon
    const aligned = alignPrevSeries(prev, cur, shift);
    expect(aligned[0]?.cpuPct).toBe(22);
  });
});