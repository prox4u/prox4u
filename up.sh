#!/usr/bin/env bash
# Prox4u — démarrage complet : InfluxDB (Docker) + application
# Usage: ./up.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

err() { echo "✗ $*" >&2; }
ok()  { echo "✓ $*"; }

# || true : une variable absente ne doit pas tuer le script (défaut appliqué ensuite)
env_get() { grep -E "^$1=" .env 2>/dev/null | head -1 | cut -d= -f2- || true; }

# Toolchain Node : l'app (étape 4) a besoin de node (npx pour le mode dev server.sh)
for bin in node npx; do
  command -v "$bin" >/dev/null 2>&1 || { err "$bin introuvable (toolchain Node absente) — voir deploiement/DEPLOY.md §Dépannage"; exit 1; }
done

# --- 1. Prérequis --------------------------------------------------------
[[ -f .env ]] || { err ".env absent — copier .env.example et le remplir"; exit 1; }

INFLUX_URL="$(env_get INFLUX_URL)"
INFLUX_TOKEN="$(env_get INFLUX_TOKEN)"
INFLUX_CA_CERT="$(env_get INFLUX_CA_CERT)"
INFLUX_UID="$(env_get INFLUX_UID)"; INFLUX_UID="${INFLUX_UID:-1500}"
INFLUX_GID="$(env_get INFLUX_GID)"; INFLUX_GID="${INFLUX_GID:-1500}"
PORT="$(env_get PORT)"; PORT="${PORT:-8080}"

if [[ ! -f data/tls/app-cert.pem || ! -f data/tls/influxdb-cert.pem ]]; then
  err "certificats TLS absents → lancer d'abord : ./deploiement/40-tls-init.sh"
  exit 1
fi
if [[ ! -f data/influxdb/admin-token.json ]]; then
  err "token InfluxDB absent → lancer d'abord : ./deploiement/50-influxdb-init.sh"
  exit 1
fi
if [[ -z "$INFLUX_TOKEN" || "$INFLUX_TOKEN" == "CHANGE_ME" ]]; then
  err "INFLUX_TOKEN vide ou CHANGE_ME dans .env → ./deploiement/50-influxdb-init.sh"
  exit 1
fi

# ownership des données : le conteneur tourne en non-root (uid/gid INFLUX_UID:INFLUX_GID)
OWN="$(stat -c '%u:%g' data/influxdb 2>/dev/null || echo '?')"
if [[ "$OWN" != "${INFLUX_UID}:${INFLUX_GID}" ]]; then
  err "data/influxdb est en $OWN, attendu ${INFLUX_UID}:${INFLUX_GID}"
  err "→ sudo chown -R ${INFLUX_UID}:${INFLUX_GID} data/influxdb"
  exit 1
fi

# --- 2. InfluxDB (Docker) -------------------------------------------------
if docker info >/dev/null 2>&1; then
  DOCKER=(docker)
else
  DOCKER=(sudo docker)
fi

ok "InfluxDB : démarrage du conteneur"
"${DOCKER[@]}" compose up -d influxdb

# attente du /health (Bearer exigé, cert auto-signé → cacert local)
HEALTH_URL="${INFLUX_URL:-https://localhost:8181}/health"
if [[ -n "$INFLUX_CA_CERT" && -f "$INFLUX_CA_CERT" ]]; then
  CURL_TLS=(--cacert "$INFLUX_CA_CERT")
else
  CURL_TLS=(-k)
fi
for i in $(seq 1 30); do
  if curl -sf -m 2 "${CURL_TLS[@]}" "$HEALTH_URL" -H "Authorization: Bearer $INFLUX_TOKEN" >/dev/null 2>&1; then
    ok "InfluxDB healthy (après $((i * 2)) s)"
    break
  fi
  if [[ $i -eq 30 ]]; then
    err "InfluxDB pas healthy après 60 s — logs : ${DOCKER[*]} compose logs influxdb"
    exit 1
  fi
  sleep 2
done

# --- 3. Explorer (UI InfluxDB, optionnel) -----------------------------------
# Refus de démarrer l'UI d'admin avec une clé de session faible/absente :
EXPLORER_KEY="$(env_get EXPLORER_SESSION_KEY)"
if [[ -z "$EXPLORER_KEY" || "$EXPLORER_KEY" == "CHANGE_ME" ]]; then
  echo "⚠ Explorer non démarré : définissez EXPLORER_SESSION_KEY dans .env (openssl rand -hex 32) — UI optionnelle sur le port 8888"
elif "${DOCKER[@]}" compose up -d explorer >/dev/null 2>&1; then
  ok "Explorer démarré → https://localhost:8888"
else
  echo "⚠ Explorer non démarré (optionnel) — ${DOCKER[*]} compose up -d explorer"
fi

# --- 4. Application (build dist — mode production) -------------------------
# Le service exécute le build (node dist), PAS la source tsx (dev → server.sh).
[[ -f packages/server/dist/index.js ]] || { err "build server absent → ./deploiement/25-build.sh"; exit 1; }
[[ -f packages/web/dist/index.html ]]  || { err "build web absent (UI) → ./deploiement/25-build.sh"; exit 1; }

LOG_DIR="$ROOT/logs"
LOG_FILE="$LOG_DIR/server.log"
mkdir -p "$LOG_DIR"

# libérer le port : arrêt d'une instance dev (tsx) ou d'une instance dist précédente
pkill -f "tsx.*src/index\.ts" 2>/dev/null || true
pkill -f "node packages/server/dist/index\.js" 2>/dev/null || true
for _ in $(seq 1 10); do
  ss -tln 2>/dev/null | grep -q ":$PORT " || break
  sleep 1
done
if ss -tln 2>/dev/null | grep -q ":$PORT "; then
  err "port $PORT encore occupé — identifier avec : ss -tlnp | grep :$PORT"
  exit 1
fi

ok "Application : démarrage du build dist"
setsid nohup node packages/server/dist/index.js >> "$LOG_FILE" 2>&1 < /dev/null &

# attente du /api/health (HTTPS si certificat configuré dans .env)
TLS_CERT_V="$(env_get TLS_CERT)"
if [[ -n "$TLS_CERT_V" && -f "$TLS_CERT_V" ]]; then
  HEALTH_URL_APP="https://localhost:$PORT/api/health"
  CURL_APP=(curl -sf -m 2 --cacert "$TLS_CERT_V")
else
  HEALTH_URL_APP="http://localhost:$PORT/api/health"
  CURL_APP=(curl -sf -m 2)
fi
for i in $(seq 1 30); do
  if "${CURL_APP[@]}" "$HEALTH_URL_APP" >/dev/null 2>&1; then
    ok "Application healthy (après ${i} s)"
    break
  fi
  if [[ $i -eq 30 ]]; then
    err "application non healthy après 30 s — dernière ligne de $LOG_FILE :"
    tail -1 "$LOG_FILE" >&2 || true
    exit 1
  fi
  sleep 1
done

ok "Prêt → https://localhost:$PORT"
