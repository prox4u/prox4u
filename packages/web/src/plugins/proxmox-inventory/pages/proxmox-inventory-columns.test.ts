import { describe, expect, it } from 'vitest';
import { INV_DEFAULT_COLUMNS, resolveInvColumns } from './proxmox-inventory';
import { INV_EXTRA_COLUMNS, INV_SCREEN_COLUMNS } from '../components/proxmox-inventory-table';

/**
 * 18.4 (plan 18) — défaut de colonnes épuré pour les NOUVEAUX visiteurs
 * (15 colonnes lisibles au lieu des 23) ; un choix déjà persisté est
 * conservé tel quel. Logique PURE (resolveInvColumns sur le brut localStorage).
 */

const ALL_KEYS = [...INV_SCREEN_COLUMNS.map((c) => c.key), ...INV_EXTRA_COLUMNS.map((e) => e.key)];

describe('INV_DEFAULT_COLUMNS (18.4)', () => {
  it('sous-ensemble strict des colonnes existantes, unique, « name » inclus', () => {
    expect(new Set(INV_DEFAULT_COLUMNS).size).toBe(INV_DEFAULT_COLUMNS.length);
    for (const k of INV_DEFAULT_COLUMNS) expect(ALL_KEYS).toContain(k);
    expect(INV_DEFAULT_COLUMNS).toContain('name');
  });

  it('16 colonnes — sous-ensemble strict du catalogue complet (24)', () => {
    expect(INV_DEFAULT_COLUMNS).toHaveLength(16);
    expect(INV_DEFAULT_COLUMNS.length).toBeLessThan(ALL_KEYS.length);
  });

  it('inclut les extras écran (Dernier backup, Liens) et « Uptime » lisible (18.5), exclut les colonnes lourdes', () => {
    expect(INV_DEFAULT_COLUMNS).toContain('lastBackup');
    expect(INV_DEFAULT_COLUMNS).toContain('links');
    expect(INV_DEFAULT_COLUMNS).toContain('uptimeText'); // 18.5 — lisible, pas les secondes brutes
    // colonnes retirées du défaut (restent via « Colonnes ») :
    for (const heavy of ['osKernel', 'osArch', 'uptimeS', 'interfaces', 'tags', 'template', 'cpuCores', 'ramAllocMb', 'ramUsedMb', 'notes']) {
      expect(INV_DEFAULT_COLUMNS).not.toContain(heavy);
    }
  });
});

describe('resolveInvColumns (18.4)', () => {
  it('absence / JSON invalide / liste vide → défaut épuré', () => {
    expect(resolveInvColumns(null)).toEqual(INV_DEFAULT_COLUMNS);
    expect(resolveInvColumns('not json')).toEqual(INV_DEFAULT_COLUMNS);
    expect(resolveInvColumns('{"a":1}')).toEqual(INV_DEFAULT_COLUMNS);
    expect(resolveInvColumns('[]')).toEqual(INV_DEFAULT_COLUMNS);
    expect(resolveInvColumns('["cle-inconnue"]')).toEqual(INV_DEFAULT_COLUMNS);
  });

  it('choix persisté valide → conservé tel quel (non écrasé par le défaut)', () => {
    const saved = JSON.stringify(['name', 'vmid', 'notes', 'template']);
    expect(resolveInvColumns(saved)).toEqual(['name', 'vmid', 'notes', 'template']);
  });

  it('clés inconnues filtrées ; « name » garanti en tête', () => {
    expect(resolveInvColumns(JSON.stringify(['vmid', 'cle-inconnue', 'ips']))).toEqual(['name', 'vmid', 'ips']);
  });

  it('migration INV-F7.3 : les 21 colonnes écran historiques reçoivent les extras', () => {
    const legacy = JSON.stringify(INV_SCREEN_COLUMNS.map((c) => c.key));
    const resolved = resolveInvColumns(legacy);
    for (const e of INV_EXTRA_COLUMNS) expect(resolved).toContain(e.key);
    expect(resolved).toHaveLength(ALL_KEYS.length);
  });

  it('18.5 : défaut historique GELÉ (21 clés sans uptimeText) reçoit aussi les extras', () => {
    // Un utilisateur avec l'ancien défaut complet persisté (avant l'ajout
    // d'uptimeText aux colonnes écran) doit continuer à recevoir lastBackup/links.
    const legacy21 = [
      'name', 'hostname', 'vmid', 'host', 'node', 'type', 'status', 'agentActive', 'osType',
      'cpuCores', 'cpuPct', 'ramAllocMb', 'ramUsedMb', 'ramUsedPct',
      'uptimeS', 'disks', 'interfaces', 'ips', 'tags', 'notes', 'template',
    ];
    const resolved = resolveInvColumns(JSON.stringify(legacy21));
    expect(resolved).toHaveLength(23); // 21 + lastBackup + links
    for (const e of INV_EXTRA_COLUMNS) expect(resolved).toContain(e.key);
    expect(resolved).not.toContain('uptimeText'); // son choix reste le sien
  });
});