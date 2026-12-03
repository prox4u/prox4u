#!/usr/bin/env bash
# Prox4u — création du compte dédié + token API (lecture seule)
# À exécuter EN ROOT sur chaque serveur Proxmox VE — aucune interface graphique.
#
# Usage :
#   ./deploiement/10-proxmox-token.sh              # crée le rôle, l'utilisateur, le token ; affiche le token
#   ./deploiement/10-proxmox-token.sh --dry-run    # n'exécute rien, affiche les commandes qui seraient lancées
#   ./deploiement/10-proxmox-token.sh --write-clusters <fichier>
#       génère/fusionne aussi clusters.json (endpoint upserté, chmod 600) — en plus du
#       bloc prêt à coller affiché. N'écrit que si la valeur du token est connue
#       (création ou PVE_TOKEN_VALUE) : jamais de placeholder dans le fichier.
#
# Topologie physique (PRA) : après l'auto-test, le script détecte les nœuds du
# cluster (API PVE /cluster/nodes) et questionne la localisation de chacun
# (site / bâtiment / salle, raccourci « même endroit pour tous »). Le
# `comment` PVE de chaque nœud (API /nodes/{n} → comment) est lu et sert de
# VALEUR PAR DÉFAUT du prompt (découpé sur « / », « - » ou « , » espacés →
# site/bâtiment/salle ; valeur simple → site ; absent → mot-clé A_CHANGER).
# Le bloc clusters.json émis inclut alors `topology.nodes[]` avec `name` +
# `url` (URL API du nœud, IP lue dans /cluster/resources — failover
# cold-start : l'app bascule sur un nœud valide même si le nœud primaire est
# HS au démarrage) + `site`/`batiment`/`salle` — les sites PRA en sont
# dérivés (groupement site+bâtiment ; même bâtiment pour tous les nœuds →
# PRA « na »). Sans API testée (dry-run, token inconnu) → topologie omise
# (à compléter à la main dans clusters.json).
#
# Variables optionnelles :
#   PVE_APP_USER     utilisateur@realm à créer (défaut : prox4u@pve)
#   PVE_TOKEN_ID     identifiant du token (défaut : prox4u)
#   PVE_COMMENT      commentaire du compte/token
#   PVE_TOKEN_VALUE  valeur d'un token DÉJÀ existant → relance la validation API sans
#                    rotation (la valeur d'un token ne peut pas être re-consultée)
#   PVE_URL            URL d'API à écrire dans clusters.json (défaut : https://<IP hôte>:8006)
#   PVE_ENDPOINT_ID    id d'endpoint clusters.json (défaut : nom du cluster PVE, sinon hôte)
#   PVE_ENDPOINT_NAME  nom affiché de l'endpoint (défaut : « Datacenter (<id>) »)
#   PVE_SITE           site (lieu physique) des nœuds — topologie clusters.json (PRA)
#   PVE_BATIMENT       bâtiment — topologie clusters.json (PRA)
#   PVE_SALLE          salle — topologie clusters.json (PRA)
#                    les 3 posées → appliquées à TOUS les nœuds sans question
#                    (mode non interactif) ; sinon le script questionne.
#
# Idempotent : relançable sans effet de bord. La valeur d'un token existant ne
# peut pas être re-consultée → le script l'indique et donne la commande de rotation.
set -euo pipefail

