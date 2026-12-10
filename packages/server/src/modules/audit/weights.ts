import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { CHECKS_META } from '@prox4u/shared';

/**
 * Stockage des poids d'audit par check (onglet Administration « Poids d'audit ») :
 * un seul fichier data/audit-weights.json (gitignoré, chmod 600), cache en mémoire +
 * écriture atomique (tmp → rename). Mêmes garanties que data/audit-acks.json et
 * data/sensor-thresholds.json.
 *
 * Format : { "weights": { "<checkId>": nombre } }. Une clé présente ÉCRASE la
 * pénalité de sévérité pour TOUS les constats du check (runAudit) ; absente →
 * pénalité par défaut (crit −10 · warn −5 · info −1, ajustables dans audit.json).
 *
 * Le poller lit `getWeights()` à chaque tick et les fusionne avec un éventuel
 * `weights` d'audit.json (le store PRIME — c'est le réglage admin vivant, saisi
 * via l'interface). Les clés inconnues (check supprimé du catalogue) sont
 * conservées : inoffensives (runAudit ignore les clés sans constat correspondant).
 */
interface WeightsFile {
  weights: Record<string, number>;
}

/** Poids min/max acceptés (0 = constats affichés sans pénaliser le score). */
export const AUDIT_WEIGHT_MIN = 0;
export const AUDIT_WEIGHT_MAX = 100;

/** Identifiants des checks connus (catalogue CHECKS_META — source unique). */
const KNOWN_CHECK_IDS = new Set(CHECKS_META.map((c) => c.id));

export class AuditWeightsStore {
  private file: WeightsFile | null = null;

  constructor(
    private filePath: string,
    private logger: Pick<Console, 'info' | 'warn' | 'error'>,
  ) {}

  /** Charge (ou crée) le fichier. Fail-fast si corrompu. */
  init(): void {
    if (existsSync(this.filePath)) {
      let raw: string;
      try {
        raw = readFileSync(this.filePath, 'utf8');
      } catch (err) {
        throw new Error(`data/audit-weights.json illisible : ${(err as Error).message}`);
      }
      let data: unknown;
      try {
        data = JSON.parse(raw);
      } catch (err) {
        throw new Error(`data/audit-weights.json invalide (JSON) : ${(err as Error).message}`);
      }
      const f = data as { weights?: unknown };
      if (f.weights !== undefined && (typeof f.weights !== 'object' || f.weights === null || Array.isArray(f.weights))) {
        throw new Error('data/audit-weights.json invalide : `weights` doit être un objet « check → poids »');
      }
      const weights: WeightsFile['weights'] = {};
      for (const [check, v] of Object.entries((f.weights as Record<string, unknown>) ?? {})) {
        if (typeof v !== 'number' || !Number.isFinite(v)) {
          throw new Error(`data/audit-weights.json invalide : poids de « ${check} » non numérique`);
        }
        weights[check] = v;
      }
      this.file = { weights };
      this.logger.info(`audit-weights : ${Object.keys(weights).length} poids personnalisé(s) chargé(s)`);
      return;
    }
    mkdirSync(path.dirname(this.filePath), { recursive: true });
    this.file = { weights: {} };
    this.persist();
    this.logger.info('audit-weights : data/audit-weights.json créé (vide — pénalités de sévérité partout)');
  }

  /** Copie des poids personnalisés courants (jamais la référence interne). */
  getWeights(): Record<string, number> {
    if (!this.file) throw new Error('AuditWeightsStore non initialisé');
    return { ...this.file.weights };
  }

  /** Remplace l'ensemble des poids (déjà validés côté routes). Écriture atomique. */
  setWeights(weights: Record<string, number>): Record<string, number> {
    if (!this.file) throw new Error('AuditWeightsStore non initialisé');
    this.file.weights = { ...weights };
    this.persist();
    return this.getWeights();
  }

  /** Retire le poids d'un check (retour à la pénalité de sévérité). `true` si la clé existait. */
  deleteWeight(check: string): boolean {
    if (!this.file) throw new Error('AuditWeightsStore non initialisé');
    if (!(check in this.file.weights)) return false;
    delete this.file.weights[check];
    this.persist();
    return true;
  }

  /** Efface tous les poids (retour aux pénalités de sévérité partout). */
  clearAll(): void {
    if (!this.file) throw new Error('AuditWeightsStore non initialisé');
    this.file.weights = {};
    this.persist();
  }

  /** Écriture atomique : tmp + rename, permissions 600. */
  private persist(): void {
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.file, null, 2));
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.filePath);
  }
}

/**
 * Valide la charge PUT `{ weights }` (onglet Administration) : objet, clés =
 * identifiants de checks connus (CHECKS_META), valeurs numériques finies dans
 * [AUDIT_WEIGHT_MIN, AUDIT_WEIGHT_MAX]. Les chaînes numériques sont acceptées
 * (saisie formulaire) puis converties. Renvoie le jeu validé ou une erreur
 * explicite (code + message) — le store ne connaît pas le catalogue, la
 * validation vit ici (testée).
 */
export function parseAuditWeightsPayload(
  body: unknown,
): { ok: true; weights: Record<string, number> } | { ok: false; code: string; message: string } {
  const w = (body as { weights?: unknown } | null | undefined)?.weights;
  if (!w || typeof w !== 'object' || Array.isArray(w)) {
    return { ok: false, code: 'bad-weights', message: '`weights` doit être un objet « check → poids »' };
  }
  const out: Record<string, number> = {};
  for (const [check, raw] of Object.entries(w as Record<string, unknown>)) {
    if (!KNOWN_CHECK_IDS.has(check)) {
      return { ok: false, code: 'unknown-check', message: `check inconnu : ${check}` };
    }
    const v = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < AUDIT_WEIGHT_MIN || v > AUDIT_WEIGHT_MAX) {
      return {
        ok: false,
        code: 'bad-value',
        message: `poids invalide pour « ${check} » : nombre fini entre ${AUDIT_WEIGHT_MIN} et ${AUDIT_WEIGHT_MAX}`,
      };
    }
    out[check] = v;
  }
  return { ok: true, weights: out };
}