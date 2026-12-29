#!/usr/bin/env bash
# Prox4u — sonde topologie du cluster (100 % LECTURE SEULE)
# À exécuter depuis le SERVEUR DE L'APP (pas de root, pas de pveum) — piloté
# par clusters.json. Complément du script 10 (qui CRÉE le compte/token) :
# celui-ci SONDE l'endpoint et génère/met à jour le bloc `topology` (PRA) —
# sans jamais toucher au user/token/ACL côté PVE.
#
# Usage :
#   11-proxmox-topology.sh                            # menu texte : choisir l'endpoint
#   11-proxmox-topology.sh --endpoint VM-REC-46       # non interactif (cron, runbook)
#   11-proxmox-topology.sh --clusters /opt/prox4u/clusters.json
#   11-proxmox-topology.sh --endpoint VM-REC-46 --emit    # + bloc topology prêt à coller
#   11-proxmox-topology.sh --endpoint VM-REC-46 --write   # écrit la topologie dans clusters.json
#   11-proxmox-topology.sh --endpoint VM-REC-46 --json    # sortie machine
#
# Garanties « ne rien casser » :
#   - Côté PVE : GET uniquement — aucun pveum, pas de root, pas de rotation de token.
#   - --write : ne touche QUE le champ `topology` de l'endpoint sélectionné
#     (jamais user/token/url/id/name), backup <fichier>.bak avant écriture, chmod 600.
#   - Fusion prudente : les valeurs réelles de la topologie existante ne sont JAMAIS
#     écrasées — ordre : valeur existante (≠ A_CHANGER) → comment PVE du nœud →
#     mot-clé A_CHANGER.
#
# Nœuds quorum (0 VM + 0 CT) : détectés et marqués dans le rapport — témoins de
# quorum sans capacité d'absorption (s'ils sont dans un bâtiment séparé, le PRA
# du site principal sera « crit » — comportement attendu).
#
# Codes de sortie : 0 = OK · 1 = erreur dure (fichier, API, token) ·
#                   2 = dérive / A_CHANGER restant (ou erreur d'usage)
set -euo pipefail

CLUSTERS_FILE="clusters.json"
ENDPOINT_ID=""
EMIT=0
WRITE=0
JSON_OUT=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --clusters)
      [[ -n "${2:-}" ]] || { echo "✗ --clusters attend un argument <fichier>" >&2; exit 2; }
      CLUSTERS_FILE="$2"; shift ;;
    --endpoint)
      [[ -n "${2:-}" ]] || { echo "✗ --endpoint attend un argument <id>" >&2; exit 2; }
      ENDPOINT_ID="$2"; shift ;;
    --emit) EMIT=1 ;;
    --write) WRITE=1 ;;
    --json) JSON_OUT=1 ;;
    -h|--help)
      cat <<'HELP'
Usage: 11-proxmox-topology.sh [options]

Options:
  --clusters <fichier>  clusters.json (défaut : ./clusters.json)
  --endpoint <id>       endpoint à sonder (défaut : menu interactif)
  --emit                affiche le bloc topology prêt à coller
  --write               écrit la topologie dans clusters.json (backup .bak, chmod 600)
  --json                sortie machine (JSON)
  -h, --help            cette aide

Codes de sortie : 0 = OK · 1 = erreur dure · 2 = dérive / A_CHANGER (ou usage)
HELP
      exit 0 ;;
    *) echo "✗ argument inconnu : $1 (voir --help)" >&2; exit 2 ;;
  esac
  shift
done

die()  { echo "✗ $*" >&2; exit 1; }

command -v python3 >/dev/null 2>&1 || die "python3 introuvable"
command -v curl >/dev/null 2>&1 || die "curl introuvable"
[[ -f "$CLUSTERS_FILE" ]] || die "clusters.json introuvable : $CLUSTERS_FILE (--clusters <fichier>)"