APP_USER="${PVE_APP_USER:-prox4u@pve}"
TOKEN_ID="${PVE_TOKEN_ID:-prox4u}"
COMMENT="${PVE_COMMENT:-App Prox4u — lecture seule}"
# Rôle de base : PVEAuditor, rôle PRÉDÉFINI Proxmox 100 % lecture seule
# (DA.Audit, VM.Audit, Sys.Audit, Pool.Audit, SDN.Audit…). Couvre /cluster/resources,
# /cluster/status, /pools, /storage, /nodes/{n}/status, les RRD et l'audit Ceph.
# (Présent sur PVE 8 et 9 ; sur PVE 9 il inclut déjà VM.GuestAgent.Audit.)
BASE_ROLE="PVEAuditor"
# Rôle complémentaire : le privilège que PVEAuditor n'inclut pas sur PVE 8 et dont
# l'app a besoin — VM.GuestAgent.Audit → /nodes/{n}/qemu/{vmid}/agent/get-fsinfo
# (occupation DISQUE RÉELLE des VMs QEMU, le RRD `disk` vaut 0 pour les QEMU).
# Redondant sur PVE 9 (déjà dans PVEAuditor), inoffensif. Pas besoin de
# VM.GuestAgent.Unrestricted (exécution dans le guest, inutilisée ici).
EXTRA_ROLE="Prox4uAgent"
EXTRA_PRIVS='VM.GuestAgent.Audit'

DRY_RUN=0
WRITE_CLUSTERS=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY_RUN=1 ;;
    --write-clusters)
      [[ -n "${2:-}" ]] || { echo "✗ --write-clusters attend un argument <fichier>" >&2; exit 2; }
      WRITE_CLUSTERS="$2"; shift ;;
    *) ;;
  esac
  shift
done

ok()   { echo "✓ $*"; }
warn() { echo "⚠ $*" >&2; }
die()  { echo "✗ $*" >&2; exit 1; }

run() {
  if [[ $DRY_RUN -eq 1 ]]; then
    local out="" a
    for a in "$@"; do out+="$(printf '%q' "$a") "; done
    echo "  \$ ${out% }"
  else
    "$@"
  fi
}

# Découpe un comment PVE de nœud en « site|batiment|salle » (sortie sur 1
# ligne, champs séparés par | — vides si le comment ne les contient pas).
# Séparateurs reconnus : « / », « - », « , » ESPACÉS, et « | » (espaces
# facultatives — séparateur non ambigu) (≤ 3 parties).
# Valeur simple (sans séparateur) → site seul.
parse_comment() {
  python3 -c '
import re, sys
c = (sys.argv[1] or "").strip()
parts = [p.strip() for p in re.split(r"\s+/+\s+|\s+-\s+|\s*,\s*|\s*\|\s*", c) if p.strip()]
print("|".join(parts[:3]))
' "$1" 2>/dev/null
}

# Existence (sans pveum → « absent », utile en --dry-run hors Proxmox).
# Sortie JSON : robuste quel que soit le rendu texte (tableau à bordures selon la version).
# PVEAuditor est prédéfini (toujours présent) → on ne teste que le rôle complémentaire.
has_role()  { command -v pveum >/dev/null 2>&1 && pveum role list --output-format json 2>/dev/null | grep -Fq "\"roleid\":\"$EXTRA_ROLE\""; }
has_user()  { command -v pveum >/dev/null 2>&1 && pveum user list --output-format json 2>/dev/null | grep -Fq "\"userid\":\"$APP_USER\""; }
has_token() { command -v pveum >/dev/null 2>&1 && pveum user token list "$APP_USER" --output-format json 2>/dev/null | grep -Fq "\"tokenid\":\"$TOKEN_ID\""; }

if [[ $DRY_RUN -eq 0 ]]; then
  [[ $EUID -eq 0 ]] || die "à lancer en root sur le serveur Proxmox (sudo ./deploiement/10-proxmox-token.sh)"
  command -v pveum >/dev/null 2>&1 || die "pveum introuvable — ce script doit tourner sur un serveur Proxmox VE"
fi

echo "→ Compte Prox4u : $APP_USER (token '$TOKEN_ID', rôles $BASE_ROLE + $EXTRA_ROLE)"
[[ $DRY_RUN -eq 1 ]] && echo "  (dry-run : aucune commande n'est exécutée)"
echo

# --- 1. Rôle complémentaire (PVEAuditor est prédéfini) -----------------------
if has_role; then
  ok "Rôle $EXTRA_ROLE déjà présent (base $BASE_ROLE prédéfinie)"
