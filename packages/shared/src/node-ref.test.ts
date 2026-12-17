import { describe, expect, it } from 'vitest';
import { matchNodeRef, nodeKey, parseNodeRef, type NodeRef } from './node-ref.js';

const CLUSTERS: NodeRef[] = [
  { cluster: 'siteA', node: 'pve1' },
  { cluster: 'siteB', node: 'pve1' }, // homonyme multi-clusters
  { cluster: 'siteA', node: 'pve2' },
];

describe('node-ref (§3 — S3.2)', () => {
  it('nodeKey / parseNodeRef : roundtrip', () => {
    for (const ref of CLUSTERS) {
      expect(parseNodeRef(nodeKey(ref))).toEqual(ref);
    }
  });

  it('parseNodeRef : rejets stricts (null, jamais de throw)', () => {
    for (const bad of ['', 'pve1', '/pve1', 'siteA/', 'a/b/c']) {
      expect(parseNodeRef(bad), `devait être null : « ${bad} »`).toBeNull();
    }
  });

  it('matchNodeRef : nom court unique → résolu', () => {
    expect(matchNodeRef('pve2', CLUSTERS)).toEqual({ cluster: 'siteA', node: 'pve2' });
  });

  it('matchNodeRef : clé complète → résolu même si homonyme', () => {
    expect(matchNodeRef('siteB/pve1', CLUSTERS)).toEqual({ cluster: 'siteB', node: 'pve1' });
    expect(matchNodeRef('siteA/pve1', CLUSTERS)).toEqual({ cluster: 'siteA', node: 'pve1' });
  });

  it('matchNodeRef : homonyme SANS préfixe cluster → AMBIGU → null (jamais de devinette)', () => {
    expect(matchNodeRef('pve1', CLUSTERS)).toBeNull();
  });

  it('matchNodeRef : inconnu / vide → null ; casse différente → null (documenté)', () => {
    expect(matchNodeRef('pve9', CLUSTERS)).toBeNull();
    expect(matchNodeRef('', CLUSTERS)).toBeNull();
    expect(matchNodeRef('PVE1', CLUSTERS)).toBeNull(); // sensible à la casse — prudent
  });

  it('matchNodeRef : liste connue vide → null', () => {
    expect(matchNodeRef('pve1', [])).toBeNull();
  });
});