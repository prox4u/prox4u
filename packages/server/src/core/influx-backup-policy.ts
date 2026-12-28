import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, statfsSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { normalizeBackupPolicy, type BackupPolicyEntry } from '@prox4u/shared';

/**
 * INF-E (plan 54 — spec 07 §E/I6) — politique de sauvegarde InfluxDB :
 * store local des entrées par base + helpers du worker (K2).
 *
 * `InfluxBackupPolicyStore` : `data/influx-backup-policy.json` = LISTE D'ENTRÉES
 * (format partagé {@link BackupPolicyEntry} — validation via
 * `normalizeBackupPolicy` du barrel shared). Mêmes garanties que
 * `InfluxBackupConfigStore` (`core/influx-auto-backup.ts`) : cache mémoire +
 * écriture ATOMIQUE tmp → rename + chmod 600 ; corrompu/invalide = FAIL-FAST
 * au `init()`. Une base AVEC entrée est planifiée par sa politique (exclue du
 * cycle global — pas de double sauvegarde, D2) ; SANS entrée = intervalle
 * global (`data/influx-backup.json`, sémantique inchangée).
 *
 * Helpers worker (K2 — « planifications, rétention, balayages ») :
 * - {@link statfsFreeBytes} — espace libre du système de fichiers (garde disque D8) ;
 * - {@link diskGuardBytes} — seuil de la garde : max(2 GiB, 1,25 × dernière
 *   sauvegarde du groupe, défaut 200 MiB) ;
 * - {@link sweepStaleParts} — balayage des `.part` orphelins au démarrage (D11 :
 *   un hard kill peut laisser un fichier tronqué ; APRÈS la récupération K10).
 */

// ---------------------------------------------------------------------------
// Store — data/influx-backup-policy.json (gitignoré, atomique, fail-fast)
// ---------------------------------------------------------------------------

export class InfluxBackupPolicyStore {
  private entries: BackupPolicyEntry[] = [];

  constructor(
    private filePath: string,
    private logger: Pick<Console, 'info' | 'warn' | 'error'>,
  ) {}

  /** Charge (ou crée vide). Fail-fast si le fichier est corrompu/invalide. */
  init(): void {
    if (existsSync(this.filePath)) {
      let raw: string;
      try {
        raw = readFileSync(this.filePath, 'utf8');
      } catch (err) {
        throw new Error(`data/influx-backup-policy.json illisible : ${(err as Error).message}`);
      }
      let data: unknown;
      try {
        data = JSON.parse(raw);
      } catch {
        throw new Error('data/influx-backup-policy.json invalide (JSON)');
      }
      const norm = normalizeBackupPolicy(data);
      if ('error' in norm) {
        throw new Error(`data/influx-backup-policy.json invalide : ${norm.error}`);
      }
      this.entries = norm.entries;
      this.logger.info(
        `politique de sauvegarde InfluxDB : ${this.entries.length} entrée(s) par base chargée(s) (data/influx-backup-policy.json)`,
      );
      return;
    }
    mkdirSync(path.dirname(this.filePath), { recursive: true });
    this.persist();
    this.logger.info('politique de sauvegarde InfluxDB : data/influx-backup-policy.json créé (vide — intervalle global)');
  }

  /** Entrées courantes (COPIES — l'appelant ne peut pas muter le cache). */
  get(): BackupPolicyEntry[] {
    return this.entries.map((e) => ({
      ...e,
      ...(e.keep ? { keep: { ...e.keep } } : {}),
      ...(e.tables ? { tables: [...e.tables] } : {}),
    }));
  }

  /** Remplace les entrées (PUT admin — déjà normalisées) + persiste. */
  set(entries: BackupPolicyEntry[]): void {
    this.entries = entries;
    this.persist();
  }

  /** Chemin du fichier (exposé par la route admin — pattern config/health-backup). */
  getPath(): string {
    return this.filePath;
  }

  private persist(): void {
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(this.entries, null, 2)}\n`, 'utf8');
    try {
      chmodSync(tmp, 0o600);
    } catch {
      // best-effort (filesystem sans chmod) — le contenu reste gitignoré via data/
    }
    renameSync(tmp, this.filePath);
  }
}

// ---------------------------------------------------------------------------
// Helpers worker (K2) — garde disque (D8) + balayage .part (D11)
// ---------------------------------------------------------------------------

/** Espace LIBRE (octets) du système de fichiers de `dir` — null si impossible. */
export function statfsFreeBytes(dir: string): number | null {
  try {
    const s = statfsSync(dir);
    // `bavail` = blocs libres pour un utilisateur non privilégié (fidèle au
    // point de vue du process prox4u) — jamais négatif.
    return Math.max(0, Number(s.bavail)) * Number(s.bsize);
  } catch {
    return null;
  }
}

/**
 * Seuil de la garde disque (D8) : `max(2 GiB, 1,25 × taille de la dernière
 * sauvegarde du groupe)` — défaut 200 MiB quand le groupe n'a jamais été
 * sauvegardé (estimation prudente). En dessous → le groupe est SAUTÉ (pas de
 * tâche en échec — pas de spam), avec backoff.
 */
export function diskGuardBytes(lastBackupSize: number | undefined): number {
  const GiB = 1024 * 1024 * 1024;
  const base = lastBackupSize != null && lastBackupSize > 0 ? Math.ceil(lastBackupSize * 1.25) : 200 * 1024 * 1024;
  return Math.max(2 * GiB, base);
}

/**
 * Balayage des `.part` orphelins au démarrage worker (D11) : supprime les
 * `*.part` de `backupDir` ÂGES de plus de `maxAgeMs` (défaut 10 min — conservateur,
 * jamais un fichier récent) + log par fichier. Un hard kill peut laisser un
 * fichier tronqué (le fix `0f6725b` ne couvre que les chemins d'erreur propres).
 * Dossier absent / fichier disparu entre-temps → silencieux. Retourne le nb supprimé.
 */
export function sweepStaleParts(
  backupDir: string,
  logger: Pick<Console, 'info' | 'warn'>,
  maxAgeMs = 10 * 60_000,
): number {
  let entries: string[];
  try {
    entries = readdirSync(backupDir);
  } catch {
    return 0;
  }
  const now = Date.now();
  let removed = 0;
  for (const f of entries) {
    if (!f.endsWith('.part')) continue;
    const full = path.join(backupDir, f);
    try {
      const st = statSync(full);
      if (!st.isFile()) continue;
      const ageMs = now - st.mtimeMs;
      if (ageMs < maxAgeMs) continue; // récent — on ne touche à rien
      unlinkSync(full);
      removed++;
      logger.info(`sauvegarde auto InfluxDB : .part orphelin supprimé (${f}, âge ${Math.round(ageMs / 60_000)} min)`);
    } catch {
      // disparu entre-temps / illisible — silencieux (best-effort)
    }
  }
  return removed;
}