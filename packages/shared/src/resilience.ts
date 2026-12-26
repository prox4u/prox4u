/**
 * WIF-C (plan 45, Phase 5) — RTO/RPO par VM + recommandations (LECTURE SEULE).
 *
 * Question réponse : « si cette VM tombe (ou son site), combien de données
 * pourrait-on perdre (RPO) et en combien de temps serait-elle revenue
 * (RTO) — et quels manques de protection signalent ? »
 *
 * RPO (Recovery Point Objective — heures de perte maximale) :
 * - âge de la RÉPLICATION si un job a un résultat « ok » (`lastEndAgeHours`
 *   d'AuditReplication — âge de la dernière FIN, donc fenêtre de perte réelle) ;
 * - sinon âge du DERNIER BACKUP (`lastBackupAtSec`) ;
 * - les deux sont calculés et le MINIMUM retenu (la protection la plus fraîche
 *   fait foi) — `rpoSource` indique laquelle ;
 * - JAMAIS backupé et sans réplication → `rpoHours: null` (sentinelle ∞ —
 *   pattern backups.ts : « un million d'heures », toute règle `> <RPO>`
 *   déclenche).
 *
 * RTO (Recovery Time Objective — CATÉGORIE de mécanisme, pas de minutes
 * inventées) :
 * - `relocate`  — HA valide + réplication fraîche : bascule automatique vers
 *   un autre nœud (la réplique existe déjà) ;
 * - `restart`   — HA valide, sans réplication fraîche : redémarrage automatique
 *   (sur place si le nœud revient, ailleurs si stockage partagé) ;
 * - `restore`   — sans HA : reprise MANUELLE — promotion d'une réplique fraîche
 *   si présente (alors `rpoSource: 'replication'`), sinon restauration du
 *   dernier backup ;
 * - `unknown`   — config PVE illisible à la collecte (mapping inconnu).
 *
 * Drapeaux (recommandations actionnables) : `no-backup`, `no-ha`,
 * `no-replication`, `single-nic` (≤ 1 interface réseau — évalue UNIQUEMENT si
 * la VM est présente dans la collecte whatif, sinon les interfaces sont
 * inconnues), `stale-backup` (âge > `BACKUP_STALE_HOURS`).
 *
 * Les TEMPLATES sont exclus (pas de workload — pattern backup-overview).
 */

import type { AuditReplication } from './audit.js';
import { BACKUP_STALE_HOURS, type BackupGuestState } from './backups.js';
import type { NodeHealth, Site } from './types.js';
import type { WhatIfHaRule, WhatIfVm } from './whatif.js';

/** Catégorie de mécanisme de reprise (RTO) — voir l'en-tête du module. */
export type ResilienceRtoCategory = 'relocate' | 'restart' | 'restore' | 'unknown';

/** Source retenue pour le RPO (la protection la plus fraîche). */
export type ResilienceRpoSource = 'replication' | 'backup' | 'none';

/** Drapeau de protection manquante / fragile (recommandation). */
export type ResilienceFlag = 'no-backup' | 'no-ha' | 'no-replication' | 'single-nic' | 'stale-backup';

/** Ligne de résilience d'une VM (join déjà effectué — voir `buildResilienceRows`). */
export interface VmResilienceRow {
  vmid: number;
  name: string;
  node: string;
  type: 'qemu' | 'lxc';
  /** nom du site (mapping nœud → site) — null si le nœud n'est dans AUCUN site. */
  site: string | null;
  /**
   * RPO en heures — min(âge réplication, âge backup). null = JAMAIS backupé
   * sans réplication (sentinelle ∞).
   */
  rpoHours: number | null;
  /** quelle protection fait foi pour le RPO. */
  rpoSource: ResilienceRpoSource;
  /** catégorie de mécanisme de reprise. */
  rto: ResilienceRtoCategory;
  /** drapeaux (ordre déterministe : no-backup, no-ha, no-replication, single-nic, stale-backup). */
  flags: ResilienceFlag[];
}

/** Agrégat par site (D4 — granularité site/cluster). */
export interface ResilienceSiteRow {
  /** nom du site — null = nœuds non mappés (groupe « sans site »). */
  site: string | null;
  vmCount: number;
  /** VMs SANS RPO finie (ni backup, ni réplication fraîche — sentinelle ∞). */
  noRpoCount: number;
  /** RPO FINI maximal du site (heures) — null si aucune RPO finie. */
  maxRpoHours: number | null;
  /** comptage par catégorie RTO. */
  rtoCounts: Record<ResilienceRtoCategory, number>;
  /** VMs avec au moins un drapeau. */
  atRiskCount: number;
}

/** Réponse de GET /api/whatif/resilience. */
export interface ResilienceResponse {
  endpointId: string;
  /** instant de la collecte whatif (ms — stable en cache). */
  collectedAt: number;
  /** instant de cette réponse (ms). */
  fetchedAt: number;
  rows: VmResilienceRow[];
  sites: ResilienceSiteRow[];
}

