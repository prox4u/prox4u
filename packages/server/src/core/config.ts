import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  BACKUP_STALE_HOURS,
  DEFAULT_AUDIT_CONFIG,
  DEFAULT_HEALTH_CONFIG,
  DEFAULT_OVERCOMMIT_CONFIG,
  type AuditConfig,
  type EndpointMeta,
  type EndpointTopology,
  type HealthBackupConfig,
  type HealthConfig,
  type OvercommitConfig,
} from '@prox4u/shared';

const here = path.dirname(fileURLToPath(import.meta.url));

/** Charge .env depuis la racine du repo (ou cwd) si présent. */
function loadEnvFile(): void {
  const candidates = [
    path.resolve(process.cwd(), '.env'),
    path.resolve(here, '../../../../.env'), // racine du repo (src/core ou dist/core)
  ];
  for (const file of candidates) {
    if (existsSync(file)) {
      try {
        process.loadEnvFile(file);
        return;
      } catch {
        // on tente le suivant
      }
    }
  }
}

loadEnvFile();

const envSchema = z.object({
  // Rétro-compat : utilisé uniquement si clusters.json est absent (1 endpoint)
  PVE_URL: z.string().url().default('https://127.0.0.1:8006'),
  PVE_USER: z.string().min(1).default('monitoring@pve'),
  PVE_TOKEN_ID: z.string().min(1).default('token'),
  PVE_TOKEN_VALUE: z.string().min(1).default(''),
  TLS_REJECT_UNAUTHORIZED: z.enum(['true', 'false']).default('false'),
  MOCK: z.enum(['0', '1']).default('0'),
  MOCK_SCENARIO: z.enum(['nominal', 'degraded', 'critical']).default('nominal'),
  PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  // TLS application (si les deux sont vides : HTTP clair)
  TLS_KEY: z.string().default(''),
  TLS_CERT: z.string().default(''),
  INFLUX_URL: z.string().url().default('http://localhost:8181'),
  INFLUX_TOKEN: z.string().default(''),
  INFLUX_RAW_DB: z.string().min(1).default('raw'),
  INFLUX_AGG_DB: z.string().min(1).default('consolidated'),
  // Base RRD native Proxmox VE (7 tables : ballooninfo, blockstat, cpustat, memory,
  // nics, proxmox-support, system). Déjà présente chez les clients → on pointe dessus.
  INFLUX_RRD_DB: z.string().min(1).default('proxmox'),
  // Certificat auto-signé InfluxDB à faire confiance (fetch app → InfluxDB)
  INFLUX_CA_CERT: z.string().default(''),
  // --- Limites InfluxDB 3 Core (plan-limites-influxdb3.md) ---
  // File d'écriture bornée (lignes) : doit tenir un pic de tick (500 VMs ≈ 1 450 lignes)
  INFLUX_QUEUE_MAX: z.coerce.number().int().min(100).max(1_000_000).default(20_000),
  // Taille de lot par requête write_lp (lignes) : plus gros = moins de requêtes HTTP
  INFLUX_FLUSH_MAX_LINES: z.coerce.number().int().min(10).max(10_000).default(1_000),
  // Lots consécutifs en échec avant dead-letter (évite la file qui gonfle si InfluxDB est tombé)
  INFLUX_FLUSH_MAX_RETRIES: z.coerce.number().int().min(1).max(50).default(3),
  // Requêtes long terme : taille de tranche (jours) pour querySqlChunked (< file limit)
  INFLUX_QUERY_CHUNK_DAYS: z.coerce.number().int().min(1).max(90).default(30),
  // --query-file-limit du service InfluxDB (défaut 10 000 = docker-compose) — sert l'estimation
  INFLUX_QUERY_FILE_LIMIT: z.coerce.number().int().min(100).max(1_000_000).default(10_000),
  // Archivage consolidated → CSV (P5) : intervalle (h), âge minimal archivé (j), dossier
  INFLUX_ARCHIVE_INTERVAL_HOURS: z.coerce.number().int().min(1).max(168).default(6),
  INFLUX_ARCHIVE_AGE_DAYS: z.coerce.number().int().min(1).max(3650).default(90),
  INFLUX_ARCHIVE_DIR: z.string().default('data/influx-archive'),
  INFLUX_BACKUP_DIR: z.string().default('data/influx-backups'),
  // Chantier 30 (module InfluxDB V2) — diagnostic/redémarrage/réparation WAL :
  // le conteneur Docker d'InfluxDB (défaut aligné docker-compose.yml) et son
  // dossier de données hôte (WAL corrompus, quarantaine data/influx-quarantine/).
  INFLUX_CONTAINER_NAME: z.string().min(1).default('prox4u-influxdb'),
  INFLUX_DATA_DIR: z.string().default('data/influxdb'),
  // Chantier 31 — InfluxDB HORS docker : mode de déploiement de l'adaptateur de
  // réparation (runtime.ts). 'docker' = comportement historique (CLI docker local) ;
  // 'systemd' = package sur l'hôte Prox4u ; 'ssh-systemd' / 'ssh-docker' = cible
  // sur un serveur AUTRE (INFLUX_SSH_TARGET) ; 'k8s' = Kubernetes (INFLUX_K8S_POD).
  INFLUX_DEPLOY_MODE: z.enum(['docker', 'systemd', 'ssh-systemd', 'ssh-docker', 'k8s']).default('docker'),
  // Mode 'systemd' / 'ssh-systemd' : unité systemd d'InfluxDB (package).
  INFLUX_SYSTEMD_UNIT: z.string().min(1).default('influxdb3'),
  // Modes ssh-* : cible `user@hôte` + clé privée optionnelle (BatchMode=yes :
  // jamais de demande interactive — échec explicite si l'auth ssh ne passe pas).
  INFLUX_SSH_TARGET: z.string().default(''),
  INFLUX_SSH_KEY: z.string().default(''),
  // Mode k8s : pod exact + namespace optionnel (vide = namespace du contexte).
  INFLUX_K8S_POD: z.string().default(''),
  INFLUX_K8S_NAMESPACE: z.string().default(''),
  // Chantier 31 lot 4a — sauvegardes automatiques InfluxDB (toutes les instances
  // globales + shards, bases raw/agg/rrd). Valeurs INITIALES du store
  // data/influx-backup.json (absent = créé avec ces défauts) ; la page admin
  // (/api/admin/influx-backup) modifie ensuite le fichier (source d'écriture).
  // 0 = désactivé au démarrage. La conservation (keep) ne purge que les
  // sauvegardes AUTO (jamais les manuelles).
  INFLUX_BACKUP_INTERVAL_HOURS: z.coerce.number().int().min(0).max(720).default(24),
  INFLUX_BACKUP_KEEP_PER_DB: z.coerce.number().int().min(1).max(365).default(7),
  // INF-E (plan 54 — D5) — repli env du dossier de copie externe (spéc) ;
  // vide = fonctionnalité absente. La page admin (/api/admin/influx-backup)
  // fait foi une fois le fichier écrit (copyDir du store).
  INFLUX_BACKUP_COPY_DIR: z.string().default(''),
  // Groupes autorisés à lancer les ACTIONS InfluxDB (POST /api/influxdb/actions/*) :
  // noms de groupes séparés par des virgules. Le rôle admin passe toujours.
  // Vide = seules les actions du rôle admin (aucun groupe).
  INFLUX_ACTION_GROUPS: z.string().default('Administrateurs,Exploitations'),
  // Groupes autorisés à GÉRER les règles d'alarme Centreon (module autonome —
  // ne réutilise PAS INFLUX_ACTION_GROUPS) : création / édition / suppression /
  // test NSCA / provisioning (POST·PATCH·DELETE /api/alarms/rules*). Le rôle
  // admin passe toujours. La lecture et les ack/unack restent ouverts à toute
  // session. Vide = seules les actions du rôle admin (aucun groupe).
  ALARM_ACTION_GROUPS: z.string().default('Administrateurs,Exploitations'),
  // Durée de vie des sessions d'authentification (heures, max 30 jours)
  AUTH_SESSION_TTL_HOURS: z.coerce.number().positive().max(720).default(12),
  // Clé HMAC de signature du journal d'audit admin (issue #15) — OPTIONNELLE :
  // vide/absente → journal non signé (entrées « legacy », comportement inchangé,
  // warning au boot). Générer : openssl rand -hex 32. Ne pas changer après coup
  // (les entrées déjà signées deviendraient non vérifiables).
  AUDIT_HMAC_KEY: z.string().default(''),
  // --- Centreon (module « Alarmes & Centreon ») : secrets via .env ---
  // Si renseignés, ils PRÉVAUTENT sur les valeurs saisies dans l'UI admin
  // (stockées dans data/centreon-nsca.json) : on ne « envoie » plus le token /
  // les mots de passe via l'interface, ils vivent dans le .env du serveur.
  CENTREON_REST_TOKEN: z.string().default(''),
  CENTREON_NSCA_PASSWORD: z.string().default(''),
  CENTREON_CLAPI_PASSWORD: z.string().default(''),
});

