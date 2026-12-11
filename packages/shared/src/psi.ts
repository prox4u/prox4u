import type { VmPressure } from './types.js';

/**
 * PSI par VM (pressions CPU / mémoire / I/O — GitHub #44, piste E6).
 *
 * Extrait les 6 champs `pressure*` d'un status PVE brut
 * (`/nodes/{n}/{qemu|lxc}/{vmid}/status/current`). Valeurs acceptées : nombre
 * ou chaîne numérique (LXC renvoie « 1.64 », QEMU un entier) ; arrondi au
 * centième. `null` si TOUS les champs sont absents / invalides (PVE sans PSI
 * ou réponse inattendue) — le poller pose alors `pressure: null` (l'UI masque
 * le bloc au lieu d'afficher des zéros trompeurs).
 */
export function parseVmPressure(raw: Record<string, unknown> | null | undefined): VmPressure | null {
  if (!raw || typeof raw !== 'object') return null;
  const num = (v: unknown): number | null => {
    if (v == null) return null;
    const n = typeof v === 'number' ? v : Number(String(v).trim());
    return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
  };
  const p: VmPressure = {
    cpuSome: num(raw['pressurecpusome']),
    cpuFull: num(raw['pressurecpufull']),
    memSome: num(raw['pressurememorysome']),
    memFull: num(raw['pressurememoryfull']),
    ioSome: num(raw['pressureiosome']),
    ioFull: num(raw['pressureiofull']),
  };
  return Object.values(p).every((v) => v == null) ? null : p;
}

/**
 * Sévérité d'une valeur PSI (% du temps gêné/bloqué) pour le code couleur :
 * - `crit` : full ≥ 10 % ou some ≥ 25 % (la VM souffre franchement) ;
 * - `warn` : full ≥ 1 % ou some ≥ 10 % (à surveiller) ;
 * - `ok`   : au-dessus de 0 mais faible ;
 * - `na`   : null (champ absent).
 */
export function psiSeverity(some: number | null, full: number | null): 'ok' | 'warn' | 'crit' | 'na' {
  if (some == null && full == null) return 'na';
  if ((full ?? 0) >= 10 || (some ?? 0) >= 25) return 'crit';
  if ((full ?? 0) >= 1 || (some ?? 0) >= 10) return 'warn';
  return 'ok';
}