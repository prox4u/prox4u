import * as tls from 'node:tls';
import { fetch, type Agent } from 'undici';

/**
 * Sondes d'endpoint pour l'audit P5 (GitHub #7) : expiration des certificats
 * TLS + drift horloge (NTP). Les deux sondes sont **dégradées** : tout échec
 * (timeout, DNS, endpoint down, header absent) renvoie `null` — l'audit ne
 * produit pas de faux positif sur un endpoint injoignable (l'alerte nœud down
 * existe déjà ailleurs).
 */

/** Certificat TLS présenté par un endpoint (lu côté client, pas validé). */
export interface TlsCertInfo {
  /** URL sondée. */
  url: string;
  /** expiration du certificat (ISO). */
  validTo: string;
  /** jours restants avant expiration (négatif = expiré). */
  daysLeft: number;
  /** CN du sujet (ex. « proxmox.local ») — null si absent. */
  subjectCn: string | null;
  /** O du sujet — null si absent. */
  subjectO: string | null;
  /** CN de l'émetteur — null si absent. */
  issuerCn: string | null;
  /** true si auto-signé (CN sujet == CN émetteur). */
  selfSigned: boolean;
}

/** Champs du DN comparés pour détecter l'auto-signé (sujet == émetteur). */
const DN_FIELDS = ['C', 'ST', 'L', 'O', 'OU', 'CN'] as const;

/** Deux DN sont-ils identiques (champs usuels, ordre insensible) ? */
function sameDn(
  a: Record<string, string | undefined> | undefined,
  b: Record<string, string | undefined> | undefined,
): boolean {
  return DN_FIELDS.every((k) => ((a?.[k] as string | undefined) ?? '') === ((b?.[k] as string | undefined) ?? ''));
}

/**
 * Sonde le certificat TLS présenté par `url` (https uniquement).
 * `rejectUnauthorized: false` — l'objectif est de LIRE le certificat (validité,
 * sujet), pas de le valider : les endpoints PVE tournent en auto-signé.
 * Tout échec (URL invalide, non-TLS, timeout, erreur socket) → `null`.
 */
export function probeTlsCert(url: string, timeoutMs = 5_000): Promise<TlsCertInfo | null> {
  return new Promise((resolve) => {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      resolve(null);
      return;
    }
    if (u.protocol !== 'https:') {
      resolve(null);
      return;
    }
    const host = u.hostname;
    const port = u.port ? Number(u.port) : 443;
    // SNI : hostname uniquement — une adresse IP n'est pas un SNI valide (RFC 6066),
    // Node ≥ 24 émet un DeprecationWarning. Sans SNI, le serveur sert son cert par défaut
    // (le seul, pour PVE) — suffisant pour lire `valid_to`.
    const isIp = /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':');
    let done = false;
    const finish = (v: TlsCertInfo | null): void => {
      if (!done) {
        done = true;
        resolve(v);
      }
    };
    const socket = tls.connect(
      { host, port, ...(isIp ? {} : { servername: host }), rejectUnauthorized: false, timeout: timeoutMs },
      () => {
        const cert = socket.getPeerCertificate() as {
          valid_to?: string;
          subject?: { CN?: string; O?: string };
          issuer?: { CN?: string };
        };
        const validToRaw = cert?.valid_to;
        if (!validToRaw) {
          finish(null);
          socket.end();
          return;
        }
        const validTo = new Date(validToRaw);
        if (Number.isNaN(validTo.getTime())) {
          finish(null);
          socket.end();
          return;
        }
        const subjectCn = cert.subject?.CN ?? null;
        const issuerCn = cert.issuer?.CN ?? null;
        finish({
          url,
          validTo: validTo.toISOString(),
          daysLeft: (validTo.getTime() - Date.now()) / 86_400_000,
          subjectCn,
          subjectO: cert.subject?.O ?? null,
          issuerCn,
          // Auto-signé = DN sujet == DN émetteur (comparaison des champs usuels —
          // le CN seul ne suffit pas : un cert signé par une CA interne a souvent
          // un CN d'émetteur différent du CN sujet).
          selfSigned: sameDn(cert.subject, cert.issuer),
        });
        socket.end();
      },
    );
    socket.on('timeout', () => {
      socket.destroy();
      finish(null);
    });
    socket.on('error', () => {
      socket.destroy();
      finish(null);
    });
  });
}

/**
 * Drift horloge (ms) d'un nœud depuis le header `Date` d'une réponse de son
 * API PVE. Le header a une **précision de seconde** → correction +500 ms
 * (« milieu de seconde ») : un nœud parfaitement synchronisé donne
 * |drift| ≲ 500 ms + latence aller-retour. Signé : positif = nœud en avance.
 * Tout échec (timeout, header absent/inanalysable) → `null`.
 */
export async function probeNtpDrift(
  url: string,
  authHeader: string,
  agent: Agent,
  timeoutMs = 5_000,
): Promise<number | null> {
  try {
    const res = await fetch(`${url}/api2/json/cluster/status`, {
      headers: { Authorization: authHeader },
      dispatcher: agent,
      signal: AbortSignal.timeout(timeoutMs),
    });
    // Le header Date suffit — on n'attend pas le corps (connexion libérée).
    await res.body?.cancel().catch(() => {});
    const dateHeader = res.headers.get('date');
    if (!dateHeader) return null;
    const nodeMs = Date.parse(dateHeader);
    if (Number.isNaN(nodeMs)) return null;
    return nodeMs + 500 - Date.now();
  } catch {
    return null;
  }
}
