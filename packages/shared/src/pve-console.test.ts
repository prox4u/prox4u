import { describe, expect, it } from 'vitest';
import { pveConsoleUrl } from './pve-console.js';

describe('pveConsoleUrl (console web VM → UI PVE)', () => {
  it('QEMU → console=kvm + novnc=1 (console HTML5 noVNC)', () => {
    expect(pveConsoleUrl('https://pve.example:8006', 'qemu', 102, 'pve1')).toBe(
      'https://pve.example:8006/?console=kvm&vmid=102&node=pve1&resize=scale&novnc=1',
    );
  });

  it('LXC → console=lxc + xtermjs=1 (shell xterm.js, comme l’onglet Console de l’UI)', () => {
    expect(pveConsoleUrl('https://pve.example:8006', 'lxc', 200, 'pve2')).toBe(
      'https://pve.example:8006/?console=lxc&vmid=200&node=pve2&resize=scale&xtermjs=1',
    );
  });

  it('sans URL (mode démo / mock) → null (bouton désactivé)', () => {
    expect(pveConsoleUrl(null, 'qemu', 102, 'pve1')).toBeNull();
    expect(pveConsoleUrl(undefined, 'lxc', 200, 'pve2')).toBeNull();
    expect(pveConsoleUrl('', 'qemu', 102, 'pve1')).toBeNull();
  });

  it('nœud avec caractères spéciaux → encodé dans la requête', () => {
    const url = pveConsoleUrl('https://pve:8006', 'qemu', 1, 'node with space');
    expect(url).not.toBeNull();
    expect(new URL(url!).searchParams.get('node')).toBe('node with space');
  });

  it('slash final sur endpointUrl → supprimé (pas de double séparateur)', () => {
    expect(pveConsoleUrl('https://pve:8006/', 'qemu', 1, 'n')).toBe(
      'https://pve:8006/?console=kvm&vmid=1&node=n&resize=scale&novnc=1',
    );
  });

  it('cas réel VM 102 (NFS) — format vérifié contre PVE 9.1.1 / 9.2.2', () => {
    // Validé en réel (2026-12-10) : ces URL retournent la page « Proxmox Console ».
    expect(pveConsoleUrl('https://192.168.1.80:8006', 'qemu', 102, 'proxmox')).toBe(
      'https://192.168.1.80:8006/?console=kvm&vmid=102&node=proxmox&resize=scale&novnc=1',
    );
  });
});