else
  run pveum role add "$EXTRA_ROLE" -privs "$EXTRA_PRIVS"
  ok "Rôle $EXTRA_ROLE créé ($EXTRA_PRIVS) — complète $BASE_ROLE (lecture seule)"
fi

# --- 2. Utilisateur dédié ----------------------------------------------------
if has_user; then
  ok "Utilisateur $APP_USER déjà présent"
else
  run pveum user add "$APP_USER" -comment "$COMMENT"
  ok "Utilisateur $APP_USER créé"
fi

# --- 3. Token API (valeur affichée une seule fois) ---------------------------
TOKEN_VALUE=""
if has_token; then
  warn "Token $APP_USER!$TOKEN_ID déjà présent — sa valeur ne peut pas être re-consultée."
  if [[ -n "${PVE_TOKEN_VALUE:-}" ]]; then
    TOKEN_VALUE="$PVE_TOKEN_VALUE"
    ok "Valeur fournie via PVE_TOKEN_VALUE → validation + récap clusters.json ci-dessous"
  else
    warn "Pour re-valider sans rotation : relancer avec PVE_TOKEN_VALUE=<valeur> ./${0##*/}"
    warn "Rotation : pveum user token del $APP_USER $TOKEN_ID && pveum user token add $APP_USER $TOKEN_ID --privsep 0 -comment \"$COMMENT\""
  fi
