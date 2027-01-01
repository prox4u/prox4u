import { describe, expect, it } from 'vitest';
import {
  canonicalIp,
  ipInSubnetV2,
  isIgnoredGuestIpV2,
  networkSwitchIdV2,
  subnetOfV2,
} from './network-ip.js';

describe('network-ip v2 — canonicalisation', () => {
  it('conserve les comportements IPv4 et canonicalise les CIDR IPv6', () => {
    expect(subnetOfV2('192.168.1.80/24')).toBe('192.168.1.0/24');
    expect(subnetOfV2('10.0.5.7/16')).toBe('10.0.0.0/16');
    expect(subnetOfV2('192.168.1.80/0')).toBe('0.0.0.0/0');
    expect(subnetOfV2('2001:db8::1/64')).toBe('2001:db8::/64');
    expect(subnetOfV2('2001:0db8:0000:0000:0000:0000:0000:0001/64')).toBe('2001:db8::/64');
    expect(subnetOfV2('FD00::1234/128')).toBe('fd00::1234/128');
    expect(subnetOfV2('::/0')).toBe('::/0');
    expect(canonicalIp('2001:0DB8:0:0:0:0:0:1')).toBe('2001:db8::1');
    expect(canonicalIp('::ffff:192.0.2.1/128')).toBe('::ffff:c000:201/128');
  });

  it('retourne null pour les entrées absentes, invalides ou sans préfixe', () => {
    expect(subnetOfV2(null)).toBeNull();
    expect(subnetOfV2('2001:db8::1')).toBeNull();
    expect(subnetOfV2('2001:db8::1/129')).toBeNull();
    expect(subnetOfV2('192.168.1.1/33')).toBeNull();
    expect(subnetOfV2('not-an-ip/24')).toBeNull();
    expect(canonicalIp('2001:db8::1::2')).toBeNull();
  });
});

describe('network-ip v2 — appartenance', () => {
  it('gère IPv6 et refuse les mélanges de familles', () => {
    expect(ipInSubnetV2('2001:db8::42', '2001:db8::/64')).toBe(true);
    expect(ipInSubnetV2('2001:db8:1::42', '2001:db8::/64')).toBe(false);
    expect(ipInSubnetV2('2001:db8::42', '::/0')).toBe(true);
    expect(ipInSubnetV2('192.168.1.42', '2001:db8::/64')).toBe(false);
    expect(ipInSubnetV2('2001:db8::42', '192.168.1.0/24')).toBe(false);
  });

  it('conserve les régressions IPv4', () => {
    expect(ipInSubnetV2('192.168.1.42', '192.168.1.0/24')).toBe(true);
    expect(ipInSubnetV2('192.168.2.42', '192.168.1.0/24')).toBe(false);
    expect(ipInSubnetV2('8.8.8.8', '0.0.0.0/0')).toBe(true);
    expect(ipInSubnetV2('8.8.8.8', '::/0')).toBe(false);
  });
});

describe('network-ip v2 — filtre guest et deep-links', () => {
  it('exclut loopback et toute la plage link-local fe80::/10', () => {
    expect(isIgnoredGuestIpV2('127.0.0.1/8')).toBe(true);
    expect(isIgnoredGuestIpV2('::1/128')).toBe(true);
    expect(isIgnoredGuestIpV2('fe80::1/64')).toBe(true);
    expect(isIgnoredGuestIpV2('febf::1/64')).toBe(true);
    expect(isIgnoredGuestIpV2('2001:db8::1/64')).toBe(false);
    expect(isIgnoredGuestIpV2('fd00::1/64')).toBe(false);
    expect(isIgnoredGuestIpV2('invalid')).toBe(true);
  });

  it('encode les IDs de switch IPv6 sans deux-points', () => {
    expect(networkSwitchIdV2('vmbr0', '192.168.1.0/24', 'legacy-id')).toBe('legacy-id');
    const id = networkSwitchIdV2('vmbr0', '2001:db8::/64', 'legacy-id');
    expect(id).not.toContain(':');
    expect(decodeURIComponent(id)).toContain('2001:db8::/64');
  });
});
