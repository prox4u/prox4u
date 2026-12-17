import type { AuditReplication, MultiDashboardSnapshot, PbsServerData, PveTaskInfo } from '@prox4u/shared';
import type { EndpointBackups } from './poller.js';

/**
 * Données vivantes COLLECTÉES par le worker (poller) — interface de LECTURE pour
 * les routes (règle **K6**, `01-chevauchements-transverses.md` §1).
 *
 * En mono-instance, le `Poller` implémente cette interface et est posé comme
 * fournisseur aux modules. En Kubernetes (rôle `edge`), une autre implémentation
 * (publication du worker via le bus K5 / API interne) la fournira à la place —
 * les routes ne doivent JAMAIS dépendre de la classe `Poller` concrète.
 *
 * Consommateurs actuels (routes) : audit, cve, whatif, statuspage, promexport
 * (`getMulti`), pbs (`getPbsServers`), backups (`getEndpointBackups`), timeline
 * (`getEndpointTasks`), whatif/collect (`getEndpointReplications`), influxdb
 * (`getSizingInput`). L'engine d'alarmes (centreonnsca) conserve l'accès direct
 * au poller — effet externe / worker seul (règle K7), hors de cette interface.
 */
export interface CollectedData {
  /** Instantané multi-endpoints du dernier tick (null si jamais pollé). */
  getMulti(): MultiDashboardSnapshot | null;
  /** Backups d'un endpoint (jobs vzdump + état par guest) — cache poller 15 min. */
  getEndpointBackups(endpointId: string, force?: boolean): Promise<EndpointBackups | null>;
  /** Tâches PVE récentes d'un endpoint — cache poller 60 s. */
  getEndpointTasks(endpointId: string): Promise<PveTaskInfo[]>;
  /** Jobs de réplication d'un endpoint — cache 5 min. */
  getEndpointReplications(endpointId: string): Promise<AuditReplication[]>;
  /** Serveurs PBS supervisés — cache 15 min. */
  getPbsServers(force?: boolean): Promise<PbsServerData[]>;
  /** Entrée du calculateur de dimensionnement InfluxDB (parc réel + tick). */
  getSizingInput(): {
    vms: number;
    nodes: number;
    datastores: number;
    endpoints: number;
    tickSeconds: number;
  };
}