export interface InfluxConfig {
  /** false si INFLUX_TOKEN vide → repli RRD Proxmox */
  enabled: boolean;
  url: string;
  token: string;
  /** base brute (rétention 31 j) */
  rawDb: string;
  /** base consolidée 5 min (rétention infinie) */
  aggDb: string;
  /** base RRD native Proxmox VE (7 tables, déjà présente chez les clients) */
  rrdDb: string;
  /** certificat auto-signé InfluxDB à faire confiance (chemin absolu, '' = absent) */
  caCert: string;
  /** file d'écriture bornée (lignes) — P1 backpressure */
  queueMax: number;
  /** taille de lot par requête write_lp (lignes) — P1 */
  flushMaxLines: number;
  /** lots consécutifs en échec avant dead-letter — P1 */
  flushMaxRetries: number;
  /** taille de tranche (jours) pour les requêtes long terme chunkées — P2 */
  queryChunkDays: number;
  /** --query-file-limit du service (sert l'estimation de headroom) — P4 */
  queryFileLimit: number;
  /** archivage consolidated → CSV : intervalle (ms) — P5 */
  archiveIntervalMs: number;
  /** archivage : âge minimal archivé (ms) — P5 */
  archiveAgeMs: number;
  /** archivage : dossier de sortie (chemin absolu) — P5 */
  archiveDir: string;
  /** sauvegardes de bases : dossier de sortie (chemin absolu) */
  backupDir: string;
  /**
   * Chantier 30 (module InfluxDB V2) — nom du conteneur Docker d'InfluxDB
   * (diagnostic/redémarrage/réparation ; validé `/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/`
   * avant tout usage en argv).
   */
  containerName: string;
  /** Chantier 30 — dossier de données hôte d'InfluxDB (WAL ; chemin absolu). */
  dataDir: string;
  /**
   * Chantier 31 — mode de déploiement (adaptateur de réparation runtime.ts) :
   * docker (défaut) · systemd · ssh-systemd · ssh-docker · k8s.
   */
  deployMode: 'docker' | 'systemd' | 'ssh-systemd' | 'ssh-docker' | 'k8s';
  /** Chantier 31 — unité systemd d'InfluxDB (modes systemd / ssh-systemd). */
  systemdUnit: string;
  /** Chantier 31 — cible ssh `user@hôte` (modes ssh-*). */
  sshTarget: string;
  /** Chantier 31 — clé privée ssh optionnelle (modes ssh-*). */
  sshKey: string;
  /** Chantier 31 — nom de pod (mode k8s). */
  k8sPod: string;
  /** Chantier 31 — namespace k8s optionnel (mode k8s). */
  k8sNamespace: string;
  /**
   * Chantier 31 lot 4a — sauvegardes automatiques : défauts INITIAUX du store
   * data/influx-backup.json (intervalle heures, 0 = désactivé ; conservation
   * par base). Le store (édité par la page admin) fait foi une fois écrit.
   */
  backupIntervalHours: number;
  backupKeepPerDb: number;
  /** INF-E (plan 54 — D5) — repli env INFLUX_BACKUP_COPY_DIR (absent/vide = copie désactivée). */
  backupCopyDir?: string;
}

