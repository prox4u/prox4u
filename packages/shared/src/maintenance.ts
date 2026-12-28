/**
 * Fenêtres de maintenance — socle **S7** (`01-chevauchements-transverses.md`
 * §D4, plan `14-socle-s7-s8-s10-detail.md`).
 *
 * UN seul store (`maintenance-windows`, K1) pour les trois notions de
 * maintenance : dérive (fenêtres de changement, DRF-E2), alarmes (sourdine /
 * downtime, ALM-C) et page de statut (bandeau). La maintenance PVE des nœuds
 * (état lu chez Proxmox) reste une DONNÉE lue — hors de ce store.
 *
 * Prédiscats livrés testés mais **non branchés** (comme `CollapsibleSection` en
 * S5) : les consommateurs (ALM-C, DRF-E2, page de statut) viendront les brancher.
 */

/** Portée d'une fenêtre : tout le cluster, un nœud, une VM, un tag ou une règle. */
export type MaintenanceScope = 'cluster' | 'node' | 'vm' | 'tag' | 'rule';

export interface MaintenanceWindow {
  /** identifiant (uuid généré côté serveur). */
  id: string;
  scope: MaintenanceScope;
  /** endpoint surveillé — TOUJOURS requis (jamais d'identité ambiguë, règle D5). */
  endpointId: string;
  /** scope=node : nom du nœud. */
  node?: string;
  /** scope=vm : vmid (> 0). */
  vmid?: number;
  /** scope=tag : tag porté par les VMs visées (dans `endpointId`). */
  tag?: string;
  /** scope=rule : id de la règle d'alarme Centreon. */
  ruleId?: string;
  /** début (epoch ms, INCLUS). */
  start: number;
  /** fin (epoch ms, EXCLUS). `end | cron` : le cron est une piste V2 (noté plan 14 §6). */
  end: number;
  /** motif — OBLIGATOIRE (audit). */
  motif: string;
  ticket?: string;
  /** auteur (user connecté côté serveur). */
  author: string;
  /**
   * Effets déclaratifs (D4) — figés : les consommateurs (ALM-C sourdine,
   * DRF-E2 « planifié », statut bandeau) liront ces drapeaux.
   */
  effects: { alarms: 'muted'; drift: 'planned'; statusPage: 'banner' };
}

/** Cible d'un prédicat — forme PLATE (mêmes règles d'identité que l'engine). */
export interface MaintenanceTarget {
  // INF-G (plan 56) : `influx` = métriques serveur-globales (pas de scope
  // node/vm applicable ; scope cluster/rule s'appliquent tels quels).
  // 6.2 BKP-A (plan 57) : `pbs` = idem (serveurs PBS sans scope node/vm).
  // 6.1 ALM-F (plan 57 F2) : `group` = idem (groupe sans scope node/vm).
  kind: 'vm' | 'node' | 'cluster' | 'influx' | 'pbs' | 'group';
  endpointId: string;
  vmid?: number;
  node?: string;
  /** tags de la VM (scope=tag) — ignorés pour node/cluster. */
  tags?: string[];
  /** id de règle (scope=rule — consommation future ALM-C). */
  ruleId?: string;
}

const SCOPES = new Set<string>(['cluster', 'node', 'vm', 'tag', 'rule']);

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
}

/**
 * Validation STRICTE d'une fenêtre (discipline C1 / parseVmRef) : `null` sur
 * toute entrée malformée — jamais de throw. Cohérence scope/champs exigée
 * (scope=node sans `node` → null…).
 */
export function parseMaintenanceWindow(raw: unknown): MaintenanceWindow | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const id = str(r.id);
  const endpointId = str(r.endpointId);
  const motif = str(r.motif);
  const author = str(r.author);
  const scope = str(r.scope);
  if (!id || !endpointId || !motif || !author) return null;
  if (scope == null || !SCOPES.has(scope)) return null;
  const start = r.start;
  const end = r.end;
  if (typeof start !== 'number' || !Number.isFinite(start)) return null;
  if (typeof end !== 'number' || !Number.isFinite(end) || end <= start) return null;

  const w: MaintenanceWindow = {
    id,
    scope: scope as MaintenanceScope,
    endpointId,
    start,
    end,
    motif,
    author,
    effects: { alarms: 'muted', drift: 'planned', statusPage: 'banner' },
  };
  const ticket = str(r.ticket);
  if (ticket != null) w.ticket = ticket;

  switch (w.scope) {
    case 'node': {
      const node = str(r.node);
      if (node == null) return null;
      w.node = node;
      break;
    }
    case 'vm': {
      if (typeof r.vmid !== 'number' || !Number.isSafeInteger(r.vmid) || r.vmid <= 0) return null;
      w.vmid = r.vmid;
      break;
    }
    case 'tag': {
      const tag = str(r.tag);
      if (tag == null) return null;
      w.tag = tag;
      break;
    }
    case 'rule': {
      const ruleId = str(r.ruleId);
      if (ruleId == null) return null;
      w.ruleId = ruleId;
      break;
    }
    case 'cluster':
      break;
  }
  return w;
}

/** Fenêtres ACTIVES en `nowMs` : `start ≤ now < end` (bornes : début inclus, fin exclue). */
export function activeWindows(windows: MaintenanceWindow[], nowMs: number): MaintenanceWindow[] {
  return windows.filter((w) => w.start <= nowMs && nowMs < w.end);
}

/** La fenêtre couvre-t-elle la cible (à `nowMs`, fenêtre active) ? */
export function windowCoversTarget(w: MaintenanceWindow, t: MaintenanceTarget, nowMs: number): boolean {
  if (!(w.start <= nowMs && nowMs < w.end)) return false;
  if (w.endpointId !== t.endpointId) return false;
  switch (w.scope) {
    case 'cluster':
      return true;
    case 'node':
      return t.kind === 'node' && w.node === t.node;
    case 'vm':
      return t.kind === 'vm' && w.vmid === t.vmid;
    case 'tag':
      return t.kind === 'vm' && (t.tags ?? []).includes(w.tag ?? '');
    case 'rule':
      return t.ruleId != null && w.ruleId === t.ruleId;
  }
}

/** Alarmes en SOURDINE : ∃ fenêtre active couvrant la cible. */
export function isAlarmMuted(windows: MaintenanceWindow[], t: MaintenanceTarget, nowMs: number): boolean {
  return activeWindows(windows, nowMs).some((w) => windowCoversTarget(w, t, nowMs));
}

/** État dérive d'un périmètre : 'planned' si une fenêtre le couvre, sinon 'normal'. */
export function driftStateFor(
  windows: MaintenanceWindow[],
  t: { endpointId: string; node?: string; vmid?: number },
  nowMs: number,
): 'normal' | 'planned' {
  const probe: MaintenanceTarget = {
    kind: t.vmid != null ? 'vm' : t.node != null ? 'node' : 'cluster',
    endpointId: t.endpointId,
    vmid: t.vmid,
    node: t.node,
  };
  return isAlarmMuted(windows, probe, nowMs) ? 'planned' : 'normal';
}