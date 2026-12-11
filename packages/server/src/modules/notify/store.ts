import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { NotifyChannel, NotifyChannelType, NotifySmtpSettings } from '@prox4u/shared';

/**
 * Store des canaux de notification webhook (piste A1, GitHub #46) : un seul
 * fichier data/notify-channels.json (gitignoré, chmod 600), cache en mémoire +
 * écriture atomique (tmp → rename). Mêmes garanties que data/announcements.json
 * (AnnouncementStore) et data/audit-acks.json.
 *
 * Format : { version: 1, channels: NotifyChannel[] }.
 *
 * `url` peut contenir un secret (token Slack/Discord/Teams) → JAMAIS exposée en
 * clair : les routes la masquent (maskWebhookUrl) ; renvoyer le masque =
 * « inchangé » au PUT (pattern NSCA #42).
 */
interface NotifyFile {
  version: 1;
  channels: NotifyChannel[];
}

/** Entrée de création (champs gérés par le store complétés ici). */
export interface NotifyChannelInput {
  name: string;
  type: NotifyChannelType;
  url: string;
  allowPrivate: boolean;
  enabled: boolean;
  /** réglages SMTP (type 'smtp' uniquement — A2 #57). */
  smtp?: NotifySmtpSettings;
}

const TYPES: NotifyChannelType[] = ['slack', 'discord', 'teams', 'ntfy', 'generic', 'smtp'];

export class NotifyChannelStore {
  private file: NotifyFile | null = null;

  constructor(
    private filePath: string,
    private logger: Pick<Console, 'info' | 'warn' | 'error'>,
  ) {}

  /** Charge (ou crée) le fichier. Fail-fast si corrompu. Migration : champs défauts. */
  init(): void {
    if (existsSync(this.filePath)) {
      let raw: string;
      try {
        raw = readFileSync(this.filePath, 'utf8');
      } catch (err) {
        throw new Error(`data/notify-channels.json illisible : ${(err as Error).message}`);
      }
      let data: unknown;
      try {
        data = JSON.parse(raw);
      } catch (err) {
        throw new Error(`data/notify-channels.json invalide (JSON) : ${(err as Error).message}`);
      }
      const f = data as { channels?: unknown };
      if (!Array.isArray(f.channels)) {
        throw new Error('data/notify-channels.json invalide : `channels` doit être un tableau');
      }
      const channels = (f.channels as NotifyChannel[]).map((c) => this.migrate(c));
      this.file = { version: 1, channels };
      this.logger.info(`notify : ${channels.length} canal(aux) chargé(s)`);
      return;
    }
    mkdirSync(path.dirname(this.filePath), { recursive: true });
    this.file = { version: 1, channels: [] };
    this.persist();
    this.logger.info('notify : data/notify-channels.json créé (vide)');
  }

  /** Migration : complète les champs absents (fichiers créés avant A1.1). */
  private migrate(c: NotifyChannel): NotifyChannel {
    return {
      ...c,
      allowPrivate: c.allowPrivate ?? false,
      enabled: c.enabled ?? true,
      stats: c.stats ?? { sentCount: 0, failCount: 0, lastSendAt: null, lastError: null },
    };
  }

  /** Copie de tous les canaux (routes — l'URL est masquée par les routes, pas ici). */
  list(): NotifyChannel[] {
    if (!this.file) throw new Error('NotifyChannelStore non initialisé');
    return this.file.channels.map((c) => ({ ...c, stats: { ...c.stats } }));
  }

  get(id: string): NotifyChannel | undefined {
    if (!this.file) throw new Error('NotifyChannelStore non initialisé');
    const c = this.file.channels.find((x) => x.id === id);
    return c ? { ...c, stats: { ...c.stats } } : undefined;
  }

  /** Canaux par ids (fan-out du moteur) — les ids inconnus sont ignorés. */
  byIds(ids: string[]): NotifyChannel[] {
    if (!this.file) throw new Error('NotifyChannelStore non initialisé');
    return this.file.channels.filter((c) => ids.includes(c.id)).map((c) => ({ ...c, stats: { ...c.stats } }));
  }

  create(input: NotifyChannelInput): NotifyChannel {
    if (!this.file) throw new Error('NotifyChannelStore non initialisé');
    if (!TYPES.includes(input.type)) throw new Error(`type de canal inconnu : ${input.type}`);
    const now = new Date().toISOString();
    const c: NotifyChannel = {
      id: `nch_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      name: input.name,
      type: input.type,
      url: input.url,
      allowPrivate: input.allowPrivate,
      ...(input.smtp ? { smtp: input.smtp } : {}),
      enabled: input.enabled,
      stats: { sentCount: 0, failCount: 0, lastSendAt: null, lastError: null },
      createdAt: now,
      updatedAt: now,
    };
    this.file.channels.push(c);
    this.persist();
    return { ...c, stats: { ...c.stats } };
  }

  /** Patch partiel. `false` si id inconnu. */
  update(id: string, patch: Partial<Omit<NotifyChannel, 'id' | 'createdAt' | 'stats'>>): boolean {
    if (!this.file) throw new Error('NotifyChannelStore non initialisé');
    const c = this.file.channels.find((x) => x.id === id);
    if (!c) return false;
    if (patch.type && !TYPES.includes(patch.type)) throw new Error(`type de canal inconnu : ${patch.type}`);
    Object.assign(c, patch, { updatedAt: new Date().toISOString() });
    this.persist();
    return true;
  }

  remove(id: string): boolean {
    if (!this.file) throw new Error('NotifyChannelStore non initialisé');
    const i = this.file.channels.findIndex((x) => x.id === id);
    if (i < 0) return false;
    this.file.channels.splice(i, 1);
    this.persist();
    return true;
  }

  /** Met à jour les stats d'envoi (fan-out + bouton Tester). `false` si id inconnu. */
  recordResult(id: string, ok: boolean, error?: string | null): boolean {
    if (!this.file) throw new Error('NotifyChannelStore non initialisé');
    const c = this.file.channels.find((x) => x.id === id);
    if (!c) return false;
    if (ok) c.stats.sentCount += 1;
    else c.stats.failCount += 1;
    c.stats.lastSendAt = Date.now();
    c.stats.lastError = ok ? null : (error ?? null);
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