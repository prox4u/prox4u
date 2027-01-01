import { describe, expect, it } from 'vitest';
import { buildClusterTarget } from './nsca-api';

describe('buildClusterTarget — Ceph v2', () => {
  it('propage le FSID explicite dans target.clusterId', () => {
    expect(buildClusterTarget({
      endpointId: 'ep1',
      label: 'ep1 / fsid-b',
      metric: 'ceph_health',
      clusterId: '  fsid-b  ',
    })).toMatchObject({ kind: 'cluster', endpointId: 'ep1', clusterId: 'fsid-b' });
  });

  it('conserve aussi le pool Ceph avec le FSID', () => {
    expect(buildClusterTarget({
      endpointId: 'ep1',
      label: 'ep1 / fsid-b',
      metric: 'ceph_pool_usage',
      clusterId: 'fsid-b',
      pool: 'lab-rbd',
    })).toMatchObject({ clusterId: 'fsid-b', pool: 'lab-rbd' });
  });

  it('omet un FSID vide ou étranger à une métrique non Ceph', () => {
    expect(buildClusterTarget({
      endpointId: 'ep1', label: 'ep1', metric: 'ceph_health', clusterId: '   ',
    })).not.toHaveProperty('clusterId');
    expect(buildClusterTarget({
      endpointId: 'ep1', label: 'ep1', metric: 'cluster_quorum', clusterId: 'fsid-b',
    })).not.toHaveProperty('clusterId');
  });
});