/** sid HA d'une VM (`vm:<vmid>` qemu / `ct:<vmid>` lxc). */
function haSid(vmid: number, type: 'qemu' | 'lxc'): string {
  return `${type === 'qemu' ? 'vm' : 'ct'}:${vmid}`;
}

/** Règle HA VALIDE ? Absente = PAS de HA ; `disabled`/`ignored` = PAS de HA. */
function haValidFor(haRules: WhatIfHaRule[], vmid: number, type: 'qemu' | 'lxc'): boolean {
  const rule = haRules.find((r) => r.sid === haSid(vmid, type));
  if (!rule) return false;
  return rule.state !== 'disabled' && rule.state !== 'ignored';
}

/**
 * Joint les sources et calcule la résilience par VM (fonction PURE, testée).
 *
 * Base = `states` (tous les guests, templates EXCLU via `isTemplate`) ; joins
 * par vmid : collecte whatif (interfaces + mapping), règles HA, réplications
 * (résultat « ok » uniquement) ; le site par nœud via `sites`.
 */
export function buildResilienceRows(input: {
  states: BackupGuestState[];
  whatIfVms: WhatIfVm[];
  haRules: WhatIfHaRule[];
  replications: AuditReplication[];
  sites: Site[];
  nowSec: number;
}): VmResilienceRow[] {
  const whatByVmid = new Map<number, WhatIfVm>();
  for (const v of input.whatIfVms) whatByVmid.set(v.vmid, v);
  // Répliations FRAÎCHES uniquement (dernier résultat « ok »).
  const replByVmid = new Map<number, AuditReplication>();
  for (const r of input.replications) if (r.lastResult === 'ok') replByVmid.set(r.vmid, r);

  const rows: VmResilienceRow[] = [];
  for (const s of input.states) {
    if (s.isTemplate) continue; // templates exclus (pas de workload — pas de RPO)
    const what = whatByVmid.get(s.vmid);
    const repl = replByVmid.get(s.vmid);

    // --- RPO : min(âge réplication, âge backup) — la plus fraîche fait foi ---
    // AuditReplication.lastEndAgeHours = âge de la dernière FIN (null si jamais
    // exécutée — cas « ok » impossible en pratique, repli défensif ci-dessous).
    const replAge = repl != null && repl.lastEndAgeHours != null ? repl.lastEndAgeHours : null;
    const backupAge = s.lastBackupAtSec != null ? Math.max(0, (input.nowSec - s.lastBackupAtSec) / 3600) : null;
    let rpoHours: number | null = null;
    let rpoSource: ResilienceRpoSource = 'none';
    if (replAge != null && (backupAge == null || replAge <= backupAge)) {
      rpoHours = replAge;
      rpoSource = 'replication';
    } else if (backupAge != null) {
      rpoHours = backupAge;
      rpoSource = 'backup';
    }

    // --- RTO : catégorie de mécanisme (pas de minutes inventées) ---
    const haValid = haValidFor(input.haRules, s.vmid, s.type);
    let rto: ResilienceRtoCategory;
    if (what?.mappingUnknown === true) rto = 'unknown';
    else if (haValid && replAge != null) rto = 'relocate';
    else if (haValid) rto = 'restart';
    else rto = 'restore'; // sans HA : reprise manuelle (promotion réplique ou restauration backup)

    // --- Drapeaux (ordre déterministe) ---
    const flags: ResilienceFlag[] = [];
    if (s.lastBackupAtSec == null) flags.push('no-backup');
    if (!haValid) flags.push('no-ha');
    if (replAge == null) flags.push('no-replication');
    // single-nic : UNIQUEMENT si la VM est dans la collecte whatif (sinon les
    // interfaces sont inconnues — pas de faux positif).
    if (what != null && what.nets.length <= 1) flags.push('single-nic');
    if (backupAge != null && backupAge > BACKUP_STALE_HOURS) flags.push('stale-backup');

    const site = input.sites.find((st) => st.nodes.includes(s.node))?.name ?? null;

    rows.push({ vmid: s.vmid, name: s.name, node: s.node, type: s.type, site, rpoHours, rpoSource, rto, flags });
  }
  return rows;
}

/**
 * Agrégat par site (D4) : comptages par catégorie RTO, RPO fini maximal, VMs
 * jamais backupées, VMs à risque (≥ 1 drapeau). Groupes triés par nom (le
 * groupe « sans site » (null) en dernier).
 */
