import type {
  AgentFsUsage,
  HaProbeResult,
  NodeBond,
  NodeBridge,
  NodeNic,
  PveBackupFile,
  PveBackupJob,
  PveClusterStatus,
  PvePool,
  PveReplicationStatus,
  PveTaskInfo,
  PveStorage,
  PveVmResource,
  PveVmSnapshot,
  RrddataPoint,
  VmAgentNetIf,
  VmConfigInfo,
  VmOsInfo,
  VmPressure,
} from '@prox4u/shared';

export type Timeframe = 'hour' | 'day' | 'week' | 'month' | 'year';

/**
 * Définition de storage allégée (GET /storage — piste B1, GitHub #48) : le
 * poller n'a que nom/contenus/nœuds pour choisir les datastores à scanner
 * (`content` inclut `backup`) — pas besoin des capacités par nœud de
 * `getStorage()`.
 */
export interface StorageDefInfo {
  storage: string;
  /** contenus autorisés (ex. `['iso', 'vztmpl', 'backup']`). */
  content: string[];
  /** nœuds exposant ce datastore — vide/absent = inconnu (scan de tous les nœuds en ligne). */
  nodes?: string[];
  /** type PVE du storage (`dir`, `lvmthin`, `pbs`… — issue #72). */
  type?: string;
  /** storage PBS : serveur PBS (hôte/IP, sans port) — appairé aux entrées `pbs` de clusters.json (#72). */
  server?: string | null;
  /** storage PBS : nom du datastore PBS (`Backup-FS-300go`…). */
  datastore?: string | null;
}

// VmConfigInfo vit dans @prox4u/shared (source unique des types server/web) — re-exporté
// pour ne pas casser les imports existants (prox4u-client, mock-source).
export type { VmConfigInfo };

/** Réseau d'un nœud (GET /nodes/{n}/network, parsé). */
export interface NodeNetwork {
  node: string;
  online: boolean;
  ip: string | null;
  nics: NodeNic[];
  bridges: NodeBridge[];
  /** bonds Linux (type « bond ») — vide si aucun bond. */
  bonds: NodeBond[];
}

/**
 * Source de données du dashboard. Deux implémentations :
 *  - Prox4uClient (cluster réel, API PVE 9)
 *  - MockSource (démo multi-bâtiments, déterministe)
 */
export interface DataSource {
  readonly isMock: boolean;

  /**
   * URL qui sert l'API actuellement (failover). Absente si la source n'a pas de
   * failover (mock) ou si c'est l'URL primaire configurée qui répond.
   */
  readonly activeUrl?: string;

  /** statut du cluster (quorum inclus) + nœuds (online, cpu, mem, uptime, rootfs…) */
  getNodes(): Promise<PveClusterStatus>;

  /**
   * Latences (ms) des appels `/nodes/{n}/status` du DERNIER `getNodes()` par
   * nœud — piste G5, GitHub #55. Optionnel : les sources sans mesure (mock)
   * l'omettent → le poller écrit `null` (pas de ligne Influx, pas d'échantillon).
   */
  getNodeLatencies?(): ReadonlyMap<string, number>;

  /** toutes les VMs/CTs du cluster (avec cpuAlloc joint depuis la config) */
  getResources(): Promise<PveVmResource[]>;

  /** datastores avec capacités (used/total en octets, null si indisponible) */
  getStorage(): Promise<PveStorage[]>;

  /** pools Proxmox (= équipes) */
  getPools(): Promise<PvePool[]>;

  /** config d'une VM (cpuAlloc, os, pool, nets) — mise en cache par l'appelant */
  getVmConfig(node: string, vmid: number, type: 'qemu' | 'lxc'): Promise<VmConfigInfo | null>;

  /** liste des snapshots d'une VM (GET /nodes/{n}/{type}/{vmid}/snapshot) — à la demande, hors poller */
  getVmSnapshots(node: string, vmid: number, type: 'qemu' | 'lxc'): Promise<PveVmSnapshot[]>;

  /** interfaces du guest agent QEMU (IP+MAC par interface) — [] si VM arrêtée / agent absent */
  getVmAgentNets(node: string, vmid: number): Promise<VmAgentNetIf[]>;

  /** interfaces d'un conteneur LXC (PVE ≥ 9, netns lu côté hôte — fonctionne avec ip=manual) — [] si arrêté */
  getLxcInterfaces(node: string, vmid: number): Promise<VmAgentNetIf[]>;

  /**
   * usage disque RÉEL PAR FILESYSTEM d'une VM QEMU via l'agent invité (get-fsinfo,
   * fs sur disques VM). Une entrée par point de montage / partition. `null` si VM arrêtée
   * / agent absent / PVE sans l'endpoint ; `[]` si agent vivant mais aucun fs sur disque VM.
   * Source fiable d'usage disque par VM QEMU (le RRD `disk` vaut 0, `maxdisk` n'est que l'allocation).
   */
  getAgentFsUsage(node: string, vmid: number): Promise<AgentFsUsage[] | null>;

  /**
   * OS réel d'une VM QEMU via l'agent invité (QGA guest-get-osinfo) — GET
   * /nodes/{n}/qemu/{vmid}/agent/get-osinfo. Renvoie la distro + version + noyau.
   * `null` si VM arrêtée / agent absent / PVE sans l'endpoint (le repli famille OS
   * se fait côté appelant sur la config `ostype`).
   */
  getOsInfo(node: string, vmid: number): Promise<VmOsInfo | null>;

