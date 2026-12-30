/**
 * Plan 74 (lot ③ du plan 73) — mutations PURSES du fichier `.env` :
 * merge LIGNE À LIGNE (commentaires, ordre et lignes non patchées JAMAIS
 * touchés), écriture atomicité/garde-fous côté IO (`envfile.ts`).
 *
 * Invariants :
 * - valeur vide/Blanc → CONSERVÉE (write-only : on ne devine jamais une
 *   suppression de valeur) ;
 * - clé inconnue du catalogue (ENV_KEYS) → refus (allowlist explicite — pas
 *   de pollution du .env par une faute de frappe) ;
 * - valeur avec saut de ligne / NUL → refus (casserait le format) ;
 * - clés existantes → ligne REMPLACÉE ; absentes → AJOUTÉES en fin de fichier.
 */
import { ENV_KEYS } from './keys.js';

export interface EnvMergeResult {
  content: string;
  /** clés dont la ligne a été REMPLACÉE */
  updated: string[];
  /** clés AJOUTÉES en fin de fichier */
  added: string[];
}

const LINE_RE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/;

/** Clés définies dans le contenu du fichier (état « défini / absent » de l'UI). */
export function parseEnvKeys(content: string): Set<string> {
  const keys = new Set<string>();
  for (const line of content.split('\n')) {
    const m = LINE_RE.exec(line);
    if (m) keys.add(m[1]!);
  }
  return keys;
}

/**
 * Quoting minimal : valeur simple → brute ; sinon guillemets doubles avec
 * échappement `\` et `"` (compatible process.loadEnvFile / dotenv).
 */
function quoteValue(v: string): string {
  return /[\s#'\"$`\\]/.test(v) ? `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"` : v;
}

/** Merge du patch dans le contenu `.env` — PUR (aucune IO). */
export function mergeEnvFile(content: string, patch: Record<string, string>): EnvMergeResult {
  const updated: string[] = [];
  const added: string[] = [];
  const remaining = new Map<string, string>();
  for (const [k, v] of Object.entries(patch)) {
    if (!ENV_KEYS[k]) throw new Error(`clé « ${k} » inconnue du catalogue .env (allowlist)`);
    if (v.includes('\n') || v.includes('\r') || v.includes('\0')) throw new Error(`valeur de « ${k} » : saut de ligne / NUL refusé`);
    if (v.trim() !== '') remaining.set(k, v); // vide = conserver
  }
  const seen = new Set<string>();
  const endsWithNewline = content.endsWith('\n');
  const lines = content === '' ? [] : content.split('\n');
  if (endsWithNewline && lines.length > 0) lines.pop(); // retire le '' du split
  const out = lines.map((line) => {
    const m = LINE_RE.exec(line);
    if (!m) return line;
    const k = m[1]!;
    const v = remaining.get(k);
    if (v === undefined) return line;
    seen.add(k);
    updated.push(k);
    return `${k}=${quoteValue(v)}`;
  });
  for (const [k, v] of remaining) {
    if (seen.has(k)) continue;
    out.push(`${k}=${quoteValue(v)}`);
    added.push(k);
  }
  // Invariant : fichier non vide → TOUJOURS terminé par un newline.
  return { content: out.length > 0 ? `${out.join('\n')}\n` : '', updated, added };
}