else
  if [[ $DRY_RUN -eq 1 ]]; then
    run pveum user token add "$APP_USER" "$TOKEN_ID" --privsep 0 -comment "$COMMENT" --output-format json
    TOKEN_VALUE="<valeur affichée à la création>"
  else
    # Selon la version de PVE, la sortie texte est un tableau décoré → on force le JSON
    # et on extrait la seule valeur du token (affichée une seule fois à la création).
    TOKEN_JSON="$(pveum user token add "$APP_USER" "$TOKEN_ID" --privsep 0 -comment "$COMMENT" --output-format json)"
    TOKEN_VALUE="$(sed -n 's/.*"value":"\([^"]*\)".*/\1/p' <<<"$TOKEN_JSON")"
    [[ -n "$TOKEN_VALUE" ]] || die "impossible d'extraire la valeur du token depuis : $TOKEN_JSON"
    ok "Token $TOKEN_ID créé"
  fi
fi

# --- 4. Droits sur tout le datacenter ----------------------------------------
# acl modify --roles REMPLACE l'ACL du user sur le path → on passe les DEUX rôles
# en une seule commande pour ne pas perdre l'un des deux.
run pveum acl modify / -user "$APP_USER" --roles "$BASE_ROLE,$EXTRA_ROLE"
ok "Rôles $BASE_ROLE + $EXTRA_ROLE accordés à $APP_USER sur / (datacenter)"

# --- 5. Auto-test avec le token (validation réelle du bon fonctionnement) -----
TEST_OK=0
if [[ $DRY_RUN -eq 0 && -n "$TOKEN_VALUE" && "$TOKEN_VALUE" != "<valeur affichée à la création>" ]]; then
  echo
  echo "→ Auto-test de l'API avec le token"
  API="https://localhost:8006/api2/json"
  AUTH="PVEAPIToken: $APP_USER!$TOKEN_ID=$TOKEN_VALUE"
  # -S : erreurs curl visibles ; --noproxy : les variables de proxy du serveur
  # ne doivent pas détourner localhost (cause classique de « réponse vide ») ;
  # 2>&1 : une erreur de connexion atterrit dans RESP → message d'aide précis.
  RESP="$(curl -sSk -m 10 --noproxy localhost,127.0.0.1 -H "$AUTH" "$API/cluster/resources" 2>&1 || true)"
  if [[ "$RESP" == *'"type"'* ]]; then
    TEST_OK=1
    # `|| true` : grep sort 1 si aucun match (cluster sans LXC / sans QEMU) —
    # pipefail + set -e feraient sinon échouer le script.
    NODES="$(grep -o '"type":"node"' <<<"$RESP" | wc -l || true)"
    VMS="$(grep -o '"type":"qemu"' <<<"$RESP" | wc -l || true)"
    CTS="$(grep -o '"type":"lxc"' <<<"$RESP" | wc -l || true)"
    ok "GET /cluster/resources → 200 ($NODES nœuds, $VMS VMs QEMU, $CTS CTs LXC visibles) — lecture OK"

    FIRST_NODE="$(grep -o '"node":"[^"]*"' <<<"$RESP" | head -1 | cut -d'"' -f4)"
    if [[ -n "$FIRST_NODE" ]]; then
      CODE2="$(curl -sSk -m 10 --noproxy localhost,127.0.0.1 -o /dev/null -w '%{http_code}' -H "$AUTH" "$API/nodes/$FIRST_NODE/status" 2>/dev/null)"
      if [[ "$CODE2" == "200" ]]; then
        ok "GET /nodes/$FIRST_NODE/status → 200 — Sys.Audit OK"
      else
        warn "GET /nodes/$FIRST_NODE/status → HTTP $CODE2 (Sys.Audit insuffisant ?)"
      fi
    fi

    # Validation du rôle complémentaire : VM.GuestAgent.Audit sur une VM QEMU qui tourne.
    QEMU_LINE="$(grep -o '{"[^{}]*"type":"qemu"[^{}]*}' <<<"$RESP" | grep '"status":"running"' | head -1)"
    QNODE="$(grep -o '"node":"[^"]*"' <<<"$QEMU_LINE" | head -1 | cut -d'"' -f4)"
    QVMID="$(grep -o '"vmid":[0-9]*' <<<"$QEMU_LINE" | head -1 | cut -d: -f2)"
    if [[ -n "$QNODE" && -n "$QVMID" ]]; then
      CODE3="$(curl -sSk -m 10 --noproxy localhost,127.0.0.1 -o /dev/null -w '%{http_code}' -H "$AUTH" "$API/nodes/$QNODE/qemu/$QVMID/agent/get-fsinfo" 2>/dev/null)"
      case "$CODE3" in
        200) ok "GET …/qemu/$QVMID/agent/get-fsinfo → 200 — VM.GuestAgent.Audit OK (occupation disque QEMU)";;
        500|595|596) ok "…/qemu/$QVMID/agent/get-fsinfo → HTTP $CODE3 — droit OK (agent invité absent/muet sur cette VM)";;
        403) warn "…/qemu/$QVMID/agent/get-fsinfo → 403 — VM.GuestAgent.Audit MANQUANT (rôle $EXTRA_ROLE non appliqué ?)";;
        *)   warn "…/qemu/$QVMID/agent/get-fsinfo → HTTP $CODE3";;
      esac
    else
      echo "  (aucune VM QEMU en cours d'exécution → test VM.GuestAgent.Audit ignoré)"
    fi
  else
    warn "Auto-test en échec : ${RESP:-<réponse vide>}"
    if [[ -z "$RESP" || "$RESP" == *"curl:"* ]]; then
      warn "curl n'a pas obtenu de réponse de l'API locale — vérifier la connexion (curl -skv $API/version) et les variables de proxy (env | grep -i proxy)."
    else
      warn "Vérifier les droits : pveum acl list / -user $APP_USER"
    fi
  fi
fi

