import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { InvHistorySnapshot } from '@prox4u/shared';
import { dayKey, inventoryHistoryDue, pruneHistory, InventoryHistoryStore, INVENTORY_HISTORY_KEEP_DAYS } from './inventory-history.js';

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(path.join(tmpdir(), 'inv-hist-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const snap = (at: number, n = 2): InvHistorySnapshot => ({
  at,
  machines: Array.from({ length: n }, (_, i) => ({ vmid: i + 1, name: `m${i}`, node: 'n1', type: 'qemu' as const, status: 'running' })),
});

describe('inventory-history (58d INV-F5)', () => {
  it('dayKey local YYYY-MM-DD', () => {
    expect(dayKey(new Date(2026, 11, 28, 23, 59).getTime())).toBe('2026-12-28');
  });

  it('due : absent du jour → true ; snapshot du jour → false', () => {
    const now = new Date(2026, 11, 28, 12, 0).getTime();
    expect(inventoryHistoryDue(now, [])).toBe(true);
    expect(inventoryHistoryDue(now, [snap(now)])).toBe(false);
    expect(inventoryHistoryDue(now, [snap(now - 86_400_000)])).toBe(true);
  });

  it('prune : doublons de jour ignorés + keep borné', () => {
    const day = new Date(2026, 11, 28, 12, 0).getTime();
    const many = Array.from({ length: INVENTORY_HISTORY_KEEP_DAYS + 5 }, (_, i) => snap(day - i * 86_400_000));
    many.push(snap(day + 1, 1)); // doublon du même jour civil que day+1? day+1 = jour suivant
    const kept = pruneHistory(many, INVENTORY_HISTORY_KEEP_DAYS);
    expect(kept.length).toBeLessThanOrEqual(INVENTORY_HISTORY_KEEP_DAYS);
    const doubled = [...many, snap(day + 3_600_000, 1)]; // même jour civil que many[0]? day+1h = même jour
    expect(pruneHistory(doubled, 30).filter((s) => dayKey(s.at) === dayKey(day)).length).toBe(1);
  });

  it('store : appendAndPrune + read (lignes corrompues ignorées)', () => {
    const p = path.join(tmp(), 'history.jsonl');
    const store = new InventoryHistoryStore(p);
    const day = new Date(2026, 11, 28, 12, 0).getTime();
    store.appendAndPrune(snap(day));
    writeFileSync(p, 'pas-du-json\n' + readFileSync(p, 'utf8'), 'utf8');
    const snaps = store.read();
    expect(snaps.length).toBe(1);
    expect(snaps[0].machines.length).toBe(2);
  });
});