/** Un endpoint Proxmox surveillé (cluster ou nœud autonome). */
export interface EndpointConfig {
  /** identifiant stable (slug) — utilisé dans les URLs, le tag InfluxDB `cluster` et sites.json */
  id: string;
  /** nom affiché dans l'UI */
  name: string;
  /** URL API PVE (https://host:8006) */
  url: string;
  /** header complet : user@realm!tokenid=value */
  tokenHeader: string;
  /**
   * Topologie physique (clusters.json → `topology.nodes[] { name, site, batiment, salle }`).
   * Présente → les sites PRA en sont dérivés (groupement site+bâtiment, cf.
   * `sitesFromTopology`) ; absente → repli sur `sites.json` (rétro-compat).
   */
  topology?: EndpointTopology;
  /**
   * Chemin résolu du certificat CA (PEM) de l'AUTORITÉ qui a signé le
   * certificat de l'API PVE de cet endpoint (clusters.json → `caFile`).
   * Posé → la vérification TLS est **activée pour ce endpoint automatiquement**
   * (option c, audit sécurité 2026-12-05 item 4) ; absent → posture globale
   * (`TLS_REJECT_UNAUTHORIZED`). Chemin absolu ou relatif à la racine du repo.
   */
  caFile?: string;
  /**
   * Environnement de l'endpoint (clusters.json → `env`, ex. `prod`, `lab`) —
   * add-only plan 21 (D5) : facet du périmètre global de la vue d'ensemble.
   * Absent = environnement non déclaré (hors facet env).
   */
  env?: string;
}

/**
 * Un serveur PBS (Proxmox Backup Server) supervisé — piste B2, GitHub #70.
 * Section optionnelle `pbs` de clusters.json (rétro-compatible : absente =
 * aucune supervision PBS). Compte dédié LECTURE SEULE (rôles built-in
 * `Audit` + `DatastoreAudit`, cf. deploiement/12-pbs-token.sh).
 */
export interface PbsConfig {
  /** identifiant stable (slug) — utilisé dans les URLs de l'API */
  id: string;
  /** nom affiché dans l'UI */
  name: string;
  /** URL API PBS (https://host:8007) */
  url: string;
  /** identifiant du token : `user@realm!tokenid` (ex. prox4u@pbs!prox4u) */
  apiId: string;
  /** valeur secrète du token (UUID affiché une seule fois à la création) */
  apiToken: string;
  /**
   * Chemin résolu du certificat CA (PEM) de l'autorité qui a signé le
   * certificat de l'API PBS — même sémantique que `EndpointConfig.caFile`.
   */
  caFile?: string;
  /**
   * Clusters couverts par ce serveur de sauvegarde (clusters.json → `serves`,
   * add-only plan 21 D1) — absent = couverture non déclarée (legacy).
   */
  serves?: string[];
  /**
   * Part déclarée de capacité de restauration par cluster (%) — add-only plan
   * 21 D1 ; bornée [0,100] par `sharedBackupRisk` côté shared. Absent =
   * répartition égale entre les clusters couverts.
   */
  shares?: Record<string, number>;
}

export interface AppConfig {
  endpoints: EndpointConfig[];
  /** serveurs PBS supervisés (section `pbs` de clusters.json — vide si absente) */
  pbs: PbsConfig[];
  defaultEndpointId: string;
  tlsRejectUnauthorized: boolean;
  mock: boolean;
  mockScenario: 'nominal' | 'degraded' | 'critical';
  port: number;
  /** TLS application (absent si non configuré → HTTP clair) */
  tls?: { key: string; cert: string };
  influx: InfluxConfig;
  /** politique de surallocation (overcommit.json, hot-reload) */
  overcommit: OvercommitConfig;
  /** mtime du dernier overcommit.json appliqué (détection de changement) */
  overcommitMtime: number;
  /** seuils + pénalités Health Score / PRA (health.json, hot-reload) */
  health: HealthConfig;
  /** mtime du dernier health.json appliqué (détection de changement) */
  healthMtime: number;
  /** checks + seuils du score de configuration (audit.json, hot-reload) */
  audit: AuditConfig;
  /** mtime du dernier audit.json appliqué (détection de changement) */
  auditMtime: number;
  /**
   * Taille d'autorité des LUN iSCSI par nom de datastore (storage-volumes.json, optionnel) :
   * `{ "lunSizes": { "baie-iscsi": 644245094400 } }`. Quand la taille d'un LUN est inconnue de
   * PVE (pas d'endpoint iSCSI sur PVE 9), sa capacité est déduite de la somme des tailles des
   * VG qui reposent dessus — une **borne basse**. Cette config donne la vraie taille du LUN
   * (valeur d'autorité, `totalSource='lun'`). Vide = aucune taille connue.
   */
  lunSizes: Record<string, number>;
  /** fichier des données d'authentification (data/auth.json, gitignored, chmod 600) */
  authFile: string;
  /** journal d'audit des actions admin (data/admin-audit.jsonl, append-only, chmod 600) */
  auditFile: string;
  /**
   * clé HMAC de signature du journal d'audit admin (env AUDIT_HMAC_KEY, issue #15)
   * — vide = journal non signé (legacy), les entrées futures ne porteront pas `sig`.
   */
  auditHmacKey: string;
  /** durée de vie des sessions (ms) */
  sessionTtlMs: number;
  /**
   * Noms des groupes autorisés à lancer les ACTIONS InfluxDB
   * (POST /api/influxdb/actions/*). Le rôle admin passe toujours.
   * Vide = seules les actions du rôle admin.
   */
  influxActionGroups: string[];
  /**
   * Noms des groupes autorisés à GÉRER les règles d'alarme Centreon
   * (POST·PATCH·DELETE /api/alarms/rules*, test, provision). Le rôle admin
   * passe toujours. Module autonome : indépendant de influxActionGroups.
   * Vide = seules les actions du rôle admin.
   */
  alarmActionGroups: string[];
  /**
   * Centreon (module « Alarmes & Centreon ») : secrets fournis par le .env.
   * Si non vides, ils PRÉVAUTENT sur les valeurs de data/centreon-nsca.json
   * (saisies UI) — le token / les mots de passe ne transitent plus par l'UI.
   */
  centreon: { restToken: string; nscaPassword: string; clapiPassword: string };
}

