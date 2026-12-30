import { z } from 'zod';

/**
 * Plan 73 — schémas d'ENTRÉE admin (saisie UI). Différence avec `endpointSchema`
 * (config.ts, lecture du fichier) : `tokenValue`/`apiToken` sont OPTIONNELS —
 * l'écriture-seule est gérée par les mutations (vide/absent à l'édition =
 * conserver ; requis à la création → erreur métier dans mutations.ts).
 */

const idRe = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;

export const topologyNodeInput = z.object({
  name: z.string().min(1).max(128),
  url: z.string().url().optional(),
  site: z.string().min(1).max(128),
  batiment: z.string().min(1).max(128),
  salle: z.string().min(1).max(128),
});

export const endpointInput = z.object({
  id: z.string().regex(idRe, 'id invalide — [a-zA-Z0-9][a-zA-Z0-9_-]* attendu'),
  name: z.string().min(1).max(200),
  url: z.string().url(),
  user: z.string().min(1).max(200),
  tokenId: z.string().min(1).max(200),
  tokenValue: z.string().max(4096).optional(),
  topology: z.object({ nodes: z.array(topologyNodeInput).min(1).max(256) }).optional(),
  caFile: z.string().min(1).max(512).optional(),
  env: z.string().min(1).max(64).optional(),
});

export const pbsInput = z.object({
  id: z.string().regex(idRe, 'id invalide'),
  name: z.string().min(1).max(200),
  url: z.string().url(),
  apiId: z.string().min(1).max(200),
  apiToken: z.string().max(4096).optional(),
  caFile: z.string().min(1).max(512).optional(),
  serves: z.array(z.string().min(1)).max(64).optional(),
  shares: z.record(z.string().min(1), z.number().min(0).max(100)).optional(),
});

export const probeInput = z.object({
  url: z.string().url(),
  user: z.string().min(1).max(200),
  tokenId: z.string().min(1).max(200),
  tokenValue: z.string().min(1).max(4096),
});

export const probeTopologyInput = z.object({
  endpointId: z.string().min(1).max(128),
  /**
   * Topologie CURRENTE du formulaire d'édition (optionnel) : la fusion de la
   * sonde part de CELLE-CI (éditions manuelles non encore sauvées préservées) ;
   * absent → repli sur la topologie du fichier/config en mémoire.
   */
  current: z.array(topologyNodeInput).max(256).optional(),
});

export const probePbsInput = z.object({
  url: z.string().url(),
  apiId: z.string().min(1).max(200),
  apiToken: z.string().min(1).max(4096),
});

export type EndpointInput = z.infer<typeof endpointInput>;
export type PbsInputSchema = z.infer<typeof pbsInput>;