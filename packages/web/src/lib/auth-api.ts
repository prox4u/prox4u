import type { AdminAuditPage, AdminAuditVerifyReport, BackupBundle, Group, ModuleDef, PublicUser, Role } from '@prox4u/shared';

/**
 * Client API d'authentification et d'administration.
 * Les cookies de session (httpOnly) sont envoyés automatiquement (same-origin).
 */

export class ApiError extends Error {
  constructor(
    public status: number,
    /** code machine lisible (i18n : auth.error.<code>, profile.password.error.<code>…) */
    public code: string,
  ) {
    super(`${status} ${code}`);
  }
}

/** Client HTTP same-origin (cookie httpOnly automatique) — partagé par user-config-api. */
export async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: {
      Accept: 'application/json',
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
    },
  });
  if (!res.ok) {
    let code = 'generic';
    try {
      const body = (await res.json()) as { code?: string };
      if (body.code) code = body.code;
    } catch {
      // corps non JSON : code générique
    }
    throw new ApiError(res.status, code);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

/** Payload renvoyé par login et /me. */
export interface AuthPayload {
  user: PublicUser;
  /** Entrées du catalogue (une par version) que l'utilisateur peut sélectionner. */
  authorizedModules: ModuleDef[];
  /** Familles visibles (routes). */
  visibleModuleIds: string[];
  /** Ids de versions EXACTS visibles (autorisées ∩ préférences) — menu, routes. */
  visibleVersionIds: string[];
}

export const authApi = {
  login: (username: string, password: string) =>
    request<AuthPayload>('/api/auth/login', { method: 'POST', body: JSON.stringify({ username, password }) }),
  logout: () => request<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),
  me: () => request<AuthPayload>('/api/auth/me'),
  changePassword: (currentPassword: string, newPassword: string) =>
    request<{ ok: boolean }>('/api/auth/change-password', {
      method: 'POST',
      body: JSON.stringify({ currentPassword, newPassword }),
    }),
  /** Préférences de modules — uniquement parmi les modules autorisés. */
  setPreferences: (moduleIds: string[]) =>
    request<AuthPayload>('/api/auth/preferences', { method: 'PUT', body: JSON.stringify({ moduleIds }) }),
  /** Synchronise le catalogue serveur avec les versions de plugins enregistrées (admin — 403 sinon, avalé par les appelants). */
  catalogSync: (ids: string[]) =>
    request<{ ok: boolean; created: number }>('/api/admin/catalog-sync', { method: 'PUT', body: JSON.stringify({ ids }) }),
};

/** Vue d'administration : utilisateurs, groupes (membres + modules), catalogue. */
export interface AdminGroup extends Group {
  memberIds: string[];
  moduleIds: string[];
}

export interface AdminState {
  users: PublicUser[];
  groups: AdminGroup[];
  modules: ModuleDef[];
}