/** Chemin relatif au repo (data/tls/…) ou absolu. */
function resolvePath(p: string): string {
  // here = <repo>/packages/server/src/core → 4 niveaux vers la racine
  return path.isAbsolute(p) ? p : path.resolve(here, '../../../..', p);
}

/** Topologie physique d'un endpoint : localisation des nœuds (site/bâtiment/salle). */
const topologyNodeSchema = z.object({
  name: z.string().min(1),
  /** URL API du nœud (failover cold-start) — optionnel */
  url: z.string().url().optional(),
  site: z.string(),
  batiment: z.string(),
  salle: z.string(),
});

const topologySchema = z.object({ nodes: z.array(topologyNodeSchema).min(1) });

const endpointSchema = z.object({
  id: z.string().min(1).regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/),
  name: z.string().min(1),
  url: z.string().url(),
  user: z.string().min(1),
  tokenId: z.string().min(1),
  tokenValue: z.string().min(1),
  /** topologie physique optionnelle (PRA dérivée — cf. `sitesFromTopology`) */
  topology: topologySchema.optional(),
  /** CA (PEM) de l'autorité signataire du certificat PVE — posé → TLS vérifié pour cet endpoint */
  caFile: z.string().min(1).optional(),
  /** environnement (prod, lab, …) — facet du périmètre global (plan 21 D5) */
  env: z.string().min(1).optional(),
});

/** Entrée `pbs` de clusters.json (PBS supervisé — piste B2, GitHub #70). */
const pbsSchema = z.object({
  id: z.string().min(1).regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/),
  name: z.string().min(1),
  url: z.string().url(),
  /** identifiant du token API : `user@realm!tokenid` */
  apiId: z.string().min(1),
  /** valeur secrète du token (UUID) */
  apiToken: z.string().min(1),
  caFile: z.string().min(1).optional(),
  /** clusters couverts par ce serveur backup (plan 21 D1) */
  serves: z.array(z.string().min(1)).optional(),
  /** part de capacité de restauration par cluster (%) — plan 21 D1 */
  shares: z.record(z.string().min(1), z.number()).optional(),
});

export const clustersSchema = z.object({
  default: z.string().optional(),
  endpoints: z.array(endpointSchema).min(1),
  /** serveurs PBS supervisés — optionnel (rétro-compatible) */
  pbs: z.array(pbsSchema).optional(),
});

/**
 * Plan 73 — conversion document clusters.json (validé par `clustersSchema`) →
 * configs serveur. EXTRAITE de `loadEndpoints` à l'identique, réutilisée par le
 * rechargement à chaud (`POST /api/admin/endpoints/reload` — module
 * endpointsadmin) : même transformation, mêmes validations (dobles id,
 * `serves`/`shares` → endpoints connus), même repli `default`.
 */
export function clustersDocToConfigs(parsed: z.infer<typeof clustersSchema>): {
  endpoints: EndpointConfig[];
  defaultEndpointId: string;
  pbs: PbsConfig[];
} {
  const endpoints: EndpointConfig[] = parsed.endpoints.map((e) => ({
    id: e.id,
    name: e.name,
    url: e.url.replace(/\/$/, ''),
    tokenHeader: `${e.user}!${e.tokenId}=${e.tokenValue}`,
    topology: e.topology,
    caFile: e.caFile ? resolvePath(e.caFile) : undefined,
    env: e.env,
  }));
  const ids = new Set(endpoints.map((e) => e.id));
  if (ids.size !== endpoints.length) throw new Error('clusters.json : identifiants d’endpoints en double');
  const pbs: PbsConfig[] = (parsed.pbs ?? []).map((p) => ({
    id: p.id,
    name: p.name,
    url: p.url.replace(/\/$/, ''),
    apiId: p.apiId,
    apiToken: p.apiToken,
    caFile: p.caFile ? resolvePath(p.caFile) : undefined,
    serves: p.serves,
    shares: p.shares,
  }));
  const pbsIds = new Set(pbs.map((p) => p.id));
  if (pbsIds.size !== pbs.length) throw new Error('clusters.json : identifiants de serveurs PBS en double');
  // Plan 21 D1 — les parts backup doivent référencer des endpoints connus.
  for (const p of pbs) {
    for (const s of p.serves ?? []) {
      if (!ids.has(s)) throw new Error(`clusters.json : pbs « ${p.id} » — « serves » référence un endpoint inconnu « ${s} »`);
    }
    for (const k of Object.keys(p.shares ?? {})) {
      if (!ids.has(k)) throw new Error(`clusters.json : pbs « ${p.id} » — « shares » référence un endpoint inconnu « ${k} »`);
    }
  }
  const defaultEndpointId = parsed.default && ids.has(parsed.default) ? parsed.default : endpoints[0].id;
  return { endpoints, defaultEndpointId, pbs };
}

/**
 * Charge la liste des endpoints surveillés.
 * - `clusters.json` (racine du repo) : multi-endpoints, tokens inline (fichier 600, gitignored) ;
 * - sinon repli sur les variables PVE_* (.env) → un seul endpoint `default`.
 */
function loadEndpoints(env: z.infer<typeof envSchema>): { endpoints: EndpointConfig[]; defaultEndpointId: string; pbs: PbsConfig[] } {
  const candidates = [path.resolve(process.cwd(), 'clusters.json'), path.resolve(here, '../../../../clusters.json')];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    let parsed: z.infer<typeof clustersSchema>;
    try {
      parsed = clustersSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
    } catch (err) {
      throw new Error(`clusters.json invalide (${file}) : ${(err as Error).message}`);
    }
    return clustersDocToConfigs(parsed);
  }
  // Repli mono-endpoint depuis .env
  return {
    endpoints: [
      {
        id: 'default',
        name: new URL(env.PVE_URL).host,
        url: env.PVE_URL.replace(/\/$/, ''),
        tokenHeader: `${env.PVE_USER}!${env.PVE_TOKEN_ID}=${env.PVE_TOKEN_VALUE}`,
      },
    ],
    defaultEndpointId: 'default',
    pbs: [],
  };
}

