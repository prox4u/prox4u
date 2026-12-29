import { describe, expect, it } from 'vitest';
import {
  whatIfHistoryDayKey,
  whatIfHistoryDue,
  pruneWhatIfHistory,
  whatIfProtectionLoss,
  WHATIF_HISTORY_KEEP_DAYS,
  type WhatIfHistoryPoint,
} from './whatif-history';

const p = (at: number, over: Partial<WhatIfHistoryPoint> = {}): WhatIfHistoryPoint => ({
  at,
  endpointId: 'e1',
  topSpof: [],
  affectedTotal: 3,
  exposedCriticalVmids: [101],
  criticalExposed: 1,
  ...over,
});

describe('whatif-history (61 WIF-F2)', () => {
  it('dayKey local + due : un point par jour civil', () => {
    const now = new Date(2026, 11, 29, 10, 0).getTime();
    expect(whatIfHistoryDayKey(now)).toBe('2026-12-29');
    expect(whatIfHistoryDue(now, [])).toBe(true);
    expect(whatIfHistoryDue(now, [p(now - 3_600_000)])).toBe(false); // même jour civil → déjà écrit
  });

  it('due : même jour civil → false ; jour suivant → true', () => {
    const yesterday = new Date(2026, 11, 28, 23, 0).getTime();
    const today = new Date(2026, 11, 29, 1, 0).getTime();
    expect(whatIfHistoryDue(today, [p(yesterday)])).toBe(true);
    expect(whatIfHistoryDue(today + 60_000, [p(today)])).toBe(false);
  });

  it('prune : keepDays jours civils max, doublons de jour ignorés', () => {
    const day = 86_400_000;
    const base = new Date(2026, 11, 29, 12, 0).getTime();
    const pts = [p(base), p(base - 60_000), ...Array.from({ length: 95 }, (_, i) => p(base - (i + 1) * day))];
    const kept = pruneWhatIfHistory(pts);
    expect(kept).toHaveLength(WHATIF_HISTORY_KEEP_DAYS);
    expect(kept[0]!.at).toBe(base); // le plus récent d'abord
    // jours civils distincts
    const days = new Set(kept.map((k) => whatIfHistoryDayKey(k.at)));
    expect(days.size).toBe(WHATIF_HISTORY_KEEP_DAYS);
  });

  it('whatIfProtectionLoss : nouvelles vmids critiques ; prev null → [] (pas de faux positif)', () => {
    const prev = p(1, { exposedCriticalVmids: [101, 102] });
    const curr = p(2, { exposedCriticalVmids: [101, 103, 104] });
    expect(whatIfProtectionLoss(prev, curr)).toEqual([103, 104]);
    expect(whatIfProtectionLoss(null, curr)).toEqual([]);
    expect(whatIfProtectionLoss(prev, p(3, { exposedCriticalVmids: [101] }))).toEqual([]);
  });
});