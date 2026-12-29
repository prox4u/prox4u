#!/usr/bin/env bash
# Prox4u — wizard d'onboarding (plan 72 B) : UN point d'entrée qui orchestre les
# scripts du kit avec confirmation par étape. N'invente AUCUNE logique métier —
# il chaîne les scripts existants (03/10/11/12/25/30/40/50/60/70/install-service)
# et le préflight 00-doctor.sh. Relançable : chaque étape déjà faite est sautée.
#
# Usage :
#   ./deploiement/22-wizard.sh                 # menu texte (5 flux)
#   ./deploiement/22-wizard.sh install         # flux direct
#   ./deploiement/22-wizard.sh cluster|nodes|tls|centreon
#   options : --dry-run (affiche la chaîne sans exécuter) · --yes (confirme tout)
#
# Flux :
#   1 install   — serveur neuf greenfield : doctor → docker → build → env → TLS →
#                 InfluxDB (compose up + healthy) → token → service → vérif health.
#   2 cluster   — ajouter un endpoint : guide 10-proxmox-token.sh (root SUR le PVE),
#                 upsert clusters.json (backup .bak + chmod 600), 11 topologie,
#                 option PBS (12), restart + vérif.
#   3 nodes     — ajouter/actualiser des nœuds : 11 --write sur l'endpoint choisi,
#                 commande Telegraf exacte à exécuter EN ROOT sur chaque nouveau
#                 nœud (impossible à distance), vérif doctor (topologie + agents).
#   4 tls       — DNS + certificat PKI client : résolution du domaine, génération
#                 clé+CSR (SAN), dépôt du cert signé + expiry/SAN, reload Caddy
#                 (si lot 72 C déployé). Add-only : 40-tls-init.sh (auto-signé) intact.
#   5 centreon  — guider 70-centreon-setup.sh (root SUR le central) + config onglet
#                 admin + vérif API REST (X-AUTH-TOKEN).
set -uo pipefail

KIT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTALL_DIR="$(cd "$KIT_DIR/.." && pwd)"
DRY_RUN=0; AUTO_YES=0
FLOW=""
for a in "$@"; do
  case "$a" in
    --dry-run) DRY_RUN=1 ;;
    --yes) AUTO_YES=1 ;;
    install|cluster|nodes|tls|centreon) FLOW="$a" ;;
    *) echo "✗ option/flux inconnu : $a" >&2; exit 2 ;;
  esac
done

ok()   { echo "✓ $*"; }
info() { echo "→ $*"; }
warn() { echo "⚠ $*"; }
die()  { echo "✗ $*" >&2; exit 1; }

confirm() { # confirm <question>
  [[ "$AUTO_YES" -eq 1 || "$DRY_RUN" -eq 1 ]] && return 0
  local r
  read -r -p "$1 [o/N] " r
  [[ "$r" == "o" || "$r" == "O" || "$r" == "y" || "$r" == "Y" ]]
}
ask() { # ask <variable> <question> [défaut]
  local __var="$1" __q="$2" __def="${3:-}"
  if [[ "$DRY_RUN" -eq 1 ]]; then
    printf -v "$__var" "%s" "${__def:-<dry-run>}"
    return
  fi
  local r
  if [[ -n "$__def" ]]; then read -r -p "$__q [$__def] " r; printf -v "$__var" "%s" "${r:-$__def}"
  else read -r -p "$__q : " r; printf -v "$__var" "%s" "$r"; fi
}
step() { # step <libellé> <commande...> — confirmation + exécution (ou dry-run)
  local label="$1"; shift
  if [[ "$DRY_RUN" -eq 1 ]]; then info "[dry-run] $label : $*"; return 0; fi
  if ! confirm "  $label ?"; then warn "étape sautée : $label"; return 1; fi
  info "$label"
  "$@"
}
sudo_maybe() { # sudo_maybe <cmd...> — préfixe sudo si non-root
  if [[ "$(id -u)" -eq 0 ]]; then "$@"; else sudo "$@"; fi
}
health_check() {
  local port="${PORT:-8080}"
  [[ -f "$INSTALL_DIR/.env" ]] && { set -a; # shellcheck disable=SC1091
    source "$INSTALL_DIR/.env"; set +a; port="${PORT:-8080}"; }
  local code
  code=$(curl -sk --max-time 10 -o /dev/null -w '%{http_code}' "https://localhost:${port}/api/health" 2>/dev/null || echo 000)
  [[ "$code" == "200" ]] && { ok "santé /api/health → 200"; return 0; }
  warn "/api/health → ${code} (service démarré ? journalctl -u prox4u)"
  return 1
}

