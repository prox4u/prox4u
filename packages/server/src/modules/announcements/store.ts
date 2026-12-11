import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Announcement, AnnouncementTarget } from '@prox4u/shared';

/**
 * Store des annonces in-app (bannières — piste G8, GitHub #45) : un seul
 * fichier data/announcements.json (gitignoré, chmod 600), cache en mémoire +
 * écriture atomique (tmp → rename). Mêmes garanties que data/audit-acks.json
 * (AuditAckStore) et data/sensor-thresholds.json.
 *
 * Format : { "announcements": [ Announcement… ] }.
 *
 * Ciblage (`AnnouncementTarget`) : 'all' (tout le monde) · 'roles' (rôles
 * destinataires) · 'groups' (ids de groupes). Une annonce n'est visible que si
 * `active`, non expirée, ciblée sur l'utilisateur ET (si `ackRequired`) pas
 * encore accusée réception par lui.
 */
interface AnnouncementFile {
  announcements: Announcement[];
}

/** Utilisateur courant tel que vu par le guard (id + rôle + groupes). */
export interface AnnouncementViewer {
  id: string;
  role: string;
  groupIds: string[];
}

/** Une annonce est-elle visible pour ce viewer à l'instant `now` ? */
export function announcementVisibleFor(a: Announcement, viewer: AnnouncementViewer, now: number = Date.now()): boolean {
  if (!a.active) return false;
  if (a.expiresAt != null && a.expiresAt <= now) return false;
  if (a.ackRequired && a.acknowledgedBy.includes(viewer.id)) return false;
  switch (a.target.mode) {
    case 'all':
      return true;
    case 'roles':
      return (a.target.roles ?? []).includes(viewer.role);
    case 'groups':
      return (a.target.groupIds ?? []).some((gid) => viewer.groupIds.includes(gid));
  }
}

export class AnnouncementStore {
  private file: AnnouncementFile | null = null;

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
        throw new Error(`data/announcements.json illisible : ${(err as Error).message}`);
      }
      let data: unknown;
      try {
        data = JSON.parse(raw);
      } catch (err) {
        throw new Error(`data/announcements.json invalide (JSON) : ${(err as Error).message}`);
      }
      const f = data as { announcements?: unknown };
      if (!Array.isArray(f.announcements)) {
        throw new Error('data/announcements.json invalide : `announcements` doit être un tableau');
      }
      this.file = { announcements: f.announcements as Announcement[] };
      this.logger.info(`announcements : ${this.file.announcements.length} annonce(s) chargée(s)`);
      return;
    }
    mkdirSync(path.dirname(this.filePath), { recursive: true });
    this.file = { announcements: [] };
    this.persist();
    this.logger.info('announcements : data/announcements.json créé (vide)');
  }

  /** Copie de toutes les annonces (admin — y compris inactives/expirées). */
  list(): Announcement[] {
    if (!this.file) throw new Error('AnnouncementStore non initialisé');
    return this.file.announcements.map((a) => ({ ...a, acknowledgedBy: [...a.acknowledgedBy] }));
  }

  get(id: string): Announcement | undefined {
    if (!this.file) throw new Error('AnnouncementStore non initialisé');
    const a = this.file.announcements.find((x) => x.id === id);
    return a ? { ...a, acknowledgedBy: [...a.acknowledgedBy] } : undefined;
  }

  /** Annonces visibles pour un viewer à l'instant `now` (routes user). */
  visibleFor(viewer: AnnouncementViewer, now: number = Date.now()): Announcement[] {
    if (!this.file) throw new Error('AnnouncementStore non initialisé');
    return this.file.announcements
      .filter((a) => announcementVisibleFor(a, viewer, now))
      .map((a) => ({ ...a, acknowledgedBy: [...a.acknowledgedBy] }));
  }

  create(input: Omit<Announcement, 'id' | 'createdAt' | 'acknowledgedBy'> & { id?: string }): Announcement {
    if (!this.file) throw new Error('AnnouncementStore non initialisé');
    const a: Announcement = {
      ...input,
      id: input.id ?? `ann_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      createdAt: new Date().toISOString(),
      acknowledgedBy: [],
    };
    this.file.announcements.push(a);
    this.persist();
    return { ...a, acknowledgedBy: [...a.acknowledgedBy] };
  }

  /** Patch partiel (textes, ciblage, expiration, ack requis, active). `false` si id inconnu. */
  update(id: string, patch: Partial<Omit<Announcement, 'id' | 'createdAt' | 'acknowledgedBy'>>): boolean {
    if (!this.file) throw new Error('AnnouncementStore non initialisé');
    const a = this.file.announcements.find((x) => x.id === id);
    if (!a) return false;
    Object.assign(a, patch);
    this.persist();
    return true;
  }

  remove(id: string): boolean {
    if (!this.file) throw new Error('AnnouncementStore non initialisé');
    const i = this.file.announcements.findIndex((x) => x.id === id);
    if (i < 0) return false;
    this.file.announcements.splice(i, 1);
    this.persist();
    return true;
  }

  /** Accusé de lecture (idempotent). `false` si id inconnu. */
  ack(id: string, userId: string): boolean {
    if (!this.file) throw new Error('AnnouncementStore non initialisé');
    const a = this.file.announcements.find((x) => x.id === id);
    if (!a) return false;
    if (!a.acknowledgedBy.includes(userId)) a.acknowledgedBy.push(userId);
    this.persist();
    return true;
  }

  /** Écriture atomique : tmp + rename, permissions 600. */
  private persist(): void {
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.file, null, 2));
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.filePath);
  }
}

export type { AnnouncementTarget };