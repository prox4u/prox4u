#!/usr/bin/env bash
# Prox4u — préflight READ-ONLY (plan 72 A) : « tout est-il prêt pour déployer ? »
# N'ÉCRIT RIEN (aucun fichier, aucune rotation — GET/PING/lecture seule uniquement).
# Exécutable depuis le serveur applicatif comme depuis un poste d'admin.
#
# Usage :
#   ./deploiement/00-doctor.sh [--json] [--quiet] [dossier-install]
#     --json    sortie machine (un objet par check : status/section/check/message)
#     --quiet   n'affiche que les avertissements et les blocages
#     dossier-install  racine de l'application (défaut : dossier parent du kit)
#
# Codes de sortie : 0 = tout vert · 1 = avertissements · 2 = au moins un blocage.
# Sections : S1 système · S2 configuration · S3 services · S4 TLS · S5 topologie/agents.
set -uo pipefail

DRY_JSON=0; QUIET=0
ARGS=()
for a in "$@"; do
  case "$a" in
    --json) DRY_JSON=1 ;;
    --quiet) QUIET=1 ;;
    *) ARGS+=("$a") ;;
  esac
done
INSTALL_DIR="${ARGS[0]:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
cd "$INSTALL_DIR" || { echo "✗ dossier introuvable : $INSTALL_DIR" >&2; exit 2; }

# --- Collecte des résultats ------------------------------------------------------
N_OK=0; N_WARN=0; N_FAIL=0
JSON_LINES=()
# res <status> <section> <check> <message>
res() {
  local status="$1" section="$2" check="$3" message="$4"
  case "$status" in
    ok)   N_OK=$((N_OK + 1));   [[ "$QUIET" -eq 1 ]] || printf '  ✅ %s\n' "$message" ;;
    warn) N_WARN=$((N_WARN + 1)); printf '  ⚠️  %s\n' "$message" ;;
    fail) N_FAIL=$((N_FAIL + 1)); printf '  ❌ %s\n' "$message" ;;
    info) printf '  ℹ️  %s\n' "$message" ;;
  esac
  [[ "$DRY_JSON" -eq 1 ]] && JSON_LINES+=("$(node -e '
    const [status, section, check, message] = process.argv.slice(1);
    console.log(JSON.stringify({ status, section, check, message }));' "$status" "$section" "$check" "$message")")
  return 0
}
section() { [[ "$QUIET" -eq 1 ]] || printf '\n== %s ==\n' "$1"; }

curl_k() { curl -sk --max-time 10 "$@"; } # sonde lecture seule : -k assumé (cert auto-signé en labo)

# .env → variables (mêmes conventions que 30-env-setup.sh)
if [[ -f .env ]]; then set -a; # shellcheck disable=SC1091
  source .env; set +a; fi
PORT="${PORT:-8080}"
INFLUX_URL="${INFLUX_URL:-}"
INFLUX_TOKEN="${INFLUX_TOKEN:-}"
INFLUX_RAW_DB="${INFLUX_RAW_DB:-raw}"

# influx_sql <sql> → stdout (rows CSV) ou rien + code HTTP dans la variable INFLUX_HTTP
influx_sql() {
  local body resp
  body=$(node -e 'console.log(JSON.stringify({ db: process.argv[1], q: process.argv[2] }))' "$INFLUX_RAW_DB" "$1")
  resp=$(curl_k -o /tmp/.prox4u-doctor-influx.$$ -w '%{http_code}' -X POST "${INFLUX_URL}/api/v3/query_sql" \
    -H "Authorization: Bearer ${INFLUX_TOKEN}" -H 'Content-Type: application/json' -d "$body" 2>/dev/null)
  INFLUX_HTTP="${resp:-000}"
  [[ "$INFLUX_HTTP" == "200" ]] && cat "/tmp/.prox4u-doctor-influx.$$" 2>/dev/null
  rm -f "/tmp/.prox4u-doctor-influx.$$"
}

