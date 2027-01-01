import { describe, expect, it } from 'vitest';
import { storageDeepLink } from './deep-link.js';

describe('storageDeepLink', () => {
  it('qualifie toujours la vue et la sélection par endpoint', () => {
    expect(storageDeepLink('clusterproxmox', 'lab-rbd')).toBe(
      '/storage?view=clusterproxmox&sel=clusterproxmox%2Flab-rbd',
    );
  });

  it('encode l’endpoint et le datastore sans ambiguïté', () => {
    expect(storageDeepLink('cluster pro', 'lab/rbd')).toBe(
      '/storage?view=cluster%20pro&sel=cluster%20pro%2Flab%2Frbd',
    );
  });
});
