/**
 * 61 WIF-F1 (plan 61) — HYPOTHÈSES de modification what-if (choix A validé :
 * on mute `WhatIfInput` et on REJOUER le pipeline partagé — une seule source
 * de vérité). L'hypothèse ne touche JAMAIS PVE : elle muté une copie de
 * l'entrée du moteur (`simulateWhatIf`).
 *
 * Périmètre du patch = ce que le modèle supporte réellement (Q analysée :
 * « +64 Go RAM » du spec 10 est HORS modèle — `WhatIfVm` ne porte pas la RAM) :
 * HA ajoutée/retirée, réplication ajoutée, datastore marqué partagé.
 */
import type { WhatIfInput, WhatIfStorage, WhatIfHaRule } from './whatif.js';

export interface WhatIfHypothesisPatch {
  /** VMIDs recevant la HA (règle `valid` + sid dans `haSids`). */
  addHaVmids?: number[];
  /** VMIDs voyant leur HA retirée (règle `disabled` + sid retiré). */
  removeHaVmids?: number[];
  /** VMIDs avec job de réplication frais ajouté. */
  addReplicatedVmids?: number[];
  /** Datastores marqués partagés (`shared = true`). */
  sharedStorages?: string[];
}

export interface WhatIfHypothesis {
  id: string;
  name: string;
  author: string;
  dateMs: number;
  patch: WhatIfHypothesisPatch;
}

function sidOf(vmid: number): string {
  return `vm:${vmid}`;
}

/**
 * Mutation PURE de l'entrée du moteur (copie des tableaux touchés — l'entrée
 * d'origine n'est jamais mutée). Patch neutre → copie équivalente.
 */
export function applyWhatIfPatch(input: WhatIfInput, patch: WhatIfHypothesisPatch): WhatIfInput {
  const vms = input.vms;
  const storages: WhatIfStorage[] = input.storages.map((s) => ({ ...s }));
  let haSids = [...input.haSids];
  let haRules: WhatIfHaRule[] | undefined = input.haRules ? input.haRules.map((r) => ({ ...r })) : undefined;
  let replicated = [...input.replicatedVmids];

  const ensureRule = (sid: string): WhatIfHaRule => {
    if (!haRules) haRules = [];
    let r = haRules.find((x) => x.sid === sid);
    if (!r) {
      r = { sid };
      haRules.push(r);
    }
    return r;
  };

  for (const vmid of patch.addHaVmids ?? []) {
    const sid = sidOf(vmid);
    if (!haSids.includes(sid)) haSids.push(sid);
    ensureRule(sid).state = 'valid';
  }
  for (const vmid of patch.removeHaVmids ?? []) {
    const sid = sidOf(vmid);
    haSids = haSids.filter((s) => s !== sid);
    const r = haRules?.find((x) => x.sid === sid);
    if (r) r.state = 'disabled';
  }
  for (const vmid of patch.addReplicatedVmids ?? []) {
    if (!replicated.includes(vmid)) replicated.push(vmid);
  }
  for (const name of patch.sharedStorages ?? []) {
    const s = storages.find((x) => x.storage === name);
    if (s) s.shared = true;
  }
  void vms;
  return { ...input, storages, haSids, haRules, replicatedVmids: replicated };
}

/** Résumé d'exposition (delta avant/après) — counts par catégorie d'outcome. */
export function whatIfOutcomeCounts(result: { outcomes: Array<{ kind: string; criticality: number }> }): {
  down: number;
  protectionLost: number;
  moved: number;
  restarted: number;
  degraded: number;
  unknown: number;
  criticalExposed: number;
  /** W4 (plan 63 lot 2) — bascules manuelles du réplica (réplication sans HA). */
  manualRecovery: number;
} {
  let down = 0;
  let protectionLost = 0;
  let moved = 0;
  let restarted = 0;
  let degraded = 0;
  let unknown = 0;
  let criticalExposed = 0;
  let manualRecovery = 0;
  for (const o of result.outcomes) {
    if (o.kind === 'down') down += 1;
    else if (o.kind === 'manual-recovery') manualRecovery += 1;
    else if (o.kind === 'protection-lost') protectionLost += 1;
    else if (o.kind === 'moved') moved += 1;
    else if (o.kind === 'restarted') restarted += 1;
    else if (o.kind === 'degraded') degraded += 1;
    else if (o.kind === 'unknown') unknown += 1;
    if (o.criticality >= 3 && (o.kind === 'down' || o.kind === 'protection-lost')) criticalExposed += 1;
  }
  return { down, protectionLost, moved, restarted, degraded, unknown, criticalExposed, manualRecovery };
}