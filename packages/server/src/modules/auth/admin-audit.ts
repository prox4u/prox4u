import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import {
  AUDIT_GENESIS,
  canonicalAuditLine,
  type AdminAuditActor,
  type AdminAuditAnchorStatus,
  type AdminAuditEntry,
  type AdminAuditTamperedLine,
  type AdminAuditVerifyReport,
} from '@prox4u/shared';

/**
 * Journal d'audit des actions d'administration : fichier JSONL append-only
 * (data/admin-audit.jsonl, chmod 600). Une entrée JSON par ligne.
 *
 * Append-only = pas de read-modify-write : une écriture ne peut pas écraser une
 * entrée concurrente. Rétention : au-delà de MAX_ENTRIES, les entrées les plus
 * anciennes sont tronquées (rotation simple en réécrivant la queue).
 *
 * Les mots de passe ne sont JAMAIS tracés — seule l'action et ses métadonnées.
 *
 * Intégrité cryptographique (issue #15) : quand une clé HMAC est configurée
 * (AUDIT_HMAC_KEY, injectée au constructeur), chaque entrée appendée est
 * signée — `sig` = HMAC-SHA256 de la ligne canonique (champs couverts : t,
 * actor, action, target, details, seq) + chaînage `prev` = SHA-256 de la ligne
 * canonique précédente (ou GENESIS en tête) + une ANCRE signée
 * (data/admin-audit.anchor.json, best-effort) qui borne le fichier. La
 * vérification (`verify()`, route GET /api/admin/audit/verify) re-parcoursit
 * le fichier et classe chaque ligne : valide / legacy (non signée) / altérée
 * (signature ou chaîne) / corrompue, et signale la troncature.
 *
 * Choix de conception :
 * - HMAC par ligne AUTONOME (pas de numéros de ligne) : la rotation réécrit le
 *   fichier, les offsets ne sont pas stables.
 * - `prev` chainé sur le hash CANONIQUE (pas la ligne brute) : le re-marquage
 *   GENESIS de la tête après rotation ne casse pas la chaîne (prev n'est pas
 *   couvert par sig, et le hash canonique de la tête ne change pas).
 * - Clé absente → comportement legacy STRICTEMENT inchangé (entrées non
 *   signées, append best-effort, lignes corrompues ignorées à la lecture).
 * - L'append (et l'ancre) ne lève JAMAIS : un journal plein/droits ne doit pas
 *   faire échouer l'action admin.
 */

const MAX_ENTRIES = 20_000;

