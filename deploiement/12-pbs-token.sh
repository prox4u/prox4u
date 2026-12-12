#!/usr/bin/env bash
# Prox4u — PBS (Proxmox Backup Server) : création du compte dédié + token API (lecture seule)
# À exécuter EN ROOT sur le serveur PBS — aucune interface graphique.
# Issue GitHub #70 (piste B2 — supervision PBS). Miroir de 10-proxmox-token.sh.
#
# Usage :
#   ./deploiement/12-pbs-token.sh              # crée l'utilisateur, le token, les ACL ; affiche le token
#   ./deploiement/12-pbs-token.sh --dry-run    # n'exécute rien, affiche les commandes qui seraient lancées
#   ./deploiement/12-pbs-token.sh --write-clusters <fichier>
#       fusionne aussi la section « pbs » de clusters.json (entrée upsertée par id,
#       chmod 600) — en plus du bloc prêt à coller affiché. N'écrit que si la valeur
#       du token est connue (création ou PBS_TOKEN_VALUE) : jamais de placeholder.
#       Les autres clés du fichier (endpoints, default…) ne sont JAMAIS touchées.
#
# Lecture seule (doc PBS — rôles built-in uniquement, pas de rôle custom) :
#   - « Audit » sur /          → Sys.Audit (liste des tâches, statut système)
#   - « DatastoreAudit » sur /datastore → metrics, réglages, liste du contenu
#     (SANS lecture des données de backup — Datastore.Read non accordé)
#   Aucun privilège d'écriture (pas Datastore.Backup/Modify/Prune/Allocate, pas
#   Permissions.Modify). Les ACL sont posées sur L'UTILISATEUR ET sur le TOKEN
#   (« API tokens require their own ACL entries » — doc PBS) : mêmes rôles, les
#   deux entrées sont sans risque quelle que soit la sémantique d'intersection.
#
# Token : `user generate-token` affiche la valeur UNE SEULE fois (UUID). La valeur
# d'un token existant n'est pas re-consultable → relancer avec PBS_TOKEN_VALUE=<valeur>
# pour re-valider l'API sans rotation (même pattern que le script PVE).
#
# Variables optionnelles :
#   PBS_APP_USER     utilisateur@realm à créer (défaut : prox4u@pbs — realm local PBS)
#   PBS_TOKEN_ID     identifiant du token (défaut : prox4u)
#   PBS_COMMENT      commentaire du compte
#   PBS_TOKEN_VALUE  valeur d'un token DÉJÀ existant → relance la validation API sans rotation
#   PBS_URL          URL d'API à écrire dans clusters.json (défaut : https://<IP hôte>:8007)
#   PBS_ID           id de l'entrée pbs dans clusters.json (défaut : nom court de l'hôte)
#   PBS_NAME         nom affiché de l'entrée pbs (défaut : « PBS (<id>) »)
#
# Idempotent : relançable sans effet de bord (user/token/ACL détectés, pas recréés).
set -euo pipefail

APP_USER="${PBS_APP_USER:-prox4u@pbs}"
TOKEN_ID="${PBS_TOKEN_ID:-prox4u}"
COMMENT="${PBS_COMMENT:-App Prox4u — lecture seule}"
TOKEN_AUTH_ID="$APP_USER!$TOKEN_ID"
MGR="proxmox-backup-manager"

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

# Existence (sans le CLI → « absent », utile en --dry-run hors PBS). Sortie JSON
# forcée (--output-format json) + grep assoupli (espaces autour des « : ») :
# robuste quel que soit le rendu texte (tableau à bordures selon la version).
has_user()  { command -v "$MGR" >/dev/null 2>&1 && "$MGR" user list --output-format json 2>/dev/null | grep -Eq "\"userid\"[[:space:]]*:[[:space:]]*\"$APP_USER\""; }
has_token() { command -v "$MGR" >/dev/null 2>&1 && "$MGR" user list-tokens "$APP_USER" --output-format json 2>/dev/null | grep -Eq "\"tokenid\"[[:space:]]*:[[:space:]]*\"$TOKEN_AUTH_ID\""; }

