import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { clustersSchema } from '../../core/config.js';
import type { ClustersDoc } from './mutations.js';

/**
 * Plan 73 — IO du document clusters.json pour le module admin.
 *
 * - LECTURE validée par `clustersSchema` (le fichier doit TOUJOURS rester
 *   valide : les mutations refusent l'état final invalide — ex. suppression du
 *   dernier endpoint) ;
 * - ÉCRITURE atomique (tmp + rename) + backup `.bak` (un seul, écrasé — le
 *   kit 10/11/12 garde ses propres `.bak-<ts>`) + chmod 600 ;
 * - chemin : cwd (WorkingDirectory=__APP_DIR__ = racine repo) — même candidat
 *   principal que `loadEndpoints` (config.ts).
 */

/** Chemin du clusters.json (cwd — le service tourne avec WorkingDirectory=racine). */
export function clustersFilePath(): string {
  return path.resolve(process.cwd(), 'clusters.json');
}

/** Lecture + validation stricte (clustersSchema) — lève si fichier absent/invalide. */
export function readClusters(file?: string): ClustersDoc {
  const f = file ?? clustersFilePath();
  if (!existsSync(f)) throw new Error(`clusters.json introuvable (${f})`);
  const parsed = clustersSchema.parse(JSON.parse(readFileSync(f, 'utf8')));
  return parsed as ClustersDoc;
}

/**
 * Écriture atomique : `<fichier>.tmp` → rename → chmod 600 (mode à la création
 * + chmod explicite après rename), avec backup `.bak` de l'ancien contenu
 * (écrasé à chaque écriture). La VALIDATION clustersSchema précède toute
 * écriture : le fichier ne devient jamais invalide.
 */
export function writeClusters(doc: ClustersDoc, file?: string): string {
  const f = file ?? clustersFilePath();
  clustersSchema.parse(doc); // garde-fou : état final valide OU rien
  const dir = path.dirname(f);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  if (existsSync(f)) {
    try {
      writeFileSync(`${f}.bak`, readFileSync(f), { mode: 0o600 });
    } catch {
      /* backup best-effort — l'écriture atomique prime */
    }
  }
  const tmp = `${f}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, f);
  return f;
}