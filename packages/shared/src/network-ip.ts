/**
 * Utilitaires IP/CIDR additives pour network_v2.
 * Les fonctions legacy de network.ts restent inchangées pour le rollback.
 */

export type IpFamily = 'ipv4' | 'ipv6';

interface ParsedIpAddress {
  family: IpFamily;
  /** Adresse canonique, sans préfixe. */
  address: string;
  prefix: number | null;
  value: bigint;
  bits: 32 | 128;
}

function parseIpv4(address: string): { value: bigint; octets: number[] } | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address);
  if (!match) return null;
  const octets = match.slice(1).map(Number);
  if (octets.some((octet) => octet > 255)) return null;
  const value = octets.reduce((acc, octet) => (acc << 8n) | BigInt(octet), 0n);
  return { value, octets };
}

function formatIpv6(groups: number[]): string {
  let bestStart = -1;
  let bestLength = 0;
  for (let i = 0; i < groups.length; ) {
    if (groups[i] !== 0) {
      i += 1;
      continue;
    }
    let end = i;
    while (end < groups.length && groups[end] === 0) end += 1;
    const length = end - i;
    if (length > bestLength) {
      bestStart = i;
      bestLength = length;
    }
    i = end;
  }
  const parts = groups.map((group) => group.toString(16));
  if (bestLength < 2) return parts.join(':');
  const left = parts.slice(0, bestStart).join(':');
  const right = parts.slice(bestStart + bestLength).join(':');
  return `${left}::${right}`;
}

function parseIpv6(address: string): { value: bigint; groups: number[] } | null {
  let normalized = address.toLowerCase();
  if (!normalized || normalized.includes('%') || normalized.split('::').length > 2) return null;

  // Accepte aussi les formes IPv4-mappées/compatibles avec une queue décimale.
  if (normalized.includes('.')) {
    const lastColon = normalized.lastIndexOf(':');
    if (lastColon < 0) return null;
    const ipv4 = parseIpv4(normalized.slice(lastColon + 1));
    if (!ipv4) return null;
    const high = (ipv4.value >> 16n).toString(16);
    const low = (ipv4.value & 0xffffn).toString(16);
    normalized = `${normalized.slice(0, lastColon)}:${high}:${low}`;
  }

  let groups: string[];
  if (!normalized.includes('::')) {
    groups = normalized.split(':');
    if (groups.length !== 8) return null;
  } else {
    const [leftPart, rightPart] = normalized.split('::');
    const left = leftPart === '' ? [] : leftPart.split(':');
    const right = rightPart === '' ? [] : rightPart.split(':');
    if (left.some((part) => part === '') || right.some((part) => part === '')) return null;
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    groups = [...left, ...Array.from({ length: missing }, () => '0'), ...right];
  }

  if (groups.length !== 8 || groups.some((part) => !/^[0-9a-f]{1,4}$/i.test(part))) return null;
  const numbers = groups.map((part) => Number.parseInt(part, 16));
  const value = numbers.reduce((acc, group) => (acc << 16n) | BigInt(group), 0n);
  return { value, groups: numbers };
}

function parseIp(value: string | null | undefined): ParsedIpAddress | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const slash = trimmed.indexOf('/');
  if (slash !== trimmed.lastIndexOf('/')) return null;
  const address = slash >= 0 ? trimmed.slice(0, slash) : trimmed;
  const prefixText = slash >= 0 ? trimmed.slice(slash + 1) : null;
  let prefix: number | null = null;
  if (prefixText !== null) {
    if (!/^\d{1,3}$/.test(prefixText)) return null;
    prefix = Number(prefixText);
  }

  const ipv4 = parseIpv4(address);
  if (ipv4) {
    if (prefix !== null && prefix > 32) return null;
    return { family: 'ipv4', address: ipv4.octets.join('.'), prefix, value: ipv4.value, bits: 32 };
  }

  const ipv6 = parseIpv6(address);
  if (ipv6) {
    if (prefix !== null && prefix > 128) return null;
    return { family: 'ipv6', address: formatIpv6(ipv6.groups), prefix, value: ipv6.value, bits: 128 };
  }
  return null;
}

function networkValue(ip: ParsedIpAddress, prefix: number): bigint {
  const bits = BigInt(ip.bits);
  const allOnes = (1n << bits) - 1n;
  const mask = prefix === 0 ? 0n : (allOnes << BigInt(ip.bits - prefix)) & allOnes;
  return ip.value & mask;
}

function formatAddress(ip: ParsedIpAddress, value: bigint): string {
  if (ip.family === 'ipv4') {
    const octets = [24n, 16n, 8n, 0n].map((shift) => Number((value >> shift) & 0xffn));
    return octets.join('.');
  }
  const groups = Array.from({ length: 8 }, (_, index) => Number((value >> BigInt((7 - index) * 16)) & 0xffffn));
  return formatIpv6(groups);
}

/** Adresse canonicalisée, avec préfixe uniquement s'il était fourni. */
export function canonicalIp(value: string | null | undefined): string | null {
  const ip = parseIp(value);
  if (!ip) return null;
  return ip.prefix === null ? ip.address : `${ip.address}/${ip.prefix}`;
}

/** Sous-réseau canonique IPv4 ou IPv6 ; null si le CIDR est absent ou invalide. */
export function subnetOfV2(cidr: string | null | undefined): string | null {
  const ip = parseIp(cidr);
  if (!ip || ip.prefix === null) return null;
  return `${formatAddress(ip, networkValue(ip, ip.prefix))}/${ip.prefix}`;
}

/** Appartenance à un CIDR, en imposant la même famille d'adresses. */
export function ipInSubnetV2(ipValue: string, subnetValue: string): boolean {
  const ip = parseIp(ipValue);
  const subnet = parseIp(subnetValue);
  if (!ip || !subnet || ip.family !== subnet.family || subnet.prefix === null) return false;
  return networkValue(ip, subnet.prefix) === networkValue(subnet, subnet.prefix);
}

/** Filtre les adresses inutilisables dans l'inventaire guest (loopback/link-local). */
export function isIgnoredGuestIpV2(value: string): boolean {
  const ip = parseIp(value);
  if (!ip) return true;
  if (ip.family === 'ipv4') return ip.address.startsWith('127.');
  if (ip.address === '::' || ip.address === '::1') return true;
  return ipInSubnetV2(ip.address, 'fe80::/10');
}

/**
 * ID de switch v2 : les IDs IPv4 legacy sont conservés. Pour IPv6, le CIDR est
 * encodé afin qu'aucun deux-points ne casse les deep-links legacy.
 */
export function networkSwitchIdV2(bridgeName: string | null, subnet: string | null, legacyId: string): string {
  if (!subnet?.includes(':')) return legacyId;
  return `sw-${bridgeName ?? 'bridge'}-${encodeURIComponent(subnet)}`;
}
