/**
 * Plan 73 — mutations PURSES du document clusters.json (module admin « Serveurs
 * surveillés »). Aucune IO, aucune dépendance Fastify/zod — testées isolément.
 *
 * Invariants du fichier (alignés sur `clustersSchema` côté config.ts) :
 * - `endpoints` : au moins 1 (la suppression du DERNIER est refusée — le
 *   fichier redeviendrait invalide au prochain chargement) ;
 * - `default` : reclé sur le premier endpoint restant si le default est supprimé ;
 * - `pbs[].serves` / `pbs[].shares` ne référencent que des endpoints existants
 *   (validé au chargement) → la suppression d'un endpoint NETTOYE ces références ;
 * - tokens EN ÉCRITURE-SEULE : `tokenValue`/`apiToken` vides/absents à l'édition
 *   = CONSERVER la valeur existante ; requis à la création.
 */

/** Slug d'identifiant (même regex que endpointSchema/pbsSchema de config.ts). */
export const EP_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;

/** Nœud de topologie (forme clusters.json). */
export interface TopoNode {
  name: string;
  url?: string;
  site: string;
  batiment: string;
  salle: string;
}

export interface RawEndpoint {
  id: string;
  name: string;
  url: string;
  user: string;
  tokenId: string;
  tokenValue: string;
  topology?: { nodes: TopoNode[] };
  caFile?: string;
  env?: string;
}

export interface RawPbs {
  id: string;
  name: string;
  url: string;
  apiId: string;
  apiToken: string;
  caFile?: string;
  serves?: string[];
  shares?: Record<string, number>;
}

export interface ClustersDoc {
  default?: string;
  endpoints: RawEndpoint[];
  pbs?: RawPbs[];
}

/** Entrée admin (saisie UI) — secret optionnel (write-only : vide = conserver). */
export interface EpInput {
  id: string;
  name: string;
  url: string;
  user: string;
  tokenId: string;
  tokenValue?: string;
  topology?: { nodes: TopoNode[] };
  caFile?: string;
  env?: string;
}

export interface PbsInput {
  id: string;
  name: string;
  url: string;
  apiId: string;
  apiToken?: string;
  caFile?: string;
  serves?: string[];
  shares?: Record<string, number>;
}

/** Chemin caFile sûr : RELATIF à la racine du repo, sans traversée (`..`). */
export function assertCaFileSafe(p: string): void {
  if (!p || p.includes('\0')) throw new Error('caFile : chemin vide ou invalide');
  if (p.startsWith('/') || /^[a-zA-Z]:/.test(p)) throw new Error(`caFile : chemin absolu refusé (${p}) — relatif à la racine du repo attendu`);
  const norm = p.split('/').filter((s) => s !== '' && s !== '.');
  if (norm.some((s) => s === '..')) throw new Error(`caFile : traversée de répertoire refusée (${p})`);
}

/**
 * Découpage du `comment` PVE d'un nœud en site/bâtiment/salle — MÊME règle que
 * `11-proxmox-topology.sh` / DEPLOY.md §6 : séparateurs « / », « - » (espacés)
 * ou « , » ; valeur simple → site ; absent → mots-clés A_CHANGER.
 */
export function splitComment(comment: string | null | undefined): { site: string; batiment: string; salle: string } {
  const KW = { site: 'SITE_A_CHANGER', batiment: 'BATIMENT_A_CHANGER', salle: 'SALLE_A_CHANGER' };
  const c = (comment ?? '').trim();
  if (c === '') return { ...KW };
  const parts = c
    .split(/\s*\/\s*|\s*,\s*|\s+-\s+/)
    .map((s) => s.trim())
    .filter((s) => s !== '');
  return {
    site: parts[0] ?? KW.site,
    batiment: parts[1] ?? KW.batiment,
    salle: parts[2] ?? KW.salle,
  };
}

/** Nœud sondé (probe-topology / sonde topologysync) — forme enrichie du comment. */
export interface ProbedNode {
  name: string;
  url?: string;
  comment?: string;
  site: string;
  batiment: string;
  salle: string;
}

/**
 * Fusion des nœuds sondés dans la topologie existante — MÊME règle que
 * `11-proxmox-topology.sh --write` et que l'ancien merge client (probeTopo) :
 * par nom, les valeurs existantes ≠ A_CHANGER sont CONSERVÉES, l'url sondée
 * prime, les nœuds inconnus sont AJOUTÉS (localisation issue du comment PVE
 * via splitComment, sinon mots-clés A_CHANGER). Tri alphabétique stable.
 * `added` = noms réellement nouveaux (pour traçabilité/audit).
 */
export function mergeProbedTopology(existing: TopoNode[], probed: ProbedNode[]): { nodes: TopoNode[]; added: string[] } {
  const byName = new Map(existing.map((n) => [n.name, n]));
  const added: string[] = [];
  for (const p of probed) {
    const prev = byName.get(p.name);
    byName.set(p.name, {
      name: p.name,
      ...(p.url ? { url: p.url } : prev?.url ? { url: prev.url } : {}),
      site: prev && !/A_CHANGER/i.test(prev.site) ? prev.site : p.site,
      batiment: prev && !/A_CHANGER/i.test(prev.batiment) ? prev.batiment : p.batiment,
      salle: prev && !/A_CHANGER/i.test(prev.salle) ? prev.salle : p.salle,
    });
    if (!prev) added.push(p.name);
  }
  const nodes = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  return { nodes, added };
}

/**
 * Nœuds déclarés dans `topology.nodes[]` mais ABSENTS du cluster réel —
 * SIGNALÉS seulement (jamais supprimés automatiquement : un nœud en
 * maintenance/pending peut revenir ; le retrait se fait via ÉDITER).
 */
