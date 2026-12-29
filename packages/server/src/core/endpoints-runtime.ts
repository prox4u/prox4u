import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { sitesFromTopology, type Site } from '@prox4u/shared';
import { resolveEndpointTls, type EndpointConfig } from './config.js';
import { Prox4uClient } from './prox4u-client.js';
import type { EndpointRuntime } from './poller.js';

/**
 * Plan 73 — construction des runtimes d'endpoints, PARTAGÉE entre le boot
 * (index.ts `buildEndpoints`) et le rechargement à chaud
 * (`POST /api/admin/endpoints/reload` — module endpointsadmin). Extrait à
 * l'identique de index.ts (aucun changement de comportement) :
 * topologie clusters.json → sites PRA (repli sites.json), mots-clés non
 * remplis signalés, posture TLS par endpoint (caFile lu et validé ici —
 * échec explicite), Prox4uClient par endpoint.
 */

/** Sites de sites.json (repli rétro-compat pour les endpoints sans `topology`). */
export function loadSites(repoRoot: string): Site[] {
  const file = path.join(repoRoot, 'sites.json');
  if (!existsSync(file)) return [];
  const raw = JSON.parse(readFileSync(file, 'utf8')) as { sites?: Site[] };
  return (raw.sites ?? []).filter((s) => s && typeof s.id === 'string' && Array.isArray(s.nodes));
}

export function sitesForEndpoint(all: Site[], endpointId: string): Site[] {
  return all.filter((s) => !s.endpoint || s.endpoint === endpointId);
}

type Logger = Pick<Console, 'info' | 'warn' | 'error'>;

/** Mapping EndpointConfig[] → EndpointRuntime[] (bloc extrait de index.ts). */
export function buildRuntimes(
  endpointConfigs: EndpointConfig[],
  allSites: Site[],
  logger: Logger,
  tlsRejectUnauthorized: boolean,
): EndpointRuntime[] {
  const endpoints = endpointConfigs.map((ep) => {
    // Topologie clusters.json (privilégiée) → sites PRA dérivés (groupement
    // site+bâtiment) ; sinon repli sites.json (rétro-compat).
    const sites = ep.topology ? sitesFromTopology(ep.topology) : sitesForEndpoint(allSites, ep.id);
    logger.info(
      `topologie ${ep.id} : ${sites.length} site(s) ${ep.topology ? 'depuis clusters.json (topology)' : 'depuis sites.json'}`,
    );
    // Filet de sécurité : mots-clés du template non remplis (SITE_A_CHANGER, …)
    // → sans ça, tous les nœuds seraient groupés sous le même « site » et le
    // PRA serait silencieusement « na ».
    const unfilled = ep.topology?.nodes.filter((n) => /a_changer/i.test(`${n.site} ${n.batiment} ${n.salle}`)) ?? [];
    if (unfilled.length > 0) {
      logger.warn(
        `topologie ${ep.id} : mots-clés non remplis pour ${unfilled.map((n) => n.name).join(', ')} — remplacer SITE_A_CHANGER / BATIMENT_A_CHANGER / SALLE_A_CHANGER dans clusters.json`,
      );
    }
    // Posture TLS effective de cet endpoint (option c, audit sécurité 2026-12-05
    // item 4) : caFile posé → vérification ACTIVÉE avec le CA du cluster ; absent
    // → posture globale (TLS_REJECT_UNAUTHORIZED). Le CA est lu et validé ici :
    // fichier absent / PEM invalide → échec explicite (pas d'échec TLS silencieux
    // au premier poll).
    const tls = resolveEndpointTls(ep, tlsRejectUnauthorized);
    let caCert: string | undefined;
    if (tls.caFile) {
      try {
        caCert = readFileSync(tls.caFile, 'utf8');
      } catch (err) {
        throw new Error(`endpoint ${ep.id} : caFile illisible (${tls.caFile}) : ${(err as Error).message}`);
      }
      if (!caCert.includes('-----BEGIN CERTIFICATE-----')) {
        throw new Error(`endpoint ${ep.id} : caFile pas un PEM de certificat (${tls.caFile})`);
      }
    }
    return {
      id: ep.id,
      name: ep.name,
      url: ep.url,
      source: new Prox4uClient(ep, tls.rejectUnauthorized, caCert),
      sites,
    };
  });
  if (allSites.length === 0 && endpointConfigs.some((e) => !e.topology)) {
    logger.warn('sites.json introuvable : PRA désactivé pour les endpoints sans topology dans clusters.json');
  }
  return endpoints;
}