# ================================================================================
section "S1 — Système"
# Node ≥ engines
NODE_MIN=$(node -e 'const e=require("./package.json").engines?.node??""; const m=e.match(/(\d+)/); console.log(m?m[1]:"20")' 2>/dev/null || echo 20)
NODE_HAS=$(node -v 2>/dev/null | sed 's/^v//' | cut -d. -f1)
if [[ -z "$NODE_HAS" ]]; then res fail S1 node "node introuvable — installer Node.js ≥ ${NODE_MIN} (DEPLOY.md §1)"
elif (( NODE_HAS >= NODE_MIN )); then res ok S1 node "node v${NODE_HAS} (≥ ${NODE_MIN})"
else res fail S1 node "node v${NODE_HAS} < ${NODE_MIN} requis (engines package.json)"; fi
# pnpm (build)
if command -v pnpm >/dev/null 2>&1; then res ok S1 pnpm "pnpm présent"
else res warn S1 pnpm "pnpm introuvable — requis pour 25-build.sh (npm install -g pnpm ou corepack enable)"; fi
# docker + compose
if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
  res ok S1 docker "docker + plugin compose présents"
  # conteneur influxdb
  HEALTH=$(docker inspect -f '{{.State.Health.Status}}' prox4u-influxdb 2>/dev/null || echo absent)
  case "$HEALTH" in
    healthy) res ok S1 influxdb "conteneur prox4u-influxdb healthy" ;;
    starting) res warn S1 influxdb "conteneur prox4u-influxdb EN DÉMARRAGE (start_period) — relancer le doctor dans ~30 s" ;;
    unhealthy) res fail S1 influxdb "conteneur prox4u-influxdb UNHEALTHY — docker compose logs influxdb" ;;
    absent) res warn S1 influxdb "conteneur prox4u-influxdb absent — docker compose up -d influxdb (après 40-tls-init.sh + 50-influxdb-init.sh)" ;;
    *) res warn S1 influxdb "conteneur prox4u-influxdb : état « ${HEALTH} »" ;;
  esac
else
  res warn S1 docker "docker/compose absents — sudo ./deploiement/03-docker-install.sh (bootstrap greenfield)"
fi
# DNS du domaine (si Caddy déployé — lot 72 C)
if [[ -f /etc/prox4u/Caddyfile ]]; then
  DOMAIN=$(head -1 /etc/prox4u/Caddyfile | awk '{print $1}')
  if getent hosts "$DOMAIN" >/dev/null 2>&1; then res ok S1 dns "domaine « ${DOMAIN} » résolvable (DNS interne)"
  else res warn S1 dns "domaine « ${DOMAIN} » NON résolvable — entrée DNS à créer côté client (nom → IP du serveur applicatif)"; fi
else
  res info S1 dns "pas de /etc/prox4u/Caddyfile (TLS public non déployé — lot 72 C) — check DNS ignoré"
fi
# Port applicatif
PORT_LISTEN=$(ss -tln 2>/dev/null | awk -v p=":${PORT}$" '$4 ~ p {print 1; exit}')
if [[ "$PORT_LISTEN" == "1" ]]; then
  CODE=$(curl_k -o /dev/null -w '%{http_code}' "https://localhost:${PORT}/api/health" 2>/dev/null || echo 000)
  if [[ "$CODE" == "200" ]]; then res ok S1 port "port ${PORT} servi PAR prox4u (/api/health 200)"
  else res fail S1 port "port ${PORT} occupé par un AUTRE processus (/api/health → ${CODE})"; fi
else
  res info S1 port "port ${PORT} libre — service prox4u non démarré (install-service.sh)"
fi
# systemd
if command -v systemctl >/dev/null 2>&1; then
  SYSS=$(systemctl is-system-running 2>/dev/null || echo unknown)
  case "$SYSS" in
    running) res ok S1 systemd "systemd running" ;;
    degraded) res warn S1 systemd "systemd degraded — systemctl --failed" ;;
    *) res info S1 systemd "systemd : ${SYSS}" ;;
  esac
else res info S1 systemd "systemctl absent (environnement non systemd) — ignoré"; fi
# Disque / RAM (informationnel)
DISK_AVAIL=$(df -BG --output=avail / 2>/dev/null | tail -1 | tr -dc '0-9')
[[ -n "$DISK_AVAIL" ]] && { (( DISK_AVAIL >= 5 )) && res ok S1 disk "disque / : ${DISK_AVAIL} Go disponibles" || res warn S1 disk "disque / : ${DISK_AVAIL} Go (< 5 Go)"; }
RAM_AVAIL=$(free -m 2>/dev/null | awk '/^Mem:/{print int($7/1024)}')
[[ -n "$RAM_AVAIL" ]] && { (( RAM_AVAIL >= 1 )) && res ok S1 ram "RAM disponible : ${RAM_AVAIL} Go" || res warn S1 ram "RAM disponible : ${RAM_AVAIL} Go (< 1 Go)"; }

