/**
 * 61 DRF-G (plan 61) — aide au RETOUR ARRIÈRE (lecture seule conservée, choix
 * D validé) : commande suggérée qui rétablirait l'ANCIENNE valeur d'un écart,
 * SANS l'exécuter. Whitelist STRICTE de clés réversibles + échappement shell ;
 * valeurs hachées (`sha256:…`) et op other que `changed` → « retour manuel ».
 */
import type { DriftDiff } from './config-drift.js';

export interface DriftRevertHint {
  kind: 'command' | 'manual';
  /** commande shell (kind=command) — à vérifier avant exécution. */
  command?: string;
  /** raison du refus (kind=manual). */
  reason?: string;
}

/** Échappement POSIX : valeur entre apostrophes, apostrophes internes échappées. */
export function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Clés VM réversibles (scalar) par famille d'hyperviseur. `null` = retour
 * manuel (clé hors whitelist, valeur hachée, ou op ≠ changed).
 */
const VM_REVERSIBLE_KEYS = new Set(['cores', 'memory', 'sockets', 'cpu', 'description', 'onboot', 'ostype']);

/**
 * Hint de retour arrière d'UN écart. Périmètre (whitelist stricte) :
 * - `vm.<id>.<clé>` → `qm set`/`pct set` (type fourni par l'appelant) ;
 * - `dc.<clé>` → `pvesh set /cluster/options` ;
 * - `storage[<nom>].<clé>` → `pvesm set <nom>` ;
 * tout le reste (listes, firewall/ACL, `added`/`removed`/`moved`, valeurs
 * hachées) → `manual`.
 */
export function driftRevertHint(diff: DriftDiff, vmType?: 'qemu' | 'lxc'): DriftRevertHint {
  if (diff.op !== 'changed') return { kind: 'manual', reason: 'op-complex' };
  if (diff.before.startsWith('sha256:')) return { kind: 'manual', reason: 'hashed' };
  if (diff.before.includes('\n')) return { kind: 'manual', reason: 'multi-line' };

  const vm = /^vm\.(\d+)\.([A-Za-z_]+)$/.exec(diff.path);
  if (vm) {
    const [, id, key] = vm;
    if (!VM_REVERSIBLE_KEYS.has(key!)) return { kind: 'manual', reason: 'key-not-reversible' };
    const cmd = vmType === 'lxc' ? 'pct' : 'qm';
    return { kind: 'command', command: `${cmd} set ${id} --${key} ${shQuote(diff.before)}` };
  }

  const dc = /^dc\.([A-Za-z_]+)$/.exec(diff.path);
  if (dc) {
    if (dc[1] === 'keyboard') return { kind: 'command', command: `pvesh set /cluster/options --keyboard ${shQuote(diff.before)}` };
    return { kind: 'manual', reason: 'key-not-reversible' };
  }

  const st = /^storage\[([^\]]+)\]\.([A-Za-z_]+)$/.exec(diff.path);
  if (st) {
    if (st[2] === 'content') return { kind: 'command', command: `pvesm set ${shQuote(st[1]!)} --content ${shQuote(diff.before)}` };
    return { kind: 'manual', reason: 'key-not-reversible' };
  }

  return { kind: 'manual', reason: 'path-not-reversible' };
}