# ================================================================================
flow_install() {
  echo; echo "== Flux 1 — INSTALLER (serveur neuf greenfield) =="
  if [[ "$DRY_RUN" -eq 1 ]]; then
    info "[dry-run] préflight doctor (bloquant si ❌) : bash $KIT_DIR/00-doctor.sh"
  else
    info "préflight doctor (bloquant si ❌ = exit 2 ; avertissements = exit 1, on poursuit)"
    bash "$KIT_DIR/00-doctor.sh"
    local rc=$?
    if (( rc >= 2 )); then
      warn "doctor : BLOCAGES (exit $rc) — corriger avant de continuer (relancer le wizard)"
      return 1
    fi
    (( rc == 1 )) && warn "doctor : avertissements (exit 1) — poursuite possible"
  fi
  step "docker + compose (03-docker-install.sh)" sudo_maybe bash "$KIT_DIR/03-docker-install.sh"
  step "build production (25-build.sh)" bash "$KIT_DIR/25-build.sh" "$INSTALL_DIR"
  step "configuration .env (30-env-setup.sh)" bash "$KIT_DIR/30-env-setup.sh" "$INSTALL_DIR"
  step "certificats auto-signés app+InfluxDB (40-tls-init.sh)" bash "$KIT_DIR/40-tls-init.sh" "$INSTALL_DIR"
  # InfluxDB DÉJÀ OPÉRATIONNEL (conteneur local qui tourne ou serveur externe
  # pointé par INFLUX_URL) ? → compose up + attente healthy sautés (données
  # préservées de toute façon — compose up ne recrée pas un conteneur existant).
  local SKIP_INFLUX=0 code_influx
  if [[ "$DRY_RUN" -eq 0 && -f "$INSTALL_DIR/.env" ]]; then
    set -a; # shellcheck disable=SC1091
    source "$INSTALL_DIR/.env"; set +a
    code_influx=$(curl -sk --max-time 5 -o /dev/null -w '%{http_code}' -X POST "${INFLUX_URL}/api/v3/query_sql" \
      -H "Authorization: Bearer ${INFLUX_TOKEN}" -H 'Content-Type: application/json' \
      -d "{\"db\":\"${INFLUX_RAW_DB:-raw}\",\"q\":\"SELECT 1\"}" 2>/dev/null || echo 000)
    if [[ "$code_influx" == "200" ]]; then
      SKIP_INFLUX=1
      ok "InfluxDB déjà opérationnel (${INFLUX_URL:-?}) — compose up + attente healthy sautés"
    fi
  fi
  if [[ "$SKIP_INFLUX" -eq 0 ]]; then
    step "InfluxDB : docker compose up -d influxdb" bash -c "cd '$INSTALL_DIR' && docker compose up -d influxdb"
    if [[ "$DRY_RUN" -eq 0 ]]; then
      info "attente du conteneur prox4u-influxdb healthy (≤ 90 s)"
      local H
      for _ in $(seq 1 18); do
        H=$(docker inspect -f '{{.State.Health.Status}}' prox4u-influxdb 2>/dev/null || echo absent)
        [[ "$H" == "healthy" ]] && break
        sleep 5
      done
      [[ "${H:-absent}" == "healthy" ]] && ok "InfluxDB healthy" || warn "InfluxDB non healthy (${H:-absent}) — docker compose logs influxdb"
    fi
  fi
  step "token InfluxDB admin (50-influxdb-init.sh)" bash "$KIT_DIR/50-influxdb-init.sh" "$INSTALL_DIR"
  step "service systemd (install-service.sh)" sudo_maybe bash "$KIT_DIR/install-service.sh"
  step "vérification /api/health" health_check
}

