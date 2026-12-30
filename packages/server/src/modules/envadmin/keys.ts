/**
 * Plan 74 (lot ③ du plan 73 — REPORTÉ puis livré) — catalogue des clés `.env`
 * connues du schéma (`envSchema` de core/config.ts) : thème + sensibilité.
 *
 * SENSIBLE = secret (token, clé, mot de passe) : valeur JAMAIS renvoyée par
 * l'API (write-only total, posture clusters.json) + champ masqué dans l'UI.
 * Les NON-SENSIBLES ne sont pas plus lus : TOUTES les valeurs restent en
 * écriture-seule (seul l'état « défini / absent » du FICHIER est exposé).
 *
 * Ajouter une clé au envSchema → l'ajouter ici (sinon refusée au PUT :
 * allowlist explicite, pas de pollution du .env).
 */
export interface EnvKeyMeta {
  /** thème d'affichage (groupe de sections dans l'UI) */
  theme: 'pve' | 'app' | 'influx' | 'groups' | 'auth' | 'centreon';
  /** secret → champ masqué + badge « valeur masquée » */
  sensitive: boolean;
  /** avertissement UI (ex. AUDIT_HMAC_KEY : changer la clé casse la vérif de la chaîne) */
  warn?: 'hmac';
}

export const ENV_KEYS: Record<string, EnvKeyMeta> = {
  // --- Legacy mono-endpoint (utilisé SEULEMENT si clusters.json absent) ---
  PVE_URL: { theme: 'pve', sensitive: false },
  PVE_USER: { theme: 'pve', sensitive: false },
  PVE_TOKEN_ID: { theme: 'pve', sensitive: false },
  PVE_TOKEN_VALUE: { theme: 'pve', sensitive: true },
  // --- Application & TLS ---
  TLS_REJECT_UNAUTHORIZED: { theme: 'app', sensitive: false },
  MOCK: { theme: 'app', sensitive: false },
  MOCK_SCENARIO: { theme: 'app', sensitive: false },
  PORT: { theme: 'app', sensitive: false },
  TLS_KEY: { theme: 'app', sensitive: true },
  TLS_CERT: { theme: 'app', sensitive: true },
  INFLUX_CA_CERT: { theme: 'app', sensitive: false },
  // --- InfluxDB ---
  INFLUX_URL: { theme: 'influx', sensitive: false },
  INFLUX_TOKEN: { theme: 'influx', sensitive: true },
  INFLUX_RAW_DB: { theme: 'influx', sensitive: false },
  INFLUX_AGG_DB: { theme: 'influx', sensitive: false },
  INFLUX_RRD_DB: { theme: 'influx', sensitive: false },
  INFLUX_QUEUE_MAX: { theme: 'influx', sensitive: false },
  INFLUX_FLUSH_MAX_LINES: { theme: 'influx', sensitive: false },
  INFLUX_FLUSH_MAX_RETRIES: { theme: 'influx', sensitive: false },
  INFLUX_QUERY_CHUNK_DAYS: { theme: 'influx', sensitive: false },
  INFLUX_QUERY_FILE_LIMIT: { theme: 'influx', sensitive: false },
  INFLUX_ARCHIVE_INTERVAL_HOURS: { theme: 'influx', sensitive: false },
  INFLUX_ARCHIVE_AGE_DAYS: { theme: 'influx', sensitive: false },
  INFLUX_ARCHIVE_DIR: { theme: 'influx', sensitive: false },
  INFLUX_BACKUP_DIR: { theme: 'influx', sensitive: false },
  INFLUX_CONTAINER_NAME: { theme: 'influx', sensitive: false },
  INFLUX_DATA_DIR: { theme: 'influx', sensitive: false },
  INFLUX_DEPLOY_MODE: { theme: 'influx', sensitive: false },
  INFLUX_SYSTEMD_UNIT: { theme: 'influx', sensitive: false },
  INFLUX_SSH_TARGET: { theme: 'influx', sensitive: false },
  INFLUX_SSH_KEY: { theme: 'influx', sensitive: true },
  INFLUX_K8S_POD: { theme: 'influx', sensitive: false },
  INFLUX_K8S_NAMESPACE: { theme: 'influx', sensitive: false },
  INFLUX_BACKUP_INTERVAL_HOURS: { theme: 'influx', sensitive: false },
  INFLUX_BACKUP_KEEP_PER_DB: { theme: 'influx', sensitive: false },
  INFLUX_BACKUP_COPY_DIR: { theme: 'influx', sensitive: false },
  // --- Groupes d'action ---
  INFLUX_ACTION_GROUPS: { theme: 'groups', sensitive: false },
  ALARM_ACTION_GROUPS: { theme: 'groups', sensitive: false },
  // --- Auth & audit ---
  AUTH_SESSION_TTL_HOURS: { theme: 'auth', sensitive: false },
  AUDIT_HMAC_KEY: { theme: 'auth', sensitive: true, warn: 'hmac' },
  // --- Centreon ---
  CENTREON_REST_TOKEN: { theme: 'centreon', sensitive: true },
  CENTREON_NSCA_PASSWORD: { theme: 'centreon', sensitive: true },
  CENTREON_CLAPI_PASSWORD: { theme: 'centreon', sensitive: true },
};

/** Thèmes dans l'ordre d'affichage. */
export const ENV_THEMES: Array<{ id: EnvKeyMeta['theme']; keys: string[] }> = [
  { id: 'app', keys: Object.keys(ENV_KEYS).filter((k) => ENV_KEYS[k]!.theme === 'app') },
  { id: 'influx', keys: Object.keys(ENV_KEYS).filter((k) => ENV_KEYS[k]!.theme === 'influx') },
  { id: 'auth', keys: Object.keys(ENV_KEYS).filter((k) => ENV_KEYS[k]!.theme === 'auth') },
  { id: 'groups', keys: Object.keys(ENV_KEYS).filter((k) => ENV_KEYS[k]!.theme === 'groups') },
  { id: 'centreon', keys: Object.keys(ENV_KEYS).filter((k) => ENV_KEYS[k]!.theme === 'centreon') },
  { id: 'pve', keys: Object.keys(ENV_KEYS).filter((k) => ENV_KEYS[k]!.theme === 'pve') },
];