# --- 1. Endpoints de clusters.json --------------------------------------------
# Une ligne par endpoint : id|name|url|user|tokenId|tokenValue|état topologie
EP_LINES_RAW="$(python3 - "$CLUSTERS_FILE" <<'PYEOF'
import json, sys
try:
    with open(sys.argv[1]) as f:
        data = json.load(f)
except Exception as e:
    sys.stderr.write(f"illisible : {e}\n")
    sys.exit(1)
eps = data.get("endpoints") or []
if not eps:
    sys.stderr.write("aucun endpoint\n")
    sys.exit(1)
for ep in eps:
    topo = ep.get("topology") or {}
    nodes = topo.get("nodes") or []
    if not nodes:
        state = "absente"
    else:
        n_ac = sum(1 for n in nodes for k in ("site", "batiment", "salle")
                   if str(n.get(k, "")).endswith("_A_CHANGER"))
        state = f"{len(nodes)} nœuds" + (f" ({n_ac}×A_CHANGER)" if n_ac else "")
    print("|".join(str(ep.get(k, "")) for k in ("id", "name", "url", "user", "tokenId", "tokenValue")) + "|" + state)
PYEOF
)" || die "lecture des endpoints de $CLUSTERS_FILE en échec"
mapfile -t EP_LINES <<<"$EP_LINES_RAW"
[[ ${#EP_LINES[@]} -gt 0 ]] || die "aucun endpoint dans $CLUSTERS_FILE"

# --- 2. Sélection de l'endpoint (menu texte ou --endpoint) --------------------
select_line() { # $1 = id → affiche la ligne
  local line id
  for line in "${EP_LINES[@]}"; do
    id="${line%%|*}"
    if [[ "$id" == "$1" ]]; then
      echo "$line"
      return 0
    fi
  done
  return 1
}

if [[ -n "$ENDPOINT_ID" ]]; then
  SELECTED="$(select_line "$ENDPOINT_ID")" || {
    echo "✗ endpoint '$ENDPOINT_ID' introuvable. Disponibles :" >&2
    for line in "${EP_LINES[@]}"; do echo "  - ${line%%|*}" >&2; done
    exit 1
  }
else
  [[ $JSON_OUT -eq 1 ]] && die "mode --json : --endpoint <id> est requis (pas de menu interactif)"
  [[ -t 0 ]] || die "menu interactif impossible (stdin non TTY) — utiliser --endpoint <id>"
  echo "Endpoints dans $CLUSTERS_FILE (${#EP_LINES[@]}) :"
  echo
  i=1
  for line in "${EP_LINES[@]}"; do
    IFS='|' read -r id name url _ _ _ state <<<"$line"
    printf '  %d. %s — %s — %s\n' "$i" "$id" "$name" "$url"
    printf '     topologie : %s\n' "$state"
    i=$((i + 1))
  done
  echo
  while true; do
    read -r -p "Choisis un endpoint [1-${#EP_LINES[@]}] : " CHOICE || die "fin de stdin"
    if [[ "$CHOICE" =~ ^[0-9]+$ ]] && (( CHOICE >= 1 && CHOICE <= ${#EP_LINES[@]} )); then
      SELECTED="${EP_LINES[$((CHOICE - 1))]}"
      break
    fi
    echo "  valeur invalide — entre un numéro entre 1 et ${#EP_LINES[@]}."
  done
fi

IFS='|' read -r EP_ID EP_NAME EP_URL EP_USER EP_TOKENID EP_TOKENVALUE TOPO_STATE <<<"$SELECTED"
[[ -n "$EP_ID" ]] || die "endpoint sans id"
[[ -n "$EP_URL" ]] || die "endpoint $EP_ID sans url"
[[ -n "$EP_TOKENVALUE" ]] || die "endpoint $EP_ID : tokenValue vide dans clusters.json"
[[ "$EP_URL" == http* ]] || EP_URL="https://$EP_URL"

# --- 3. Sondage (GET uniquement) -----------------------------------------------
API_BASE="${EP_URL%/}/api2/json"
# MÊME header d'auth que l'app (packages/server/src/core/prox4u-client.ts) :
#   Authorization: PVEAPIToken=user@realm!tokenid=value
# (la forme « PVEAPIToken: … » en header à part est refusée (401) par certaines
#  PVE depuis un client distant — l'app n'utilise que la forme Authorization).
AUTH="Authorization: PVEAPIToken=${EP_USER}!${EP_TOKENID}=${EP_TOKENVALUE}"
NOPROXY_ARGS=()
HOST="${EP_URL#*://}"; HOST="${HOST%%[:/]*}"
if [[ "$HOST" == "localhost" || "$HOST" == "127.0.0.1" ]]; then
# shellcheck disable=SC2054  # un seul argument : la syntaxe --noproxy accepte une liste séparée par des virgules
  NOPROXY_ARGS=(--noproxy localhost,127.0.0.1)
fi

FETCH_CODE=""
FETCH_BODY=""
fetch() { # $1 = chemin API → FETCH_CODE / FETCH_BODY
  local raw
  raw="$(curl -sSk -m 10 ${NOPROXY_ARGS[@]+"${NOPROXY_ARGS[@]}"} -H "$AUTH" -w $'\n%{http_code}' "$API_BASE$1" 2>&1)" || true
  FETCH_CODE="${raw##*$'\n'}"
  FETCH_BODY="${raw%$'\n'*}"
  [[ "$FETCH_CODE" =~ ^[0-9]{3}$ ]] || { FETCH_CODE="000"; FETCH_BODY="$raw"; }
}

# En mode --json, stdout est réservé au JSON → la ligne d'info va sur stderr.
if [[ $JSON_OUT -eq 1 ]]; then
  echo "→ Endpoint $EP_ID — $EP_URL" >&2
else
  echo "→ Endpoint $EP_ID — $EP_URL"
fi
# /version = check SOFT (informatif) : sur certaines PVE il exige une auth et
# renvoie 401 même avec un token valide — il ne bloque PAS, il renseigne juste
# la version PVE dans le rapport. Le vrai gate de joignabilité/auth est
# /cluster/status ci-dessous.
fetch /version
RES_VERSION=""
if [[ "$FETCH_CODE" == "200" ]]; then
  RES_VERSION="$FETCH_BODY"
fi

# /cluster/status = check de joignabilité + d'auth (le vrai gate).
fetch /cluster/status
case "$FETCH_CODE" in
  200) RES_STATUS="$FETCH_BODY" ;;
  401) die "/cluster/status → HTTP 401 — token refusé (expiré/roté ? ACL ? relancer 10-proxmox-token.sh) : ${FETCH_BODY:0:120}" ;;
  000) die "API injoignable ($EP_URL) — pas de réponse (réseau, proxy ?) : ${FETCH_BODY:0:120}" ;;
  *)   die "API injoignable ($EP_URL) — HTTP $FETCH_CODE : ${FETCH_BODY:0:120}" ;;
esac

# /cluster/resources (SANS paramètre) : nœuds (hastate/maintenance) + stockages.
# NB : en PVE 9, sans `type=vm` il ne renvoie PAS les VMs (cf. prox4u-client.ts).
fetch /cluster/resources
case "$FETCH_CODE" in
  200) RES_RESOURCES="$FETCH_BODY" ;;
  401) die "/cluster/resources → HTTP 401 — token refusé (DA.Read manquant ? relancer 10-proxmox-token.sh) : ${FETCH_BODY:0:120}" ;;
  000) die "API injoignable ($EP_URL) — pas de réponse (réseau, proxy ?) : ${FETCH_BODY:0:120}" ;;
  *)   die "/cluster/resources → HTTP $FETCH_CODE : ${FETCH_BODY:0:120}" ;;