export function obsoleteTopologyNames(existing: TopoNode[], realNames: string[]): string[] {
  const real = new Set(realNames);
  return existing.filter((n) => !real.has(n.name)).map((n) => n.name);
}

/** Upsert endpoint — copie défensive. `created` indique si l'id est nouveau. */
export function epUpsert(doc: ClustersDoc, input: EpInput): { doc: ClustersDoc; created: boolean } {
  if (!EP_ID_RE.test(input.id)) throw new Error(`id « ${input.id} » invalide — [a-zA-Z0-9][a-zA-Z0-9_-]* attendu`);
  const exists = doc.endpoints.some((e) => e.id === input.id);
  const tokenValue = (input.tokenValue ?? '').trim();
  if (!exists && tokenValue === '') throw new Error('tokenValue requis à la création (write-only : vide = conserver un token EXISTANT)');
  const endpoints = doc.endpoints.map((e) => {
    if (e.id !== input.id) return e;
    return {
      ...e,
      name: input.name,
      url: input.url.replace(/\/$/, ''),
      user: input.user,
      tokenId: input.tokenId,
      ...(tokenValue !== '' ? { tokenValue } : {}),
      ...(input.topology ? { topology: { nodes: input.topology.nodes } } : { topology: undefined }),
      ...(input.caFile ? { caFile: input.caFile } : { caFile: undefined }),
      ...(input.env ? { env: input.env } : { env: undefined }),
    } as RawEndpoint;
  });
  if (!exists) {
    endpoints.push({
      id: input.id,
      name: input.name,
      url: input.url.replace(/\/$/, ''),
      user: input.user,
      tokenId: input.tokenId,
      tokenValue,
      ...(input.topology ? { topology: { nodes: input.topology.nodes } } : {}),
      ...(input.caFile ? { caFile: input.caFile } : {}),
      ...(input.env ? { env: input.env } : {}),
    });
  }
  return { doc: { ...doc, endpoints }, created: !exists };
}

/** Suppression endpoint — refuse la DERNIÈRE ; reclé `default` ; nettoie les refs PBS. */
export function epRemove(doc: ClustersDoc, id: string): ClustersDoc {
  if (doc.endpoints.length <= 1) throw new Error('suppression refusée : au moins un endpoint doit rester (invariant clusters.json)');
  if (!doc.endpoints.some((e) => e.id === id)) throw new Error(`endpoint « ${id} » introuvable`);
  const endpoints = doc.endpoints.filter((e) => e.id !== id);
  const pbs = (doc.pbs ?? []).map((p) => ({
    ...p,
    ...(p.serves ? { serves: p.serves.filter((s) => s !== id) } : {}),
    ...(p.shares
      ? { shares: Object.fromEntries(Object.entries(p.shares).filter(([k]) => k !== id)) }
      : {}),
  }));
  const doc2: ClustersDoc = { ...doc, endpoints, ...(doc.pbs ? { pbs } : {}) };
  if (doc2.default === id) doc2.default = endpoints[0].id;
  return doc2;
}

/** Upsert PBS — même politique write-only (apiToken) ; `serves`/`shares` validés contre les endpoints du doc. */
export function pbsUpsert(doc: ClustersDoc, input: PbsInput): { doc: ClustersDoc; created: boolean } {
  if (!EP_ID_RE.test(input.id)) throw new Error(`id « ${input.id} » invalide`);
  const exists = (doc.pbs ?? []).some((p) => p.id === input.id);
  const apiToken = (input.apiToken ?? '').trim();
  if (!exists && apiToken === '') throw new Error('apiToken requis à la création (write-only)');
  const epIds = new Set(doc.endpoints.map((e) => e.id));
  for (const s of input.serves ?? []) {
    if (!epIds.has(s)) throw new Error(`« serves » référence un endpoint inconnu « ${s} »`);
  }
  for (const k of Object.keys(input.shares ?? {})) {
    if (!epIds.has(k)) throw new Error(`« shares » référence un endpoint inconnu « ${k} »`);
  }
  // Base SANS secret (apiToken ajouté explicitement : write-only).
  const base = {
    id: input.id,
    name: input.name,
    url: input.url.replace(/\/$/, ''),
    apiId: input.apiId,
    caFile: input.caFile,
    serves: input.serves && input.serves.length > 0 ? input.serves : undefined,
    shares: input.shares && Object.keys(input.shares).length > 0 ? input.shares : undefined,
  };
  const pbs: RawPbs[] = exists
    ? (doc.pbs ?? []).map((p) => (p.id === input.id ? { ...p, ...base, apiToken: apiToken !== '' ? apiToken : p.apiToken } : p))
    : [...(doc.pbs ?? []), { ...base, apiToken }];
  return { doc: { ...doc, pbs }, created: !exists };
}

/** Suppression PBS. */
export function pbsRemove(doc: ClustersDoc, id: string): ClustersDoc {
  if (!(doc.pbs ?? []).some((p) => p.id === id)) throw new Error(`PBS « ${id} » introuvable`);
  return { ...doc, pbs: (doc.pbs ?? []).filter((p) => p.id !== id) };
}

/** Payload GET SANS SECRETS (write-only) — jamais de tokenValue/apiToken. */
export function stripSecrets(doc: ClustersDoc): {
  endpoints: Array<Omit<RawEndpoint, 'tokenValue'> & { hasToken: boolean }>;
  pbs: Array<Omit<RawPbs, 'apiToken'> & { hasToken: boolean }>;
} {
  return {
    endpoints: doc.endpoints.map(({ tokenValue, ...rest }) => ({ ...rest, hasToken: tokenValue !== '' })),
    pbs: (doc.pbs ?? []).map(({ apiToken, ...rest }) => ({ ...rest, hasToken: apiToken !== '' })),
  };
}