if [[ $DRY_RUN -eq 0 ]]; then
  [[ $EUID -eq 0 ]] || die "à lancer en root sur le serveur PBS (sudo ./deploiement/12-pbs-token.sh)"
  command -v "$MGR" >/dev/null 2>&1 || die "$MGR introuvable — ce script doit tourner sur un serveur Proxmox Backup Server"
fi

echo "→ Compte Prox4u : $APP_USER (token '$TOKEN_ID' — lecture seule Audit + DatastoreAudit)"
[[ $DRY_RUN -eq 1 ]] && echo "  (dry-run : aucune commande n'est exécutée)"
echo

# --- 1. Utilisateur dédié (realm local « pbs ») --------------------------------
# Pas de mot de passe : le compte sert uniquement au token API (pas de login GUI).
# `user create` accepte --comment selon les versions ; `user update --comment` est
# garanti par la doc → le commentaire est posé/mis à jour dans tous les cas.
if has_user; then
  ok "Utilisateur $APP_USER déjà présent"
else
  run "$MGR" user create "$APP_USER"
  run "$MGR" user update "$APP_USER" --comment "$COMMENT"
  ok "Utilisateur $APP_USER créé (realm pbs — sans mot de passe, token uniquement)"
fi

# --- 2. Token API (valeur affichée une seule fois) ------------------------------
TOKEN_VALUE=""
if has_token; then
  warn "Token $TOKEN_AUTH_ID déjà présent — sa valeur ne peut pas être re-consultée."
  if [[ -n "${PBS_TOKEN_VALUE:-}" ]]; then
    TOKEN_VALUE="$PBS_TOKEN_VALUE"
    ok "Valeur fournie via PBS_TOKEN_VALUE → validation + récap clusters.json ci-dessous"
  else
    warn "Pour re-valider sans rotation : relancer avec PBS_TOKEN_VALUE=<valeur> ./${0##*/}"
    warn "Rotation : $MGR user delete-token $APP_USER $TOKEN_ID && $MGR user generate-token $APP_USER $TOKEN_ID"
  fi
else
  if [[ $DRY_RUN -eq 1 ]]; then
    run "$MGR" user generate-token "$APP_USER" "$TOKEN_ID"
    TOKEN_VALUE="<valeur affichée à la création>"
  else
    # Sortie : « Result: { "tokenid": …, "value": "<uuid>" } » — la valeur ne
    # s'affiche qu'à la création. Extraction via python3 (JSON robuste).
    TOKEN_JSON="$("$MGR" user generate-token "$APP_USER" "$TOKEN_ID")"
    TOKEN_VALUE="$(python3 -c '
import json, sys
raw = sys.argv[1]
i = raw.find("{")
if i < 0:
    sys.exit(1)
d = json.loads(raw[i:])
v = d.get("value") or ""
print(v)
' "$TOKEN_JSON" 2>/dev/null || true)"
    [[ -n "$TOKEN_VALUE" ]] || die "impossible d'extraire la valeur du token depuis : $TOKEN_JSON"
    ok "Token $TOKEN_ID créé (valeur affichée ci-dessus — à conserver)"
  fi
fi

# --- 3. ACL lecture seule (user + token) ----------------------------------------
# « Audit » sur / (Sys.Audit) + « DatastoreAudit » sur /datastore (propagation
# activée par défaut → tous les datastores et namespaces). `acl update` remplace
# l'entrée (path, ugid) → relançable sans doublon.
run "$MGR" acl update / Audit --auth-id "$APP_USER"
run "$MGR" acl update /datastore DatastoreAudit --auth-id "$APP_USER"
run "$MGR" acl update / Audit --auth-id "$TOKEN_AUTH_ID"
run "$MGR" acl update /datastore DatastoreAudit --auth-id "$TOKEN_AUTH_ID"
ok "ACL lecture seule : Audit sur / + DatastoreAudit sur /datastore (user + token)"

