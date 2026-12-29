import { describe, expect, it } from 'vitest';
import { pveVersionSummary } from './pve-versions';

describe('pveVersionSummary (62 OVW-E lot ⑤)', () => {
  it('homogène : 1 version → versions uniques, homogeneous true', () => {
    const s = pveVersionSummary([
      { node: 'a', online: true, version: '8.2.2' },
      { node: 'b', online: true, version: '8.2.2' },
    ]);
    expect(s.homogeneous).toBe(true);
    expect(s.versions).toEqual([{ version: '8.2.2', nodes: 2 }]);
    expect(s.unknownNodes).toBe(0);
    expect(s.totalNodes).toBe(2);
  });

  it('hétérogène : tri comptage desc puis version', () => {
    const s = pveVersionSummary([
      { node: 'a', online: true, version: '9.0.1' },
      { node: 'b', online: true, version: '8.2.2' },
      { node: 'c', online: false, version: '8.2.2' },
    ]);
    expect(s.homogeneous).toBe(false);
    expect(s.versions).toEqual([
      { version: '8.2.2', nodes: 2 },
      { version: '9.0.1', nodes: 1 },
    ]);
  });

  it('version jamais lue → unknownNodes (jamais supposée) ; tout inconnu → homogeneous', () => {
    const s = pveVersionSummary([
      { node: 'a', online: true },
      { node: 'b', online: true, version: null },
      { node: 'c', online: true, version: '' },
    ]);
    expect(s.unknownNodes).toBe(3);
    expect(s.versions).toEqual([]);
    expect(s.homogeneous).toBe(true); // ≤ 1 version connue — pas d'alerte sur du vide
    expect(s.totalNodes).toBe(3);
  });
});