esac

# /cluster/resources?type=vm : les VMs/CTs (comptes par nœud) — même logique que l'app.
fetch "/cluster/resources?type=vm"
case "$FETCH_CODE" in
  200) RES_VMS="$FETCH_BODY" ;;
  401) die "/cluster/resources?type=vm → HTTP 401 — token refusé (DA.Read manquant ? relancer 10-proxmox-token.sh) : ${FETCH_BODY:0:120}" ;;
  000) die "API injoignable ($EP_URL) — pas de réponse (réseau, proxy ?) : ${FETCH_BODY:0:120}" ;;
  *)   die "/cluster/resources?type=vm → HTTP $FETCH_CODE : ${FETCH_BODY:0:120}" ;;
esac

# Liste des nœuds (dédupliquée) + comment PVE de chaque nœud (pré-remplissage)
mapfile -t API_NODES < <(grep -o '"node":"[^"]*"' <<<"$RES_RESOURCES" | cut -d'"' -f4 | sort -u)
[[ ${#API_NODES[@]} -gt 0 ]] || die "aucun nœud dans /cluster/resources (réponse inattendue)"

NODE_COMMENTS=""
for n in "${API_NODES[@]}"; do
  fetch "/nodes/$n"
  c=""
  if [[ "$FETCH_CODE" == "200" ]]; then
    c="$(python3 -c '
import json, sys
try:
    d = json.loads(sys.stdin.read())
except Exception:
    sys.exit(0)
c = (d.get("data") or {}).get("comment")
print(c if c else "")
' <<<"$FETCH_BODY" 2>/dev/null)" || c=""
  fi
  NODE_COMMENTS+="$n"$'\t'"$c"$'\n'
done

# Topologie existante de l'endpoint (fusion + cohérence)
EXISTING_TOPO="$(python3 - "$CLUSTERS_FILE" "$EP_ID" <<'PYEOF'
import json, sys
with open(sys.argv[1]) as f:
    data = json.load(f)
ep = next((e for e in data.get("endpoints", []) if e.get("id") == sys.argv[2]), None)
topo = (ep or {}).get("topology")
print(json.dumps(topo, ensure_ascii=False) if topo else "")
PYEOF
)"

# --- 4. Rapport + cohérence + --emit / --write ---------------------------------
# La sortie python est la dernière commande : son code de sortie est celui du
# script (0 = OK, 1 = erreur dure, 2 = dérive / A_CHANGER restant).
export EP_ID EP_NAME EP_URL EP_USER EP_TOKENID TOPO_STATE RES_VERSION RES_STATUS RES_RESOURCES RES_VMS
export NODE_COMMENTS EXISTING_TOPO EMIT WRITE JSON_OUT CLUSTERS_FILE
python3 - <<'PYEOF'
import json, os, re, shutil, sys

def env(k):
    return os.environ.get(k, "")

ep_id = env("EP_ID")
ep_name = env("EP_NAME")
ep_url = env("EP_URL")
ep_user = env("EP_USER")
ep_tokenid = env("EP_TOKENID")
topo_state = env("TOPO_STATE")
emit = env("EMIT") == "1"
write = env("WRITE") == "1"
json_out = env("JSON_OUT") == "1"
clusters_file = env("CLUSTERS_FILE")

# --- Réponses API (mêmes sources que l'app — cf. prox4u-client.ts) ----------------
def unwrap(resp):
    # L'API PVE enveloppe la charge utile dans {"data": …} (cf. prox4u-client.ts).
    if isinstance(resp, dict) and "data" in resp:
        return resp["data"]
    return resp

def as_list(x):
    return x if isinstance(x, list) else []

pve_version = ""
raw_version = env("RES_VERSION").strip()
if raw_version:
    try:
        pve_version = str(unwrap(json.loads(raw_version)).get("version") or "")
    except Exception:
        pve_version = ""

# /cluster/status : 1re entrée = le cluster (type ≠ node : name/quorate/quorum/nodes),
# puis une entrée par nœud (type=node : name, ip, online).
try:
    status = as_list(unwrap(json.loads(env("RES_STATUS"))))
except Exception:
    status = []
cluster = next((e for e in status if isinstance(e, dict) and e.get("type") != "node"), {})
status_nodes = [e for e in status if isinstance(e, dict) and e.get("type") == "node"]

# /cluster/resources (SANS paramètre) : nœuds (hastate, maxcpu/maxmem) + stockages
# partagés (listés par nœud → dédoublonnés). Pas de VMs en PVE 9 sans type=vm.
try:
    resources = as_list(unwrap(json.loads(env("RES_RESOURCES"))))
except Exception:
    resources = []
res_nodes = {e.get("node"): e for e in resources
             if isinstance(e, dict) and e.get("type") == "node"}
storage_map = {}
for s in resources:
    if not (isinstance(s, dict) and s.get("type") == "storage" and s.get("shared")):
        continue
    name = s.get("storage")
    if not name:
        continue
    cur = storage_map.get(name)
    if cur is None or (not cur.get("maxdisk") and s.get("maxdisk")):
        storage_map[name] = s
storages = list(storage_map.values())

# /cluster/resources?type=vm : compte des VMs/CTs par nœud (comme l'app).
try:
    vms = as_list(unwrap(json.loads(env("RES_VMS"))))
except Exception:
    vms = []
vm_count = {}
ct_count = {}
for e in vms:
    if not isinstance(e, dict):
        continue
    n = e.get("node")
    if e.get("type") == "qemu":
        vm_count[n] = vm_count.get(n, 0) + 1
    elif e.get("type") == "lxc":
        ct_count[n] = ct_count.get(n, 0) + 1

# Nœuds : /cluster/status (name, ip, online) + /cluster/resources (hastate, capacités).
nodes = []
for c in status_nodes:
    name = c.get("name") or c.get("node")
    if not name:
        continue
    rn = res_nodes.get(name, {})
    nodes.append({
        "node": name,
        "ip": c.get("ip") or rn.get("ip"),
        "online": c.get("online") in (1, True),
        "hastate": rn.get("hastate"),
        "maxcpu": rn.get("maxcpu"),
        "maxmem": rn.get("maxmem"),
    })
if not nodes:  # repli : nœuds de /cluster/resources (versions sans entrées status)
    for n, rn in res_nodes.items():
        if not n:
            continue
        nodes.append({
            "node": n, "ip": rn.get("ip"), "online": True,
            "hastate": rn.get("hastate"), "maxcpu": rn.get("maxcpu"), "maxmem": rn.get("maxmem"),
        })

comments = {}
for line in env("NODE_COMMENTS").splitlines():
    if not line.strip():
        continue
    name, _, c = line.partition("\t")
    comments[name] = c.strip()

existing = {}
raw_topo = env("EXISTING_TOPO").strip()
if raw_topo:
    try:
        t = json.loads(raw_topo)
        for n in (t or {}).get("nodes", []):
            if n.get("name"):
                existing[n["name"]] = n
    except Exception:
        pass

m = re.search(r":([0-9]+)$", ep_url.rstrip("/"))
port = m.group(1) if m else "8006"

def parse_comment(c):
    c = (c or "").strip()
    parts = [p.strip() for p in re.split(r"\s+/+\s+|\s+-\s+|\s*,\s*|\s*\|\s*", c) if p.strip()]
    return parts[:3]

def is_ac(v):
    return str(v or "").endswith("_A_CHANGER")

# --- Nœuds quorum (0 VM + 0 CT) ---------------------------------------------------
def is_quorum(n):
    name = n.get("node")
    return vm_count.get(name, 0) == 0 and ct_count.get(name, 0) == 0

quorum_nodes = [n for n in nodes if is_quorum(n)]

# --- Cohérence avec clusters.json ---------------------------------------------------
warnings = []
api_names = {n.get("node") for n in nodes if n.get("node")}
topo_names = set(existing.keys())

if not existing:
    warnings.append("topologie absente dans clusters.json — --emit (ou --write) pour la générer")
else:
    missing = sorted(api_names - topo_names)
    if missing:
        warnings.append("nœud(s) API absent(s) de la topologie : " + ", ".join(missing))
    stale = sorted(topo_names - api_names)
    if stale:
        warnings.append("nœud(s) dans la topologie mais plus dans le cluster (obsolètes ?) : " + ", ".join(stale))
    n_ac = sum(1 for n in existing.values() for k in ("site", "batiment", "salle") if is_ac(n.get(k)))
    if n_ac:
        warnings.append(f"{n_ac} champ(s) A_CHANGER à compléter dans la topologie")
    for name in sorted(api_names & topo_names):
        turl = str(existing[name].get("url") or "")
        node = next((n for n in nodes if n.get("node") == name), {})
        ip = node.get("ip")
        if turl and ip:
            want = f"https://{ip}:{port}"
            if turl.rstrip("/") != want:
                warnings.append(f"dérive URL : {name} (topology {turl} ≠ API {want})")

# --- Topologie fusionnée (jamais d'écrasement des valeurs réelles) -------------------
KEYS = ("site", "batiment", "salle")
KW = ("SITE_A_CHANGER", "BATIMENT_A_CHANGER", "SALLE_A_CHANGER")

def merged_topology():
    out = []
    for n in sorted(nodes, key=lambda x: x.get("node") or ""):
        name = n.get("node")
        ip = n.get("ip")
        prev = existing.get(name, {})
        parts = parse_comment(comments.get(name, ""))
        entry = {"name": name}
        if ip:
            entry["url"] = f"https://{ip}:{port}"
        for i, k in enumerate(KEYS):
            v = str(prev.get(k, "")).strip()
            if v and not is_ac(v):
                entry[k] = v
            elif i < len(parts) and parts[i]:
                entry[k] = parts[i]
            else:
                entry[k] = KW[i]
        out.append(entry)
    return {"nodes": out}

topo = merged_topology()

# --- --write : upsert du champ topology UNIQUEMENT (backup + chmod 600) ----------------
written = False
if write:
    try:
        with open(clusters_file) as f:
            data = json.load(f)
        ep = next((e for e in data.get("endpoints", []) if e.get("id") == ep_id), None)
        if ep is None:
            print(f"✗ endpoint '{ep_id}' introuvable dans {clusters_file}", file=sys.stderr)
            sys.exit(1)
        backup = clusters_file + ".bak"
        shutil.copyfile(clusters_file, backup)
        ep["topology"] = topo
        with open(clusters_file, "w") as f:
            json.dump(data, f, indent=2, ensure_ascii=False)
            f.write("\n")
        os.chmod(clusters_file, 0o600)
        written = True
    except Exception as e:
        print(f"✗ --write en échec : {e}", file=sys.stderr)
        sys.exit(1)

# --- Sortie -----------------------------------------------------------------------------
if json_out:
    report = {
        "endpoint": ep_id,
        "name": ep_name,
        "url": ep_url,
        "auth": f"{ep_user}!{ep_tokenid}",
        "pveVersion": pve_version,
        "cluster": {
            "name": cluster.get("name"),
            "quorum": cluster.get("quorum"),
            "quorate": cluster.get("quorate"),
        },
        "nodes": [
            {
                "name": n.get("node"),
                "ip": n.get("ip"),
                "online": n.get("online"),
                "maintenance": n.get("hastate") == "maintenance",
                "vms": vm_count.get(n.get("node"), 0),
                "cts": ct_count.get(n.get("node"), 0),
                "maxcpu": n.get("maxcpu"),
                "maxmem": n.get("maxmem"),
                "comment": comments.get(n.get("node"), ""),
                "quorum": is_quorum(n),
            }
            for n in sorted(nodes, key=lambda x: x.get("node") or "")
        ],
        "sharedStorage": [
            {"name": s.get("storage"), "type": s.get("plugintype"),
             "usedBytes": s.get("disk"), "capacityBytes": s.get("maxdisk")}
            for s in sorted(storages, key=lambda x: x.get("storage") or "")
        ],
        "warnings": warnings,
        "topology": topo,
        "written": written,
    }
    print(json.dumps(report, indent=2, ensure_ascii=False))
else:
    W = 74
    print()
    print("─" * W)
    print(f"Endpoint : {ep_id} — {ep_name}")
    print(f"API      : {ep_url}")
    print("─" * W)
    print()
    print("Accès")
    print("✓ API joignable (/cluster/status → 200)")
    print(f"✓ Token validé (/cluster/resources → 200) — {ep_user}!{ep_tokenid}")
    if pve_version:
        print(f"PVE version : {pve_version}")
    print()
    print("Cluster")
    q = cluster.get("quorum")
    # PVE 9 expose `quorate` (1/0) ; d'autres versions `quorum_state` ('ok'/'lost').
    quorate = cluster.get("quorate")
    if quorate is None:
        quorate = 1 if cluster.get("quorum_state") == "ok" else (0 if cluster.get("quorum_state") == "lost" else None)
    if q is None and quorate is None:
        qstr = "inconnu (pas d'entrée cluster — standalone ?)"
    else:
        qstr = (f"quorum {q}" if q is not None else "quorum n/a") + (
            " — quorate ✓" if quorate else (" — QUORUM PERDU ✗" if quorate == 0 else ""))
    print(f"Nom    : {cluster.get('name') or 'inconnu'}")
    print(f"Quorum : {qstr}")
    print()
    print(f"Nœuds ({len(nodes)})")
    print(f"  {'Nœud':<16} {'IP':<18} {'État':<20} {'VMs':>4}  {'CTs':>3}  Comment")
    for n in sorted(nodes, key=lambda x: x.get("node") or ""):
        name = n.get("node") or ""
        ip = n.get("ip") or "—"
        st = "online" if n.get("online") else "offline"
        if n.get("hastate") == "maintenance":
            st += " (maintenance)"
        vms = vm_count.get(name, 0)
        cts = ct_count.get(name, 0)
        c = comments.get(name, "")
        flag = "  ⚖ quorum (0 VM)" if is_quorum(n) else ""
        print(f"  {name:<16} {ip:<18} {st:<20} {vms:>4}  {cts:>3}  {c or '—'}{flag}")
    if quorum_nodes:
        print()
        for qn in quorum_nodes:
            name = qn.get("node")
            mem_go = (qn.get("maxmem") or 0) // (1024 ** 3)
            print(f"⚖ Nœud quorum : {name} (0 VM, 0 CT, {qn.get('maxcpu')} CPU/{mem_go} Go) — témoin,")
            print("  sans capacité d'absorption. S'il est dans un bâtiment séparé, le PRA")
            print("  du site principal sera « crit » (comportement attendu).")
    if storages:
        print()
        print(f"Stockages partagés ({len(storages)})")
        for s in sorted(storages, key=lambda x: x.get("storage") or ""):
            used = s.get("disk") or 0
            cap = s.get("maxdisk") or 0
            stype = str(s.get("plugintype") or "")
            if cap:
                print(f"  {s.get('storage'):<24} {stype:<8} {used / (1024 ** 3):>8.0f} / {cap / (1024 ** 3):.0f} Go ({used / cap * 100:.0f} %)")
            else:
                print(f"  {s.get('storage'):<24} {stype:<8} (capacité inconnue)")
    print()
    print(f"Cohérence clusters.json (topologie : {topo_state})")
    if warnings:
        for w in warnings:
            print(f"⚠ {w}")
    else:
        print("✓ aucune dérive détectée")
    print()
    print(f"Verdict : {'OK' if not warnings else str(len(warnings)) + ' avertissement(s)'}")
    if emit:
        print()
        print("─" * W)
        print(f"Bloc topology prêt à coller (endpoint {ep_id}) :")
        print()
        print(json.dumps({"topology": topo}, indent=2, ensure_ascii=False))
    if write:
        print()
        print(f"✓ Topologie écrite dans {clusters_file} (endpoint {ep_id}, {len(topo['nodes'])} nœuds)")
        print(f"  backup : {clusters_file}.bak — seul le champ `topology` a été modifié (user/token/url intacts)")

sys.exit(2 if warnings else 0)
PYEOF