const overcommitScaleSchema = z
  .object({ okMax: z.number().positive(), warnMax: z.number().positive() })
  .refine((s) => s.warnMax >= s.okMax, { message: 'warnMax doit être ≥ okMax' });

/**
 * Posture TLS **effective** d'un endpoint (audit sécurité 2026-12-05, item 4,
 * option c) :
 * - `caFile` posé → vérification **activée pour ce endpoint automatiquement**
 *   (le CA signé par l'autorité du cluster remplace la chaîne système) ;
 * - absent → posture globale `TLS_REJECT_UNAUTHORIZED` (défaut `false` :
 *   certificats auto-signés PVE acceptés — risque MITM documenté, warning au
 *   démarrage).
 */
/**
 * Métadonnées par endpoint pour le snapshot WS (plan 21 21.1) : environnement
 * + topologie physique — consommées par le périmètre global (facettes
 * site/env) et la carte de situation physique. Endpoints sans l'un ni
 * l'autre omis (clé absente).
 */
export function endpointMetaOf(endpoints: EndpointConfig[]): Record<string, EndpointMeta> {
  const meta: Record<string, EndpointMeta> = {};
  for (const e of endpoints) {
    const m: EndpointMeta = {};
    if (e.env) m.env = e.env;
    if (e.topology) m.topology = e.topology;
    if (m.env || m.topology) meta[e.id] = m;
  }
  return meta;
}

export function resolveEndpointTls(
  ep: Pick<EndpointConfig, 'caFile'>,
  tlsRejectUnauthorized: boolean,
): { rejectUnauthorized: boolean; caFile?: string } {
  if (ep.caFile) return { rejectUnauthorized: true, caFile: ep.caFile };
  return { rejectUnauthorized: tlsRejectUnauthorized };
}

/**
 * Verrou de la bascule globale (option b, SANS développement) :
 * `TLS_REJECT_UNAUTHORIZED=true` impose la vérification **partout** — tout
 * endpoint sans `caFile` fait **échouer le démarrage** avec la liste
 * explicite des concernés (mieux qu'un échec TLS silencieux au premier poll :
 * les certificats PVE auto-signés ne passent pas la chaîne système).
 * Non bloquant quand le défaut global est `false` (comportement historique).
 */
export function checkTlsPosture(endpoints: Pick<EndpointConfig, 'id' | 'caFile'>[], tlsRejectUnauthorized: boolean): void {
  if (!tlsRejectUnauthorized) return;
  const missing = endpoints.filter((e) => !e.caFile).map((e) => e.id);
  if (missing.length === 0) return;
  throw new Error(
    `TLS_REJECT_UNAUTHORIZED=true : caFile manquant pour ${missing.join(', ')} — ` +
      `poser le CA du cluster dans clusters.json (clé « caFile », voir deploiement/41-tls-pve-ca.sh) ` +
      `ou remettre TLS_REJECT_UNAUTHORIZED=false`,
  );
}

const riskSchema = z
  .object({
    warnPct: z.number().min(0).max(100),
    critPct: z.number().min(0).max(100),
    warnRatio: z.number().positive(),
    critRatio: z.number().positive(),
  })
  .refine((r) => r.critPct >= r.warnPct && r.critRatio >= r.warnRatio, {
    message: 'crit doit être ≥ warn (pct et ratio)',
  });

const overcommitSchema = z.object({
  usage: z
    .object({ warnPct: z.number().min(0).max(100), critPct: z.number().min(0).max(100) })
    .refine((u) => u.critPct >= u.warnPct, { message: 'critPct doit être ≥ warnPct' }),
  hostRamProvisionPct: z.number().min(0).max(100).default(DEFAULT_OVERCOMMIT_CONFIG.hostRamProvisionPct),
  cpu: overcommitScaleSchema.default(DEFAULT_OVERCOMMIT_CONFIG.cpu),
  ram: overcommitScaleSchema.default(DEFAULT_OVERCOMMIT_CONFIG.ram),
  disk: overcommitScaleSchema.default(DEFAULT_OVERCOMMIT_CONFIG.disk),
  risk: riskSchema.default(DEFAULT_OVERCOMMIT_CONFIG.risk),
});

// --- health.json (seuils + pénalités du Health Score / PRA) ---------------------

const healthThresholdsSchema = z
  .object({
    warn: z.number().min(0).max(100),
    crit: z.number().min(0).max(100),
    praWarn: z.number().min(0).max(100),
    praCrit: z.number().min(0).max(100),
    healthNominal: z.number().min(0).max(100),
    healthDegraded: z.number().min(0).max(100),
  })
  .refine(
    (t) => t.crit >= t.warn && t.praCrit >= t.praWarn && t.healthNominal >= t.healthDegraded,
    { message: 'crit ≥ warn, praCrit ≥ praWarn, healthNominal ≥ healthDegraded' },
  );

const healthPenaltiesSchema = z.object({
  nodeDown: z.number().min(0),
  quorumLost: z.number().min(0),
  qdeviceDown: z.number().min(0),
  cpuCrit: z.number().min(0),
  cpuWarn: z.number().min(0),
  ramCrit: z.number().min(0),
  ramWarn: z.number().min(0),
  diskCrit: z.number().min(0),
  diskWarn: z.number().min(0),
  praCrit: z.number().min(0),
  praWarn: z.number().min(0),
});

/**
 * Plan 28 — pénalité « Backup » du Health Score (onglet Administration
 * « Health Score », PUT /api/admin/health-backup) : MÊME schéma que le
 * chargement fichier health.json (défauts par clé — un fichier/PUT partiel
 * complète avec les défauts intégrés ; `enabled: false` par défaut → impact
 * zéro tant que l'admin n'active pas).
 */
const healthBackupSchema = z.object({
  enabled: z.boolean().default(false),
  staleHours: z.number().positive().default(BACKUP_STALE_HOURS),
  runningNoBackup: z.number().min(0).default(DEFAULT_HEALTH_CONFIG.backup.runningNoBackup),
  stale: z.number().min(0).default(DEFAULT_HEALTH_CONFIG.backup.stale),
});

