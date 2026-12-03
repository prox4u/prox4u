#!/usr/bin/env bash
# Prox4u — validation « git-only » (GitHub #23) : un clone vierge du dépôt doit
# suffire à installer et démarrer l'application (mode MOCK, aucun cluster PVE
# réel requis, sans InfluxDB — repli désactivé proprement).
#
# Usage :
#   ./scripts/verify-fresh-clone.sh [repo-source]
#     repo-source  défaut : le repo contenant ce script (chemin local — rapide)
#                  peut aussi être une URL git (https://git.prox4u.com/…)
#
# Étapes :
#   0. garde-fou gitignore (repo source) : aucun fichier sous packages/*/src/
#      ne doit être ignoré (bug de 2026-12 : `data/` matchait packages/web/src/core/data/)
#   1. git clone dans un tmp propre
#   2. deploiement/25-build.sh (pnpm install + build shared → server → web)
#   3. 30/40/50 (MOCK=1, PORT=18080, INFLUX_TOKEN vide, TLS désactivé)
#   4. démarrage app (node dist) + vérifications :
#        - /api/health 200
#        - login admin/proX4u (seed 1er démarrage, changement forcé)
#        - UI servie (GET / → index.html)
#        - /api/endpoints (mock)
#   5. arrêt + nettoyage
#
# Périmètre : la voie « fichiers dans git » (build + app + UI). La voie
# InfluxDB/Docker est validée au déploiement réel (DEPLOY.md §7).
set -euo pipefail

SRC_REPO="${1:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
TMP="$(mktemp -d /tmp/prox4u-verify-XXXXXX)"
APP_PID=""

ok()   { echo "✓ $*"; }
fail() { echo "✗ $*" >&2; exit 1; }

cleanup() {
  if [[ -n "$APP_PID" ]] && kill -0 "$APP_PID" 2>/dev/null; then
    kill -- "-$APP_PID" 2>/dev/null || kill "$APP_PID" 2>/dev/null || true
  fi
  rm -rf "$TMP"
}
trap cleanup EXIT

echo "→ Validation git-only (source : $SRC_REPO)"
echo

# --- 0. Garde-fou gitignore (repo source) ------------------------------------
IGNORED="$(git -C "$SRC_REPO" ls-files --others --ignored --exclude-standard -- 'packages/*/src/*' || true)"
if [[ -n "$IGNORED" ]]; then
  echo "✗ Fichiers SOURCE ignorés par .gitignore (à committer ou à exclure volontairement) :" >&2
  echo "$IGNORED" >&2
  exit 1
fi
ok "gitignore : aucun fichier source ignoré"

# --- 1. Clone vierge ----------------------------------------------------------
git clone --quiet "$SRC_REPO" "$TMP/app"
ok "clone vierge → $TMP/app"

cd "$TMP/app"

# --- 2. Build (25-build.sh) ----------------------------------------------------
./deploiement/25-build.sh >/dev/null
ok "build OK (shared → server → web)"

# --- 3. Configuration (30/40/50) + mode MOCK ----------------------------------
./deploiement/30-env-setup.sh "$TMP/app" "$(id -un)" >/dev/null
./deploiement/40-tls-init.sh "$TMP/app" >/dev/null
./deploiement/50-influxdb-init.sh "$TMP/app" >/dev/null
ok "30/40/50 exécutés (.env, TLS, token InfluxDB)"

# Mode validation : MOCK (pas de PVE), port dédié (pas de conflit avec l'instance
# en cours), InfluxDB désactivé (pas de Docker requis), HTTP (pas de TLS).
sed -i 's/^MOCK=.*/MOCK=1/' .env
sed -i 's/^PORT=.*/PORT=18080/' .env
sed -i 's/^INFLUX_TOKEN=.*/INFLUX_TOKEN=/' .env
sed -i 's|^TLS_KEY=.*|TLS_KEY=|' .env
sed -i 's|^TLS_CERT=.*|TLS_CERT=|' .env

# --- 4. Démarrage + vérifications ---------------------------------------------
mkdir -p logs
setsid nohup node packages/server/dist/index.js >> logs/server.log 2>&1 < /dev/null &
APP_PID=$!

HEALTH_OK=0
for _ in $(seq 1 30); do
  if curl -sf -m 2 http://localhost:18080/api/health >/dev/null 2>&1; then
    HEALTH_OK=1; break
  fi
  sleep 1
done
[[ $HEALTH_OK -eq 1 ]] || { tail -5 logs/server.log >&2; fail "/api/health ne répond pas (30 s)"; }
ok "/api/health 200"

LOGIN="$(curl -sf -c "$TMP/cookies.txt" -X POST -H 'Content-Type: application/json' \
  -d '{"username":"admin","password":"proX4u"}' http://localhost:18080/api/auth/login)" \
  || fail "login admin/proX4u en échec (seed 1er démarrage)"
echo "$LOGIN" | grep -q '"username":"admin"' || fail "réponse login inattendue : $LOGIN"
ok "login admin/proX4u (seed 1er démarrage, changement de mdp forcé)"

curl -sf http://localhost:18080/ | grep -qi "prox4u" || fail "UI non servie (GET / → pas de index.html)"
ok "UI servie (packages/web/dist)"

# /api/endpoints renvoie un tableau (503 possible avant le 1er tick) → retry court
ENDPOINTS_OK=0
for _ in $(seq 1 15); do
  if curl -sf -b "$TMP/cookies.txt" http://localhost:18080/api/endpoints 2>/dev/null | grep -q '"id"'; then
    ENDPOINTS_OK=1; break
  fi
  sleep 1
done
[[ $ENDPOINTS_OK -eq 1 ]] || fail "/api/endpoints inattendu (mode mock)"
ok "/api/endpoints (mode mock)"

echo
echo "════════════════════════════════════════════════════════"
echo "  VALIDATION GIT-ONLY OK — un clone vierge suffit à"
echo "  installer et démarrer l'application (build + app + UI)."
echo "════════════════════════════════════════════════════════"
