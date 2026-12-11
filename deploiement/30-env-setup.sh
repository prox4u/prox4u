#!/usr/bin/env bash
# Prox4u — configuration du .env sur le serveur d'application (étape 3)
# Crée .env depuis .env.example s'il est absent et remplit automatiquement les
# variables qui dépendent de l'environnement local :
#   INFLUX_UID / INFLUX_GID  → uid/gid du user cible (défaut : user courant)
#   EXPLORER_SESSION_KEY     → clé aléatoire si vide ou CHANGE_ME (jamais écrasée)
#
# Usage :
#   ./deploiement/30-env-setup.sh [dossier-install] [user]
#     dossier-install  racine de l'application (défaut : dossier parent du kit)
#     user             user cible qui portera l'app et les données (défaut : user courant)
#
# Ensuite, dans l'ordre :
#   TLS_SAN_EXTRA="IP:<ip>" ./deploiement/40-tls-init.sh [dossier-install]
#   ./deploiement/50-influxdb-init.sh [dossier-install]
#   sudo chown -R <user>:<groupe> <dossier-install>/data
set -euo pipefail

INSTALL_DIR="${1:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
TARGET_USER="${2:-$(id -un)}"
cd "$INSTALL_DIR"
ok()   { echo "✓ $*"; }
warn() { echo "⚠ $*" >&2; }
die()  { echo "✗ $*" >&2; exit 1; }

# Le user cible doit exister (c'est lui qui portera l'app ET les données)
if ! id "$TARGET_USER" >/dev/null 2>&1; then
  die "user '$TARGET_USER' inexistant → sudo useradd -r -s /usr/sbin/nologin $TARGET_USER"
fi
UID_T="$(id -u "$TARGET_USER")"
GID_T="$(id -g "$TARGET_USER")"

# .env depuis le template s'il est absent
if [[ ! -f .env ]]; then
  cp .env.example .env
  ok ".env créé depuis .env.example"
else
  ok ".env déjà présent (seules les variables à compléter sont remplies)"
fi

# data/ : absent dans un clone git vierge (gitignored) → le créer pour les
# étapes suivantes (40-tls-init, 50-influxdb-init, chown du §5).
mkdir -p data
ok "data/ présent"

env_get() { grep -E "^$1=" .env 2>/dev/null | head -1 | cut -d= -f2- || true; }
set_env() { # $1 = variable, $2 = valeur → remplace la ligne ou l'ajoute
  if grep -q "^${1}=" .env; then
    sed -i.bak "s|^${1}=.*|${1}=${2}|" .env && rm -f .env.bak
  else
    printf '%s=%s\n' "$1" "$2" >> .env
  fi
}

# INFLUX_UID / INFLUX_GID : le conteneur InfluxDB tourne avec ce uid/gid et il
# doit correspondre au propriétaire de data/ (vérifié par up.sh).
# Valeur du template (1500) ou vide → remplacée ; autre valeur → conservée.
for VAR in INFLUX_UID INFLUX_GID; do
  NEW="$UID_T"; [[ "$VAR" == "INFLUX_GID" ]] && NEW="$GID_T"
  CUR="$(env_get "$VAR")"
  if [[ -z "$CUR" || "$CUR" == "1500" ]]; then
    set_env "$VAR" "$NEW"
    ok "$VAR = $NEW (user $TARGET_USER)"
  else
    warn "$VAR déjà défini à $CUR — valeur conservée (assurez-vous que data/ est chown'ée en conséquence)"
  fi
done

# INFLUX_LAN_BIND : expose l'API InfluxDB (8181) aux agents Telegraf des
# nœuds Proxmox. Auto-rempli avec la première IP globale si vide ; à vide
# définitif → InfluxDB reste localhost-only (pas d'accès Telegraf).
CUR_BIND="$(env_get INFLUX_LAN_BIND)"
if [[ -z "$CUR_BIND" ]]; then
  LAN_IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
  if [[ -n "$LAN_IP" ]]; then
    set_env INFLUX_LAN_BIND "$LAN_IP"
    CUR_BIND="$LAN_IP"
    warn "INFLUX_LAN_BIND = $LAN_IP (auto-détectée — confirmez que c'est l'IP joignable depuis les nœuds Proxmox)"
  else
    ok "INFLUX_LAN_BIND vide — InfluxDB localhost-only (pas d'accès Telegraf distant)"
  fi
else
  ok "INFLUX_LAN_BIND = $CUR_BIND (déjà configuré)"
fi

# 60-telegraf-nodes.sh : poser le défaut INFLUX_URL = adresse InfluxDB joignable
# des nœuds PVE (INFLUX_LAN_BIND). Le défaut git est la valeur labo (192.168.1.180)
# — sans ça, un script copié sur un nœud prod viserait le labo. Ne touche la ligne
# que si elle est encore au défaut labo (customisation manuelle conservée) ;
# idempotent (re-run → même valeur).
S60="deploiement/60-telegraf-nodes.sh"
if [[ -n "$CUR_BIND" && -f "$S60" ]] && grep -q '^INFLUX_URL=.*192\.168\.1\.180' "$S60"; then
  sed -i "s|^INFLUX_URL=.*|INFLUX_URL=\"\${INFLUX_URL:-https://${CUR_BIND}:8181}\"|" "$S60"
  ok "60-telegraf-nodes.sh : défaut INFLUX_URL = https://${CUR_BIND}:8181 (depuis INFLUX_LAN_BIND)"
fi

# EXPLORER_SESSION_KEY : générée si vide ou CHANGE_ME, jamais écrasée ensuite
SESSION_KEY="$(env_get EXPLORER_SESSION_KEY)"
if [[ -z "$SESSION_KEY" || "$SESSION_KEY" == "CHANGE_ME" ]]; then
  set_env EXPLORER_SESSION_KEY "$(openssl rand -hex 32)"
  ok "EXPLORER_SESSION_KEY générée (UI Explorer activable sur le port 8888)"
else
  ok "EXPLORER_SESSION_KEY déjà configurée"
fi

# AUDIT_HMAC_KEY : signature HMAC du journal d'audit admin (issue #15) — générée
# si vide, JAMAIS écrasée ensuite (changer la clé invalide la vérification des
# entrées déjà signées — data/admin-audit.anchor.json comprend l'ancien état).
AUDIT_KEY="$(env_get AUDIT_HMAC_KEY)"
if [[ -z "$AUDIT_KEY" || "$AUDIT_KEY" == "CHANGE_ME" ]]; then
  set_env AUDIT_HMAC_KEY "$(openssl rand -hex 32)"
  ok "AUDIT_HMAC_KEY générée (journal d'audit admin signé — HMAC par ligne + ancre)"
else
  ok "AUDIT_HMAC_KEY déjà configurée"
fi

echo
echo "Étapes suivantes, dans l'ordre (depuis le kit) :"
echo "  TLS_SAN_EXTRA=\"IP:<ip-du-serveur-app>\" ./40-tls-init.sh $INSTALL_DIR"
echo "  ./50-influxdb-init.sh $INSTALL_DIR"
echo "  sudo chown -R $TARGET_USER:$(id -gn "$TARGET_USER") $INSTALL_DIR/data"
echo "  puis : clusters.json (DEPLOY.md §6) && cd $INSTALL_DIR && ./up.sh"
