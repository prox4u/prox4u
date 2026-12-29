#!/usr/bin/env bash
# Prox4u — installation de Docker + plugin compose (bootstrap greenfield, plan 72 A0)
# À exécuter EN ROOT (ou via sudo) sur le SERVEUR APPLICATIF. Comble le prérequis
# manuel DEPLOY.md §1 (« Docker + plugin compose ») pour un serveur neuf où rien
# n'est installé (client greenfield : Proxmox + Centreon uniquement).
#
# Rôle : installer docker + le plugin compose (`docker compose version`) selon le
# gestionnaire de paquets détecté (apt / dnf / yum), activer le service, et donner
# le user applicatif au groupe docker. IDEMPOTENT : docker déjà présent et compose
# fonctionnel → RIEN ne sont faits (skip explicite, code 0).
#
# Usage :
#   sudo ./deploiement/03-docker-install.sh [--user <user>] [--dry-run]
#     --user <user>  user applicatif à ajouter au groupe docker (défaut : user
#                    courant, ou SUDO_USER sous sudo)
#     --dry-run      n'exécute rien, affiche les commandes qui seraient lancées
#
# Hors-ligne : si aucun dépôt n'est joignable, le script S'ARRÊTE proprement et
# affiche la marche à suivre (paquets docker.io/docker-compose-v2 à déposer à la
# main puis dpkg/rpm — voir DEPLOY.md « Bootstrap greenfield »).
set -euo pipefail

ok()  { echo "✓ $*"; }
info(){ echo "→ $*"; }
die() { echo "✗ $*" >&2; exit 1; }

DRY_RUN=0
TARGET_USER=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --user)   TARGET_USER="${2:-}"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    *) die "option inconnue : $1 (--user <user> | --dry-run)" ;;
  esac
done

run() {
  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "  [dry-run] $*"
  else
    "$@"
  fi
}

# --- User cible (groupe docker) ------------------------------------------------
if [[ -z "$TARGET_USER" ]]; then
  TARGET_USER="${SUDO_USER:-$(id -un)}"
fi
[[ "$TARGET_USER" == "root" ]] && TARGET_USER="" # root n'a pas besoin du groupe docker

# --- Déjà installé ? → skip idempotent ------------------------------------------
if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
  ok "docker déjà installé ($(docker --version 2>/dev/null | head -1)) + compose plugin OK — RIEN à faire"
  exit 0
fi
if command -v docker >/dev/null 2>&1; then
  info "docker présent mais plugin compose MANQUANT → installation du plugin uniquement"
fi

[[ "$DRY_RUN" -eq 0 && "$(id -u)" -ne 0 ]] && die "root requis (sudo $0 …)"

# --- Détection du gestionnaire de paquets ---------------------------------------
PM=""
if command -v apt-get >/dev/null 2>&1; then PM="apt"
elif command -v dnf >/dev/null 2>&1; then PM="dnf"
elif command -v yum >/dev/null 2>&1; then PM="yum"
fi

if [[ -z "$PM" ]]; then
  cat >&2 <<'EOF'
✗ Aucun gestionnaire de paquets reconnu (apt/dnf/yum) — installation HORS LIGNE :
    1. déposer les paquets docker + compose plugin sur le serveur ;
    2. Debian/Ubuntu : dpkg -i docker*.deb docker-compose-v2*.deb
       RHEL/Fedora  : rpm -Uvh docker*.rpm docker-compose*.rpm
    3. relancer ce script (il ne fera que activer le service + le groupe docker).
EOF
  exit 1
fi

# --- Installation ----------------------------------------------------------------
case "$PM" in
  apt)
    info "apt-get update + docker.io + plugin compose (docker-compose-v2, repli docker-compose)"
    run apt-get update -y
    # docker-compose-v2 = plugin « docker compose » (Debian 12/13, Ubuntu 24.04) ;
    # repli docker-compose (v1 binaire `docker-compose` — Ubuntu 22.04 : le plugin
    # `docker compose` ne sera PAS fourni → check final échouera avec le message clair).
    run apt-get install -y docker.io docker-compose-v2 || run apt-get install -y docker.io docker-compose
    ;;
  dnf|yum)
    info "$PM install docker + docker-compose-plugin"
    run "$PM" install -y docker docker-compose-plugin || run "$PM" install -y docker docker-compose
    ;;
esac

# --- Service ---------------------------------------------------------------------
info "systemctl enable --now docker"
run systemctl enable --now docker

# --- Groupe docker ----------------------------------------------------------------
if [[ -n "$TARGET_USER" ]]; then
  info "usermod -aG docker $TARGET_USER"
  run usermod -aG docker "$TARGET_USER"
  info "(prise du groupe à la prochaine session de $TARGET_USER — ou newgrp docker)"
fi

# --- Vérification finale -------------------------------------------------------------
if [[ "$DRY_RUN" -eq 1 ]]; then
  ok "dry-run terminé — rien exécuté"
  exit 0
fi

command -v docker >/dev/null 2>&1 || die "docker toujours introuvable après installation — voir le mode hors-ligne ci-dessus"
docker compose version >/dev/null 2>&1 || die "plugin compose « docker compose » indisponible — paquets du dépôt incomplets : déposer docker-compose-plugin (voir DEPLOY.md « Bootstrap greenfield »)"
docker info >/dev/null 2>&1 || die "daemon docker joignable KO — systemctl status docker"
ok "docker installé + compose plugin OK + service actif"