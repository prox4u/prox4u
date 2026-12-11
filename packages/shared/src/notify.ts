// --- Canaux de notification webhook (piste A1, GitHub #46) ---------------------
//
// Types + fonctions PURES (testées) du fan-out des alarmes vers des canaux
// webhook (Slack / Discord / Teams / ntfy / JSON générique). L'envoi HTTP vit
// côté serveur (modules/notify/send.ts) ; ce fichier ne construit que les
// payloads + les garde-fous testables (masquage d'URL, adresses privées SSRF).

/** Types de canaux supportés. */
export type NotifyChannelType = 'slack' | 'discord' | 'teams' | 'ntfy' | 'generic' | 'smtp';

/**
 * Réglages d'un canal Email SMTP (piste A2, GitHub #57). Le canal SMTP n'a pas
 * d'`url` (les webhooks l'utilisent) — `pass` est un secret : JAMAIS renvoyé
 * en clair par l'API (masqué à la relecture, « inchangé » si le masque est
 * renvoyé — pattern secrets NSCA #42).
 */
export interface NotifySmtpSettings {
  host: string;
  port: number;
  /** 'starttls' (587, recommandé) · 'tls' (465 implicite) · 'none' (relay interne). */
  security: 'starttls' | 'tls' | 'none';
  /** utilisateur AUTH (optionnel — relay sans auth). */
  user?: string;
  /** mot de passe AUTH (secret). */
  pass?: string;
  /** expéditeur (MAIL FROM + en-tête From). */
  from: string;
  /** destinataires (un RCPT TO chacun). */
  to: string[];
}

/** Statistiques d'envoi d'un canal (persists dans le store, affichées en UI). */
export interface NotifyChannelStats {
  sentCount: number;
  failCount: number;
  /** timestamp (ms) du dernier envoi tenté (null = jamais). */
  lastSendAt: number | null;
  /** dernière erreur (URL masquée — jamais de secret). */
  lastError: string | null;
}

/**
 * Canal de notification. `url` peut contenir un secret (Slack/Discord/Teams
 * encodent le token dans le path) → JAMAIS renvoyée en clair par l'API :
 * masquée par `maskWebhookUrl` à la relecture ; renvoyer le masque = « inchangé ».
 */
export interface NotifyChannel {
  id: string;
  name: string;
  type: NotifyChannelType;
  /** URL webhook (vide pour 'smtp'). Peut contenir un secret → masquée à la relecture. */
  url: string;
  /** opt-in SSRF : autoriser les adresses privées/réservées (usage interne assumé). */
  allowPrivate: boolean;
  /** réglages SMTP — présent uniquement pour type 'smtp' (A2 #57). */
  smtp?: NotifySmtpSettings;
  enabled: boolean;
  stats: NotifyChannelStats;
  createdAt: string;
  updatedAt: string;
}

/** Nature de l'événement poussé vers un canal. */
export type NotifyEventKind = 'alarm' | 'recovery' | 'test';

/** Snapshot d'une transition (ou d'un test) — tout est aplati pour les payloads. */
export interface NotifyEvent {
  kind: NotifyEventKind;
  ruleId: string;
  ruleName: string;
  /** libellé de la cible (VM / nœud / cluster), tel que rendu dans la trame NSCA. */
  targetLabel: string;
  metric: string;
  /** sévérité de la règle ('ok' n'arrive jamais : recovery utilise kind='recovery'). */
  severity: 'warn' | 'crit' | 'unknown';
  value: number | null;
  threshold: number | null;
  /** message rendu (plugin_output NSCA ou préfixe « Récupération — … »). */
  message: string;
  /** timestamp (ms). */
  timestamp: number;
}

/** Métadonnées d'affichage par sévérité (emoji + libellé + couleur hex). */
export const SEVERITY_META: Record<'warn' | 'crit' | 'unknown' | 'ok', { emoji: string; label: string; color: string }> = {
  warn: { emoji: '⚠️', label: 'WARNING', color: '#f59e0b' },
  crit: { emoji: '🔴', label: 'CRITICAL', color: '#ef4444' },
  unknown: { emoji: '❔', label: 'UNKNOWN', color: '#6b7280' },
  ok: { emoji: '✅', label: 'RÉCUPÉRÉ', color: '#22c55e' },
};

/** Ligne-titre commune à tous les payloads : « 🔴 CRITICAL — règle (cible) ». */
export function notifyEventTitle(ev: NotifyEvent): string {
  if (ev.kind === 'recovery') return `✅ RÉCUPÉRÉ — ${ev.ruleName} (${ev.targetLabel})`;
  const m = SEVERITY_META[ev.severity];
  return `${m.emoji} ${m.label} — ${ev.ruleName} (${ev.targetLabel})`;
}

