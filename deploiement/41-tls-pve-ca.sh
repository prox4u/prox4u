#!/usr/bin/env bash
# Prox4u — CA du cluster PVE par endpoint → clusters.json (`caFile`) → TLS vérifié.
#
# Audit sécurité 2026-12-05 (item 4) — option (c) : `caFile` posé sur un endpoint
# → la vérification TLS de l'API PVE de CE endpoint est activée automatiquement
# (le certificat présenté est validé contre le CA du cluster au démarrage de
# Prox4u ; fichier absent / PEM invalide → échec explicite). Sans `caFile` :
# comportement historique (posture globale TLS_REJECT_UNAUTHORIZED, défaut false).
#
# Bascule option (b) — IMPOSITION GLOBALE, SANS développement : une fois tous les
# endpoints pourvus de `caFile`, mettre TLS_REJECT_UNAUTHORIZED=true dans .env et
# redémarrer. Le serveur REFUSE alors de démarrer si un endpoint n'a pas de
# `caFile` (erreur explicite listant les concernés) — pas d'échec TLS silencieux.
#
# Usage :
#   ./deploiement/41-tls-pve-ca.sh                  # tous les endpoints de clusters.json
#   ./deploiement/41-tls-pve-ca.sh ep1 ep2          # sélection d'endpoints (ids clusters.json)
#   ./deploiement/41-tls-pve-ca.sh --dry-run        # affiche les actions sans rien écrire
#   ./deploiement/41-tls-pve-ca.sh --pem ep1=certs/mon-ca.pem
#       PEM déjà récupéré à la main (repli ssh) : vérifie + patche clusters.json
#
# Récupération du CA (par endpoint) :
#   1. AUTOMATIQUE par ssh si possible : `ssh root@<nœud> cat /etc/pve/pve-root-ca.pem`
#      (clé ssh sans mot de passe requise — le CA racine est partagé par tous les
#      nœuds du cluster, un seul nœud suffit).
#   2. REPLI MANUEL : copier /etc/pve/pve-root-ca.pem d'un nœud PVE vers
#      certs/pve-<id>.pem (scp, ou shell web PVE + copier-coller), puis relancer
#      le script (ou --pem) : il vérifie et patche.
#
# Le patch de clusters.json sauvegarde d'abord clusters.json.bak-<horodatage>.
set -euo pipefail

INSTALL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$INSTALL_DIR"

CLUSTERS="clusters.json"
CERT_DIR="certs"
DRY_RUN=0
declare -a PEM_OVERRIDES=()   # ep1=chemin.pem
declare -a WANTED=()          # ids d'endpoints ciblés (vide = tous)

usage() { sed -n '2,30p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 1; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --pem) PEM_OVERRIDES+=("$2"); shift 2 ;;
    -h|--help) usage ;;
    -*) echo "option inconnue : $1" >&2; usage ;;
    *) WANTED+=("$1"); shift ;;
  esac
done

[[ -f "$CLUSTERS" ]] || { echo "clusters.json introuvable dans $INSTALL_DIR" >&2; exit 1; }
command -v openssl >/dev/null || { echo "openssl requis" >&2; exit 1; }

