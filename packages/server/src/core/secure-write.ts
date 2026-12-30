import { existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Backup « avant écriture » avec HISTORIQUE horodaté — partagé par
 * `endpointsadmin/write.ts` (clusters.json) et `envadmin/envfile.ts` (.env) :
 * les DEUX fichiers contiennent des SECRETS, chaque écriture admin (ou sync
 * auto topologysync) doit rester réversible sur plusieurs générations.
 *
 * Par écriture (best-effort — jamais bloquant) :
 * - `<fichier>.bak`      : génération précédente immédiate (écrasée — contrat
 *   historique conservé, référencé par l'UI et le kit) ;
 * - `<fichier>.bak-<ts>` : copie horodatée (ISO, `:`/`.` → `-`), collision →
 *   suffixe `-2`, `-3`… ;
 * - rétention : les KEEP derniers `.bak-<ts>` (plus vieux purgés).
 *
 * Gitignore : `clusters.json.bak*` (plan 73) + `.env.bak*` (plan 74) couvrent
 * les deux formes — vérifié par `git check-ignore`.
 */
const KEEP = 7;

function pruneBackups(file: string): void {
  const dir = path.dirname(file);
  const base = path.basename(file);
  try {
    const olds = readdirSync(dir)
      .filter((f) => f.startsWith(`${base}.bak-`))
      .map((f) => ({ f, m: statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.m - a.m)
      .slice(KEEP)
      .map((x) => x.f);
    for (const f of olds) rmSync(path.join(dir, f), { force: true });
  } catch {
    /* best-effort */
  }
}

/** Backup avant écriture de `file` : `.bak` + `.bak-<ts>` (rétention KEEP). */
export function backupBeforeWrite(file: string): void {
  if (!existsSync(file)) return;
  try {
    const content = readFileSync(file);
    writeFileSync(`${file}.bak`, content, { mode: 0o600 });
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    let name = `${file}.bak-${ts}`;
    let n = 2;
    while (existsSync(name)) name = `${file}.bak-${ts}-${n++}`;
    writeFileSync(name, content, { mode: 0o600 });
    pruneBackups(file);
  } catch {
    /* best-effort — l'écriture atomique prime */
  }
}