# --- 4. Privilèges effectifs du token (preuve de la posture lecture seule) ------
if [[ $DRY_RUN -eq 0 ]]; then
  echo
  echo "→ Privilèges effectifs du token :"
  PERM_OUT="$("$MGR" user permissions "$TOKEN_AUTH_ID" 2>&1 || true)"
  echo "$PERM_OUT" | sed 's/^/  /'
  if grep -qE 'Datastore\.(Backup|Modify|Prune|Allocate)|Permissions\.Modify|Sys\.Modify' <<<"$PERM_OUT"; then
    warn "Un privilège D'ÉCRITURE apparaît — vérifier les ACL posées ($MGR acl list | grep $APP_USER)"
  fi
fi

# --- 5. Auto-test avec le token (validation réelle du bon fonctionnement) -------
# Auth API PBS : en-tête « Authorization: PBSAPIToken <tokenid><sep><secret> ».
# La doc officielle indique « : » comme séparateur, la convention PVE est « = » —
# les deux sont essayés, le séparateur qui répond 200 est retenu et affiché.
# -S : erreurs curl visibles ; --noproxy : les variables de proxy du serveur ne
# doivent pas détourner localhost (cause classique de « réponse vide »).
TEST_OK=0
AUTH_SEP=":"
if [[ $DRY_RUN -eq 0 && -n "$TOKEN_VALUE" && "$TOKEN_VALUE" != "<valeur affichée à la création>" ]]; then
  echo
  echo "→ Auto-test de l'API avec le token (port 8007)"
  API="https://localhost:8007/api2/json"
  probe() { # $1 = séparateur, $2 = chemin API → définit RESP / CODE
    local out
    out="$(curl -sSk -m 10 --noproxy localhost,127.0.0.1 \
      -H "Authorization: PBSAPIToken $TOKEN_AUTH_ID$1$TOKEN_VALUE" \
      -w $'\n%{http_code}' "$API$2" 2>&1 || true)"
    CODE="${out##*$'\n'}"
    RESP="${out%$'\n'*}"
  }
  SEP_FOUND=""
  for SEP in ":" "="; do
    probe "$SEP" "/admin/datastore"
    if [[ "$CODE" == "200" ]]; then SEP_FOUND="$SEP"; break; fi
  done
  if [[ -n "$SEP_FOUND" ]]; then
    AUTH_SEP="$SEP_FOUND"
    TEST_OK=1
    ok "GET /admin/datastore → 200 (séparateur « $AUTH_SEP » — auth PBSAPIToken valide)"
    STORES="$(grep -o '"store":"[^"]*"' <<<"$RESP" | cut -d'"' -f4 | sort -u || true)"
    NSTORES="$(grep -c '"store"' <<<"$RESP" || true)"
    ok "$NSTORES datastore(s) visible(s)${STORES:+ : ${STORES}}"
    FIRST_STORE="$(head -1 <<<"$STORES" || true)"
    if [[ -n "$FIRST_STORE" ]]; then
      probe "$AUTH_SEP" "/admin/datastore/$FIRST_STORE/status"
      if [[ "$CODE" == "200" ]]; then
        ok "GET /admin/datastore/$FIRST_STORE/status → 200 — DatastoreAudit OK (usage/capacité)"
      else
        warn "GET /admin/datastore/$FIRST_STORE/status → HTTP $CODE"
      fi
    fi
    # Tâches : l'API PBS les sert sous /nodes/localhost/tasks (le nœud PBS s'appelle
    # « localhost » — cf. www/data/RunningTasksStore.js de la GUI). Rôle Audit
    # (Sys.Audit sur /, propagé à system/tasks).
    probe "$AUTH_SEP" "/nodes/localhost/tasks?limit=1"
    if [[ "$CODE" == "200" ]]; then
      ok "GET /nodes/localhost/tasks → 200 — Audit OK (liste des tâches)"
    else
      warn "GET /nodes/localhost/tasks → HTTP $CODE (rôle Audit insuffisant ?)"
    fi
    # Jobs (prune/sync/verify) + historique d'usage : DatastoreAudit (rôle sur /datastore).
    # Le forecast d'usage est servi par /status/datastore-usage (PBS ≥ 3.x).
    for EP in "/admin/prune" "/admin/sync" "/admin/verify" "/status/datastore-usage"; do
      probe "$AUTH_SEP" "$EP"
      if [[ "$CODE" == "200" ]]; then
        ok "GET $EP → 200 — DatastoreAudit OK"
      else
        warn "GET $EP → HTTP $CODE (PBS < 3.x sans jobs ? — non bloquant)"
      fi
    done
    # Posture lecture seule : une ÉCRITURE doit être refusée (403). Meilleure
    # preuve qu'aucun privilège d'écriture n'est accordé. POST sur /admin/datastore
    # = création de datastore (méthode protégée Datastore.Allocate) : le check ACL
    # précède la validation des paramètres → 403 garanti sans côté effet.
    # (POST sur /admin/datastore/<nom> renvoie 404 : méthode inexistante sur ce
    # chemin, donc pas de check ACL — inutile comme test.)
    WRITE_CODE="$(curl -sSk -m 10 --noproxy localhost,127.0.0.1 -o /dev/null -w '%{http_code}' \
      -X POST -H "Authorization: PBSAPIToken $TOKEN_AUTH_ID$AUTH_SEP$TOKEN_VALUE" \
      "$API/admin/datastore" 2>/dev/null || echo 000)"
    if [[ "$WRITE_CODE" == "403" ]]; then
      ok "POST /admin/datastore (création) → 403 — lecture seule confirmée"
    else
      warn "POST /admin/datastore → HTTP $WRITE_CODE (attendu 403 — vérifier les ACL)"
    fi
  else
    warn "Auto-test en échec (HTTP $CODE sur les deux séparateurs) : ${RESP:-<réponse vide>}"
    if [[ -z "$RESP" || "$RESP" == *"curl:"* ]]; then
      warn "curl n'a pas obtenu de réponse de l'API locale — vérifier la connexion (curl -skv $API/version) et les variables de proxy (env | grep -i proxy)."
    else
      warn "Vérifier les droits : $MGR acl list | grep $APP_USER"
    fi
  fi
fi

# --- 6. Récapitulatif (bloc clusters.json prêt à coller) -------------------------
# url / id de l'entrée pbs — auto-détectés, surchargeables par env.
if [[ -n "${PBS_URL:-}" ]]; then
  PBS_ENTRY_URL="$PBS_URL"
else
  HOST_IP="$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.*src \([0-9.]*\).*/\1/p' | head -1)"
  [[ -n "$HOST_IP" ]] || HOST_IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
  [[ -n "$HOST_IP" ]] || HOST_IP="CHANGE_ME"
  PBS_ENTRY_URL="https://$HOST_IP:8007"
fi
if [[ -n "${PBS_ID:-}" ]]; then
  PBS_ENTRY_ID="$PBS_ID"
else
  PBS_ENTRY_ID="$(hostname -s 2>/dev/null || true)"
  PBS_ENTRY_ID="$(tr -c 'a-zA-Z0-9_-' '-' <<<"$PBS_ENTRY_ID" | sed 's/^[^a-zA-Z0-9]*//; s/-*$//')"
  [[ -n "$PBS_ENTRY_ID" ]] || PBS_ENTRY_ID="pbs"
fi
PBS_ENTRY_NAME="${PBS_NAME:-PBS ($PBS_ENTRY_ID)}"

# Valeur du token : connue (création ou PBS_TOKEN_VALUE) sinon placeholder à compléter.
if [[ -n "$TOKEN_VALUE" && "$TOKEN_VALUE" != "<valeur affichée à la création>" ]]; then
  DISPLAY_VALUE="$TOKEN_VALUE"; VALUE_KNOWN=1
else
  DISPLAY_VALUE="COLLER_ICI_LA_VALEUR_DU_TOKEN"; VALUE_KNOWN=0
fi

# Bloc JSON de l'entrée pbs — généré en python3 pour un JSON valide quel que soit le contenu.
pbs_json() { # $1 = valeur du token à afficher
  python3 - "$PBS_ENTRY_ID" "$PBS_ENTRY_NAME" "$PBS_ENTRY_URL" "$TOKEN_AUTH_ID" "$1" <<'PYEOF'
import json, sys
cid, cname, curl_, apiid, tval = sys.argv[1:6]
print(json.dumps({"id": cid, "name": cname, "url": curl_, "apiId": apiid, "apiToken": tval}, indent=2, ensure_ascii=False))
PYEOF
}

echo
echo "────────────────────────────────────────────────────────────────"
if [[ $DRY_RUN -eq 1 ]]; then
  echo "dry-run : le bloc clusters.json (section « pbs ») s'affichera ici (valeur du token à la création)."
else
  if [[ $VALUE_KNOWN -eq 1 && "$TEST_OK" -eq 1 ]]; then
    echo "✓ Token validé (séparateur « $AUTH_SEP »). Entrée à coller dans clusters.json (serveur de l'app) :"
  elif [[ $VALUE_KNOWN -eq 1 ]]; then
    echo "Entrée à coller dans clusters.json (serveur de l'app) — token non validé :"
  else
    echo "Entrée à coller dans clusters.json (serveur de l'app) :"
    echo "  ⚠ Token déjà présent : sa valeur n'est pas re-consultable. Remplacez"
    echo "    \"$DISPLAY_VALUE\" par la vraie valeur (visible à la création / après rotation,"
    echo "    ou relancez avec PBS_TOKEN_VALUE=<valeur> pour l'injecter et la valider ici)."
  fi
  echo
  pbs_json "$DISPLAY_VALUE"
  echo
  echo "Section « pbs » complète (si clusters.json n'a pas encore de section pbs) :"
  echo
  python3 - "$(pbs_json "$DISPLAY_VALUE")" <<'PYEOF'
import json, sys
print(json.dumps({"pbs": [json.loads(sys.argv[1])]}, indent=2, ensure_ascii=False))
PYEOF
  echo
  echo "Puis : chmod 600 clusters.json && ./server.sh restart"
fi
echo "────────────────────────────────────────────────────────────────"

# --- 6b. clusters.json (--write-clusters) ----------------------------------------
# Fusion directe du fichier (upsert par id dans la section « pbs », chmod 600) —
# en plus du bloc prêt à coller affiché ci-dessus. Les autres clés (endpoints,
# default…) ne sont JAMAIS touchées. Jamais de placeholder écrit : si la valeur du
# token est inconnue (token existant sans PBS_TOKEN_VALUE), le fichier est laissé tel quel.
if [[ -n "$WRITE_CLUSTERS" ]]; then
  if [[ $DRY_RUN -eq 1 ]]; then
    echo "  \$ (python3) upsert entrée pbs '$PBS_ENTRY_ID' → $WRITE_CLUSTERS"
  elif [[ $VALUE_KNOWN -eq 1 ]]; then
    python3 - "$WRITE_CLUSTERS" "$PBS_ENTRY_ID" "$PBS_ENTRY_NAME" "$PBS_ENTRY_URL" "$TOKEN_AUTH_ID" "$TOKEN_VALUE" <<'PYEOF'
import json, os, sys
path, cid, cname, curl_, apiid, tval = sys.argv[1:7]
data = {}
if os.path.exists(path):
    with open(path) as f:
        data = json.load(f)
entries = data.setdefault("pbs", [])
ep = next((e for e in entries if e.get("id") == cid), None)
action = "mis à jour" if ep else "ajouté"
if ep is None:
    ep = {}
    entries.append(ep)
ep.update({"id": cid, "name": cname, "url": curl_, "apiId": apiid, "apiToken": tval})
with open(path, "w") as f:
    json.dump(data, f, indent=2, ensure_ascii=False)
    f.write("\n")
os.chmod(path, 0o600)
print(f"clusters.json : entrée pbs '{cid}' {action} → {path} (chmod 600)")
PYEOF
  else
    warn "Valeur du token inconnue → $WRITE_CLUSTERS non modifié (relancer avec PBS_TOKEN_VALUE=<valeur>)."
  fi
fi