# --- énumération des endpoints (id, host, port) -------------------------------------
mapfile -t ENDPOINTS < <(node -e '
const c = require(process.cwd() + "/clusters.json");
for (const e of c.endpoints) {
  const u = new URL(e.url);
  console.log([e.id, u.hostname, u.port || "443"].join(" "));
}
')

[[ ${#ENDPOINTS[@]} -gt 0 ]] || { echo "aucun endpoint dans clusters.json" >&2; exit 1; }

# Filtrage par ids demandés.
if [[ ${#WANTED[@]} -gt 0 ]]; then
  declare -A WANT=(); for w in "${WANTED[@]}"; do WANT[$w]=1; done
  FILTERED=()
  for line in "${ENDPOINTS[@]}"; do
    id="${line%% *}"
    [[ -n "${WANT[$id]:-}" ]] && FILTERED+=("$line") || echo "endpoint « $id » absent de clusters.json — ignoré" >&2
  done
  ENDPOINTS=("${FILTERED[@]}")
  [[ ${#ENDPOINTS[@]} -gt 0 ]] || { echo "aucun endpoint ciblé trouvé" >&2; exit 1; }
fi

fetch_pem() { # fetch_pem <id> <host> <pem>
  local id="$1" host="$2" pem="$3"
  if [[ -f "$pem" ]]; then
    echo "  PEM déjà présent : $pem (récupération sautée — --pem pour remplacer)"
    return 0
  fi
  mkdir -p "$CERT_DIR"
  echo "  Récupération du CA : ssh root@$host cat /etc/pve/pve-root-ca.pem"
  if [[ $DRY_RUN -eq 1 ]]; then
    echo "  [dry-run] ssh -o BatchMode=yes root@$host 'cat /etc/pve/pve-root-ca.pem' > $pem"
    return 0
  fi
  local tmp="$pem.tmp"
  if ! ssh -o BatchMode=yes -o ConnectTimeout=8 "root@$host" 'cat /etc/pve/pve-root-ca.pem' > "$tmp" 2>/dev/null; then
    rm -f "$tmp"
    echo "  ÉCHEC ssh (clé non configurée ?) — repli manuel :" >&2
    echo "    1. copier /etc/pve/pve-root-ca.pem d'un nœud PVE (shell web PVE, scp…)" >&2
    echo "    2. le déposer dans $pem puis relancer ce script" >&2
    return 1
  fi
  if ! grep -q -- "-----BEGIN CERTIFICATE-----" "$tmp"; then
    rm -f "$tmp"
    echo "  ÉCHEC : le contenu récupéré n'est pas un PEM de certificat" >&2
    return 1
  fi
  mv "$tmp" "$pem"
  chmod 600 "$pem"
  echo "  CA récupéré : $pem"
}

verify_pem() { # verify_pem <host> <port> <pem> → 0 si vérification OK
  local host="$1" port="$2" pem="$3"
  if [[ $DRY_RUN -eq 1 ]]; then
    echo "  [dry-run] openssl s_client -connect $host:$port -CAfile $pem (vérification)"
    return 0
  fi
  local out
  out="$(openssl s_client -connect "$host:$port" -CAfile "$pem" </dev/null 2>/dev/null || true)"
  if grep -q "Verify return code: 0" <<< "$out"; then
    echo "  Vérification TLS OK (certificat PVE validé par le CA)"
    return 0
  fi
  echo "  ÉCHEC vérification : le certificat de $host:$port n'est pas signé par ce CA." >&2
  echo "  (mauvais CA / le nœud présente un autre certificat ?)" >&2
  return 1
}

patch_clusters() { # patch_clusters <id> <chemin-ca-relatif>
  local id="$1" ca="$2"
  if [[ $DRY_RUN -eq 1 ]]; then
    echo "  [dry-run] clusters.json : endpoints[$id].caFile = \"$ca\" (après sauvegarde)"
    return 0
  fi
  local bak
  bak="$CLUSTERS.bak-$(date +%Y%m%d-%H%M%S)"
  cp "$CLUSTERS" "$bak"
  node -e '
const fs = require("fs");
const [file, id, ca] = process.argv.slice(1);
const c = JSON.parse(fs.readFileSync(file, "utf8"));
const ep = c.endpoints.find((e) => e.id === id);
if (!ep) { console.error("endpoint introuvable : " + id); process.exit(1); }
ep.caFile = ca;
fs.writeFileSync(file, JSON.stringify(c, null, 2) + "\n");
' "$CLUSTERS" "$id" "$ca"
  echo "  clusters.json patché (sauvegarde : $bak)"
}

declare -a OK=() FAILED=()
for line in "${ENDPOINTS[@]}"; do
  read -r id host port <<< "$line"
  echo "== endpoint « $id » ($host:$port) =="
  # --pem ep=chemin : PEM fourni à la main (copie dans certs/ si hors dossier).
  PEM="$CERT_DIR/pve-$id.pem"
  for ov in "${PEM_OVERRIDES[@]:-}"; do
    [[ -z "$ov" ]] && continue
    ov_id="${ov%%=*}"; ov_file="${ov#*=}"
    if [[ "$ov_id" == "$id" ]]; then
      if [[ $DRY_RUN -eq 0 ]]; then
        mkdir -p "$CERT_DIR"
        cp "$ov_file" "$PEM" && chmod 600 "$PEM"
        echo "  PEM fourni : $ov_file → $PEM"
      else
        echo "  [dry-run] cp $ov_file → $PEM"
      fi
    fi
  done
  if fetch_pem "$id" "$host" "$PEM" && verify_pem "$host" "$port" "$PEM"; then
    patch_clusters "$id" "$PEM"
    OK+=("$id")
  else
    FAILED+=("$id")
  fi
done

echo
echo "== Bilan =="
[[ ${#OK[@]} -gt 0 ]] && echo "  TLS vérifié (caFile posé) : ${OK[*]}"
[[ ${#FAILED[@]} -gt 0 ]] && echo "  ÉCHEC : ${FAILED[*]} (voir ci-dessus)"
if [[ ${#OK[@]} -gt 0 ]]; then
  echo
  echo "Ces endpoints vérifient désormais leur certificat PVE (actif au prochain redémarrage)."
  echo "Bascule GLOBALE (option b, sans dev) : une fois TOUS les endpoints pourvus,"
  echo "  mettre TLS_REJECT_UNAUTHORIZED=true dans .env puis redémarrer Prox4u"
  echo "  (le serveur refuse de démarrer si un endpoint n'a pas de caFile)."
fi
[[ ${#FAILED[@]} -eq 0 ]] || exit 1