function sha256Hex(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

function hmacHex(key: string, s: string): string {
  return createHmac('sha256', key).update(s, 'utf8').digest('hex');
}

/** Comparaison de signatures en temps constant (pas de fuite par timing). */
function sigEquals(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  try {
    return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
  } catch {
    return false;
  }
}

/** Payload canonique de l'ancre (ordre fixe — recomputé à la vérification). */
function canonicalAnchor(lastSeq: number, lastChainHash: string, count: number): string {
  return JSON.stringify({ lastSeq, lastChainHash, count });
}

interface ParsedLine {
  /** N° de ligne dans le fichier (1-based, lignes vides ignorées). */
  line: number;
  raw: string;
  /** Objet parsé — undefined si JSON invalide (ligne corrompue). */
  obj?: AdminAuditEntry;
}

export class AdminAuditStore {
  constructor(
    private filePath: string,
    private logger: Pick<Console, 'info' | 'warn' | 'error'>,
    /** Plafond d'entrées (défaut 20 000) — injectable pour les tests. */
    private maxEntries: number = MAX_ENTRIES,
    /** Clé HMAC de signature (AUDIT_HMAC_KEY) — vide = journal non signé (legacy). */
    private signingKey: string = '',
  ) {}

  /** Crée le fichier vide (chmod 600) s'il n'existe pas. Idempotent. */
  init(): void {
    if (existsSync(this.filePath)) return;
    mkdirSync(path.dirname(this.filePath), { recursive: true });
    writeFileSync(this.filePath, '');
    chmodSync(this.filePath, 0o600);
  }

  /**
   * Ajoute une entrée au journal. `target`/`details` optionnels. Ne lève pas
   * d'exception sur une erreur d'écriture (un journal plein/droits ne doit pas
   * faire échouer l'action admin) — loggue en warning.
   */
  append(actor: AdminAuditActor, action: string, target?: string, details?: Record<string, unknown>): void {
    const entry: AdminAuditEntry = {
      t: new Date().toISOString(),
      actor,
      action,
      ...(target !== undefined ? { target } : {}),
      ...(details ? { details } : {}),
    };
    try {
      const line = this.keyOn() ? this.signEntry(entry) : entry;
      appendFileSync(this.filePath, JSON.stringify(line) + '\n', { mode: 0o600 });
      this.enforceCap();
      if (this.keyOn()) this.writeAnchor();
    } catch (err) {
      this.logger.warn(`admin-audit : écriture du journal impossible — ${(err as Error).message}`);
    }
  }

  /** Rétention : au-delà de MAX_ENTRIES, conserve les entrées les plus récentes. */
  private enforceCap(): void {
    if (!existsSync(this.filePath)) return;
    const lines = this.readLines();
    if (lines.length <= this.maxEntries) return;
    const kept = lines.slice(-this.maxEntries);
    // Rotation = troncature LÉGITIME de la tête : une ligne signée conservée en
    // tête porte un `prev` qui pointe sur une ligne jetée — on la re-marque
    // GENESIS pour que verify() ne la lise pas comme une suppression. Sans
    // effet sur `sig` (prev exclu du champ couvert) ni sur la chaîne (le hash
    // canonique de la tête ne change pas — prev chainé dessus, pas la ligne brute).
    if (this.keyOn()) this.markGenesisHead(kept);
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, kept.join('\n') + '\n');
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.filePath);
    this.logger.info(`admin-audit : journal tronqué aux ${this.maxEntries} entrées les plus récentes`);
  }

  /** Lit toutes les entrées (ordre chronologique, plus ancien d'abord). */
  readAll(): AdminAuditEntry[] {
    return this.parseLines()
      .filter((p) => p.obj !== undefined)
      .map((p) => p.obj as AdminAuditEntry);
  }

  /**
   * Vérifie l'intégrité du journal (issue #15) : re-parcoursit chaque ligne,
   * recompute le HMAC des lignes signées, vérifie le chaînage `prev`
   * (GENESIS en tête), et l'ancre signée (borne contre la troncature).
   * LECTURE SEULE — ne modifie jamais le journal.
   */
  verify(): AdminAuditVerifyReport {
    const keyAvailable = this.keyOn();
    const parsed = this.parseLines();
    let corrupt = 0;
    const signedLines: ParsedLine[] = [];
    let legacy = 0;
    for (const p of parsed) {
      if (p.obj === undefined) {
        corrupt++;
        continue;
      }
      if (typeof p.obj.sig === 'string' && p.obj.sig.length > 0) signedLines.push(p);
      else legacy++;
    }

    const tampered: AdminAuditTamperedLine[] = [];
    let valid = 0;
    let truncated = false;

    if (keyAvailable) {
      // Chaînage : la première ligne signée du fichier porte prev = GENESIS
      // (ou a été re-marquée GENESIS par une rotation légitime) ; chaque
      // suivante chainé sur le hash canonique de la précédente.
      let prevCanonical: string | null = null;
      for (const p of signedLines) {
        const obj = p.obj as AdminAuditEntry;
        const canonical = canonicalAuditLine(obj);
        const expectedSig = hmacHex(this.signingKey, canonical);
        const expectedPrev = prevCanonical === null ? AUDIT_GENESIS : sha256Hex(prevCanonical);
        const sigOk = sigEquals(typeof obj.sig === 'string' ? obj.sig : '', expectedSig);
        const chainOk = obj.prev === expectedPrev;
        if (!sigOk) tampered.push({ line: p.line, ...(obj.seq !== undefined ? { seq: obj.seq } : {}), reason: 'signature' });
        if (!chainOk) {
          tampered.push({ line: p.line, ...(obj.seq !== undefined ? { seq: obj.seq } : {}), reason: 'chain' });
          truncated = true;
        }
        if (sigOk && chainOk) valid++;
        // La chaîne continue depuis la ligne TELLE QUE STOCKÉE (même altérée) :
        // une ligne modifiée casse aussi le prev de la suivante — les deux faits
        // sont rapportés, aucun n'est masqué.
        prevCanonical = canonical;
      }
    }

    const anchor = this.anchorCheck(signedLines);

    return {
      keyAvailable,
      total: signedLines.length + legacy,
      corrupt,
      signed: signedLines.length,
      legacy,
      valid,
      tampered,
      // Chaîne rompue (suppression/insertion au milieu) OU ancre désynchronisée
      // (troncature tête/file — le chaînage seul ne la couvre pas).
      truncated: truncated || anchor.mismatch,
      anchor: anchor.status,
    };
  }

  // --- internals ------------------------------------------------------------

  private keyOn(): boolean {
    return this.signingKey.length > 0;
  }

  /** Fichier de l'ancre signée : même dossier, suffixe .anchor.json. */
  private anchorFile(): string {
    return this.filePath.replace(/\.jsonl$/, '') + '.anchor.json';
  }

  /** Lignes non vides du fichier (brutes). */
  private readLines(): string[] {
    if (!existsSync(this.filePath)) return [];
    return readFileSync(this.filePath, 'utf8')
      .split('\n')
      .filter((l) => l.length > 0);
  }

  /** Lignes parsées avec leur n° de fichier (1-based) ; obj undefined si corrompu. */
  private parseLines(): ParsedLine[] {
    return this.readLines().map((raw, i) => {
      try {
        return { line: i + 1, raw, obj: JSON.parse(raw) as AdminAuditEntry };
      } catch {
        return { line: i + 1, raw };
      }
    });
  }

  /** Dernière ligne signée du fichier (pour chaîner le prochain append). */
  private findLastSigned(parsed: ParsedLine[]): { raw: string; obj: AdminAuditEntry } | null {
    for (let i = parsed.length - 1; i >= 0; i--) {
      const p = parsed[i];
      if (p.obj && typeof p.obj.sig === 'string' && p.obj.sig.length > 0) return { raw: p.raw, obj: p.obj };
    }
    return null;
  }

  /** Signe une entrée : seq (dernier + 1), prev (hash canonique du précédent ou GENESIS), sig. */
  private signEntry(entry: AdminAuditEntry): AdminAuditEntry {
    const last = this.findLastSigned(this.parseLines());
    const seq = (typeof last?.obj.seq === 'number' ? last.obj.seq : 0) + 1;
    const prev = last ? sha256Hex(canonicalAuditLine(last.obj)) : AUDIT_GENESIS;
    const base: AdminAuditEntry = { ...entry, seq, prev };
    return { ...base, sig: hmacHex(this.signingKey, canonicalAuditLine(base)) };
  }

  /** Re-marque GENESIS la tête conservée après rotation (si elle est signée). */
  private markGenesisHead(kept: string[]): void {
    if (kept.length === 0) return;
    try {
      const obj = JSON.parse(kept[0]) as AdminAuditEntry;
      if (obj && typeof obj === 'object' && typeof obj.sig === 'string' && obj.sig.length > 0) {
        kept[0] = JSON.stringify({ ...obj, prev: AUDIT_GENESIS });
      }
    } catch {
      // tête corrompue : laissée telle quelle (comptée corrupt à la vérification)
    }
  }

  /**
   * Ancre signée (best-effort) : { lastSeq, lastChainHash, count } + HMAC.
   * Écrit après chaque append signé (et donc après la rotation éventuelle).
   * Sans ancre valide, la troncature TÊTE/FILE n'est pas détectable (le
   * chaînage seul la couvre pour le MILIEU) — limitation documentée.
   */
  private writeAnchor(): void {
    if (!this.keyOn()) return;
    const signed = this.parseLines().filter((p) => p.obj && typeof p.obj.sig === 'string' && p.obj.sig.length > 0);
    const last = signed[signed.length - 1];
    if (!last?.obj) return; // aucune ligne signée → rien à ancrer
    const lastObj = last.obj;
    const payload = {
      lastSeq: typeof lastObj.seq === 'number' ? lastObj.seq : 0,
      lastChainHash: sha256Hex(canonicalAuditLine(lastObj)),
      count: signed.length,
    };
    const doc = {
      version: 1,
      updatedAt: new Date().toISOString(),
      ...payload,
      sig: hmacHex(this.signingKey, canonicalAnchor(payload.lastSeq, payload.lastChainHash, payload.count)),
    };
    const tmp = `${this.anchorFile()}.tmp`;
    writeFileSync(tmp, JSON.stringify(doc) + '\n', { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.anchorFile());
  }

  /**
   * État de l'ancre signée (lecture seule) : `status` pour le rapport,
   * `mismatch` = ancre valide mais désynchronisée → troncature de la fin du
   * journal (suppression/insertion en file). Une ancre absente ('missing') ou
   * illisible ('tampered') n'est PAS traitée comme une troncature — signalée
   * telle quelle dans le rapport.
   */
  private anchorCheck(signedLines: ParsedLine[]): { status: AdminAuditAnchorStatus; mismatch: boolean } {
    if (!this.keyOn() || signedLines.length === 0) return { status: 'unchecked', mismatch: false };
    const file = this.anchorFile();
    if (!existsSync(file)) return { status: 'missing', mismatch: false };
    let doc: { lastSeq?: unknown; lastChainHash?: unknown; count?: unknown; sig?: unknown };
    try {
      doc = JSON.parse(readFileSync(file, 'utf8')) as typeof doc;
    } catch {
      return { status: 'tampered', mismatch: false };
    }
    const last = signedLines[signedLines.length - 1];
    const lastObj = last.obj as AdminAuditEntry;
    // 1. L'ancre est-elle INTACTE ? Sa signature porte son propre payload
    //    (pas l'état courant du journal) : une troncature qui laisse l'ancre
    //    seules ne la casse pas → 'mismatch' plus bas, pas 'tampered'.
    if (
      typeof doc.sig !== 'string' ||
      typeof doc.lastSeq !== 'number' ||
      typeof doc.lastChainHash !== 'string' ||
      typeof doc.count !== 'number'
    ) {
      return { status: 'tampered', mismatch: false };
    }
    const ownSig = hmacHex(this.signingKey, canonicalAnchor(doc.lastSeq, doc.lastChainHash, doc.count));
    if (!sigEquals(doc.sig, ownSig)) return { status: 'tampered', mismatch: false };
    // 2. L'ancre intacte décrit-elle toujours l'état courant du journal ?
    const expected = {
      lastSeq: typeof lastObj.seq === 'number' ? lastObj.seq : 0,
      lastChainHash: sha256Hex(canonicalAuditLine(lastObj)),
      count: signedLines.length,
    };
    if (doc.lastSeq === expected.lastSeq && doc.lastChainHash === expected.lastChainHash && doc.count === expected.count) {
      return { status: 'ok', mismatch: false };
    }
    return { status: 'mismatch', mismatch: true };
  }
}