# ================================================================================
flow_cluster() {
  echo; echo "== Flux 2 — AJOUTER UN CLUSTER (endpoint) =="
  cat <<'GUIDE'
  Étape 1 (À FAIRE SUR LE NŒUD PROXMOX, en root) — création du compte lecture seule :
    scp deploiement/10-proxmox-token.sh root@<pve>:/tmp/
    ssh root@<pve> /tmp/10-proxmox-token.sh
  → noter le PVEAPIToken affiché (user ! tokenId = secret).
GUIDE
  ask EP_ID "Id de l'endpoint (ex. cluster-lyon)"
  [[ -z "$EP_ID" ]] && { die "id requis"; }
  ask EP_NAME "Nom affiché" "$EP_ID"
  ask EP_URL "URL API PVE" "https://<ip>:8006"
  ask PVE_USER "Utilisateur API PVE" "supervision@pam"
  ask TOKEN_ID "tokenId" ""
  ask TOKEN_VALUE "tokenValue (secret)" ""
  [[ -z "$TOKEN_ID" || -z "$TOKEN_VALUE" ]] && die "tokenId/tokenValue requis (issue 10-proxmox-token.sh sur le PVE)"

  # Upsert clusters.json (backup .bak + chmod 600 — jamais de placeholder)
  step "upsert endpoint « $EP_ID » dans clusters.json" bash -c "
    cd '$INSTALL_DIR'
    cp clusters.json clusters.json.bak-\$(date +%Y%m%d-%H%M%S) 2>/dev/null || true
    python3 - '$EP_ID' '$EP_NAME' '$EP_URL' '$PVE_USER' '$TOKEN_ID' '$TOKEN_VALUE' <<'PY'
import json, os, sys
path = 'clusters.json'
cid, cname, curl_, user, tid, tval = sys.argv[1:7]
doc = json.load(open(path)) if os.path.exists(path) else {'endpoints': []}
eps = doc.setdefault('endpoints', [])
ep = next((e for e in eps if e.get('id') == cid), None)
if ep is None:
    ep = {'id': cid}; eps.append(ep)
ep.update({'name': cname, 'url': curl_, 'user': user, 'tokenId': tid, 'tokenValue': tval})
doc.setdefault('default', cid)
with open(path, 'w') as f: json.dump(doc, f, indent=2, ensure_ascii=False)
os.chmod(path, 0o600)
print('  endpoint upserté :', cid)
PY"
  step "topologie (11-proxmox-topology.sh --write)" bash "$KIT_DIR/11-proxmox-topology.sh" --endpoint "$EP_ID" --write --clusters "$INSTALL_DIR/clusters.json"
  if confirm "  cluster servi par un PBS ? (12-pbs-token.sh)"; then
    cat <<'GUIDE'
  → Sur le SERVEUR PBS, en root :
      scp deploiement/12-pbs-token.sh root@<pbs>:/tmp/
      ssh root@<pbs> /tmp/12-pbs-token.sh --write-clusters /tmp/clusters-pbs.json
    puis fusionner la section « pbs » du fichier émis dans clusters.json
    (ou relancer ce flux — l'upsert PBS est fait par 12, pas dupliqué ici).
GUIDE
  fi
  if [[ "$DRY_RUN" -eq 0 ]] && systemctl list-unit-files prox4u.service >/dev/null 2>&1; then
    step "restart service prox4u (prise en compte)" sudo_maybe systemctl restart prox4u
    sleep 3
  fi
  step "vérification /api/health" health_check
  info "doctor recommandé après coup : ./deploiement/00-doctor.sh"
}

# ================================================================================
flow_nodes() {
  echo; echo "== Flux 3 — AJOUTER / ACTUALISER DES NŒUDS =="
  [[ ! -f "$INSTALL_DIR/clusters.json" ]] && die "clusters.json absent — flux « cluster » d'abord"
  local eps
  eps=$(node -e 'const c=require(process.argv[1]); console.log((c.endpoints??[]).map(e=>e.id).join(" "))' "$INSTALL_DIR/clusters.json" 2>/dev/null)
  [[ -z "$eps" ]] && die "aucun endpoint dans clusters.json"
  info "endpoints : $eps"
  ask EP_ID "Endpoint concerné" "$(echo "$eps" | awk '{print $1}')"
  step "topologie (11-proxmox-topology.sh --write)" bash "$KIT_DIR/11-proxmox-topology.sh" --endpoint "$EP_ID" --write --clusters "$INSTALL_DIR/clusters.json"
  cat <<GUIDE
  → Étape MANUELLE (root SUR CHAQUE nouveau nœud Proxmox — impossible à distance) :
      TELEGRAF_INFLUX_TOKEN="<token écrit raw>" ./deploiement/60-telegraf-nodes.sh
    (token écrit : voir data/influxdb/admin-token.json ou INFLUX_TOKEN du .env)
GUIDE
  if [[ "$DRY_RUN" -eq 0 ]] && confirm "  relancer le doctor maintenant (vérif topologie + agents) ?"; then
    bash "$KIT_DIR/00-doctor.sh" || true
  fi
}

# ================================================================================
flow_tls() {
  echo; echo "== Flux 4 — DNS + CERTIFICAT PKI CLIENT (TLS public) =="
  ask DOMAIN "Domaine interne (SAN du certificat)" "prox4u.m6"
  if [[ "$DRY_RUN" -eq 0 ]] && ! getent hosts "$DOMAIN" >/dev/null 2>&1; then
    warn "« $DOMAIN » NON résolvable — entrée DNS à créer côté client :"
    echo "      $DOMAIN → <IP du serveur applicatif>   (DNS interne)"
    info "le CSR peut être généré maintenant ; le dépôt du cert suivra la résolution."
  fi
  TLS_DIR="/etc/prox4u/tls"
  step "répertoire $TLS_DIR" sudo_maybe mkdir -p "$TLS_DIR"
  if [[ "$DRY_RUN" -eq 0 && -f "$TLS_DIR/privkey.pem" ]]; then
    ok "clé+CSR déjà générés — sauté"
  else
    step "génération clé + CSR (SAN DNS:$DOMAIN)" sudo_maybe bash -c "
      openssl req -newkey rsa:2048 -nodes -keyout '$TLS_DIR/privkey.pem' \
        -out '$TLS_DIR/prox4u.csr' -subj '/CN=$DOMAIN' \
        -addext 'subjectAltName=DNS:$DOMAIN' && chmod 600 '$TLS_DIR/privkey.pem'"
    cat <<GUIDE
  → Envoyer $TLS_DIR/prox4u.csr à la PKI client (SAN DNS:$DOMAIN).
    La clé privée NE QUITTE JAMAIS le serveur. Récupérer le certificat signé
    (fullchain PEM/CRT) puis relancer ce flux pour le dépôt + vérification.
GUIDE
  fi
  if [[ -f "$TLS_DIR/fullchain.pem" ]] || confirm "  le certificat signé est déposé dans $TLS_DIR/fullchain.pem — vérifier ?"; then
    if [[ "$DRY_RUN" -eq 0 && -f "$TLS_DIR/fullchain.pem" ]]; then
      END=$(openssl x509 -enddate -noout -in "$TLS_DIR/fullchain.pem" | cut -d= -f2)
      DAYS=$(( ( $(date -d "$END" +%s) - $(date +%s) ) / 86400 ))
      (( DAYS >= 0 )) && ok "certificat PKI client valide ${DAYS} j (expiry $END)" || warn "certificat EXPIRÉ — redemander à la PKI client"
      openssl x509 -in "$TLS_DIR/fullchain.pem" -noout -ext subjectAltName 2>/dev/null | grep -q "$DOMAIN" \
        && ok "SAN contient $DOMAIN" || warn "SAN sans $DOMAIN — vérifier la demande PKI"
      if [[ -f /etc/prox4u/Caddyfile ]] && command -v caddy >/dev/null 2>&1; then
        step "reload Caddy (prise à chaud)" sudo_maybe systemctl reload caddy
      else
        info "Caddy pas encore installé (lot 72 C — 42-tls-pki.sh) — le cert est prêt, le dépôt suivra."
      fi
    fi
  fi
}

# ================================================================================
flow_centreon() {
  echo; echo "== Flux 5 — CENTREON (le client en a un) =="
  cat <<'GUIDE'
  Étape 1 (À FAIRE SUR LE CENTRAL CENTREON, en root, versions 22→26) :
    scp deploiement/70-centreon-setup.sh root@<central>:/tmp/
    ssh root@<central> /tmp/70-centreon-setup.sh
    → groupe + compte prox4u + token API + mdp NSCA pollers + user monitoring.
  Étape 2 (MANUELLE — UI) : Administration → « Centreon (NSCA) » :
    URL REST du central + token API + serveur/port NSCA du poller.
GUIDE
  local cfg="$INSTALL_DIR/data/centreon-nsca.json"
  if [[ "$DRY_RUN" -eq 0 && -f "$cfg" ]]; then
    local url token
    url=$(node -e 'const c=require(process.argv[1]); console.log(c.config?.restUrl??"")' "$cfg" 2>/dev/null)
    token=$(node -e 'const c=require(process.argv[1]); console.log(c.config?.restToken??"")' "$cfg" 2>/dev/null)
    if [[ -n "$url" && -n "$token" ]]; then
      local code
      code=$(curl -sk --max-time 10 -o /dev/null -w '%{http_code}' -H "X-AUTH-TOKEN: $token" "${url%/}/api/latest/summary/config" 2>/dev/null || echo 000)
      case "$code" in
        200) ok "API REST Centreon joignable + token accepté (${url})" ;;
        401|403) warn "API REST Centreon : token REFUSÉ (${code}) — régénérer via 70 puis coller dans l'onglet admin" ;;
        000) warn "API REST Centreon INJOIGNABLE (${url}) — URL/firewall ?" ;;
        *) warn "API REST Centreon : HTTP ${code} — central joignable, vérifier la route (${code} ≠ 200)" ;;
      esac
    else
      info "restUrl/restToken pas encore configurés (onglet admin) — vérification ignorée"
    fi
  fi
}

