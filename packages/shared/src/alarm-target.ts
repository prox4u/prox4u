import type { TargetKind } from './centreon-nsca.js';

/**
 * Contrat des cibles d'alarme — socle **S10** (`01-chevauchements-transverses.md`
 * §D2, plan `14-socle-s7-s8-s10-detail.md`).
 *
 * **Conception + types SEULEMENT** : `TargetKind` existant (`vm | node | cluster`)
 * est INTACT (l'engine d'alarmes ne sait pas encore traiter d'autres sortes — une
 * sorte inconnue y tombe aujourd'hui dans la branche « quorum », piège D2). Ce
 * module figure UNE FOIS l'extension prévue et le traitement de chaque sorte,
 * pour que les 6 plans qui touchent le moteur (Alarmes A/B/E/F, Backup A, Dérive,
 * InfluxDB, What-if) s'alignent sur le même contrat.
 *
 * Règle ALM-A (à implémenter là-bas) : une cible de sorte `planned` reçue par
 * l'engine → état **UNKNOWN explicite** (`assertTargetKindHandled`), JAMAIS la
 * branche quorum par défaut.
 */

/** Les 6 sortes de cibles : 3 en service + 3 prévues (contractuelles). */
export type AlarmTargetKindV2 = TargetKind | 'pbs' | 'influx' | 'group';

export interface TargetKindSpec {
  kind: AlarmTargetKindV2;
  /** module propriétaire des DONNÉNS de la cible (K5/K6 : publiées, jamais l'état mémoire d'un autre composant). */
  owner: string;
  /** branche `hostCheckState` prévue (UP/DOWN + sortie NSCA). */
  hostCheck: string;
  /** champs d'identité minimaux (règle D5 : jamais un identifiant ambigu). */
  identity: string[];
  /** exemple concret d'identifiant. */
  example: string;
  /** `live` = traité par l'engine aujourd'hui ; `planned` = contrat réservé (ALM-A garde). */
  status: 'live' | 'planned';
}

/**
 * Table contractuelle — une entrée par sorte. Source de vérité pour ALM-A/B,
 * Backup A (`pbs`), INF (`influx`) et ALM-F (`group`).
 */
export const TARGET_KIND_SPECS: Record<AlarmTargetKindV2, TargetKindSpec> = {
  vm: {
    kind: 'vm',
    owner: 'poller (snapshot dashboard)',
    hostCheck: 'vm_status — running → UP(0), stopped/paused → DOWN(2)',
    identity: ['endpointId', 'vmid'],
    example: 'ep-proxmox/101',
    status: 'live',
  },
  node: {
    kind: 'node',
    owner: 'poller (snapshot dashboard)',
    hostCheck: 'node_online — online → UP(0), offline → DOWN(2)',
    identity: ['endpointId', 'node'],
    example: 'ep-proxmox/pve1',
    status: 'live',
  },
  cluster: {
    kind: 'cluster',
    owner: 'poller (snapshot cluster)',
    hostCheck: 'cluster_quorum / cluster_qdevice — ok → UP(0), perdu → DOWN(2), inconnu → UNKNOWN(3)',
    identity: ['endpointId'],
    example: 'ep-proxmox',
    status: 'live',
  },
  pbs: {
    kind: 'pbs',
    // 6.2 BKP-A (plan 57) — sorte PASSÉE LIVE : serveurs PBS supervisés
    // (config `pbs`, collecte 15 min) — identité = serverId seul (endpointId
    // non requis, les serveurs PBS ne sont pas attachés à un endpoint).
    owner: 'poller (clients PBS — collecte 15 min, BKP-A plan 57)',
    hostCheck: 'métriques pbs_* (âge backup, jobs en échec, datastores en maintenance)',
    identity: ['serverId'],
    example: 'PBS-lab (serverId seul)',
    status: 'live',
  },
  influx: {
    kind: 'influx',
    // INF-G (plan 56, MASTER 6.4) — sorte PASSÉE LIVE : métriques serveur-
    // GLOBALES InfluxDB (lag consolidation, silence source, âge backup) —
    // endpointId non requis (identité = label seul).
    owner: 'poller (métriques serveur-globales InfluxDB — INF-G plan 56)',
    hostCheck: 'pas de check hôte propre — métriques influx_* (lag consolidation, silence source, âge backup)',
    identity: [],
    example: 'instance InfluxDB globale (sans endpointId)',
    status: 'live',
  },
  group: {
    kind: 'group',
    // 6.1 ALM-F (plan 57 F2) — sorte PASSÉE LIVE : état AGGÉGÉ d'un groupe de
    // règles (membre = règles du store ; métrique group_alarm_count).
    owner: 'engine centreonnsca (état agrégé des membres — ALM-F plan 57)',
    hostCheck: 'métrique group_alarm_count (membres en warn/crit) — le groupe est la cible, pas une machine',
    identity: ['groupId'],
    example: 'grp-web-prod (groupId seul)',
    status: 'live',
  },
};

/** Toute chaîne known en tant que sorte de cible du contrat. */
export function isKnownTargetKind(k: string): k is AlarmTargetKindV2 {
  return Object.prototype.hasOwnProperty.call(TARGET_KIND_SPECS, k);
}

/**
 * Garde ALM-A : sorte `live` → traitable par l'engine ; sorte `planned` (ou
 * inconnue) → **UNKNOWN explicite**, jamais la branche quorum par défaut (D2).
 */
export function assertTargetKindHandled(k: string): 'live' | 'planned' {
  return isKnownTargetKind(k) ? TARGET_KIND_SPECS[k].status : 'planned';
}