# ================================================================================
section "S2 — Configuration"
# .env + clés requises
if [[ ! -f .env ]]; then res fail S2 env ".env absent — 30-env-setup.sh"; else
  REQUIRED_ENV=(INFLUX_URL INFLUX_TOKEN AUDIT_HMAC_KEY TLS_KEY TLS_CERT EXPLORER_SESSION_KEY)
  SECONDARY_ENV=(INFLUX_RAW_DB INFLUX_AGG_DB INFLUX_RRD_DB PORT INFLUX_UID INFLUX_GID INFLUX_LAN_BIND)
  MISSING=(); CHANGE_ME=()
  for k in "${REQUIRED_ENV[@]}" "${SECONDARY_ENV[@]}"; do
    v="${!k:-}"
    if [[ -z "$v" ]]; then MISSING+=("$k"); elif [[ "$v" == "CHANGE_ME" ]]; then CHANGE_ME+=("$k"); fi
  done
  (( ${#MISSING[@]} == 0 && ${#CHANGE_ME[@]} == 0 )) && res ok S2 env ".env complet (${#REQUIRED_ENV[@]} clés requises + ${#SECONDARY_ENV[@]} secondaires)" || {
    (( ${#MISSING[@]} > 0 )) && res fail S2 env ".env : clés manquantes/vides — ${MISSING[*]}"
    (( ${#CHANGE_ME[@]} > 0 )) && res fail S2 env ".env : valeurs CHANGE_ME — ${CHANGE_ME[*]}"
  }
fi
# clusters.json
CLUSTERS_OK=0
if [[ ! -f clusters.json ]]; then res warn S2 clusters "clusters.json absent — 10-proxmox-token.sh --write-clusters (aucun endpoint surveillé)"
elif ! node -e 'JSON.parse(require("fs").readFileSync("clusters.json","utf8"))' 2>/dev/null; then
  res fail S2 clusters "clusters.json JSON INVALIDE"
else
  CLUSTERS_OK=1
  EP_COUNT=$(node -e 'const c=JSON.parse(require("fs").readFileSync("clusters.json","utf8")); console.log((c.endpoints??[]).length)')
  res ok S2 clusters "clusters.json valide — ${EP_COUNT} endpoint(s)"
  # champs requis + tokens + mots-clés topologie (une ligne par endpoint, TSV)
  while IFS=$'\t' read -r ep_id ep_name ep_url ep_user ep_tokenid ep_tokenval ep_topo ep_aclr; do
    [[ -z "$ep_id" ]] && continue
    BAD=()
    [[ -z "$ep_user" || -z "$ep_tokenid" ]] && BAD+=("user/tokenId")
    [[ -z "$ep_tokenval" || "$ep_tokenval" == "CHANGE_ME" ]] && BAD+=("tokenValue CHANGE_ME/absent")
    if (( ${#BAD[@]} > 0 )); then
      res fail S2 "clusters[${ep_id}]" "endpoint « ${ep_id} » : ${BAD[*]} — 10-proxmox-token.sh"
    else
      res ok S2 "clusters[${ep_id}]" "endpoint « ${ep_id} » (${ep_url}) — token présent"
    fi
    if [[ -n "$ep_aclr" ]]; then res warn S2 "clusters[${ep_id}]" "topologie « ${ep_id} » : mots-clés à remplacer — ${ep_aclr} (11-proxmox-topology.sh --write ou clusters.json + restart)"
    elif [[ -z "$ep_topo" ]]; then res warn S2 "clusters[${ep_id}]" "endpoint « ${ep_id} » sans topologie — 11-proxmox-topology.sh --endpoint ${ep_id} --write (PRA/carte physique)"
    fi
  done < <(node -e '
    const c = JSON.parse(require("fs").readFileSync("clusters.json", "utf8"));
    for (const e of c.endpoints ?? []) {
      const nodes = e.topology?.nodes ?? [];
      const topo = nodes.map((n) => n.name).join(",");
      const aclr = nodes.filter((n) => /_A_CHANGER/.test(JSON.stringify(n))).map((n) => n.name).join(",");
      console.log([e.id ?? "", e.name ?? "", e.url ?? "", e.user ?? "", e.tokenId ?? "", e.tokenValue ?? "", topo, aclr].join("\t"));
    }' 2>/dev/null)
fi
# Stores data/*.json + configs racine — validation structurelle (parse)
BAD_JSON=()
for f in health.json overcommit.json audit.json data/*.json; do
  [[ -f "$f" ]] || continue
  node -e 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))' "$f" 2>/dev/null || BAD_JSON+=("$f")
done
(( ${#BAD_JSON[@]} == 0 )) && res ok S2 stores "tous les stores JSON (racine + data/*.json) parsent" \
  || res fail S2 stores "JSON INVALIDE : ${BAD_JSON[*]}"
# Permissions (sensibles : pas de lecture groupe/autre)
LOOSE=()
for f in .env clusters.json data/auth.json data/influxdb/admin-token.json; do
  [[ -f "$f" ]] || continue
  PERM=$(stat -c '%a' "$f" 2>/dev/null || echo "")
  [[ -n "$PERM" ]] && (( 8#$PERM & 8#077 )) && LOOSE+=("$f ($PERM)")
done
for f in data/tls/*-key.pem; do
  [[ -f "$f" ]] || continue
  PERM=$(stat -c '%a' "$f" 2>/dev/null || echo "")
  [[ -n "$PERM" ]] && (( 8#$PERM & 8#077 )) && LOOSE+=("$f ($PERM)")
done
(( ${#LOOSE[@]} == 0 )) && res ok S2 perms "fichiers sensibles chmod ≤ 600" \
  || res warn S2 perms "fichiers sensibles lisibles au-delà du propriétaire : ${LOOSE[*]} — chmod 600"

# ================================================================================
section "S3 — Services"
# InfluxDB (token + requête minimale)
if [[ -z "$INFLUX_URL" || -z "$INFLUX_TOKEN" ]]; then
  res warn S3 influx "INFLUX_URL/INFLUX_TOKEN absents du .env — check ignoré"
else
  influx_sql "SELECT 1" >/dev/null
  case "$INFLUX_HTTP" in
    200) res ok S3 influx "InfluxDB ${INFLUX_URL} joignable + token valide (query_sql 200)" ;;
    401|403) res fail S3 influx "InfluxDB : token REFUSÉ (${INFLUX_HTTP}) — 50-influxdb-init.sh / INFLUX_TOKEN .env" ;;
    000) res fail S3 influx "InfluxDB ${INFLUX_URL} INJOIGNABLE — docker compose up -d influxdb ?" ;;
    *) res fail S3 influx "InfluxDB : HTTP ${INFLUX_HTTP}" ;;
  esac
fi
# Endpoints PVE (token valide — GET lecture seule)
declare -A PVE_NODES=()
if (( CLUSTERS_OK == 1 )); then
  while IFS=$'\t' read -r ep_id ep_url ep_user ep_tokenid ep_tokenval; do
    [[ -z "$ep_id" ]] && continue
    # Sonde = /cluster/resources (DA.Read — le rôle lecture seule l'exige) : valide le
    # token ET donne la liste des nœuds (type=node) pour S5 (topologie + Telegraf).
    CODE=$(curl_k -o "/tmp/.prox4u-doctor-pve.$$" -w '%{http_code}' \
      -H "Authorization: PVEAPIToken=${ep_user}!${ep_tokenid}=${ep_tokenval}" \
      "${ep_url}/api2/json/cluster/resources" 2>/dev/null || echo 000)
    case "$CODE" in
      200) res ok S3 "pve[${ep_id}]" "API PVE « ${ep_id} » joignable, token valide"
        NODES=$(node -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); console.log((d.data??[]).filter(r=>r.type==="node").map(r=>r.node).join(","))' "/tmp/.prox4u-doctor-pve.$$" 2>/dev/null)
        PVE_NODES["$ep_id"]="${NODES:-}" ;;
      401|403) res fail S3 "pve[${ep_id}]" "API PVE « ${ep_id} » : token REFUSÉ (${CODE}) — 10-proxmox-token.sh" ;;
      000) res fail S3 "pve[${ep_id}]" "API PVE « ${ep_id} » INJOIGNABLE (${ep_url})" ;;
      *) res warn S3 "pve[${ep_id}]" "API PVE « ${ep_id} » : HTTP ${CODE}" ;;
    esac
    rm -f "/tmp/.prox4u-doctor-pve.$$"
  done < <(node -e '
    const c = JSON.parse(require("fs").readFileSync("clusters.json", "utf8"));
    for (const e of c.endpoints ?? []) console.log([e.id??"", e.url??"", e.user??"", e.tokenId??"", e.tokenValue??""].join("\t"));
  ' 2>/dev/null)
fi
# PBS (non bloquant)
if (( CLUSTERS_OK == 1 )) && node -e 'const c=JSON.parse(require("fs").readFileSync("clusters.json","utf8")); process.exit((c.pbs??[]).length?0:1)' 2>/dev/null; then
  while IFS=$'\t' read -r pbs_id pbs_url pbs_apiid pbs_apitoken; do
    [[ -z "$pbs_id" ]] && continue
    # Deux séparateurs essayés (même logique que pbs-client.ts : « : » doc PBS, « = » PVE).
    CODE=$(curl_k -o /dev/null -w '%{http_code}' -H "Authorization: PBSAPIToken ${pbs_apiid}=${pbs_apitoken}" "${pbs_url}/api2/json/admin/datastore" 2>/dev/null || echo 000)
    if [[ "$CODE" == "401" || "$CODE" == "403" ]]; then
      CODE=$(curl_k -o /dev/null -w '%{http_code}' -H "Authorization: PBSAPIToken ${pbs_apiid}:${pbs_apitoken}" "${pbs_url}/api2/json/admin/datastore" 2>/dev/null || echo 000)
    fi
    if [[ "$CODE" == "200" ]]; then res ok S3 "pbs[${pbs_id}]" "PBS « ${pbs_id} » joignable, token valide"
    elif [[ "$CODE" == "401" || "$CODE" == "403" ]]; then res warn S3 "pbs[${pbs_id}]" "PBS « ${pbs_id} » : token refusé (${CODE}) — 12-pbs-token.sh (non bloquant)"
    else res warn S3 "pbs[${pbs_id}]" "PBS « ${pbs_id} » : HTTP ${CODE} (non bloquant)"; fi
  done < <(node -e '
    const c = JSON.parse(require("fs").readFileSync("clusters.json", "utf8"));
    for (const p of c.pbs ?? []) console.log([p.id??"", p.url??"", p.apiId??"", p.apiToken??""].join("\t"));
  ' 2>/dev/null)
fi
# Service prox4u
if command -v systemctl >/dev/null 2>&1 && systemctl list-unit-files prox4u.service >/dev/null 2>&1; then
  ACT=$(systemctl is-active prox4u 2>/dev/null || echo inactive)
  [[ "$ACT" == "active" ]] && res ok S3 service "service prox4u actif" || res warn S3 service "service prox4u ${ACT} — systemctl status prox4u / journalctl -u prox4u"
else
  res warn S3 service "unit prox4u.service absente — sudo ./deploiement/install-service.sh"
fi

# ================================================================================
section "S4 — TLS"
check_cert() { # check_cert <fichier> <libellé>
  local f="$1" label="$2" enddate days
  [[ -f "$f" ]] || { res fail S4 tls "${label} : fichier absent (${f})"; return; }
  enddate=$(openssl x509 -enddate -noout -in "$f" 2>/dev/null | cut -d= -f2)
  [[ -z "$enddate" ]] && { res fail S4 tls "${label} : certificat illisible (${f})"; return; }
  days=$(( ( $(date -d "$enddate" +%s) - $(date +%s) ) / 86400 ))
  if (( days < 0 )); then res fail S4 tls "${label} : certificat EXPIRÉ (${enddate})"
  elif (( days < 30 )); then res warn S4 tls "${label} : expiry à ${days} j (${enddate}) — renouveler (PKI client / 40-tls-init.sh)"
  else res ok S4 tls "${label} : valide encore ${days} j"; fi
}
if [[ -n "${TLS_CERT:-}" ]]; then
  check_cert "$TLS_CERT" "certificat app (${TLS_CERT})"
else
  res warn S4 tls "TLS_CERT absent du .env — certificat app inconnu"
fi
if [[ -f /etc/prox4u/tls/fullchain.pem ]]; then
  check_cert /etc/prox4u/tls/fullchain.pem "certificat public PKI client"
  DOMAIN=$(head -1 /etc/prox4u/Caddyfile 2>/dev/null | awk '{print $1}')
  if [[ -n "$DOMAIN" ]] && ! openssl x509 -in /etc/prox4u/tls/fullchain.pem -noout -ext subjectAltName 2>/dev/null | grep -q "$DOMAIN"; then
    res warn S4 tls "SAN du certificat public sans « ${DOMAIN} » — vérifier la demande à la PKI client"
  fi
fi

# ================================================================================
section "S5 — Topologie & agents Telegraf"
if (( CLUSTERS_OK == 1 )); then
  while IFS=$'\t' read -r ep_id ep_topo; do
    [[ -z "$ep_id" ]] && continue
    PVE_LIST="${PVE_NODES[$ep_id]:-}"
    [[ -z "$PVE_LIST" ]] && continue # endpoint injoignable — déjà signalé en S3
    # Topologie vs API
    if [[ -z "$ep_topo" ]]; then
      res warn S5 "topo[${ep_id}]" "endpoint « ${ep_id} » sans topologie dans clusters.json — 11-proxmox-topology.sh --endpoint ${ep_id} --write"
    else
      MISSING_NODES=$(node -e '
        const pve = new Set(process.argv[1].split(",").filter(Boolean));
        const topo = new Set(process.argv[2].split(",").filter(Boolean));
        console.log([...pve].filter((n) => !topo.has(n)).join(","));' "$PVE_LIST" "$ep_topo" 2>/dev/null)
      if [[ -z "$MISSING_NODES" ]]; then res ok S5 "topo[${ep_id}]" "topologie alignée avec l'API (${ep_topo})"
      else res warn S5 "topo[${ep_id}]" "nœuds PVE absents de la topologie « ${ep_id} » : ${MISSING_NODES} — 11-proxmox-topology.sh --endpoint ${ep_id} --write (PRA/carte physique)"
      fi
    fi
    # Agents Telegraf (table system, 30 dernières minutes) — query_sql renvoie un
    # TABLEAU JSON (pas du CSV) : [{node:…}, …].
    if [[ -n "$INFLUX_URL" && -n "$INFLUX_TOKEN" && "$INFLUX_HTTP" == "200" ]]; then
      TELEGRAF_NODES=$(influx_sql "SELECT DISTINCT node FROM system WHERE time >= now() - INTERVAL '30 minutes'" 2>/dev/null \
        | node -e 'let s=""; process.stdin.on("data", (d) => (s += d)).on("end", () => { try { console.log(JSON.parse(s).map((r) => r.node).join(",")); } catch { console.log(""); } })' 2>/dev/null)
      NO_AGENT=$(node -e '
        const have = new Set(process.argv[1].split(",").filter(Boolean));
        const pve = process.argv[2].split(",").filter(Boolean);
        console.log(pve.filter((n) => !have.has(n)).join(","));' "${TELEGRAF_NODES:-}" "$PVE_LIST" 2>/dev/null)
      if [[ -z "$NO_AGENT" ]]; then res ok S5 "telegraf[${ep_id}]" "tous les nœuds de « ${ep_id} » poussent des métriques système"
      else res warn S5 "telegraf[${ep_id}]" "nœuds SANS agent Telegraf : ${NO_AGENT} — TELEGRAF_INFLUX_TOKEN=… ./deploiement/60-telegraf-nodes.sh EN ROOT sur chaque nœud"; fi
    fi
  done < <(node -e '
    const c = JSON.parse(require("fs").readFileSync("clusters.json", "utf8"));
    for (const e of c.endpoints ?? []) console.log([e.id??"", (e.topology?.nodes??[]).map(n=>n.name).join(",")].join("\t"));
  ' 2>/dev/null)
fi

# ================================================================================
# Sortie
EXIT_CODE=0
(( N_FAIL > 0 )) && EXIT_CODE=2 || (( N_WARN > 0 )) && EXIT_CODE=1
printf '\n—— doctor : %d ok · %d avertissement(s) · %d blocage(s) → exit %d\n' "$N_OK" "$N_WARN" "$N_FAIL" "$EXIT_CODE"
if [[ "$DRY_JSON" -eq 1 ]]; then
  node -e '
    const lines = process.argv.slice(1);
    const results = lines.map((l) => JSON.parse(l));
    const exitCode = results.some((r) => r.status === "fail") ? 2 : results.some((r) => r.status === "warn") ? 1 : 0;
    console.log(JSON.stringify({ generatedAt: new Date().toISOString(), exitCode, counts: {
      ok: results.filter((r) => r.status === "ok").length,
      warn: results.filter((r) => r.status === "warn").length,
      fail: results.filter((r) => r.status === "fail").length,
    }, results }, null, 2));' "${JSON_LINES[@]}"
fi
exit "$EXIT_CODE"