# ================================================================================
# Menu / dispatch
run_flow() {
  case "$1" in
    install) flow_install ;;
    cluster) flow_cluster ;;
    nodes) flow_nodes ;;
    tls) flow_tls ;;
    centreon) flow_centreon ;;
    *) die "flux inconnu : $1" ;;
  esac
}

if [[ -n "$FLOW" ]]; then
  run_flow "$FLOW"
  exit $?
fi

while true; do
  echo
  echo "== Prox4u — wizard d'onboarding (kit deploiement/) =="
  echo "  1) installer        — serveur neuf greenfield (doctor→docker→build→TLS→InfluxDB→service)"
  echo "  2) ajouter un cluster — token PVE + clusters.json + topologie (+PBS option)"
  echo "  3) ajouter des nœuds  — topologie + Telegraf (guidé) + vérif"
  echo "  4) DNS + certificat   — PKI client (CSR → dépôt → vérif, Caddy si déployé)"
  echo "  5) Centreon            — setup central + config admin + vérif API"
  echo "  q) quitter"
  read -r -p "> " choice
  case "$choice" in
    1) flow_install ;;
    2) flow_cluster ;;
    3) flow_nodes ;;
    4) flow_tls ;;
    5) flow_centreon ;;
    q|Q) exit 0 ;;
    *) warn "choix inconnu" ;;
  esac
done