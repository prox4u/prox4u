import type { AuditAck, AuditWeightsResponse } from '@prox4u/shared';

/**
 * Client API des « acknowledged » d'audit (préfixe /api/admin/audit-acks) et
 * des poids par check (préfixe /api/admin/audit-weights — onglet Administration
 * « Poids d'audit »). Cookies de session httpOnly envoyés automatiquement
 * (same-origin). Rôle admin exigé par le guard global (/api/admin/*).
 */

export class AuditApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: {
      Accept: 'application/json',
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
    },
  });
  if (!res.ok) {
    let message = `${path} → HTTP ${res.status}`;
    try {
      const body = (await res.json()) as { error?: string; message?: string };
      if (body.message ?? body.error) message = body.message ?? body.error ?? message;
    } catch {
      // corps non-JSON → message par défaut
    }
    throw new AuditApiError(message, res.status);
  }
  return (await res.json()) as T;
}

/** Ack un constat (clé stable = auditAckKey). 404 si aucun constat actif correspondant. */
export function ackAuditFinding(key: string): Promise<AuditAck> {
  return request<AuditAck>('/api/admin/audit-acks', {
    method: 'POST',
    body: JSON.stringify({ key }),
  });
}

/** Retire un ack (le constat réapparaît et pénalise à nouveau le score). 404 si non acké. */
export function unackAuditFinding(key: string): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>('/api/admin/audit-acks', {
    method: 'DELETE',
    body: JSON.stringify({ key }),
  });
}

/**
 * Poids par check (onglet Administration « Poids d'audit ») : un poids ÉCRASE la
 * pénalité de sévérité pour tous les constats du check (score recalculé par le
 * poller au tick suivant, ≤ 5 s).
 */
export const auditWeightsApi = {
  /** GET → poids personnalisés + pénalités de sévérité effectives (défauts). */
  list(): Promise<AuditWeightsResponse> {
    return request<AuditWeightsResponse>('/api/admin/audit-weights');
  },

  /** PUT → remplace le jeu de poids (clés = ids de checks, valeurs 0–100). */
  save(weights: Record<string, number>): Promise<AuditWeightsResponse> {
    return request<AuditWeightsResponse>('/api/admin/audit-weights', {
      method: 'PUT',
      body: JSON.stringify({ weights }),
    });
  },

  /** DELETE → tout réinitialiser (retour aux pénalités de sévérité partout). */
  resetAll(): Promise<AuditWeightsResponse> {
    return request<AuditWeightsResponse>('/api/admin/audit-weights', { method: 'DELETE' });
  },

  /** DELETE :check → réinitialiser un check (404 si non défini). */
  resetOne(check: string): Promise<AuditWeightsResponse> {
    return request<AuditWeightsResponse>(`/api/admin/audit-weights/${encodeURIComponent(check)}`, {
      method: 'DELETE',
    });
  },
};
