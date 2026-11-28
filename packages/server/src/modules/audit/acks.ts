import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { AuditAck } from '@prox4u/shared';

/**
 * Stockage des « acknowledged » d'audit (écarts connus/acceptés) : un seul
 * fichier data/audit-acks.json (gitignoré, chmod 600), cache en mémoire +
 * écriture atomique (tmp → rename). Mêmes garanties que
 * data/sensor-thresholds.json (SensorThresholdStore).
 *
 * Format : { "acks": { "<clé stable (auditAckKey)>": { "ackedBy", "ackedAt" } } }.
 *
 * L'ack est GLOBAL (partagé par tous les users) : c'est une décision
 * opérationnelle « on accepte cet écart », et le score d'audit est commun
 * (snapshot WS). Le poller lit `list()` à chaque tick et le passe à
 * runAudit (shared) — les constats ackés sont retirés du score et rendus
 * dans `snapshot.audit.acknowledged`.
 *
 * Les clés orphelines (constat disparu) sont conservées : inoffensives, et si
 * le constat réapparaît il est re-acké automatiquement (cohérent avec « écart
 * connu »).
 */
interface AckFile {
  acks: Record<string, { ackedBy: string; ackedAt: string }>;
}

export class AuditAckStore {
  private file: AckFile | null = null;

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
        throw new Error(`data/audit-acks.json illisible : ${(err as Error).message}`);
      }
      let data: unknown;
      try {
        data = JSON.parse(raw);
      } catch (err) {
        throw new Error(`data/audit-acks.json invalide (JSON) : ${(err as Error).message}`);
      }
      const f = data as { acks?: unknown };
      if (f.acks !== undefined && (typeof f.acks !== 'object' || f.acks === null || Array.isArray(f.acks))) {
        throw new Error('data/audit-acks.json invalide : `acks` doit être un objet « clé → { ackedBy, ackedAt } »');
      }
      const acks: AckFile['acks'] = {};
      for (const [key, v] of Object.entries((f.acks as Record<string, unknown>) ?? {})) {
        const e = v as { ackedBy?: unknown; ackedAt?: unknown };
        if (typeof e?.ackedBy !== 'string' || typeof e.ackedAt !== 'string') {
          throw new Error(`data/audit-acks.json invalide : entrée « ${key} » sans ackedBy/ackedAt string`);
        }
        acks[key] = { ackedBy: e.ackedBy, ackedAt: e.ackedAt };
      }
      this.file = { acks };
      this.logger.info(`audit-acks : ${Object.keys(acks).length} acknowledged(s) chargé(s)`);
      return;
    }
    mkdirSync(path.dirname(this.filePath), { recursive: true });
    this.file = { acks: {} };
    this.persist();
    this.logger.info('audit-acks : data/audit-acks.json créé (vide)');
  }

  /** Copie des acknowledged courants (jamais la référence interne). */
  list(): AuditAck[] {
    if (!this.file) throw new Error('AuditAckStore non initialisé');
    return Object.entries(this.file.acks).map(([key, v]) => ({ key, ...v }));
  }

  /** Un ack existe-t-il pour cette clé ? */
  has(key: string): boolean {
    if (!this.file) throw new Error('AuditAckStore non initialisé');
    return key in this.file.acks;
  }

  /** Ack une clé (idempotent — re-ack met à jour qui/quand). Écriture atomique. */
  ack(key: string, by: string): AuditAck {
    if (!this.file) throw new Error('AuditAckStore non initialisé');
    const entry = { ackedBy: by, ackedAt: new Date().toISOString() };
    this.file.acks[key] = entry;
    this.persist();
    return { key, ...entry };
  }

  /** Retire un ack. `true` si la clé existait. */
  unack(key: string): boolean {
    if (!this.file) throw new Error('AuditAckStore non initialisé');
    if (!(key in this.file.acks)) return false;
    delete this.file.acks[key];
    this.persist();
    return true;
  }

  /** Efface tous les acknowledged. */
  clear(): void {
    if (!this.file) throw new Error('AuditAckStore non initialisé');
    this.file.acks = {};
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
