/**
 * Fin de support (EOL) des systèmes d'exploitation — table VERSIONNÉE (INV-F3.1).
 *
 * ⚠️ MAINTENANCE ASSUMÉE : les dates sont figées ici et doivent être revues
 * (au minimum annuellement — prochaine revue : décembre 2027). Sources
 * canoniques :
 * - Ubuntu  : https://ubuntu.com/about/release-cycle
 * - Debian  : https://www.debian.org/LTS (+ wiki release-notes pour les stables)
 * - RHEL/Rocky/Alma : https://access.redhat.com/site/support/policy/updates/errata
 * - Windows : https://learn.microsoft.com/windows-server/get-started/windowsserver-2022-features (lifecycle fact sheets)
 *
 * Un OS ABSENT de la table → statut `unknown` → AUCUN finding (jamais de faux
 * positif) ; un OS mal étiquetté par l'agent peut être manqué — documenté plan 04e.
 */

export type OsEolStatus = 'eol' | 'soon' | 'ok' | 'unknown';

export interface OsEolEntry {
  /** motif appliqué à `osPretty` (tel que remonté par l'agent QGA get-osinfo) */
  pattern: RegExp;
  /** libellé lisible (table UI/exports) */
  label: string;
  /** date de fin de support (ISO `AAAA-MM-JJ`) */
  eol: string;
}

/**
 * Ordre = priorité de matching (le premier motif gagnant). Les motifs sont
 * ancrés sur un libellé d'OS « réel et versionné » (INV-A E12 : « Ubuntu
 * 24.04.5 LTS », « Debian GNU/Linux 13 (trixie) », « Microsoft Windows Server
 * 2016 Standard »…).
 */
export const OS_EOL_TABLE: readonly OsEolEntry[] = [
  // --- Ubuntu (LTS : 5 ans ; intermédiaires : 9 mois) --------------------------------
  { pattern: /\bubuntu\s+18\.04/i, label: 'Ubuntu 18.04 LTS', eol: '2023-04-30' },
  { pattern: /\bubuntu\s+20\.04/i, label: 'Ubuntu 20.04 LTS', eol: '2025-04-30' },
  { pattern: /\bubuntu\s+22\.04/i, label: 'Ubuntu 22.04 LTS', eol: '2027-04-30' },
  { pattern: /\bubuntu\s+24\.04/i, label: 'Ubuntu 24.04 LTS', eol: '2029-04-30' },
  { pattern: /\bubuntu\s+23\.04/i, label: 'Ubuntu 23.04', eol: '2024-01-11' },
  { pattern: /\bubuntu\s+23\.10/i, label: 'Ubuntu 23.10', eol: '2024-07-11' },
  { pattern: /\bubuntu\s+24\.10/i, label: 'Ubuntu 24.10', eol: '2025-07-10' },
  { pattern: /\bubuntu\s+25\.04/i, label: 'Ubuntu 25.04', eol: '2026-01-15' },
  { pattern: /\bubuntu\s+25\.10/i, label: 'Ubuntu 25.10', eol: '2026-07-10' },
  // --- Debian (LTS étendue jusqu'à ~2-3 ans après la fin du support standard) ---------
  { pattern: /\bdebian[^\d]*(?:10|buster)/i, label: 'Debian 10 (buster)', eol: '2024-06-30' },
  { pattern: /\bdebian[^\d]*(?:11|bullseye)/i, label: 'Debian 11 (bullseye)', eol: '2026-06-30' },
  { pattern: /\bdebian[^\d]*(?:12|bookworm)/i, label: 'Debian 12 (bookworm)', eol: '2028-06-30' },
  { pattern: /\bdebian[^\d]*(?:13|trixie)/i, label: 'Debian 13 (trixie)', eol: '2030-06-30' },
  // --- CentOS / RHEL et dérivés (Rocky, Alma) -----------------------------------------
  { pattern: /\bcentos[^\d]*7/i, label: 'CentOS 7', eol: '2024-06-30' },
  { pattern: /\bcentos[^\d]*8/i, label: 'CentOS 8', eol: '2021-12-31' },
  { pattern: /\b(?:rocky|almalinux|alma)[^\d]*(?:8|rhel 8)/i, label: 'EL 8 (Rocky/Alma)', eol: '2029-05-31' },
  { pattern: /\b(?:rocky|almalinux|alma)[^\d]*(?:9|rhel 9)/i, label: 'EL 9 (Rocky/Alma)', eol: '2032-05-31' },
  // --- Windows Server (ESU au-delà, hors périmètre) -----------------------------------
  { pattern: /\bwindows server 2012/i, label: 'Windows Server 2012/2012 R2', eol: '2023-10-10' },
  { pattern: /\bwindows server 2016/i, label: 'Windows Server 2016', eol: '2027-01-12' },
  { pattern: /\bwindows server 2019/i, label: 'Windows Server 2019', eol: '2029-01-09' },
  { pattern: /\bwindows server 2022/i, label: 'Windows Server 2022', eol: '2031-10-14' },
];

/** Fenêtre « EOL bientôt » (INV-F3) : moins de 6 mois avant la date. */
const SOON_MS = 6 * 30 * 24 * 3600 * 1000;

export interface OsEolInfo {
  status: OsEolStatus;
  /** date EOL (ISO) — absente si `unknown` */
  eolAt?: string;
  /** libellé de la famille détectée — absent si `unknown` */
  label?: string;
}

/**
 * Statut EOL d'un OS à partir de son libellé « réel et versionné » (`osPretty`,
 * agent QGA). `now` injectable (tests déterministes). OS inconnu → `unknown`
 * (AUCUN finding en aval — jamais de faux positif).
 */
export function osEolInfo(osPretty: string | null, now: number = Date.now()): OsEolInfo {
  if (!osPretty) return { status: 'unknown' };
  const entry = OS_EOL_TABLE.find((e) => e.pattern.test(osPretty));
  if (!entry) return { status: 'unknown' };
  const eolMs = Date.parse(`${entry.eol}T23:59:59Z`);
  if (Number.isNaN(eolMs)) return { status: 'unknown' };
  if (now >= eolMs) return { status: 'eol', eolAt: entry.eol, label: entry.label };
  if (eolMs - now <= SOON_MS) return { status: 'soon', eolAt: entry.eol, label: entry.label };
  return { status: 'ok', eolAt: entry.eol, label: entry.label };
}