/** Détail metric/valeur/seuil commun aux payloads riches. */
function notifyEventDetail(ev: NotifyEvent): string {
  const v = ev.value == null ? 'n/a' : String(ev.value);
  const t = ev.threshold == null ? 'n/a' : String(ev.threshold);
  return `${ev.metric} = ${v} (seuil ${t})`;
}

// --- Payloads par type ----------------------------------------------------------

/** Slack incoming webhook — texte + attachment coloré par sévérité. */
export function buildSlackPayload(ev: NotifyEvent): { text: string; attachments: { color: string; text: string }[] } {
  const meta = ev.kind === 'recovery' ? SEVERITY_META.ok : SEVERITY_META[ev.severity];
  return {
    text: notifyEventTitle(ev),
    attachments: [{ color: meta.color, text: `${ev.message}\n${notifyEventDetail(ev)}` }],
  };
}

/** Couleur Discord = entier décimal (embeds[].color). */
function hexToDecimal(hex: string): number {
  return parseInt(hex.slice(1), 16);
}

/** Discord webhook — embed coloré par sévérité. */
export function buildDiscordPayload(ev: NotifyEvent): { embeds: { title: string; description: string; color: number }[] } {
  const meta = ev.kind === 'recovery' ? SEVERITY_META.ok : SEVERITY_META[ev.severity];
  return {
    embeds: [{ title: notifyEventTitle(ev), description: `${ev.message}\n${notifyEventDetail(ev)}`, color: hexToDecimal(meta.color) }],
  };
}

/** Microsoft Teams — MessageCard (connecteur Office 365), themeColor sans « # ». */
export function buildTeamsPayload(ev: NotifyEvent): Record<string, unknown> {
  const meta = ev.kind === 'recovery' ? SEVERITY_META.ok : SEVERITY_META[ev.severity];
  return {
    '@type': 'MessageCard',
    '@context': 'https://schema.org/extensions',
    themeColor: meta.color.slice(1),
    title: notifyEventTitle(ev),
    text: `${ev.message}\n${notifyEventDetail(ev)}`,
  };
}

/**
 * ntfy — publication en mode JSON (POST sur l'URL du topic) : évite les
 * en-têtes HTTP (interdits en non-ASCII par Node — emoji/accents du titre).
 * Priorités ntfy : 1 min · 2 low · 3 default · 4 high · 5 urgent.
 * alarm warn → 4 (high), crit → 5 (urgent), unknown → 3 ; recovery → 3 (default).
 */
export function buildNtfyPublish(ev: NotifyEvent): { title: string; priority: number; tags: string[]; message: string } {
  const priority =
    ev.kind === 'recovery' ? 3 : ev.severity === 'crit' ? 5 : ev.severity === 'warn' ? 4 : 3;
  const tag = ev.kind === 'recovery' ? 'white_check_mark' : ev.severity === 'crit' ? 'rotating_light' : 'warning';
  return {
    title: notifyEventTitle(ev),
    priority,
    tags: [tag],
    message: `${ev.message}\n${notifyEventDetail(ev)}`,
  };
}

/** JSON générique — contrat documenté, stable pour l'intégration sur mesure. */
export function buildGenericPayload(ev: NotifyEvent): Record<string, unknown> {
  return {
    source: 'prox4u',
    event: ev.kind,
    rule: { id: ev.ruleId, name: ev.ruleName, target: ev.targetLabel, metric: ev.metric },
    severity: ev.kind === 'recovery' ? 'ok' : ev.severity,
    value: ev.value,
    threshold: ev.threshold,
    message: ev.message,
    timestamp: new Date(ev.timestamp).toISOString(),
  };
}

/**
 * Sujet du mail (A2 #57). Sans emoji : certains serveurs/clients corrompent
 * l'UTF-8 dans l'en-tête Subject selon l'encodage négocié.
 */
export function buildSmtpSubject(ev: NotifyEvent): string {
  if (ev.kind === 'recovery') return `[prox4u] RECUPERE — ${ev.ruleName} (${ev.targetLabel})`;
  const label = SEVERITY_META[ev.severity].label;
  return `[prox4u] ${label} — ${ev.ruleName} (${ev.targetLabel})`;
}

/**
 * Corps texte du mail (A2 #57) — texte brut uniquement (pas de HTML : pas de
 * surface d'injection, les clients rendent le texte lisible).
 */
export function buildSmtpBody(ev: NotifyEvent): string {
  const lines = [
    notifyEventTitle(ev),
    '',
    ev.message,
    notifyEventDetail(ev),
    '',
    `Cible : ${ev.targetLabel}`,
    `Règle : ${ev.ruleName}`,
    `Horodatage : ${new Date(ev.timestamp).toISOString()}`,
    '',
    '-- Prox4u',
  ];
  return lines.join('\n');
}

