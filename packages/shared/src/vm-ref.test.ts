import { describe, expect, it } from 'vitest';
import { parseVmRef, vmKey, vmLink } from './vm-ref.js';

describe('vm-ref (D5 — S3.1)', () => {
  it('vmKey : format canonique endpoint/vmid', () => {
    expect(vmKey('proxmox', 101)).toBe('proxmox/101');
    expect(vmKey('ep-a', 100)).toBe('ep-a/100');
  });

  it('roundtrip key → parse', () => {
    for (const [ep, vmid] of [
      ['proxmox', 101],
      ['ClusterProxmox', 999999],
      ['ep with space', 42],
    ] as const) {
      expect(parseVmRef(vmKey(ep, vmid))).toEqual({ endpointId: ep, vmid });
    }
  });

  it('parseVmRef : rejets stricts (null, jamais de throw)', () => {
    for (const bad of [
      '', // vide
      '101', // vmid seul — AMBIGU (bug V1) : refusé
      '/101', // endpoint vide
      'ep/', // vmid vide
      'a/b/c', // plusieurs slashes
      'ep/abc', // non numérique
      'ep/10.5', // décimal
      'ep/-1', // signe
      'ep/ 1', // espace
      'ep/1 ', // espace trailing
      'ep/999999999999999999999999', // pas un entier sûr
    ]) {
      expect(parseVmRef(bad), `devait être null : « ${bad} »`).toBeNull();
    }
  });

  it('parseVmRef : vmid 0 refusé (entier positif strict — les vmid PVE ≥ 100)', () => {
    expect(parseVmRef('ep/0')).toBeNull();
    expect(parseVmRef('ep/100')).toEqual({ endpointId: 'ep', vmid: 100 });
  });

  it('vmLink : seul générateur de lien — endpointId encodé', () => {
    expect(vmLink({ endpointId: 'proxmox', vmid: 101 })).toBe('/vms?vm=proxmox/101');
    expect(vmLink({ endpointId: 'ep with space', vmid: 7 })).toBe('/vms?vm=ep%20with%20space/7');
    // Endpoint contenant '/' : encodé dans le lien, décodé par l'URL — le parse
    // canonique reste strict (un '/' interne rend la clé ambiguë → null).
    const link = vmLink({ endpointId: 'a/b', vmid: 5 });
    expect(link).toBe('/vms?vm=a%2Fb/5');
    expect(new URLSearchParams(link.split('?')[1]!).get('vm')).toBe('a/b/5');
    expect(parseVmRef('a/b/5')).toBeNull(); // ambigu par construction — documenté
  });
});