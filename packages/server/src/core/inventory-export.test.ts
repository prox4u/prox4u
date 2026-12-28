import { mkdtempSync, rmSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  INV_EXPORT_DEFAULTS,
  INV_EXPORT_KEEP,
  InventoryExportScheduleStore,
} from './inventory-export-schedule.js';
import { inventoryExportDue, listExportArtifacts, INVENTORY_EXPORT_ACTOR } from './inventory-export-worker.js';
import { invExportStamp, pruneKeep } from '../modules/proxinventory/tasks.js';

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(path.join(tmpdir(), 'inv-export-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const quiet = { info: () => {}, warn: () => {}, error: () => {} };

describe('InventoryExportScheduleStore (58c INV-F6)', () => {
  it('fichier absent → défauts intégrés + persistance', () => {
    const dir = tmp();
    const s = new InventoryExportScheduleStore(path.join(dir, 'sched.json'), quiet);
    s.init();
    expect(s.get()).toEqual(INV_EXPORT_DEFAULTS);
    const again = new InventoryExportScheduleStore(path.join(dir, 'sched.json'), quiet);
    again.init();
    expect(again.get()).toEqual(INV_EXPORT_DEFAULTS);
  });

  it('set clamp intervalle + format invalide ignoré', () => {
    const s = new InventoryExportScheduleStore(path.join(tmp(), 'sched.json'), quiet);
    s.init();
    const out = s.set({ enabled: true, intervalHours: 99999, format: 'xlsx' as never });
    expect(out.enabled).toBe(true);
    expect(out.intervalHours).toBe(720);
    expect(out.format).toBe('csv');
    expect(s.get().intervalHours).toBe(720);
  });

  it('hot-reload mtime : écriture externe → get() reflète', () => {
    const dir = tmp();
    const p = path.join(dir, 'sched.json');
    const s = new InventoryExportScheduleStore(p, quiet);
    s.init();
    writeFileSync(p, JSON.stringify({ enabled: true, intervalHours: 6, format: 'xls' }));
    // mtime forcé au-delà de la granularité du filesystem
    const t = Date.now() / 1000 + 5;
    utimesSync(p, t, t);
    expect(s.get()).toEqual({ enabled: true, intervalHours: 6, format: 'xls' });
  });

  it('JSON corrompu → fail-fast', () => {
    const dir = tmp();
    writeFileSync(path.join(dir, 'sched.json'), '{oops');
    const s = new InventoryExportScheduleStore(path.join(dir, 'sched.json'), quiet);
    expect(() => s.init()).toThrow();
  });
});

describe('inventoryExportDue / artefacts (58c INV-F6)', () => {
  it('jamais d’artefact → immédiate ; âge ≥ intervalle → due ; récent → non', () => {
    expect(inventoryExportDue(1_000_000, null, 3_600_000)).toBe(true);
    expect(inventoryExportDue(1_000_000, 1_000_000 - 3_600_000, 3_600_000)).toBe(true);
    expect(inventoryExportDue(1_000_000, 1_000_000 - 60_000, 3_600_000)).toBe(false);
  });

  it('listExportArtifacts trie mtime DESC + ignore les noms invalides', () => {
    const dir = tmp();
    writeFileSync(path.join(dir, 'inventory-20261228-2200.csv'), 'a');
    writeFileSync(path.join(dir, 'inventory-20261228-2300.xls'), 'bb');
    writeFileSync(path.join(dir, 'README.md'), 'ignore');
    const old = Date.now() / 1000 - 3600;
    utimesSync(path.join(dir, 'inventory-20261228-2200.csv'), old, old);
    const arts = listExportArtifacts(dir);
    expect(arts.map((a) => a.name)).toEqual(['inventory-20261228-2300.xls', 'inventory-20261228-2200.csv']);
    expect(listExportArtifacts(path.join(dir, 'absent'))).toEqual([]);
  });

  it('pruneKeep garde les keep plus récents', () => {
    const arts = Array.from({ length: INV_EXPORT_KEEP + 3 }, (_, i) => ({ name: `f${i}` }));
    expect(pruneKeep(arts, INV_EXPORT_KEEP)).toEqual([`f${INV_EXPORT_KEEP}`, `f${INV_EXPORT_KEEP + 1}`, `f${INV_EXPORT_KEEP + 2}`]);
  });

  it('invExportStamp → YYYYMMDD-HHMM', () => {
    expect(invExportStamp(new Date(2026, 11, 28, 22, 15).getTime())).toBe('20261228-2215');
  });

  it('acteur dédié distinct des autres workers', () => {
    expect(INVENTORY_EXPORT_ACTOR).toBe('inventory-export');
  });
});