/** Point A (2026-12-31) — pénalité « Ceph » du Health Score (health.json `ceph`). */
const healthCephSchema = z.object({
  enabled: z.boolean().default(DEFAULT_HEALTH_CONFIG.ceph.enabled),
  err: z.number().min(0).default(DEFAULT_HEALTH_CONFIG.ceph.err),
  warn: z.number().min(0).default(DEFAULT_HEALTH_CONFIG.ceph.warn),
  osdOut: z.number().min(0).default(DEFAULT_HEALTH_CONFIG.ceph.osdOut),
});

export const healthSchema = z.object({
  thresholds: healthThresholdsSchema.default(DEFAULT_HEALTH_CONFIG.thresholds),
  penalties: healthPenaltiesSchema.default(DEFAULT_HEALTH_CONFIG.penalties),
  backup: healthBackupSchema.default(DEFAULT_HEALTH_CONFIG.backup),
  ceph: healthCephSchema.default(DEFAULT_HEALTH_CONFIG.ceph),
});

/** Chemin d'écriture de health.json (racine — priorité de chargement). */
export function healthWritePath(): string {
  return configCandidates('health.json')[0];
}

/**
 * Valide un payload « health-backup » (PUT /api/admin/health-backup) avec le
 * MÊME schéma que le chargement fichier (pattern parseOvercommitPayload).
 */
export function parseHealthBackupPayload(body: unknown): { ok: true; config: HealthBackupConfig } | { ok: false; message: string } {
  try {
    return { ok: true, config: healthBackupSchema.parse(body) };
  } catch (err) {
    // ZodError → message lisible « chemin : erreur » (le JSON brut zod n'est
    // pas fait pour l'affichage utilisateur).
    const message =
      err instanceof z.ZodError
        ? err.issues.map((i) => `${i.path.join('.') || '(racine)'} : ${i.message}`).join(' · ')
        : (err as Error).message;
    return { ok: false, message };
  }
}

// --- audit.json (checks + seuils + pénalités du score de configuration) ---------

const auditChecksSchema = z.object({
  'guests.qemu_without_agent': z.object({ enabled: z.boolean() }).default(DEFAULT_AUDIT_CONFIG.checks['guests.qemu_without_agent']),
  'guests.privileged_containers': z.object({ enabled: z.boolean() }).default(DEFAULT_AUDIT_CONFIG.checks['guests.privileged_containers']),
  'guests.cpu_host_type': z.object({ enabled: z.boolean() }).default(DEFAULT_AUDIT_CONFIG.checks['guests.cpu_host_type']),
  'network.bridge_without_ports': z.object({ enabled: z.boolean() }).default(DEFAULT_AUDIT_CONFIG.checks['network.bridge_without_ports']),
  'storage.thin_pool_overprovisioning': z.object({ enabled: z.boolean() }).default(DEFAULT_AUDIT_CONFIG.checks['storage.thin_pool_overprovisioning']),
  'system.memory_overcommit': z.object({ enabled: z.boolean() }).default(DEFAULT_AUDIT_CONFIG.checks['system.memory_overcommit']),
  'system.node_version_mismatch': z.object({ enabled: z.boolean() }).default(DEFAULT_AUDIT_CONFIG.checks['system.node_version_mismatch']),
  'guests.autostart': z.object({ enabled: z.boolean() }).default(DEFAULT_AUDIT_CONFIG.checks['guests.autostart']),
  'guests.stuck_snapshots': z
    .object({ enabled: z.boolean(), maxAgeDays: z.number().positive() })
    .default(DEFAULT_AUDIT_CONFIG.checks['guests.stuck_snapshots']),
  'guests.replication_state': z
    .object({ enabled: z.boolean(), maxStalenessHours: z.number().positive() })
    .default(DEFAULT_AUDIT_CONFIG.checks['guests.replication_state']),
  'network.bond_members': z
    .object({ enabled: z.boolean(), minMembers: z.number().int().positive() })
    .default(DEFAULT_AUDIT_CONFIG.checks['network.bond_members']),
  'system.zfs_arc_max': z
    .object({ enabled: z.boolean(), maxPctOfRam: z.number().min(0).max(100) })
    .default(DEFAULT_AUDIT_CONFIG.checks['system.zfs_arc_max']),
  'disks.disk_errors': z.object({ enabled: z.boolean() }).default(DEFAULT_AUDIT_CONFIG.checks['disks.disk_errors']),
  'disks.disk_service_life': z
    .object({ enabled: z.boolean(), warnPct: z.number().min(0).max(100), critPct: z.number().min(0).max(100) })
    .refine((c) => c.critPct >= c.warnPct, { message: 'critPct doit être ≥ warnPct' })
    .default(DEFAULT_AUDIT_CONFIG.checks['disks.disk_service_life']),
  'system.failed_units': z.object({ enabled: z.boolean() }).default(DEFAULT_AUDIT_CONFIG.checks['system.failed_units']),
  'system.pending_reboot': z.object({ enabled: z.boolean() }).default(DEFAULT_AUDIT_CONFIG.checks['system.pending_reboot']),
  'system.security_updates': z
    .object({ enabled: z.boolean(), warnCount: z.number().int().nonnegative() })
    .default(DEFAULT_AUDIT_CONFIG.checks['system.security_updates']),
  'security.certificate_expiry': z
    .object({ enabled: z.boolean(), warnDays: z.number().positive(), critDays: z.number().positive() })
    .refine((c) => c.critDays < c.warnDays, { message: 'critDays doit être < warnDays' })
    .default(DEFAULT_AUDIT_CONFIG.checks['security.certificate_expiry']),
  'system.time_synchronisation': z
    .object({ enabled: z.boolean(), warnMs: z.number().positive(), critMs: z.number().positive() })
    .refine((c) => c.critMs > c.warnMs, { message: 'critMs doit être > warnMs' })
    .default(DEFAULT_AUDIT_CONFIG.checks['system.time_synchronisation']),
  // Phase 5 (point F — santé Ceph, tables Telegraf ceph_*).
  'storage.ceph_health': z
    .object({ enabled: z.boolean() })
    .default(DEFAULT_AUDIT_CONFIG.checks['storage.ceph_health']),
});