export const adminApi = {
  state: () => request<AdminState>('/api/admin/state'),

  /**
   * Plan 73 — « Serveurs surveillés » : CRUD clusters.json (endpoints PVE +
   * PBS + topologie). Tokens EN ÉCRITURE-SEULE : la liste ne contient jamais
   * tokenValue/apiToken (hasToken seulement) ; à l'édition, laisser le champ
   * secret VIDE conserve la valeur existante. Toute modification impose un
   * `reloadEndpoints` (application à chaud, sans redémarrage).
   */
  servers: () => request<ServersState>('/api/admin/endpoints'),
  saveEndpoint: (input: EndpointFormInput) =>
    request<{ ok: boolean; created: boolean; requiresReload: boolean }>('/api/admin/endpoints', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  savePbs: (input: PbsFormInput) =>
    request<{ ok: boolean; created: boolean; requiresReload: boolean }>('/api/admin/pbs', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  deleteEndpoint: (id: string, pbs = false) =>
    request<{ ok: boolean; requiresReload: boolean }>(`/api/admin/endpoints/${encodeURIComponent(id)}${pbs ? '?pbs=1' : ''}`, {
      method: 'DELETE',
    }),
  probeEndpoint: (input: { url: string; user: string; tokenId: string; tokenValue: string }) =>
    request<ProbeResult>('/api/admin/endpoints/probe', { method: 'POST', body: JSON.stringify(input) }),
  probeTopology: (endpointId: string, current?: TopoNodeForm[]) =>
    request<ProbeTopologyResult>('/api/admin/endpoints/probe-topology', {
      method: 'POST',
      body: JSON.stringify(current ? { endpointId, current } : { endpointId }),
    }),
  probePbs: (input: { url: string; apiId: string; apiToken: string }) =>
    request<ProbeResult>('/api/admin/endpoints/probe-pbs', { method: 'POST', body: JSON.stringify(input) }),
  reloadEndpoints: () =>
    request<ReloadResult>('/api/admin/endpoints/reload', { method: 'POST' }),

  /** Plan 74 — éditeur .env write-only : catalogue SANS valeurs + patch (vide = conserver). */
  env: () => request<EnvState>('/api/admin/env'),
  saveEnv: (patch: Record<string, string>) =>
    request<EnvSaveResult>('/api/admin/env', { method: 'PUT', body: JSON.stringify({ patch }) }),

  /** `moduleIds` optionnel : pré-sélection des modules du nouvel user (défaut serveur = tous les modules activés globalement). */
  createUser: (input: { username: string; displayName: string; password: string; role: Role; groupIds: string[]; moduleIds?: string[] }) =>
    request<{ user: PublicUser }>('/api/admin/users', { method: 'POST', body: JSON.stringify(input) }),
  updateUser: (id: string, patch: { displayName?: string; role?: Role; active?: boolean; groupIds?: string[] }) =>
    request<{ user: PublicUser }>(`/api/admin/users/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  resetPassword: (id: string, newPassword?: string) =>
    request<{ temporaryPassword: string }>(`/api/admin/users/${encodeURIComponent(id)}/reset-password`, {
      method: 'POST',
      body: JSON.stringify(newPassword ? { newPassword } : {}),
    }),

  createGroup: (name: string, description: string) =>
    request<Group>('/api/admin/groups', { method: 'POST', body: JSON.stringify({ name, description }) }),
  updateGroup: (id: string, patch: { name?: string; description?: string }) =>
    request<Group>(`/api/admin/groups/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  /** Sauvegarde atomique : nom + description + membres + modules en UNE requête. */
  saveGroup: (
    id: string,
    patch: { name: string; description: string; memberIds: string[]; moduleIds: string[] },
  ) =>
    request<Group>(`/api/admin/groups/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(patch) }),
  deleteGroup: (id: string) => request<{ ok: boolean }>(`/api/admin/groups/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  setGroupMembers: (id: string, userIds: string[]) =>
    request<{ ok: boolean }>(`/api/admin/groups/${encodeURIComponent(id)}/members`, {
      method: 'PUT',
      body: JSON.stringify({ userIds }),
    }),
  setGroupModules: (id: string, moduleIds: string[]) =>
    request<{ ok: boolean }>(`/api/admin/groups/${encodeURIComponent(id)}/modules`, {
      method: 'PUT',
      body: JSON.stringify({ moduleIds }),
    }),

  setModuleGlobal: (id: string, globallyEnabled: boolean) =>
    request<{ ok: boolean }>(`/api/admin/modules/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ globallyEnabled }),
    }),

  /** Journal d'audit des actions admin (paginé depuis la plus récente). */
  auditLog: (opts: { limit?: number; offset?: number; action?: string; actor?: string } = {}) => {
    const params = new URLSearchParams();
    if (opts.limit !== undefined) params.set('limit', String(opts.limit));
    if (opts.offset !== undefined) params.set('offset', String(opts.offset));
    if (opts.action) params.set('action', opts.action);
    if (opts.actor) params.set('actor', opts.actor);
    const qs = params.toString();
    return request<AdminAuditPage>(`/api/admin/audit${qs ? `?${qs}` : ''}`);
  },

  /** Vérification d'intégrité du journal d'audit (HMAC par ligne + chaîne + ancre — issue #15). */
  verifyAudit: () => request<AdminAuditVerifyReport>('/api/admin/audit/verify'),

  /** Export du bundle de sauvegarde (users + groupes + graphiques). */
  exportBackup: () => request<BackupBundle>('/api/admin/export'),
  /** Import d'un bundle (fusion par username/nom). */
  importBackup: (bundle: BackupBundle) =>
    request<{ ok: boolean; usersCreated: number; usersUpdated: number; groupsCreated: number; groupsUpdated: number; userConfigsRestored: number }>(
      '/api/admin/import',
      { method: 'POST', body: JSON.stringify(bundle) },
    ),
};

// --- Plan 73 — « Serveurs surveillés » (CRUD clusters.json, tokens write-only) ---

export interface TopoNodeForm {
  name: string;
  url?: string;
  site: string;
  batiment: string;
  salle: string;
}

export interface EndpointRow {
  id: string;
  name: string;
  url: string;
  user: string;
  tokenId: string;
  hasToken: boolean;
  env?: string;
  caFile?: string;
  topology?: { nodes: TopoNodeForm[] };
  /** Nœuds déclarés absents du cluster réel (signalés par topologysync — jamais supprimés auto). */
  obsoleteNodes?: string[];
}

export interface PbsRow {
  id: string;
  name: string;
  url: string;
  apiId: string;
  hasToken: boolean;
  caFile?: string;
  serves?: string[];
  shares?: Record<string, number>;
}

export interface ServersState {
  endpoints: EndpointRow[];
  pbs: PbsRow[];
  fetchedAt: number;
}

export interface EndpointFormInput {
  id: string;
  name: string;
  url: string;
  user: string;
  tokenId: string;
  tokenValue?: string;
  topology?: { nodes: TopoNodeForm[] };
  caFile?: string;
  env?: string;
}

export interface PbsFormInput {
  id: string;
  name: string;
  url: string;
  apiId: string;
  apiToken?: string;
  caFile?: string;
  serves?: string[];
  shares?: Record<string, number>;
}

export interface ProbeResult {
  ok: boolean;
  version?: string;
  nodeCount?: number;
  datastores?: number;
  error?: string;
}

export interface ProbeTopologyResult {
  ok: boolean;
  endpointId: string;
  /** Topologie FUSIONNÉE côté serveur (valeurs existantes ≠ A_CHANGER conservées, tri alphabétique). */
  nodes: TopoNodeForm[];
  /** Noms des nœuds réellement nouveaux ramenés par la sonde. */
  added?: string[];
  /** Nombre de nœuds sondés sur le PVE. */
  probed?: number;
  error?: string;
}

export interface ReloadResult {
  ok: boolean;
  added: string[];
  removed: string[];
  kept: string[];
  error?: string;
}

// --- Plan 74 — éditeur .env write-only TOTAL (lot ③ du plan 73 reporté) ---

export interface EnvKeyRow {
  key: string;
  sensitive: boolean;
  warn?: 'hmac';
  isSet: boolean;
}

export interface EnvState {
  exists: boolean;
  themes: Array<{ id: string; keys: EnvKeyRow[] }>;
  fetchedAt: number;
}

export interface EnvSaveResult {
  ok: boolean;
  updated: string[];
  added: string[];
  requiresRestart: boolean;
  error?: string;
}
