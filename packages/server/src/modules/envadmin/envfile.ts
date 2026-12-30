import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Plan 74 — IO du fichier `.env` pour le module admin.
 *
 * MÊME politique que `endpointsadmin/write.ts` (clusters.json) : lecture
 * best-effort (fichier absent = '' — le premier PUT le crée), écriture
 * ATOMIQUE (tmp + rename) + backup `.bak` (un seul, écrasé) + chmod 600.
 * Chemin : cwd (WorkingDirectory=racine du repo — même candidat que
 * `loadEnvFile` du boot, cf. core/config.ts).
 */

/** Chemin du .env (cwd — le service tourne avec WorkingDirectory=racine). */
export function envFilePath(): string {
  return path.resolve(process.cwd(), '.env');
}

/** Lecture du .env — absent → '' (le premier PUT le crée). */
export function readEnvFile(): string {
  const f = envFilePath();
  return existsSync(f) ? readFileSync(f, 'utf8') : '';
}

/** Écriture atomique : tmp → rename → chmod 600, backup `.bak` best-effort. */
export function writeEnvFile(content: string): string {
  const f = envFilePath();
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
  writeFileSync(tmp, content, { mode: 0o600 });
  renameSync(tmp, f);
  return f;
}