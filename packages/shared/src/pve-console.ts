/**
 * Lien profond vers la console HTML5 d'une VM dans l'UI PVE (ExtJS, PVE 8/9).
 *
 * L'UI PVE ouvre sa propre console via un iframe vers `/?console=<type>&vmid=…&node=…`
 * (source : `PVE.noVncConsole` dans pvemanagerlib.js) — c'est LE lien profond fiable :
 * le hash `#next;nodes/.../console` n'existe PAS dans l'UI classique (routing hash
 * compressé par dictionnaire `#v1:=...`, et console = panneau inline), donc un lien
 * construit avec ce hash ouvre le dashboard PVE au lieu de la console.
 *
 * - QEMU → `console=kvm` + `novnc=1` (console HTML5 noVNC)
 * - LXC  → `console=lxc` + `xtermjs=1` (shell xterm.js, comme l'onglet Console de l'UI)
 *
 * La page s'ouvre dans un nouvel onglet et nécessite une session UI PVE dans le
 * navigateur (cookie PVEAuthCookie) : sans elle la page se charge mais la connexion
 * VNC/xterm échoue en authentification (comportement standard PVE).
 *
 * Format vérifié en réel sur PVE 9.1.1 et 9.2.2 (2026-12-10) : les deux variantes
 * retournent la page « Proxmox Console » (noVNC / xterm.js).
 */

export type PveConsoleVmType = 'qemu' | 'lxc';

/**
 * URL de la console HTML5 d'une VM dans l'UI PVE.
 *
 * @param endpointUrl URL API PVE de l'endpoint (`https://hôte:8006`) — absente en
 *   mode démo (mock sans URL) → `null` (bouton désactivé côté UI).
 * @param vmType type de la VM : `qemu` (noVNC) ou `lxc` (xterm.js).
 * @param vmid identifiant PVE de la VM.
 * @param node nom du nœud PVE hébergeant la VM.
 */
export function pveConsoleUrl(
  endpointUrl: string | null | undefined,
  vmType: PveConsoleVmType,
  vmid: number,
  node: string,
): string | null {
  if (!endpointUrl) return null;
  const isLxc = vmType === 'lxc';
  // Construction manuelle (pas d'URLSearchParams : absent de la lib du tsconfig shared) :
  // encodeURIComponent encode les espaces en %20 — équivalent pour PVE.
  const query =
    `console=${isLxc ? 'lxc' : 'kvm'}` +
    `&vmid=${vmid}` +
    `&node=${encodeURIComponent(node)}` +
    `&resize=scale` +
    `&${isLxc ? 'xtermjs' : 'novnc'}=1`;
  return `${endpointUrl.replace(/\/$/, '')}/?${query}`;
}