const auditSchema = z.object({
  penalties: z
    .object({ crit: z.number().min(0), warn: z.number().min(0), info: z.number().min(0) })
    .default(DEFAULT_AUDIT_CONFIG.penalties),
  /**
   * Poids par check (points retirés par constat, toutes sévérités confondues) —
   * optionnel : absent → pénalité de sévérité. Le store admin
   * (data/audit-weights.json, onglet « Poids d'audit ») PRIME clé par clé.
   */
  weights: z.record(z.string(), z.number().min(0).max(100)).optional(),
  labelNominal: z.number().min(0).max(100).default(DEFAULT_AUDIT_CONFIG.labelNominal),
  labelDegraded: z.number().min(0).max(100).default(DEFAULT_AUDIT_CONFIG.labelDegraded),
  checks: auditChecksSchema.default(DEFAULT_AUDIT_CONFIG.checks),
});

function overcommitCandidates(): string[] {
  return [path.resolve(process.cwd(), 'overcommit.json'), path.resolve(here, '../../../../overcommit.json')];
}

/** Chemin d'ÉCRITURE d'overcommit.json (premier candidat = priorité de chargement). */
export function overcommitWritePath(): string {
  return overcommitCandidates()[0];
}

/**
 * Valide un payload « overcommit » (PUT /api/admin/overcommit — onglet
 * Administration « Seuils d'usage ») avec le MÊME schéma que le chargement
 * fichier : jamais de valeur invalide en mémoire (critPct ≥ warnPct, bornes…).
 */
export function parseOvercommitPayload(body: unknown): { ok: true; config: OvercommitConfig } | { ok: false; message: string } {
  try {
    return { ok: true, config: overcommitSchema.parse(body) };
  } catch (err) {
    // ZodError → message lisible « chemin : erreur » (le JSON brut zod n'est
    // pas fait pour l'affichage utilisateur).
    const message =
      err instanceof z.ZodError
        ? err.issues.map((i) => `${i.path.join('.') || '(racine)'} : ${i.message}`).join(' · ')
        : (err as Error).message;
    return { ok: false, message };
  }
}

function configCandidates(name: string): string[] {
  return [path.resolve(process.cwd(), name), path.resolve(here, '../../../../', name)];
}

/** Charge overcommit.json (racine du repo) ; absent → defaults intégrés, invalide → fail-fast. */
function loadOvercommitConfig(): { config: OvercommitConfig; mtime: number } {
  for (const file of overcommitCandidates()) {
    if (!existsSync(file)) continue;
    let parsed: OvercommitConfig;
    try {
      parsed = overcommitSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
    } catch (err) {
      throw new Error(`overcommit.json invalide (${file}) : ${(err as Error).message}`);
    }
    return { config: parsed, mtime: statSync(file).mtimeMs };
  }
  return { config: DEFAULT_OVERCOMMIT_CONFIG, mtime: 0 };
}

/**
 * Hot-reload d'overcommit.json (appelé à chaque tick du poller) : si le fichier a changé
 * et est valide → appliqué sans restart ; s'il est invalide → configuration précédente
 * conservée (warning, pas de retry tant que le mtime ne change pas).
 */
export function reloadOvercommitConfig(cfg: AppConfig, logger: Pick<Console, 'info' | 'warn'>): void {
  for (const file of overcommitCandidates()) {
    if (!existsSync(file)) continue; // candidat absent → on tente le suivant (racine)
    const mtime = statSync(file).mtimeMs;
    if (mtime === cfg.overcommitMtime) return;
    try {
      cfg.overcommit = overcommitSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
      cfg.overcommitMtime = mtime;
      logger.info('overcommit.json modifié : seuils de surallocation rechargés');
    } catch (err) {
      cfg.overcommitMtime = mtime;
      logger.warn(`overcommit.json invalide, configuration précédente conservée : ${(err as Error).message}`);
    }
    return;
  }
}

/** Charge health.json (racine) ; absent → défauts intégrés, invalide → fail-fast. */
function loadHealthConfig(): { config: HealthConfig; mtime: number } {
  for (const file of configCandidates('health.json')) {
    if (!existsSync(file)) continue;
    let parsed: HealthConfig;
    try {
      parsed = healthSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
    } catch (err) {
      throw new Error(`health.json invalide (${file}) : ${(err as Error).message}`);
    }
    return { config: parsed, mtime: statSync(file).mtimeMs };
  }
  return { config: DEFAULT_HEALTH_CONFIG, mtime: 0 };
}

/** Charge audit.json (racine) ; absent → défauts intégrés, invalide → fail-fast. */
function loadAuditConfig(): { config: AuditConfig; mtime: number } {
  for (const file of configCandidates('audit.json')) {
    if (!existsSync(file)) continue;
    let parsed: AuditConfig;
    try {
      parsed = auditSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
    } catch (err) {
      throw new Error(`audit.json invalide (${file}) : ${(err as Error).message}`);
    }
    return { config: parsed, mtime: statSync(file).mtimeMs };
  }
  return { config: DEFAULT_AUDIT_CONFIG, mtime: 0 };
}

/**
 * Hot-reload de health.json + audit.json (appelé à chaque tick du poller) : même
 * mécanique que overcommit.json — fichier modifié + valide → appliqué sans restart ;
 * invalide → configuration précédente conservée (warning).
 */