/** Masque un secret (mot de passe SMTP) pour l'API/logs — jamais de clair. */
export function maskSecret(secret: string | undefined): string | undefined {
  return secret == null ? undefined : '••••';
}

// --- Garde-fous ------------------------------------------------------------------

/**
 * Masque une URL webhook pour les logs / l'API : le secret (token Slack /
 * Discord / Teams) vit dans le path ou la query → on ne conserve que le
 * scheme://host et on remplace le reste par « /•••• ».
 */
export function maskWebhookUrl(url: string): string {
  // Parsing manuel (pas de global URL : le package shared est isomorphe, typé
  // sans DOM) — on conserve scheme://authority et on masque le reste (path+query).
  const m = /^([a-z][a-z0-9+.-]*:\/\/[^/?#\s]+)/i.exec(url.trim());
  return m ? `${m[1]}/••••` : '••••';
}

/** IPv4 → uint32 (null si invalide). */
function ipv4ToUint(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const v = Number(p);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n >>> 0;
}

/** IPv6 → 8 groupes de 16 bits (null si invalide). Gère « :: » et le mappage v4. */
function ipv6ToGroups(ip: string): number[] | null {
  let s = ip.split('%')[0]; // retire l'interface (fe80::1%eth0)
  // mappage IPv4 (::ffff:192.168.0.1) → onconvertit la queue en groupes v6
  const lastColon = s.lastIndexOf(':');
  const tail = s.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = ipv4ToUint(tail);
    if (v4 == null) return null;
    s = s.slice(0, lastColon + 1) + ((v4 >>> 16) & 0xffff).toString(16) + ':' + (v4 & 0xffff).toString(16);
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const parse = (part: string): number[] | null => {
    if (part === '') return [];
    const gs = part.split(':');
    const out: number[] = [];
    for (const g of gs) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };
  const head = parse(halves[0]);
  const tailG = halves.length === 2 ? parse(halves[1]) : null;
  if (head == null || tailG == null) return null;
  let groups: number[];
  if (halves.length === 1) {
    if (head.length !== 8) return null;
    groups = head;
  } else {
    const fill = 8 - head.length - tailG.length;
    if (fill < 0) return null;
    groups = [...head, ...Array(fill).fill(0), ...tailG];
  }
  return groups;
}

/**
 * L'adresse est-elle privée / loopback / link-local / réservée (SSRF) ?
 * Couvre IPv4 (dont 100.64/10 CGNAT, documentation, multicast, réservées) et
 * IPv6 (dont unique-local fc00::/7, link-local fe80::/10) + les adresses
 * mappées IPv4 (::ffff:a.b.c.d).
 */
export function isPrivateIp(ip: string): boolean {
  const trimmed = ip.trim().toLowerCase();
  const octets = trimmed.split('.');
  if (octets.length === 4 && octets.every((p) => /^\d{1,3}$/.test(p))) {
    const [o1, o2, o3] = octets.map(Number);
    return (
      o1 === 0 || // 0.0.0.0/8 « this host »
      o1 === 10 || // 10.0.0.0/8 privé
      o1 === 127 || // loopback
      (o1 === 169 && o2 === 254) || // link-local 169.254/16 (metadata cloud !)
      (o1 === 172 && o2 >= 16 && o2 <= 31) || // 172.16.0.0/12 privé
      (o1 === 192 && o2 === 168) || // 192.168.0.0/16 privé
      (o1 === 100 && o2 >= 64 && o2 <= 127) || // 100.64.0.0/10 CGNAT
      (o1 === 192 && o2 === 0 && o3 === 2) || // 192.0.2.0/24 documentation
      (o1 === 198 && (o2 === 18 || o2 === 19)) || // 198.18.0.0/15 benchmarking
      (o1 === 203 && o2 === 0 && o3 === 113) || // 203.0.113.0/24 documentation
      o1 >= 224 || // 224.0.0.0/4 multicast + 240.0.0.0/4 réservées
      o1 >= 240
    );
  }
  const groups = ipv6ToGroups(trimmed);
  if (groups == null) return false; // adresse invalide → pas « privée » (le resolveur ne la renverra pas)
  const [a, b, c, d, e, f] = groups;
  if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && f === 0 && groups[6] === 0 && groups[7] === 0) return true; // ::
  if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && f === 0 && groups[6] === 0 && groups[7] === 1) return true; // ::1
  if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && f === 0xffff) {
    // adresse mappée IPv4 (::ffff:a.b.c.d) → on juge l'IPv4 sous-jacent
    const v4 = ((groups[6] << 16) | groups[7]) >>> 0;
    return isPrivateIp(`${(v4 >>> 24) & 0xff}.${(v4 >>> 16) & 0xff}.${(v4 >>> 8) & 0xff}.${v4 & 0xff}`);
  }
  if ((a & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
  if ((a & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  return false;
}