# --- 5b. Topologie physique (site/bâtiment/salle) — PRA ----------------------
# Nœuds auto-détectés via l'API PVE (/cluster/nodes) + localisation saisie
# (raccourci « même endroit pour tous ») ou fournie par env (PVE_SITE /
# PVE_BATIMENT / PVE_SALLE). Le `comment` PVE de chaque nœud (/nodes/{n} →
# comment, posé via `pvesh set /nodes/<nœud> -comment "…"`) est lu et sert de
# VALEUR PAR DÉFAUT du prompt : découpé sur « / », « - » ou « , » espacés →
# site/bâtiment/salle ; valeur simple → site ; absent → mot-clé A_CHANGER
# (#32). Valider à vide écrit la valeur par défaut dans clusters.json → si
# c'est un mot-clé, l'app avertit au démarrage de le corriger (modifiable
# par la suite dans clusters.json).
# Émise dans clusters.json (topology.nodes[]) : les sites PRA en sont dérivés
# (groupement site+bâtiment).
TOPO_JSON=""
if [[ $TEST_OK -eq 1 ]]; then
  NODES_RESP="$(curl -sSk -m 10 --noproxy localhost,127.0.0.1 -H "$AUTH" "$API/cluster/nodes" 2>&1 || true)"
  mapfile -t TOPO_NODES < <(grep -o '"node":"[^"]*"' <<<"$NODES_RESP" | cut -d'"' -f4 | sort -u)
  if [[ ${#TOPO_NODES[@]} -gt 0 ]]; then
    echo
    echo "→ Topologie physique (PRA) : ${#TOPO_NODES[@]} nœud(s) détecté(s) : ${TOPO_NODES[*]}"
    # IP des nœuds (réponse /cluster/resources de l'auto-test) → URL API par nœud
    # (failover cold-start : l'app peut basculer même si le nœud primaire est HS
    # au démarrage). Parsing python3 (robuste à l'ordre des clés), pas de grep.
    API_PORT="$(sed -n 's/.*:\([0-9][0-9]*\)$/\1/p' <<<"${PVE_URL:-}")"
    [[ -n "$API_PORT" ]] || API_PORT=8006
    declare -A NODE_IP=()
    while IFS='|' read -r nname nip; do
      if [[ -n "$nname" && -n "$nip" ]]; then NODE_IP[$nname]="$nip"; fi
    done < <(python3 -c '
import json, sys
try:
    data = json.loads(sys.argv[1])
except Exception:
    sys.exit(0)
for e in data:
    if e.get("type") != "node":
        continue
    n = e.get("node") or e.get("name")
    ip = e.get("ip")
    if n and ip:
        print(n + "|" + ip)
' "$RESP" 2>/dev/null)
    # Comment PVE de chaque nœud (/nodes/{n} → comment) → valeur par défaut
    # du prompt de localisation (parse_comment le découpe en site/bâtiment/salle).
    declare -A NODE_COMMENT=()
    for n in "${TOPO_NODES[@]}"; do
      NC_RESP="$(curl -sSk -m 10 --noproxy localhost,127.0.0.1 -H "$AUTH" "$API/nodes/$n" 2>&1 || true)"
      c="$(python3 -c '
import json, sys
try:
    d = json.loads(sys.argv[1])
except Exception:
    sys.exit(0)
c = (d.get("data") or {}).get("comment")
if c:
    print(c)
' "$NC_RESP" 2>/dev/null)"
      if [[ -n "$c" ]]; then
        NODE_COMMENT[$n]="$c"
        ok "comment PVE lu : $n = « $c »"
      fi
    done
    declare -A T_SITE=() T_BAT=() T_SALLE=()
    if [[ -n "${PVE_SITE:-}" && -n "${PVE_BATIMENT:-}" && -n "${PVE_SALLE:-}" ]]; then
      for n in "${TOPO_NODES[@]}"; do T_SITE[$n]="$PVE_SITE"; T_BAT[$n]="$PVE_BATIMENT"; T_SALLE[$n]="$PVE_SALLE"; done
      ok "Localisation appliquée à tous les nœuds (env PVE_SITE/PVE_BATIMENT/PVE_SALLE)"
    else
      # Défaut affiché = comment PVE du nœud (découpé site/bâtiment/salle) si
      # présent, sinon mot-clé A_CHANGER (#32) : l'admin le voit dans le prompt
      # et peut le modifier ; validé à vide → la valeur par défaut est écrite
      # et, si c'est un mot-clé, l'avertissement de démarrage de l'app le
      # rappelle de corriger.
      SAME="y"
      read -r -p "  Tous les nœuds au même endroit ? [O/n] " SAME || SAME="y"
      SAME="$(tr '[:upper:]' '[:lower:]' <<<"${SAME:-y}")"
      if [[ "$SAME" == "y" || "$SAME" == "o" ]]; then
        # Défaut = comment du 1er nœud (s'il y en a un) ; repli mot-clé A_CHANGER.
        # Valider à Entrée (réponse vide) → la valeur par défaut affichée est écrite.
        IFS='|' read -r DEF_SITE DEF_BAT DEF_SALLE <<<"$(parse_comment "${NODE_COMMENT[${TOPO_NODES[0]}]:-}")"
        read -r -p "  Site (lieu physique) [${DEF_SITE:-SITE_A_CHANGER}] " SITE_V || SITE_V=""
        read -r -p "  Bâtiment [${DEF_BAT:-BATIMENT_A_CHANGER}] " BAT_V || BAT_V=""
        read -r -p "  Salle [${DEF_SALLE:-SALLE_A_CHANGER}] " SALLE_V || SALLE_V=""
        for n in "${TOPO_NODES[@]}"; do
          T_SITE[$n]="${SITE_V:-${DEF_SITE:-SITE_A_CHANGER}}"; T_BAT[$n]="${BAT_V:-${DEF_BAT:-BATIMENT_A_CHANGER}}"; T_SALLE[$n]="${SALLE_V:-${DEF_SALLE:-SALLE_A_CHANGER}}"
        done
      else
        # 1er nœud : défaut = mot-clé ; nœuds suivants : héritent de la valeur
        # saisie (affichée dans le prompt, modifiable). Le comment PVE du
        # nœud (s'il y en a un) prime sur l'héritage, champ par champ.
        PREV_SITE="SITE_A_CHANGER"; PREV_BAT="BATIMENT_A_CHANGER"; PREV_SALLE="SALLE_A_CHANGER"
        for n in "${TOPO_NODES[@]}"; do
          DEF_SITE="$PREV_SITE"; DEF_BAT="$PREV_BAT"; DEF_SALLE="$PREV_SALLE"
          if [[ -n "${NODE_COMMENT[$n]:-}" ]]; then
            IFS='|' read -r c_site c_bat c_salle <<<"$(parse_comment "${NODE_COMMENT[$n]}")"
            [[ -n "$c_site" ]] && DEF_SITE="$c_site"
            [[ -n "$c_bat" ]] && DEF_BAT="$c_bat"
            [[ -n "$c_salle" ]] && DEF_SALLE="$c_salle"
          fi
          read -r -p "  $n — site [$DEF_SITE] " v || v=""
          T_SITE[$n]="${v:-$DEF_SITE}"; PREV_SITE="${T_SITE[$n]}"
          read -r -p "  $n — bâtiment [$DEF_BAT] " v || v=""
          T_BAT[$n]="${v:-$DEF_BAT}"; PREV_BAT="${T_BAT[$n]}"
          read -r -p "  $n — salle [$DEF_SALLE] " v || v=""
          T_SALLE[$n]="${v:-$DEF_SALLE}"; PREV_SALLE="${T_SALLE[$n]}"
        done
      fi
    fi
    # url par nœud (après le name) : https://<ip>:<port> — IP inconnue → omise.
    TOPO_JSON="$(for n in "${TOPO_NODES[@]}"; do
      ip="${NODE_IP[$n]:-}"
      if [[ -n "$ip" ]]; then url="https://$ip:$API_PORT"; else url=""; fi
      printf '%s|%s|%s|%s|%s\n' "$n" "${T_SITE[$n]}" "${T_BAT[$n]}" "${T_SALLE[$n]}" "$url"
    done | python3 -c '
import json, sys
nodes = []
for l in sys.stdin.read().splitlines():
    if not l.strip():
        continue
    a, b, c, d, e = l.split("|")
    n = {"name": a}
    if e:
        n["url"] = e
    n["site"] = b
    n["batiment"] = c
    n["salle"] = d
    nodes.append(n)
print(json.dumps(nodes, ensure_ascii=False))
')"
    ok "Topologie : ${#TOPO_NODES[@]} nœud(s) (name + url + localisation) → émise dans clusters.json (topology.nodes[])"
  else
    warn "Liste des nœuds non lisible via l'API → topologie omise (à compléter à la main dans clusters.json)."
    if [[ -n "$NODES_RESP" ]]; then warn "Détail : $NODES_RESP"; fi
  fi
else
  warn "API non testée → topologie omise (à compléter à la main dans clusters.json)."
fi

# Bloc JSON de l'endpoint (auth + topology si connue) — généré en python3
# (déjà requis par --write-clusters) pour un JSON valide quel que soit le contenu.
endpoint_json() { # $1 = valeur du token à afficher
  python3 - "$ENDPOINT_ID" "$ENDPOINT_NAME" "$ENDPOINT_URL" "$APP_USER" "$TOKEN_ID" "$1" "${TOPO_JSON:-}" <<'PYEOF'
import json, sys
cid, cname, curl, user, tid, tval, topo = sys.argv[1:8]
ep = {"id": cid, "name": cname, "url": curl, "user": user, "tokenId": tid, "tokenValue": tval}
if topo:
    ep["topology"] = {"nodes": json.loads(topo)}
print(json.dumps(ep, indent=2, ensure_ascii=False))
PYEOF
}

# --- 6. Récapitulatif (bloc clusters.json prêt à coller) ---------------------
# id / name / url de l'endpoint — auto-détectés, surchargeables par env.
if [[ -n "${PVE_URL:-}" ]]; then
  ENDPOINT_URL="$PVE_URL"
else
  HOST_IP="$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.*src \([0-9.]*\).*/\1/p' | head -1)"
  [[ -n "$HOST_IP" ]] || HOST_IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
  [[ -n "$HOST_IP" ]] || HOST_IP="CHANGE_ME"
  ENDPOINT_URL="https://$HOST_IP:8006"
fi
# id = nom du cluster Proxmox (type:"cluster" dans /cluster/status) → sinon nom court
# de l'hôte (nœud standalone) → sinon "proxmox". Normalisé pour la regex de clusters.json.
if [[ -n "${PVE_ENDPOINT_ID:-}" ]]; then
  ENDPOINT_ID="$PVE_ENDPOINT_ID"
else
  CL_OBJ="$(pvesh get /cluster/status --output-format json 2>/dev/null | grep -o '{[^{}]*"type":"cluster"[^{}]*}' | head -1 || true)"
  ENDPOINT_ID="$(grep -o '"name":"[^"]*"' <<<"$CL_OBJ" | head -1 | cut -d'"' -f4 || true)"
  [[ -n "$ENDPOINT_ID" ]] || ENDPOINT_ID="$(hostname -s 2>/dev/null || true)"
  ENDPOINT_ID="$(tr -c 'a-zA-Z0-9_-' '-' <<<"$ENDPOINT_ID" | sed 's/^[^a-zA-Z0-9]*//; s/-*$//')"
  [[ -n "$ENDPOINT_ID" ]] || ENDPOINT_ID="proxmox"
fi
ENDPOINT_NAME="${PVE_ENDPOINT_NAME:-Datacenter ($ENDPOINT_ID)}"
# default : placeholder → force le choix du cluster de prod en multi-endpoints.
DEFAULT_ID="CHOISIR_CLUSTER_PROD"

# Valeur du token : connue (création ou PVE_TOKEN_VALUE) sinon placeholder à compléter.
if [[ -n "$TOKEN_VALUE" && "$TOKEN_VALUE" != "<valeur affichée à la création>" ]]; then
  DISPLAY_VALUE="$TOKEN_VALUE"; VALUE_KNOWN=1
else
  DISPLAY_VALUE="COLLER_ICI_LA_VALEUR_DU_TOKEN"; VALUE_KNOWN=0
fi

echo
echo "────────────────────────────────────────────────────────────────"
if [[ $DRY_RUN -eq 1 ]]; then
  echo "dry-run : le bloc clusters.json s'affichera ici (valeur du token à la création)."
else
  if [[ $VALUE_KNOWN -eq 1 && "$TEST_OK" -eq 1 ]]; then
    echo "✓ Token validé. Endpoint à coller dans clusters.json (serveur de l'app) :"
  elif [[ $VALUE_KNOWN -eq 1 ]]; then
    echo "Endpoint à coller dans clusters.json (serveur de l'app) — token non validé :"
  else
    echo "Endpoint à coller dans clusters.json (serveur de l'app) :"
    echo "  ⚠ Token déjà présent : sa valeur n'est pas re-consultable. Remplace"
    echo "    \"$DISPLAY_VALUE\" par la vraie valeur (visible à la création / après rotation,"
    echo "    ou relance avec PVE_TOKEN_VALUE=<valeur> pour l'injecter et la valider ici)."
  fi
  echo
  endpoint_json "$DISPLAY_VALUE"
  echo
  echo "Fichier mono-endpoint complet (si clusters.json n'existe pas encore) :"
  echo
  python3 - "$DEFAULT_ID" "$(endpoint_json "$DISPLAY_VALUE")" <<'PYEOF'
import json, sys
print(json.dumps({"default": sys.argv[1], "endpoints": [json.loads(sys.argv[2])]}, indent=2, ensure_ascii=False))
PYEOF
  echo
  echo "Puis : chmod 600 clusters.json && ./server.sh restart"
fi
echo "────────────────────────────────────────────────────────────────"

# --- 6b. clusters.json (--write-clusters) ------------------------------------
# Écriture directe du fichier (upsert par id d'endpoint, chmod 600) — en plus du
# bloc prêt à coller affiché ci-dessus. Jamais de placeholder écrit : si la valeur
# du token est inconnue (token existant sans PVE_TOKEN_VALUE), le fichier est laissé
# tel quel.
if [[ -n "$WRITE_CLUSTERS" ]]; then
  if [[ $DRY_RUN -eq 1 ]]; then
    echo "  \$ (python3) upsert endpoint '$ENDPOINT_ID' → $WRITE_CLUSTERS"
  elif [[ $VALUE_KNOWN -eq 1 ]]; then
    python3 - "$WRITE_CLUSTERS" "$ENDPOINT_ID" "$ENDPOINT_NAME" "$ENDPOINT_URL" "$APP_USER" "$TOKEN_ID" "$TOKEN_VALUE" "${TOPO_JSON:-}" <<'PYEOF'
import json, os, sys
path, cid, cname, curl, user, tid, tval, topo = sys.argv[1:9]
data = {"default": cid, "endpoints": []}
if os.path.exists(path):
    with open(path) as f:
        data = json.load(f)
eps = data.setdefault("endpoints", [])
ep = next((e for e in eps if e.get("id") == cid), None)
action = "mis à jour" if ep else "ajouté"
if ep is None:
    ep = {}
    eps.append(ep)
ep.update({"id": cid, "name": cname, "url": curl, "user": user, "tokenId": tid, "tokenValue": tval})
# Topologie connue → remplacée ; inconnue (API non testée) → existante conservée.
if topo:
    ep["topology"] = {"nodes": json.loads(topo)}
if not data.get("default"):
    data["default"] = cid
with open(path, "w") as f:
    json.dump(data, f, indent=2, ensure_ascii=False)
    f.write("\n")
os.chmod(path, 0o600)
print(f"clusters.json : endpoint '{cid}' {action} → {path} (chmod 600)")
PYEOF
  else
    warn "Valeur du token inconnue → $WRITE_CLUSTERS non modifié (relancer avec PVE_TOKEN_VALUE=<valeur>)."
  fi
fi