export function resilienceSiteSummary(rows: VmResilienceRow[]): ResilienceSiteRow[] {
  const bySite = new Map<string | null, VmResilienceRow[]>();
  for (const r of rows) {
    const list = bySite.get(r.site);
    if (list) list.push(r);
    else bySite.set(r.site, [r]);
  }
  const out: ResilienceSiteRow[] = [];
  for (const [site, list] of bySite) {
    const rtoCounts: Record<ResilienceRtoCategory, number> = { relocate: 0, restart: 0, restore: 0, unknown: 0 };
    let noRpoCount = 0;
    let maxRpoHours: number | null = null;
    let atRiskCount = 0;
    for (const r of list) {
      rtoCounts[r.rto] += 1;
      if (r.rpoHours == null) noRpoCount += 1;
      else if (maxRpoHours == null || r.rpoHours > maxRpoHours) maxRpoHours = r.rpoHours;
      if (r.flags.length > 0) atRiskCount += 1;
    }
    out.push({ site, vmCount: list.length, noRpoCount, maxRpoHours, rtoCounts, atRiskCount });
  }
  out.sort((a, b) => {
    if (a.site == null) return 1;
    if (b.site == null) return -1;
    return a.site.localeCompare(b.site);
  });
  return out;
}
// --- OVW-D (plan 49) — verdict capacitaire N+1 (« cluster-n1 ») -----------------------

/**
 * Verdict « survit-on à la perte du plus gros nœud ? » (capacitaire, par
 * ALLOCATION — pas l'usage live) pour la carte « Résilience » de la Vue
 * d'ensemble. Calculé côté client depuis le snapshot WS (`NodeHealth`) —
 * zéro API.
 *
 * Règles (D2 plan 49) :
 * - nœuds EN LIGNE uniquement (un nœud mort n'héberge rien et ne peut pas
 *   « être perdu » une seconde fois) ; moins de 2 nœuds en ligne → `na` ;
 * - nœud « plus gros » = plus de vCPU alloués (`cpuAllocCores`), départage
 *   RAM allouée puis nom ;
 * - CPU absorbable : Σ cœurs alloués du nœud perdu ≤ Σ capacités LIBRES
 *   (capacité − allocation, plancher 0 par nœud — un nœud sur-alloué ne
 *   contribue pas négativement) des autres nœuds en ligne ; idem RAM ;
 * - capacité (`cpus` / `memTotalBytes`) inconnue (null) sur un nœud concerné
 *   → `na` (jamais inventer) ;
 * - verdict BINAIRE `ok` / `crit` (pas de `warn` — honnêteté binaire).
 */
export interface NodeLossCapacityCheck {
  verdict: 'ok' | 'crit' | 'na';
  /** nom du nœud « plus gros » en ligne — null si `na`. */
  lostNode: string | null;
  /** cœurs alloués du nœud perdu — null si `na`. */
  lostCores: number | null;
  /** RAM allouée du nœud perdu (octets) — null si `na`. */
  lostMemBytes: number | null;
  /** cœurs libres (capacité − allocation) des AUTRES nœuds en ligne — null si `na`. */
  freeCoresOther: number | null;
  /** RAM libre des autres nœuds en ligne (octets) — null si `na`. */
  freeMemOther: number | null;
  /** lostCores / freeCoresOther — null si libre nul (non calculable). */
  cpuRatio: number | null;
  /** lostMemBytes / freeMemOther — null si libre nul (non calculable). */
  memRatio: number | null;
}

/** Verdict N+1 capacitaire d'un cluster depuis ses nœuds (fonction PURE, testée). */
export function nodeLossCapacityCheck(nodes: NodeHealth[]): NodeLossCapacityCheck {
  const na: NodeLossCapacityCheck = {
    verdict: 'na',
    lostNode: null,
    lostCores: null,
    lostMemBytes: null,
    freeCoresOther: null,
    freeMemOther: null,
    cpuRatio: null,
    memRatio: null,
  };
  const online = nodes.filter((n) => n.online);
  if (online.length < 2) return na;
  // Nœud « plus gros » : plus de vCPU alloués, départage RAM allouée puis nom.
  const lost = [...online].sort(
    (a, b) => b.cpuAllocCores - a.cpuAllocCores || b.ramAllocBytes - a.ramAllocBytes || a.node.localeCompare(b.node),
  )[0]!;
  const others = online.filter((n) => n.node !== lost.node);
  // Capacité connue partout (nœud perdu + autres) — sinon na (jamais inventer).
  if (lost.cpus == null || lost.memTotalBytes == null) return na;
  for (const n of others) {
    if (n.cpus == null || n.memTotalBytes == null) return na;
  }
  const lostCores = lost.cpuAllocCores;
  const lostMemBytes = lost.ramAllocBytes;
  const freeCoresOther = others.reduce((s, n) => s + Math.max(0, (n.cpus ?? 0) - n.cpuAllocCores), 0);
  const freeMemOther = others.reduce((s, n) => s + Math.max(0, (n.memTotalBytes ?? 0) - n.ramAllocBytes), 0);
  return {
    verdict: lostCores <= freeCoresOther && lostMemBytes <= freeMemOther ? 'ok' : 'crit',
    lostNode: lost.node,
    lostCores,
    lostMemBytes,
    freeCoresOther,
    freeMemOther,
    cpuRatio: freeCoresOther > 0 ? lostCores / freeCoresOther : null,
    memRatio: freeMemOther > 0 ? lostMemBytes / freeMemOther : null,
  };
}