export function reloadTunableConfigs(cfg: AppConfig, logger: Pick<Console, 'info' | 'warn'>): void {
  const reload = (
    name: string,
    schema: z.ZodTypeAny,
    getMtime: () => number,
    setMtime: (ms: number) => void,
    apply: (v: unknown) => void,
  ) => {
    for (const file of configCandidates(name)) {
      if (!existsSync(file)) continue; // candidat absent → on tente le suivant (racine)
      const mtime = statSync(file).mtimeMs;
      if (mtime === getMtime()) return;
      try {
        apply(schema.parse(JSON.parse(readFileSync(file, 'utf8'))));
        setMtime(mtime);
        logger.info(`${name} modifié : configuration rechargée`);
      } catch (err) {
        setMtime(mtime);
        logger.warn(`${name} invalide, configuration précédente conservée : ${(err as Error).message}`);
      }
      return;
    }
  };
  reload('health.json', healthSchema, () => cfg.healthMtime, (ms) => (cfg.healthMtime = ms), (v) => (cfg.health = v as HealthConfig));
  reload('audit.json', auditSchema, () => cfg.auditMtime, (ms) => (cfg.auditMtime = ms), (v) => (cfg.audit = v as AuditConfig));
}

const storageVolumesSchema = z.object({
  /** Taille d'autorité d'un LUN iSCSI (octets), par nom de datastore iSCSI. */
  lunSizes: z.record(z.string(), z.number().int().positive()).default({}),
});

/**
 * Charge storage-volumes.json (racine du repo, optionnel) : `{ "lunSizes": { "<iscsi>": octets } }`.
 * Absent → aucun LUN de taille connue (les capacités iSCSI restent des bornes basses Σ VG).
 * Invalide → fail-fast au démarrage (pas de hot-reload : c'est une donnée de parc stable).
 */
function loadStorageVolumesConfig(): Record<string, number> {
  for (const file of [path.resolve(process.cwd(), 'storage-volumes.json'), path.resolve(here, '../../../../storage-volumes.json')]) {
    if (!existsSync(file)) continue;
    try {
      return storageVolumesSchema.parse(JSON.parse(readFileSync(file, 'utf8'))).lunSizes;
    } catch (err) {
      throw new Error(`storage-volumes.json invalide (${file}) : ${(err as Error).message}`);
    }
  }
  return {};
}

export function loadConfig(): AppConfig {
  const env = envSchema.parse(process.env);
  const { endpoints, defaultEndpointId, pbs } = loadEndpoints(env);
  const { config: overcommit, mtime: overcommitMtime } = loadOvercommitConfig();
  const { config: health, mtime: healthMtime } = loadHealthConfig();
  const { config: audit, mtime: auditMtime } = loadAuditConfig();
  const lunSizes = loadStorageVolumesConfig();
  const cfg: AppConfig = {
    endpoints,
    pbs,
    defaultEndpointId,
    tlsRejectUnauthorized: env.TLS_REJECT_UNAUTHORIZED === 'true',
    mock: env.MOCK === '1',
    mockScenario: env.MOCK_SCENARIO,
    port: env.PORT,
    overcommit,
    overcommitMtime,
    health,
    healthMtime,
    audit,
    auditMtime,
    lunSizes,
    influx: {
      enabled: env.INFLUX_TOKEN.length > 0,
      url: env.INFLUX_URL.replace(/\/$/, ''),
      token: env.INFLUX_TOKEN,
      rawDb: env.INFLUX_RAW_DB,
      aggDb: env.INFLUX_AGG_DB,
      rrdDb: env.INFLUX_RRD_DB,
      caCert: env.INFLUX_CA_CERT ? resolvePath(env.INFLUX_CA_CERT) : '',
      queueMax: env.INFLUX_QUEUE_MAX,
      flushMaxLines: env.INFLUX_FLUSH_MAX_LINES,
      flushMaxRetries: env.INFLUX_FLUSH_MAX_RETRIES,
      queryChunkDays: env.INFLUX_QUERY_CHUNK_DAYS,
      queryFileLimit: env.INFLUX_QUERY_FILE_LIMIT,
      archiveIntervalMs: env.INFLUX_ARCHIVE_INTERVAL_HOURS * 3_600_000,
      archiveAgeMs: env.INFLUX_ARCHIVE_AGE_DAYS * 86_400_000,
      archiveDir: resolvePath(env.INFLUX_ARCHIVE_DIR),
      backupDir: resolvePath(env.INFLUX_BACKUP_DIR),
      containerName: env.INFLUX_CONTAINER_NAME,
      dataDir: resolvePath(env.INFLUX_DATA_DIR),
      deployMode: env.INFLUX_DEPLOY_MODE,
      systemdUnit: env.INFLUX_SYSTEMD_UNIT,
      sshTarget: env.INFLUX_SSH_TARGET,
      sshKey: env.INFLUX_SSH_KEY,
      k8sPod: env.INFLUX_K8S_POD,
      k8sNamespace: env.INFLUX_K8S_NAMESPACE,
      backupIntervalHours: env.INFLUX_BACKUP_INTERVAL_HOURS,
      backupKeepPerDb: env.INFLUX_BACKUP_KEEP_PER_DB,
      backupCopyDir: env.INFLUX_BACKUP_COPY_DIR.trim() === '' ? undefined : env.INFLUX_BACKUP_COPY_DIR.trim(),
    },
    authFile: resolvePath('data/auth.json'),
    auditFile: resolvePath('data/admin-audit.jsonl'),
    auditHmacKey: env.AUDIT_HMAC_KEY,
    sessionTtlMs: env.AUTH_SESSION_TTL_HOURS * 3_600_000,
    influxActionGroups: env.INFLUX_ACTION_GROUPS.split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0),
    alarmActionGroups: env.ALARM_ACTION_GROUPS.split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0),
    centreon: {
      restToken: env.CENTREON_REST_TOKEN,
      nscaPassword: env.CENTREON_NSCA_PASSWORD,
      clapiPassword: env.CENTREON_CLAPI_PASSWORD,
    },
  };
  if (env.TLS_KEY && env.TLS_CERT) {
    cfg.tls = { key: resolvePath(env.TLS_KEY), cert: resolvePath(env.TLS_CERT) };
  }
  // Verrou option (b) : TLS_REJECT_UNAUTHORIZED=true impose un caFile par endpoint
  // (échec explicite au démarrage sinon — pas d'échec TLS silencieux au premier poll).
  // Les serveurs PBS suivent la même posture (même mécanisme caFile).
  checkTlsPosture([...cfg.endpoints, ...cfg.pbs], cfg.tlsRejectUnauthorized);
  return cfg;
}