  /**
   * Bundle des données agent d'une VM, toutes mises en cache dans le client (fsinfo 5 min,
   * osinfo 5 min, host-name 5 min, interfaces 60 s) — source unique partagée entre le poller et
   * la route proxmox-inventory. `fs`/`osinfo`/`hostName` seulement pour QEMU tournant ; `nets`
   * pour QEMU/LXC.
   */
  getAgentBundle(
    node: string,
    vmid: number,
    type: 'qemu' | 'lxc',
    status: string,
  ): Promise<{ fs: AgentFsUsage[] | null; osinfo: VmOsInfo | null; nets: VmAgentNetIf[]; hostName: string | null }>;

  /** Lecture seule du cache usage disque (aucun fetch) — undefined si jamais interrogé / périmé. */
  cachedFsUsage(node: string, vmid: number): AgentFsUsage[] | undefined;

  /**
   * Pression (PSI) d'une VM — champs `pressure*` du status
   * (`/nodes/{n}/{qemu|lxc}/{vmid}/status/current`). `null` si VM injoignable,
   * PVE sans PSI, ou réponse sans les 6 champs. Optionnel : absent des sources
   * qui ne le supportent pas → le poller pose `pressure: null`.
   */
  getVmPressure?(node: string, vmid: number, type: 'qemu' | 'lxc'): Promise<VmPressure | null>;

  /** réseau des nœuds (NICs + ponts + bonds) — topologie auto-découverte */
  getNetwork(): Promise<NodeNetwork[]>;

  /**
   * Statut des jobs de réplication du cluster (GET /cluster/replication — statut
   * inclus). `[]` si aucun job ou endpoint indisponible.
   */
  getReplicationStatus(): Promise<PveReplicationStatus[]>;

  /**
   * 63 lot 0 — état HA PAR ressource (GET /cluster/ha/resources) — map vmid →
   * état. `{}` si HA désarmé / endpoint indisponible (jamais d'erreur).
   */
  getHaResources(): Promise<Record<number, import('@prox4u/shared').HaVmState>>;

  /**
   * 63 lot 1a — volumes d'un datastore (GET /storage/{s}/content?content=images)
   * pour le format disque par VM. `[]` si datastore indisponible.
   */
  getStorageImages(storage: string): Promise<import('@prox4u/shared').PveVolumeFormat[]>;

  /**
   * Tâches PVE récentes (GET /cluster/tasks — piste A3, GitHub #47). Contrôlé
   * sur PVE 9.1 : AUCUN paramètre accepté (`start`/`type`/`limit` → 400) →
   * fetch complet, filtrage client (`filterFailedTasks` : échec = endtime +
   * status ≠ 'OK', `id` = vmid chaîne). `[]` si endpoint indisponible.
   */
  getTasks(): Promise<PveTaskInfo[]>;

  /**
   * Jobs de backup (GET /cluster/backup — piste B1, GitHub #48). Donnée
   * informationnelle : `[]` si endpoint indisponible (la vérité RPO = fichiers).
   */
  getBackupJobs(): Promise<PveBackupJob[]>;

  /** Définitions de storages allégées (GET /storage — nom/contenus/nœuds). `[]` si indisponible. */
  getStorageDefs(): Promise<StorageDefInfo[]>;

  /**
   * Lecture JSON générique (piste D1, GitHub #50 — dérive de configuration) :
   * chemin relatif à `/api2/json` (ex. `/cluster/options`, `/access/acl`,
   * `/cluster/ha/resources`). `null` si le chemin ÉCHOUE — posture
   * conservatrice : une catégorie indisponible ne doit pas fabriquer de
   * dérive (le snapshot la tout simplement omet, cf. collectDriftSnapshot).
   */
  getPveJson(path: string): Promise<unknown | null>;

  /**
   * Fichiers de backup d'un datastore (GET /nodes/{n}/storage/{s}/content
   * `?content=backup`). `null` si la liste ÉCHOUE → le poller est conservatif
   * (pas d'échantillon backup plutôt qu'un faux « VM sans backup »).
   */
  getStorageContent(node: string, storage: string): Promise<PveBackupFile[] | null>;

  /**
   * Drift horloge (ms) d'un nœud — header `Date` de l'API du nœud (audit P5,
   * check `time_synchronisation`). Optionnel : absent des sources qui ne le
   * supportent pas (mock) → le poller ne sonde pas. `null` si injoignable.
   */
  probeNtpDrift?(nodeIp: string): Promise<number | null>;

  /**
   * État HA par nœud (CRM + LRM, GET /cluster/ha/status/manager_status) —
   * alimente la clé à molette (maintenance), le badge « HA » et le badge neutre
   * « HA désactivé » des listes de nœuds. Optionnel : absent des sources qui ne le
   * supportent pas → le poller pose `ha: null`. `{reachable: false}` si HA
   * indisponible (jamais d'erreur bloquante).
   */
  getHaStates?(): Promise<HaProbeResult>;

  /** historique RRD (nœud ou VM) */
  getRrddata(
    kind: 'node' | 'vm',
    node: string,
    vmid: number | undefined,
    timeframe: Timeframe,
    vmType?: 'qemu' | 'lxc',
  ): Promise<RrddataPoint[]>;
}
