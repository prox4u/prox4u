/**
 * 58d INV-F5 (plan 58) — historique d'inventaire : snapshot journalier borné
 * (`data/inventory-history.jsonl`, keep 30 jours) écrit par le worker K2 des
 * exports programmés. Diff PUR entre deux snapshots (ajoutées / supprimées /
 * modifiées — hash par machine sur name/node/type/status).
 */
export interface InvHistoryMachine {
  vmid: number;
  name: string;
  node: string;
  type: 'qemu' | 'lxc';
  status: string;
}

export interface InvHistorySnapshot {
  /** unix ms de la prise du snapshot. */
  at: number;
  machines: InvHistoryMachine[];
}

export interface InvHistoryChange {
  vmid: number;
  before: InvHistoryMachine;
  after: InvHistoryMachine;
  /** champs modifiés (name/node/type/status) — ordre stable. */
  fields: string[];
}

export interface InvHistoryDiff {
  added: InvHistoryMachine[];
  removed: InvHistoryMachine[];
  changed: InvHistoryChange[];
}

export interface InvHistoryKpis {
  total: number;
  qemu: number;
  lxc: number;
}

/** Empreinte de comparaison d'une machine (les 4 champs suivis). */
function machineKey(m: InvHistoryMachine): string {
  return `${m.name}\u0000${m.node}\u0000${m.type}\u0000${m.status}`;
}

/**
 * Diff `prev` → `cur` (clé = vmid). Snapshot absent = côté vide (premier
 * snapshot = tout « added »). Ordre stable : vmid croissant.
 */
export function inventoryDiff(prev: InvHistorySnapshot | null, cur: InvHistorySnapshot | null): InvHistoryDiff {
  const byId = (s: InvHistorySnapshot | null) => {
    const m = new Map<number, InvHistoryMachine>();
    for (const x of s?.machines ?? []) m.set(x.vmid, x);
    return m;
  };
  const a = byId(prev);
  const b = byId(cur);
  const added: InvHistoryMachine[] = [];
  const removed: InvHistoryMachine[] = [];
  const changed: InvHistoryChange[] = [];
  for (const [vmid, bm] of b) {
    const am = a.get(vmid);
    if (!am) added.push(bm);
    else if (machineKey(am) !== machineKey(bm)) {
      const fields: string[] = [];
      if (am.name !== bm.name) fields.push('name');
      if (am.node !== bm.node) fields.push('node');
      if (am.type !== bm.type) fields.push('type');
      if (am.status !== bm.status) fields.push('status');
      changed.push({ vmid, before: am, after: bm, fields });
    }
  }
  for (const [vmid, am] of a) if (!b.has(vmid)) removed.push(am);
  const byVmid = (x: { vmid: number }) => x.vmid;
  added.sort(byVmid);
  removed.sort(byVmid);
  changed.sort(byVmid);
  return { added, removed, changed };
}

/** KPIs d'un snapshot (parc / VMs / LXC) — null = tout à zéro. */
export function invHistoryKpis(s: InvHistorySnapshot | null): InvHistoryKpis {
  let qemu = 0;
  let lxc = 0;
  for (const m of s?.machines ?? []) {
    if (m.type === 'lxc') lxc += 1;
    else qemu += 1;
  }
  return { total: s?.machines?.length ?? 0, qemu, lxc };
}