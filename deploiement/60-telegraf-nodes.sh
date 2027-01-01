#!/usr/bin/env bash
# Prox4u — déploiement de l'agent Telegraf sur un nœud Proxmox VE (bare-metal)
# À exécuter EN ROOT sur chaque serveur Proxmox VE (pas dans une VM/CT — c'est le
# host qui doit exposer SMART / capteurs / ZFS / unités systemd).
#
# Rôle : collecter les métriques locales que l'API PVE ne donne pas et les pousser
# dans l'InfluxDB 3 Core de prox4u (base `raw`) :
#   smart_device (attributs SMART prédictifs) · sensors (températures) · zfs (ARC)
#   zpool (état des pools — alarme « pool dégradé », GitHub #4)
#   systemd_units (état des unités) · disk/diskio/mem/cpu/system
#   dm_names (mapping device-mapper → LV PVE, pour l'I/O disque PAR DISQUE des VM)
#   net (trafic réseau par interface) + net_if_mac (mapping interface hôte → MAC,
#   pour le trafic PAR INTERFACE de chaque VM)
#   quorum_detail (détail corosync `pvecm status` : état du Qdevice + votes,
#   pour la surveillance du quorum cluster — l'API PVE ne donne que quorate)
#   reboot_pending (1 si /var/run/reboot-required — check d'audit pending_reboot)
#   security_updates (nb de correctifs de sécurité en attente — check d'audit)
#   Ceph v2 (ceph_*_v2 — tags cluster_id/collector_node, endpoint_id optionnel)
#
# Consolidation : le consolidateur prox4u agrège ces tables de `raw` (31 j) vers
# `consolidated` (rétention ∞) en buckets 15 min — historique SMART/capteurs/ZFS
# infini. Le module web `node-sensors` lit le dernier point (état courant) dans
# `raw` ; les buckets consolidés servent les tendances à long terme.
#
# Usage :
#   TELEGRAF_INFLUX_TOKEN="apiv3_..." ./deploiement/60-telegraf-nodes.sh
#   ./deploiement/60-telegraf-nodes.sh --dry-run          # n'exécute rien, affiche les commandes
#
# Variables :
#   TELEGRAF_INFLUX_TOKEN  token d'écriture InfluxDB — REQUIS. Par défaut réutilise le
#                          token admin de prox4u/.env ; un token dédié (write `raw`) peut
#                          être passé ici sans toucher au reste.
#   INFLUX_URL             URL InfluxDB 3 Core (défaut : https://192.168.1.180:8181 —
#                          30-env-setup.sh le remplace par l'IP INFLUX_LAN_BIND du site)
#   INFLUX_BUCKET          base cible (défaut : raw)
#   INFLUX_ORG             organisation (défaut : influxdb)
#   PING_TARGET            IP/hostname pour la sonde de latence (défaut : hôte InfluxDB)
#   TELEGRAF_DEB           chemin d'un .deb telegraf local (repli : répertoire courant,
#                          à côté du script, ou dans packages/ à côté du script — le kit
#                          embarque deploiement/packages/). Trouvé → dpkg -i, PAS de dépôt
#                          InfluxData (nœud sans internet / internet lent).
#   PROX4U_ENDPOINT_ID     identifiant endpoint optionnel, ajouté comme tag endpoint_id
#                          aux mesures Ceph v2. Non requis en PROD : le serveur utilise
#                          le mapping endpoint/nœuds de la topologie et refuse l'ambiguïté.
#
# Idempotent : relançable. Un telegraf.conf existant est sauvegardé en .bak.<ts> avant
# d'être régénéré. Le service est (re)démarré.
set -euo pipefail

# Non-interactive pour tous les apt du script (pas de prompt dpkg). Exporté globalement
# car le helper `run` passe ses args tels quels (`"$@"`) : un préfixe `VAR=x cmd` serait
# interprété comme une commande, pas comme une assignation d'environnement.
export DEBIAN_FRONTEND=noninteractive

INFLUX_URL="${INFLUX_URL:-https://192.168.1.180:8181}"
INFLUX_BUCKET="${INFLUX_BUCKET:-raw}"
INFLUX_ORG="${INFLUX_ORG:-influxdb}"
# Cible du ping : par défaut le point d'accès InfluxDB (host:port, le trajet exact
# que Telegraf utilise pour écrire — métrique de latence pertinente). Méthode TCP :
# fonctionne sans CAP_NET_RAW (Telegraf tourne en user non-root sur Debian).
PING_TARGET="${PING_TARGET:-${INFLUX_URL#https://}}"
NODE_TAG="$(hostname 2>/dev/null || echo unknown-node)"

ok()   { echo "✓ $*"; }
warn() { echo "⚠ $*" >&2; }
die()  { echo "✗ $*" >&2; exit 1; }

DRY_RUN=0
[[ "${1:-}" == "--dry-run" ]] && DRY_RUN=1

# .deb telegraf local (kit autonome) : via TELEGRAF_DEB, dans le répertoire
# courant, à côté du script, ou dans packages/ à côté du script. Trouvé → dpkg -i,
# PAS de dépôt InfluxData (nœud sans internet / internet lent — pas de
# téléchargement GPG ni de .deb depuis le repo).
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LOCAL_DEB="${TELEGRAF_DEB:-}"
if [[ -z "$LOCAL_DEB" ]]; then
  for c in "$PWD"/telegraf_*.deb "$SCRIPT_DIR"/telegraf_*.deb "$SCRIPT_DIR"/packages/telegraf_*.deb; do
    [[ -f "$c" ]] && { LOCAL_DEB="$c"; break; }
  done
fi

run() {
  if [[ $DRY_RUN -eq 1 ]]; then
    local out="" a
    for a in "$@"; do out+="$(printf '%q' "$a") "; done
    echo "  \$ ${out% }"
  else
    "$@"
  fi
}

# ── 0. Prérequis ────────────────────────────────────────────────────────────
# En --dry-run on ne change rien → le root n'est pas exigé (aperçu possible non-root).
[[ $EUID -eq 0 || $DRY_RUN -eq 1 ]] || die "à exécuter en root (sudo)"
[[ -n "${TELEGRAF_INFLUX_TOKEN:-}" ]] || \
  die "TELEGRAF_INFLUX_TOKEN requis — ex. :\n   TELEGRAF_INFLUX_TOKEN=\"\$(grep '^INFLUX_TOKEN=' /chemin/vers/prox4u/.env | cut -d= -f2)\" $0"

ok "InfluxDB   : $INFLUX_URL (bucket=$INFLUX_BUCKET, org=$INFLUX_ORG)"
ok "Tag nœud   : node=$NODE_TAG"
ok "Cible ping : $PING_TARGET"
[[ $DRY_RUN -eq 1 ]] && { echo "(mode --dry-run : rien ne sera exécuté)"; }

# Fail-fast : InfluxDB doit être JOIGNABLE depuis ce nœud avant apt/config/service —
# sinon Telegraf écrit dans le vide et l'échec n'est découvert qu'à la fin (self-test).
# Toute réponse HTTP (même 401) = réseau OK.
INFLUX_PROBE="$(curl -sk --max-time 5 -o /dev/null -w '%{http_code}' \
  -H "Authorization: Bearer $TELEGRAF_INFLUX_TOKEN" "$INFLUX_URL/health" 2>/dev/null || true)"
[[ "$INFLUX_PROBE" =~ ^[0-9]{3}$ ]] || INFLUX_PROBE="000"
case "$INFLUX_PROBE" in
  2??) ok "InfluxDB joignable (health $INFLUX_PROBE)" ;;
  401|403) die "InfluxDB $INFLUX_URL répond mais rejette le token ($INFLUX_PROBE) — vérifier TELEGRAF_INFLUX_TOKEN" ;;
  *) die "InfluxDB $INFLUX_URL injoignable depuis ce nœud (code $INFLUX_PROBE) — vérifier la route réseau / INFLUX_LAN_BIND / INFLUX_URL" ;;
esac

# ── 1. Dépôt InfluxData (requis pour telegraf — pas dans les dépôts Debian) ──
# telegraf n'est PAS dans les dépôts Debian : il vient de repos.influxdata.com.
# Si le dépôt n'est pas encore déclaré, on l'ajoute (clé GPG + source).
# On ne touche PAS aux dépôts Proxmox Enterprise (licence payante / pve-no-subscription).
# Redéploiement (telegraf déjà installé) : on saute le dépôt — pas besoin de
# télécharger la clé GPG (le réseau internet peut être instable sur le LAN).
if command -v telegraf >/dev/null 2>&1; then
  ok "telegraf déjà installé — dépôt InfluxData ignoré (redéploiement, pas de téléchargement GPG)"
elif [[ -n "$LOCAL_DEB" ]]; then
  ok "telegraf : .deb local trouvé ($LOCAL_DEB) — dépôt InfluxData ignoré (pas de téléchargement GPG)"
elif ! apt-config dump 2>/dev/null | grep -qi "repos.influxdata.com"; then
  if [[ $DRY_RUN -eq 1 ]]; then
    echo "[dry-run] ajouterait le dépôt InfluxData (clé GPG + /etc/apt/sources.list.d/influxdata.list)"
  else
    mkdir -p /etc/apt/keyrings
    keytmp="$(mktemp)"
    if curl --silent --location --max-time 60 -o "$keytmp" https://repos.influxdata.com/influxdata-archive.key \
       && gpg --show-keys --with-colons "$keytmp" 2>/dev/null | grep -q "24C975CBA61A024EE1B631787C3D57159FC2F927"; then
      gpg --dearmor < "$keytmp" > /etc/apt/keyrings/influxdata-archive.gpg
      rm -f "$keytmp"
      # Détermine le codename (trixie, bookworm, etc.)
      codename="$(. /etc/os-release && echo "$VERSION_CODENAME")"
      echo "deb [signed-by=/etc/apt/keyrings/influxdata-archive.gpg] https://repos.influxdata.com/debian ${codename} main" \
        > /etc/apt/sources.list.d/influxdata.list
      ok "dépôt InfluxData ajouté (codename=$codename, clé GPG vérifiée)"
    else
      rm -f "$keytmp"
      die "dépôt InfluxData : impossible de télécharger/vérifier la clé GPG — télégraf non installable"
    fi
  fi
else
  # Dépôt déjà déclaré : vérifier que la clé GPG existe
  if [[ ! -f /etc/apt/keyrings/influxdata-archive.gpg ]]; then
    if [[ $DRY_RUN -eq 1 ]]; then
      echo "[dry-run] installerait la clé GPG InfluxData → /etc/apt/keyrings/influxdata-archive.gpg"
    else
      keytmp="$(mktemp)"
      if curl --silent --location --max-time 60 -o "$keytmp" https://repos.influxdata.com/influxdata-archive.key \
         && gpg --show-keys --with-colons "$keytmp" 2>/dev/null | grep -q "24C975CBA61A024EE1B631787C3D57159FC2F927"; then
        mkdir -p /etc/apt/keyrings
        gpg --dearmor < "$keytmp" > /etc/apt/keyrings/influxdata-archive.gpg
        rm -f "$keytmp"
        ok "clé GPG InfluxData installée (empreinte vérifiée)"
      else
        rm -f "$keytmp"
        warn "clé GPG InfluxData : téléchargement ou empreinte inattendue — apt update échouera sur ce dépôt"
      fi
    fi
  fi
fi

# ── 2. Paquets ──────────────────────────────────────────────────────────────
# apt-get update est en best-effort : s'il échoue (miroir injoignable, codename, clock,
# ou dépôts Enterprise 401 sans licence), les listes déjà cachées dans /var/lib/apt/lists
# suffisent souvent pour l'install. Seul l'install est fatal (sans les paquets, pas de
# déploiement). Les dépôts Enterprise 401 n'empêchent PAS d'installer telegraf (Débian).
if command -v telegraf >/dev/null 2>&1 && dpkg -s smartmontools lm-sensors >/dev/null 2>&1; then
  ok "paquets déjà installés (telegraf + smartmontools + lm-sensors) — apt ignoré (redéploiement)"
else
  run apt-get update -qq || \
    warn "apt-get update a échelé — on continue avec les listes cachées. Sur le nœud : cat /etc/os-release && cat /etc/apt/sources.list"
  if command -v telegraf >/dev/null 2>&1; then
    run apt-get install -y -qq smartmontools lm-sensors
  elif [[ -n "$LOCAL_DEB" ]]; then
    # .deb local du kit (aucun Depends — binaire Go autonome) : dpkg -i suffit,
    # pas de téléchargement depuis repos.influxdata.com.
    run dpkg -i "$LOCAL_DEB"
    run apt-get install -y -qq smartmontools lm-sensors
  else
    run apt-get install -y -qq telegraf smartmontools lm-sensors
  fi
fi

# ── 3. Détection des capteurs (lm-sensors) — non interactif ────────────────
# Le plugin Telegraf exécute exactement `sensors -A -u`. Le tester au déploiement
# évite une erreur toutes les 10 s sur une VM KVM sans périphérique hwmon.
# Le dry-run conserve l'aperçu complet ; l'exécution réelle adapte la config.
SENSORS_ENABLED=1
if [[ $DRY_RUN -eq 0 ]]; then
  if sensors -A -u >/dev/null 2>&1; then
    ok "sensors -A -u : capteurs disponibles"
  else
    SENSORS_ENABLED=0
    warn "sensors -A -u : aucun capteur utilisable (VM ou drivers absents) ; plugin sensors non activé"
  fi
fi
SENSORS_CONFIG=""
if [[ $SENSORS_ENABLED -eq 1 ]]; then
  SENSORS_CONFIG=$'# ── Températures (lm-sensors) : CPU + disques —\n[[inputs.sensors]]\n'
fi

# ── 4. Sauvegarde d'un telegraf.conf existant ──────────────────────────────
CONF=/etc/telegraf/telegraf.conf
CONF_BAK=""   # sauvegarde de CETTE exécution (rollback si config générée invalide)
if [[ -f $CONF ]] && [[ $DRY_RUN -eq 0 ]]; then
  CONF_BAK="${CONF}.bak.$(date +%s)"
  cp -a "$CONF" "$CONF_BAK"
  ok "telegraf.conf existant sauvegardé → $CONF_BAK"
fi

# ── 5. Génération de la config ─────────────────────────────────────────────
# insecure_skip_verify = true : cert auto-signé InfluxDB (généré par 40-tls-init.sh).
# Pour une chaîne de confiance stricte, remplacer par tls_ca = "/chemin/influxdb-cert.pem".

# ── Auto-détection des devices SMART (SATA, SAS, NVMe, RAID, LUN, baies…) ──
# smartctl --scan liste tous les devices SMART-capables quel que soit le type.
# Pour NVMe : smartctl donne le contrôleur (/dev/nvme0), Telegraf veut le namespace
# (/dev/nvme0n1). On convertit.
SMART_DEVICES=""
if [[ $DRY_RUN -eq 0 ]] && command -v smartctl &>/dev/null; then
  while IFS= read -r line; do
    dev=$(echo "$line" | awk '{print $1}')
    # NVMe : /dev/nvmeX → /dev/nvmeXn1 (namespace 1)
    if [[ "$dev" =~ ^/dev/nvme[0-9]+$ ]]; then
      dev="${dev}n1"
    fi
    SMART_DEVICES="${SMART_DEVICES}\"${dev}\","
  done < <(smartctl --scan 2>/dev/null)
  SMART_DEVICES="${SMART_DEVICES%,}"  # retire la virgule finale
  [[ -n "$SMART_DEVICES" ]] && ok "devices SMART détectés : $SMART_DEVICES" || \
    warn "smartctl --scan : aucun device détecté (le plugin smart restera vide)"
else
  SMART_DEVICES='"/dev/sda","/dev/nvme0n1"'  # fallback générique (dry-run / pas de smartctl)
fi

# ── 5b. Script de mapping device-mapper → LV (consommé par le plugin exec) ──
# Les disques PVE (LVM-thin) sont des LV device-mapper : côté hôte, /proc/diskstats
# les liste comme `dm-N` SANS NOM. L'API PVE n'expose pas le mapping dm-N ↔ LV —
# seul le nœud le connaît (/sys/block/dm-N/dm/name). Le plugin exec exécute ce
# script à chaque cycle et écrit la table quasi statique `dm_names` (dm → LV,
# ex. dm-10 → local--vm--100--disk--0) : prox4u l'utilise pour l'I/O disque
# PAR DISQUE de chaque VM (Vue VM → Monitor → « Disques I/O — par device »).
DM_NAMES_SCRIPT=/usr/local/lib/prox4u-telegraf-dm-names.sh
if [[ $DRY_RUN -eq 0 ]]; then
  cat > "$DM_NAMES_SCRIPT" <<'EOS'
#!/usr/bin/env bash
# Prox4u — mapping device-mapper → LV PVE (table dm_names pour Telegraf).
# Sortie : line protocol InfluxDB (tags dm + mapper_name). Le champ présent=1i
# est obligatoire : une ligne line-protocol sans champ n'est pas valide.
# FORMAT (InfluxDB 3 Core) : `mesure,tag=v,tag=v champ=1i` — virgule après la
# mesure, tags NON quoted (key="v" serait lu comme un CHAMP string), valeurs de
# tags échappées (\, = espace). Le tag node est ajouté par global_tags.
set -euo pipefail
esc() { local v="$1"; v="${v//\\/\\\\}"; v="${v//,/\\,}"; v="${v//=/\\=}"; v="${v// /\\ }"; printf '%s' "$v"; }
for d in /sys/block/dm-*; do
  [[ -e "$d/dm/name" ]] || continue
  name="$(cat "$d/dm/name" 2>/dev/null)" || continue
  [[ -n "$name" ]] || continue
  printf 'dm_names,dm=%s,mapper_name=%s present=1i\n' "$(esc "$(basename "$d")")" "$(esc "$name")"
done
EOS
  chmod 755 "$DM_NAMES_SCRIPT"
  ok "script mapping dm → LV installé → $DM_NAMES_SCRIPT"
else
  echo "[dry-run] installerait le script $DM_NAMES_SCRIPT (mapping device-mapper → LV)"
fi

# ── 5c. Script de mapping interface → MAC (consommé par le plugin exec) ──
# Chaque carte réseau de VM/CT est un device tap côté hôte (vnet*/tap*/veth*)
# dont le NOM n'est pas exposé par l'API PVE. L'API PVE donne en revanche le
# MAC de chaque interface de VM (config net0/net1). Le plugin exec exécute ce
# script à chaque cycle et écrit la table quasi statique `net_if_mac`
# (iface hôte → MAC) : prox4u l'utilise pour le trafic réseau PAR INTERFACE
# de chaque VM (Vue VM → Monitor → « Réseau — par interface »).
IFACE_MAC_SCRIPT=/usr/local/lib/prox4u-telegraf-iface-mac.sh
if [[ $DRY_RUN -eq 0 ]]; then
  cat > "$IFACE_MAC_SCRIPT" <<'EOS'
#!/usr/bin/env bash
# Prox4u — mapping interface hôte → MAC (table net_if_mac pour Telegraf).
# Sortie : line protocol InfluxDB (tags iface + mac). Le champ présent=1i
# est obligatoire : une ligne line-protocol sans champ n'est pas valide.
# FORMAT (InfluxDB 3 Core) : `mesure,tag=v,tag=v champ=1i` — virgule après la
# mesure, tags NON quoted (key="v" serait lu comme un CHAMP string), valeurs de
# tags échappées (\, = espace). Le tag node est ajouté par global_tags.
set -euo pipefail
esc() { local v="$1"; v="${v//\\/\\\\}"; v="${v//,/\\,}"; v="${v//=/\\=}"; v="${v// /\\ }"; printf '%s' "$v"; }
for i in /sys/class/net/*; do
  [[ -r "$i/address" ]] || continue
  mac="$(cat "$i/address" 2>/dev/null)" || continue
  [[ -n "$mac" && "$mac" != "00:00:00:00:00:00" ]] || continue
  printf 'net_if_mac,iface=%s,mac=%s present=1i\n' "$(esc "$(basename "$i")")" "$(esc "$(printf '%s' "$mac" | tr 'A-F' 'a-f')")"
done
EOS
  chmod 755 "$IFACE_MAC_SCRIPT"
  ok "script mapping interface → MAC installé → $IFACE_MAC_SCRIPT"
else
  echo "[dry-run] installerait le script $IFACE_MAC_SCRIPT (mapping interface hôte → MAC)"
fi

# ── 5d. Empreinte matérielle (modèle CPU + DMI, consommé par le plugin exec) ──
# L'API PVE n'expose ni le modèle CPU ni le modèle de machine. Le plugin exec
# exécute ce script à chaque cycle et écrit la table quasi statique
# `node_hardware` (cpu_model + product + vendor + board) : prox4u l'utilise
# pour la carte « Détails hôte » de la page nœud (identification matérielle).
# Quasi-statique (change au remplacement de machine) ; prox4u lit le dernier
# point par nœud sur une fenêtre de 1 h. `unknown` = illisible (VM sans DMI).
HW_INFO_SCRIPT=/usr/local/lib/prox4u-telegraf-hw-info.sh
if [[ $DRY_RUN -eq 0 ]]; then
  cat > "$HW_INFO_SCRIPT" <<'EOS'
#!/usr/bin/env bash
# Prox4u — empreinte matérielle (table node_hardware pour Telegraf).
# Sortie : line protocol InfluxDB (tags cpu_model + product + vendor + board).
# Le champ présent=1i est obligatoire : une ligne line-protocol sans champ
# n'est pas valide. Valeur illisible → `unknown` (le serveur la mappe en null).
# FORMAT (InfluxDB 3 Core) : `mesure,tag=v,tag=v champ=1i` — virgule après la
# mesure, tags NON quoted (key="v" serait lu comme un CHAMP string), valeurs de
# tags échappées (\, = espace — le modèle CPU contient des espaces). Le tag
# node est ajouté par global_tags.
esc() { local v="$1"; v="${v//\\/\\\\}"; v="${v//,/\\,}"; v="${v//=/\\=}"; v="${v// /\\ }"; printf '%s' "$v"; }
val() { local v="${1:-}"; [[ -n "$v" ]] || v="unknown"; esc "$v"; }
cpu_model="$(awk -F': ' '/model name/ {print $2; exit}' /proc/cpuinfo 2>/dev/null)" || cpu_model=""
product="$(cat /sys/class/dmi/id/product_name 2>/dev/null)" || product=""
vendor="$(cat /sys/class/dmi/id/sys_vendor 2>/dev/null)" || vendor=""
board="$(cat /sys/class/dmi/id/board_name 2>/dev/null)" || board=""
printf 'node_hardware,cpu_model=%s,product=%s,vendor=%s,board=%s present=1i\n' \
  "$(val "$cpu_model")" "$(val "$product")" "$(val "$vendor")" "$(val "$board")"
EOS
  chmod 755 "$HW_INFO_SCRIPT"
  ok "script empreinte matérielle installé → $HW_INFO_SCRIPT"
else
  echo "[dry-run] installerait le script $HW_INFO_SCRIPT (empreinte matérielle CPU + DMI)"
fi

# ── 5e. Détail du quorum cluster (Qdevice + votes, consommé par le plugin exec) ──
# L'API PVE n'expose que `quorate` + `nodes` — PAS l'état du Qdevice ni le
# détail des votes (vérifié dans le code source PVE : /cluster/status). Le
# plugin exec exécute ce script qui parse `pvecm status` (corosync) et écrit
# la table quasi statique `quorum_detail` :
#   expected_votes · total_votes · quorum_threshold · quorate
#   has_qdevice (0/1) · qdevice_online (0/1)
# prox4u lit le dernier point par nœud (fenêtre 10 min) pour l'état RÉEL du
# Qdevice (up/down/absent) + l'alerte « Qdevice hors ligne ». Sur un nœud
# hors cluster, `pvecm status` échoue → le script ne sort rien (silencieux).
QUORUM_SCRIPT=/usr/local/lib/prox4u-telegraf-quorum.sh
if [[ $DRY_RUN -eq 0 ]]; then
  cat > "$QUORUM_SCRIPT" <<'EOS'
#!/usr/bin/env bash
# Prox4u — détail du quorum cluster (table quorum_detail pour Telegraf).
# Exécute `pvecm status` (corosync) et parse le votequorum + le membership
# (dont le Qdevice). L'API PVE ne donne que quorate + nodes : l'état du
# Qdevice (en ligne / hors ligne) et le détail des votes n'existent qu'au
# niveau corosync.
# Sortie : line protocol InfluxDB. Le tag node est ajouté par global_tags.
# Quasi statique (change au changement de membership) ; prox4u lit le dernier
# point par nœud sur une fenêtre de 10 min.
set -euo pipefail

out="$(pvecm status 2>/dev/null)" || exit 0
[[ -n "$out" ]] || exit 0

# Champ « Key: value » (correspondance exacte sur la clé, valeur sans espaces).
field() { printf '%s\n' "$out" | awk -F': *' -v k="$1" '$1==k {gsub(/ /,"",$2); print $2; exit}'; }
expected="$(field 'Expected votes')"
total="$(field 'Total votes')"
threshold="$(field 'Quorum')"
quorate="$(field 'Quorate')"
flags="$(printf '%s\n' "$out" | awk '$1=="Flags" {sub(/^Flags *: */,""); print; exit}')"

q=0; [[ "$quorate" == "Yes" ]] && q=1
hq=0; [[ "$flags" == *Qdevice* ]] && hq=1

# Qdevice dans le membership : nodeid 0x00000000 (constante corosync). On ne
# repose PAS sur le nom exact « Qdevice » en dernier champ : quand le Qdevice
# est hors ligne, la ligne porte un suffixe (« Qdevice (votes 1) ») et le
# dernier champ n'est plus « Qdevice ». En ligne = votes ($2) > 0.
qon=0
if printf '%s\n' "$out" | awk '$1=="0x00000000" {if ($2+0>0) on=1; found=1} END{exit !(found&&on)}'; then
  qon=1
fi
# Qdevice présent dans le membership (même avec 0 vote) → configuré.
if printf '%s\n' "$out" | awk '$1=="0x00000000" {found=1} END{exit !found}'; then
  hq=1
fi

printf 'quorum_detail expected_votes=%si,total_votes=%si,quorum_threshold=%si,quorate=%si,has_qdevice=%si,qdevice_online=%si\n' \
  "${expected:-0}" "${total:-0}" "${threshold:-0}" "$q" "$hq" "$qon"
EOS
  chmod 755 "$QUORUM_SCRIPT"
  ok "script détail quorum (Qdevice + votes) installé → $QUORUM_SCRIPT"
else
  echo "[dry-run] installerait le script $QUORUM_SCRIPT (détail quorum corosync : Qdevice + votes)"
fi

# ── 5e-bis. Santé du cluster Ceph v2 (tables ceph_*_v2 — issue GitHub #8) ────
# CLI `ceph` (nœud mon) : santé + checks + flags, monitors, OSDs (usage/état/
# latences via df+dump+tree+perf), PGs, pools (df detail), I/O clients (pool
# stats), réseaux configurés, versions, CephFS/RGW si présents. AUCUN exporter
# mgr : échantillonnage direct CLI, throttle interne 60 s PAR FSID. Nœud sans
# CLI ceph (ou mon injoignable) → script silencieux. Le nouveau collecteur émet
# uniquement les mesures v2 ; les anciennes mesures ne sont pas dupliquées.
# Parsing JSON : python3 (présent sur tout nœud PVE) ; toute commande KO =
# section dégradée, jamais de ligne invalide. Les tags d'identité sont
# cluster_id=FSID et collector_node=hostname ; endpoint_id est optionnel et ne
# repose jamais sur un mapping hostname.
CEPH_SCRIPT=/usr/local/lib/prox4u-telegraf-ceph.sh
if [[ $DRY_RUN -eq 0 ]]; then
  cat > "$CEPH_SCRIPT" <<'EOS'
#!/usr/bin/env bash
# Prox4u — santé Ceph v2 pour Telegraf. Line protocol InfluxDB, silencieux si
# pas de CLI ceph/mon injoignable/python3 absent. Throttle 60 s par cluster.
# VERSION: 2026-12-31.v2
set -euo pipefail
command -v ceph >/dev/null 2>&1 || exit 0
command -v python3 >/dev/null 2>&1 || exit 0
command -v timeout >/dev/null 2>&1 || exit 0

# Cap global 240 s ; les appels Python ont aussi leur timeout individuel.
# Telegraf utilise 300 s (voir inputs.exec) pour laisser une marge de 60 s.
timeout -k 5 240 python3 - <<'PY' || exit 0
import hashlib, json, math, os, re, socket, subprocess, sys, time

CMD_TIMEOUT = 20

def _cmd(*args):
    # Tolère '--format json' en un argument sans découper les noms Ceph contenant
    # des espaces (fs/pool/mon).
    argv = []
    for arg in args:
        argv.extend(['--format', 'json'] if arg == '--format json' else [arg])
    return ['ceph'] + argv

def run(*args):
    """Commande Ceph bornée individuellement ; None si KO/timeout."""
    try:
        p = subprocess.run(_cmd(*args), capture_output=True, text=True,
                           timeout=CMD_TIMEOUT)
        return p.stdout if p.returncode == 0 else None
    except Exception:
        return None

def jrun(*args):
    """Appel ceph --format json ; None si KO (section sautée)."""
    has_format = any('--format' in str(a) for a in args)
    raw = run(*args) if has_format else run(*args, '--format', 'json')
    if raw is None:
        return None
    try:
        return json.loads(raw)
    except Exception:
        return None

def number(v):
    """Nombre fini uniquement : jamais nan/inf dans le line protocol."""
    if isinstance(v, bool):
        return None
    if isinstance(v, str):
        try:
            v = float(v.strip())
        except ValueError:
            return None
    elif not isinstance(v, (int, float)):
        return None
    try:
        n = float(v)
    except (OverflowError, ValueError):
        return None
    return n if math.isfinite(n) else None

def fmt_num(v):
    n = number(v)
    if n is None:
        return None
    return str(int(n)) if n.is_integer() else format(n, '.10g')

def as_int(v):
    n = number(v)
    return int(n) if n is not None else None

def bool_value(v):
    if isinstance(v, bool):
        return v
    if isinstance(v, str) and v.strip().lower() in ('true', 'false'):
        return v.strip().lower() == 'true'
    n = number(v)
    if n in (0.0, 1.0):
        return bool(n)
    return None

def esc_tag(v):
    s = str(v).replace('\n', ' ').replace('\r', ' ')
    return s.replace('\\', '\\\\').replace(',', '\\,').replace('=', '\\=').replace(' ', '\\ ')

def esc_str(v):
    s = str(v).replace('\n', ' ').replace('\r', ' ')
    return s.replace('\\', '\\\\').replace('"', '\\"')

def text(v):
    return str(v).strip() if v is not None else ''

def ceph_conf_network(key):
    """Valeur réseau unique dans ceph.conf, sans choix ambigu."""
    values = set()
    try:
        with open('/etc/ceph/ceph.conf', encoding='utf-8') as f:
            section = ''
            for raw in f:
                line = raw.strip()
                if not line or line.startswith(('#', ';')):
                    continue
                if line.startswith('[') and line.endswith(']'):
                    section = line[1:-1].strip().lower()
                    continue
                if '=' not in line:
                    continue
                name, value = line.split('=', 1)
                if name.strip().lower() != key:
                    continue
                if not (section == 'global' or section == 'mon' or section.startswith('mon.')):
                    continue
                value = value.split('#', 1)[0].split(';', 1)[0].strip()
                if value:
                    values.add(value)
    except OSError:
        return ''
    return next(iter(values)) if len(values) == 1 else ''

out = []
# k évite la fusion de lignes émises dans la même seconde, mais reste STABLE :
# il est dérivé de la mesure et de son identité métier, jamais de l'ordre des
# lignes. Ainsi deux collects successifs réécrivent la même série au lieu d'en
# créer une nouvelle à chaque changement du nombre de checks/pools/etc.
CLUSTER_ID = ''
COLLECTOR_NODE = socket.gethostname() or 'unknown'
ENDPOINT_ID = text(os.environ.get('PROX4U_ENDPOINT_ID', ''))

def metric(name, fields, extra=None, series=''):
    if not fields:
        return ''
    # Les tags stables font partie de l'identité métier. L'hôte OSD est émis
    # comme champ osd_host_name (plus bas) : known/unknown ou un changement
    # d'hôte ne doivent jamais créer une nouvelle série InfluxDB ni changer k.
    extra_identity = sorted((str(k), str(v)) for k, v in (extra or []))
    identity = json.dumps([name, CLUSTER_ID, COLLECTOR_NODE, ENDPOINT_ID, series, extra_identity],
                          ensure_ascii=False, separators=(',', ':'))
    series_id = hashlib.sha256(identity.encode('utf-8')).hexdigest()
    tags = [('cluster_id', CLUSTER_ID), ('collector_node', COLLECTOR_NODE),
            ('k', series_id)]
    if ENDPOINT_ID:
        tags.append(('endpoint_id', ENDPOINT_ID))
    if extra:
        tags.extend(extra)
    return '%s,%s %s' % (name, ','.join('%s=%s' % (esc_tag(k), esc_tag(v)) for k, v in tags), fields)

def emit(name, fields, extra=None, series=''):
    line = metric(name, fields, extra, series)
    if line:
        out.append(line)

# --- découverte du FSID et throttle PAR CLUSTER -------------------------------
# Le stamp global faisait qu'un second cluster sur le même nœud était ignoré.
# Le FSID est obligatoire pour les tags v2 ; sans lui on reste silencieux.
st = jrun('-s', '--format json')
if isinstance(st, dict):
    CLUSTER_ID = text(st.get('fsid'))
if not CLUSTER_ID:
    raw_fsid = run('fsid')
    if raw_fsid is not None:
        try:
            parsed_fsid = json.loads(raw_fsid)
            if isinstance(parsed_fsid, dict):
                CLUSTER_ID = text(parsed_fsid.get('fsid'))
            else:
                CLUSTER_ID = text(parsed_fsid) if isinstance(parsed_fsid, str) else ''
        except Exception:
            CLUSTER_ID = text(raw_fsid)
if not CLUSTER_ID:
    sys.exit(0)
stamp_name = re.sub(r'[^A-Za-z0-9_.-]', '_', CLUSTER_ID)
STAMP = '/var/tmp/prox4u-ceph-%s.stamp' % stamp_name
NOW = int(time.time())
if not os.environ.get('PROX4U_CEPH_NO_THROTTLE'):
    try:
        with open(STAMP) as f:
            LAST = int(f.read().strip())
    except Exception:
        LAST = 0
    if NOW < LAST + 60:
        sys.exit(0)
    try:
        with open(STAMP, 'w') as f:
            f.write(str(NOW))
    except OSError:
        pass

# --- santé globale + checks + flags ------------------------------------------
detail = jrun('health', 'detail', '--format json')
dump = None
if isinstance(st, dict):
    health = st.get('health') if isinstance(st.get('health'), dict) else {}
    status = text(health.get('status')) or 'unknown'
    checks = health.get('checks') if isinstance(health.get('checks'), list) else []
    if not checks and isinstance(health.get('checks'), dict):
        for code, body in health['checks'].items():
            if isinstance(body, dict):
                summ = body.get('summary')
                if isinstance(summ, dict):
                    summ = summ.get('message')
                checks.append({'code': code, 'severity': body.get('severity'),
                               'summary': summ if isinstance(summ, str) else ''})
    if isinstance(detail, dict):
        d_health = detail.get('health') if isinstance(detail.get('health'), dict) else {}
        d_checks = d_health.get('checks')
        if isinstance(d_checks, list) and d_checks:
            checks = d_checks
        elif isinstance(d_checks, dict):
            checks = [dict(body, code=code) if isinstance(body, dict) else {'code': code}
                      for code, body in d_checks.items()]
    usage_pct = None
    df = jrun('df', '--format json')
    if isinstance(df, dict) and isinstance(df.get('stats'), dict):
        s = df['stats']
        tot = number(s.get('total_bytes'))
        avail = number(s.get('total_avail_bytes'))
        if tot and tot > 0 and avail is not None:
            usage_pct = fmt_num(round(100.0 * (tot - avail) / tot, 1))
    pg_total = as_int((st.get('pg') or {}).get('num_pgs')) if isinstance(st.get('pg'), dict) else None
    if pg_total is None and isinstance(st.get('pgmap'), dict):
        pg_total = as_int(st['pgmap'].get('num_pgs'))
    dump = jrun('osd', 'dump', '--format json')
    dump_valid = isinstance(dump, dict) and isinstance(dump.get('osds'), list)
    dump_osds = [o for o in dump.get('osds', []) if isinstance(o, dict)] if dump_valid else []
    states = [bool_value(o.get('in')) for o in dump_osds]
    flags = dump.get('flags') if isinstance(dump, dict) and isinstance(dump.get('flags'), list) else []
    flag_text = ','.join(text(f) for f in flags if text(f))
    hf = ['status="%s"' % esc_str(status)]
    if flag_text:
        hf.append('flags="%s"' % esc_str(flag_text))
    if dump_valid:
        hf.extend(['osd_total=%di' % len(dump_osds),
                   'osd_in=%di' % states.count(True),
                   'osd_out=%di' % states.count(False),
                   'osd_unknown=%di' % states.count(None)])
    if pg_total is not None:
        hf.append('pg_total=%di' % pg_total)
    if usage_pct is not None:
        hf.append('usage_pct=%s' % usage_pct)
    emit('ceph_health_v2', ','.join(hf), series='health')
    for c in checks:
        if not isinstance(c, dict):
            continue
        code = text(c.get('code')) or 'unknown'
        sev = 'err' if str(c.get('severity', '')).upper() in ('ERR', 'HEALTH_ERR') else 'warn'
        cf = ['code="%s"' % esc_str(code), 'severity="%s"' % sev]
        summ = text(c.get('summary'))
        if summ:
            cf.append('summary="%s"' % esc_str(summ))
        emit('ceph_check_v2', ','.join(cf), series='check:%s' % code)

# --- monitors : dump = tous les MON, stat = quorum (in_quorum nullable) --------
mon_stat = jrun('mon', 'stat', '--format json')
mon_dump = jrun('mon', 'dump', '--format json')
mon_rows = {}
def mon_add(e, rank_hint=0):
    if isinstance(e, str):
        name, rank = text(e), None
    elif isinstance(e, dict):
        name = text(e.get('name'))
        rank = as_int(e.get('rank'))
    else:
        return
    if not name and rank is None:
        return
    key = name or 'rank-%s' % rank
    row = mon_rows.setdefault(key, {'name': name or key,
                                    'rank': rank if rank is not None else rank_hint,
                                    'quorum': None})
    if rank is not None:
        row['rank'] = rank

if isinstance(mon_dump, dict):
    mons = mon_dump.get('mons') if isinstance(mon_dump.get('mons'), list) else []
    for i, e in enumerate(mons):
        mon_add(e, i)
if isinstance(mon_stat, dict) and isinstance(mon_stat.get('monmap'), dict):
    mons = mon_stat['monmap'].get('mons') if isinstance(mon_stat['monmap'].get('mons'), list) else []
    for i, e in enumerate(mons):
        mon_add(e, i)

quorum_known = False
quorum_names, quorum_ranks = set(), set()
if isinstance(mon_stat, dict):
    q = mon_stat.get('quorum')
    if isinstance(q, list):
        quorum_known = True
        for i, e in enumerate(q):
            if isinstance(e, dict):
                name, rank = text(e.get('name')), as_int(e.get('rank'))
                if name:
                    quorum_names.add(name)
                    mon_add(e, i)
                if rank is not None:
                    quorum_ranks.add(rank)
                    mon_add(e, i)
            elif isinstance(e, str) and text(e):
                quorum_names.add(text(e))
                mon_add(e, i)
            else:
                rank = as_int(e)
                if rank is not None:
                    quorum_ranks.add(rank)
    qnames = mon_stat.get('quorum_names')
    if isinstance(qnames, list):
        quorum_known = True
        for i, name in enumerate(qnames):
            if text(name):
                quorum_names.add(text(name))
                mon_add(name, i)
for row in mon_rows.values():
    if quorum_known:
        row['quorum'] = row['name'] in quorum_names or row['rank'] in quorum_ranks
for i, row in enumerate(mon_rows.values()):
    rank = row['rank'] if row['rank'] is not None else i
    mf = ['mon="%s"' % esc_str(row['name']), 'rank=%di' % (rank + 1)]
    # null = champ omis, jamais false quand le quorum est inconnu.
    if row['quorum'] is not None:
        mf.append('in_quorum=%s' % ('true' if row['quorum'] else 'false'))
    emit('ceph_mon_v2', ','.join(mf), series='mon:%s' % row['name'])

# --- OSDs (osd df : usage/poids · dump : up/in · tree : hôte · perf : latences) --
# NB : « ceph osd df » (pas « ceph df ») — seul osd df renvoie « nodes ».
dfn = jrun('osd', 'df', '--format json')
if not isinstance(dfn, dict):
    dfn = {}
dumo = dump if isinstance(dump, dict) else (jrun('osd', 'dump', '--format json') or {})
tree = jrun('osd', 'tree', '--format json') or {}
perf = jrun('osd', 'perf', '--format json')
perf_by = {}
if isinstance(perf, list):
    for p in perf:
        if isinstance(p, dict) and as_int(p.get('osd')) is not None:
            perf_by[as_int(p['osd'])] = p
elif isinstance(perf, dict):
    inner = perf.get('osds') if isinstance(perf.get('osds'), list) else None
    entries = inner if inner is not None else [dict(v, osd=k) if isinstance(v, dict) else v for k, v in perf.items()]
    for p in entries:
        if isinstance(p, dict) and as_int(p.get('osd')) is not None:
            perf_by[as_int(p['osd'])] = p
host_of = {}
ambiguous_hosts = set()
# Deux formes réelles de `ceph osd tree --format json` :
# - {"nodes": [{"type":"host", "children":[0, 1]}, {"type":"osd", "id":0}, ...]} ;
# - une arborescence imbriquée de dictionnaires. Les enfants peuvent être des
# IDs ou des objets. L'index est récursif : une liste nodes partielle ne doit
# pas masquer un OSD présent ailleurs dans l'arborescence.
crush_nodes = tree.get('nodes') if isinstance(tree, dict) and isinstance(tree.get('nodes'), list) else []
crush_by_id = {}
def index_crush(n):
    if not isinstance(n, dict):
        return
    nid = as_int(n.get('id'))
    node_type = text(n.get('type'))
    if nid is not None and node_type:
        # Un ensemble par ID conserve aussi les types contradictoires, afin de
        # ne pas deviner quand un même identifiant est réellement ambigu.
        crush_by_id.setdefault(nid, set()).add(node_type)
    for key in ('children', 'nodes'):
        nested = n.get(key)
        if isinstance(nested, list):
            for ch in nested:
                index_crush(ch)
if isinstance(tree, dict):
    index_crush(tree)

def set_host(oid, host_name):
    if oid in ambiguous_hosts:
        return
    if oid in host_of and host_of[oid] != host_name:
        # Deux hôtes différents revendiquent le même OSD : information inconnue,
        # pas un choix arbitraire dépendant de l'ordre du JSON.
        ambiguous_hosts.add(oid)
        host_of.pop(oid, None)
        return
    host_of[oid] = host_name

def host_child(host_name, child):
    if not host_name:
        return
    if isinstance(child, dict):
        oid = as_int(child.get('id'))
        child_type = text(child.get('type'))
    else:
        oid = as_int(child)
        child_type = ''
    if oid is None:
        return
    known_types = crush_by_id.get(oid, set())
    # Un enfant explicitement typé OSD est accepté même si l'index est partiel.
    # Sans type explicite, seuls un lookup univoque OSD ou une typologie sans
    # contradiction autorisent à déduire l'hôte ; sinon osd_host reste unknown.
    if child_type:
        if child_type != 'osd' or (known_types and known_types != {'osd'}):
            return
    elif known_types != {'osd'}:
        return
    set_host(oid, host_name)

def walk(n, host_name=None):
    if not isinstance(n, dict):
        return
    if text(n.get('type')) == 'host':
        host_name = text(n.get('name'))
    children = n.get('children') if isinstance(n.get('children'), list) else []
    for ch in children:
        if host_name:
            host_child(host_name, ch)
        walk(ch, host_name)

if crush_nodes:
    for n in crush_nodes:
        walk(n)
elif isinstance(tree, dict):
    walk(tree)
osds_list = dumo.get('osds') if isinstance(dumo, dict) and isinstance(dumo.get('osds'), list) else []
upin = {}
for o in osds_list:
    if isinstance(o, dict) and as_int(o.get('osd')) is not None:
        upin[as_int(o['osd'])] = (bool_value(o.get('up')), bool_value(o.get('in')))
nodes = dfn.get('nodes') if isinstance(dfn, dict) and isinstance(dfn.get('nodes'), list) else []
df_by = {}
for n in nodes:
    if isinstance(n, dict) and as_int(n.get('id')) is not None:
        df_by[as_int(n['id'])] = n
# L'union df/dump évite de perdre un OSD ; un OSD absent du dump est unknown,
# jamais out (out seulement si le dump dit explicitement in=false).
for oid in sorted(set(df_by) | set(upin)):
    n = df_by.get(oid, {})
    used = number(n.get('used')) if number(n.get('used')) is not None else number(n.get('used_bytes'))
    tot = None
    for key in ('kb', 'total', 'size', 'av'):
        if number(n.get(key)) is not None:
            tot = number(n[key])
            break
    usage = None
    u = number(n.get('utilization'))
    if u is not None:
        usage = fmt_num(round(u, 1))
    elif used is not None and tot and tot > 0:
        usage = fmt_num(round(100.0 * used / tot, 1))
    up, ino = upin.get(oid, (None, None))
    st_state = 'unknown' if ino is None else ('in' if ino else 'out')
    pf = perf_by.get(oid) or {}
    fields = ['osd=%di' % oid]
    if usage is not None:
        fields.append('usage_pct=%s' % usage)
    w = number(n.get('weight')) if number(n.get('weight')) is not None else number(n.get('reweight'))
    if w is not None:
        fields.append('weight=%s' % fmt_num(w))
    fields.append('state="%s"' % st_state)
    if up is not None:
        fields.append('up=%s' % ('true' if up else 'false'))
    for key, label in (('commit_latency_ms', 'commit_ms'), ('apply_latency_ms', 'apply_ms')):
        value = fmt_num(pf.get(key))
        if value is not None:
            fields.append('%s=%s' % (label, value))
    # osd_host_name est un CHAMP, pas un tag : le changement d'hôte réécrit la
    # même série (FSID/collecteur/OSD) au lieu d'en créer une nouvelle. Le serveur
    # lit aussi l'ancien tag osd_host pour la compatibilité avec les mesures déjà
    # empilées avant ce correctif.
    fields.append('osd_host_name="%s"' % esc_str(host_of.get(oid) or 'unknown'))
    emit('ceph_osd_v2', ','.join(fields), series='osd:%s' % oid)

# --- PGs par état ----------------------------------------------------------------
pgs = jrun('pg', 'stat', '--format json')
if isinstance(pgs, dict):
    # shapes : squid = {"pg_summary":{"num_pg_by_state":[{"name":..,"num":..}]}} ;
    # ancien = {"stat":{"pgs_by_state":[{"state_name":..,"count":..}]}}
    d = pgs.get('pg_summary') if isinstance(pgs.get('pg_summary'), dict) else None
    if d is None:
        d = pgs.get('stat')
    d = d if isinstance(d, dict) else pgs
    rows = d.get('num_pg_by_state') if isinstance(d.get('num_pg_by_state'), list) else None
    if rows is None:
        rows = d.get('pgs_by_state') if isinstance(d.get('pgs_by_state'), list) else []
    for row in rows:
        if not isinstance(row, dict):
            continue
        state = text(row.get('name') or row.get('state_name'))
        cnt = as_int(row.get('num') if row.get('num') is not None else row.get('count'))
        if state and cnt is not None:
            emit('ceph_pg_v2', 'state="%s",count=%di' % (esc_str(state), cnt),
                 series='pg:%s' % state)

# --- pools (capacité/usage) --------------------------------------------------------
dfd = jrun('df', 'detail', '--format json')
if isinstance(dfd, dict):
    for p in (dfd.get('pools') if isinstance(dfd.get('pools'), list) else []):
        if not isinstance(p, dict):
            continue
        s = p.get('stats') if isinstance(p.get('stats'), dict) else {}
        pname = text(p.get('name'))
        if not pname:
            continue
        # Proxmox pvesm utilise l'occupation logique « stored » et le total
        # « stored + max_avail ». bytes_used est la valeur brute avec replication :
        # on la conserve séparément, sans l'utiliser pour la capacité Storage.
        stored = number(s.get('stored'))
        raw_used = number(s.get('bytes_used'))
        tot = number(s.get('total_bytes'))
        avail = number(s.get('max_avail'))
        if tot is None and stored is not None and avail is not None:
            tot = number(stored + max(0.0, avail))
        used = stored
        pf = ['pool="%s"' % esc_str(pname)]
        if used is not None and tot and tot > 0:
            pf.append('used_pct=%s' % fmt_num(round(100.0 * used / tot, 1)))
        if used is not None:
            pf.append('used_bytes=%di' % int(used))
        if raw_used is not None:
            pf.append('raw_used_bytes=%di' % int(raw_used))
        if tot is not None:
            pf.append('total_bytes=%di' % int(tot))
        for key, label in (('objects', 'objects'), ('quota_max_objects', 'quota_max_objects'),
                           ('quota_max_bytes', 'quota_max_bytes')):
            value = as_int(s.get(key))
            if value is not None and (key == 'objects' or value > 0):
                pf.append('%s=%di' % (label, value))
        emit('ceph_pool_v2', ','.join(pf), series='pool:%s' % pname)

# --- I/O clients par pool (échantillonné — pas de débit natif Ceph) ----------------
ios = jrun('osd', 'pool', 'stats', '--format json')
if isinstance(ios, list):
    for p in ios:
        if not isinstance(p, dict):
            continue
        cio = p.get('client_io') if isinstance(p.get('client_io'), dict) else {}
        name = text(p.get('pool_name') or p.get('name'))
        if not name:
            continue
        rd, wr = number(cio.get('read_bytes_sec')), number(cio.get('write_bytes_sec'))
        ops = number(cio.get('op_per_sec'))
        if ops is None:
            rop, wop = number(cio.get('read_op_per_sec')), number(cio.get('write_op_per_sec'))
            if rop is not None or wop is not None:
                ops = (rop or 0.0) + (wop or 0.0)
        iof = ['pool="%s"' % esc_str(name)]
        for value, label in ((rd, 'read_bps'), (wr, 'write_bps'), (ops, 'ops')):
            formatted = fmt_num(value)
            if formatted is not None:
                iof.append('%s=%s' % (label, formatted))
        if len(iof) > 1:
            emit('ceph_io_v2', ','.join(iof), series='io:%s' % name)

# --- réseaux configurés (public/cluster) ---------------------------------------------
# `ceph config get` ne voit pas les valeurs présentes uniquement dans ceph.conf.
# Repli sur une valeur unique dans [global]/[mon]/[mon.*] ; sinon `unknown`.
# network est toujours présent : `unknown` si la configuration est absente ou ambiguë.
# Ainsi la colonne network existe même sans réseau configuré (pas de chaîne vide,
# pas de requête qui exigerait une colonne absente).
for scope, key in (('public', 'public_network'), ('cluster', 'cluster_network')):
    v = run('config', 'get', 'mon', key)
    network = text(v) if v is not None else ''
    if not network:
        network = ceph_conf_network(key)
    if not network:
        network = 'unknown'
    emit('ceph_net_v2', 'scope="%s",network="%s"' % (scope, esc_str(network)),
         series='net:%s' % scope)

# --- versions ------------------------------------------------------------------------
vers = jrun('versions', '--format json')
if isinstance(vers, dict):
    for comp in sorted(vers):
        m = vers[comp]
        component = text(comp)
        if not component or not isinstance(m, dict):
            continue
        for version in sorted(text(v) for v in m.keys()):
            if not version:
                continue
            emit('ceph_ver_v2', 'component="%s",version="%s"' % (
                esc_str(component), esc_str(version)),
                series='ver:%s:%s' % (component, version))

# --- CephFS (statut MDS réel ou unknown) / RGW (détecté, santé inconnue) -------
fsl = jrun('fs', 'ls', '--format json')
fs_dump = jrun('fs', 'dump', '--format json')
fs_dump_by = {}
if isinstance(fs_dump, dict) and isinstance(fs_dump.get('filesystems'), list):
    for f in fs_dump['filesystems']:
        if isinstance(f, dict) and text(f.get('name')):
            fs_dump_by[text(f['name'])] = f
for f in fsl if isinstance(fsl, list) else []:
    if not isinstance(f, dict):
        continue
    fsname = text(f.get('name'))
    if not fsname:
        continue
    status = jrun('fs', 'status', fsname, '--format json')
    status = status if isinstance(status, dict) else {}
    dumped = fs_dump_by.get(fsname, {})
    mdsmap = status.get('mdsmap') if isinstance(status.get('mdsmap'), dict) else None
    if mdsmap is None and isinstance(dumped.get('mdsmap'), dict):
        mdsmap = dumped['mdsmap']
    mdsmap = mdsmap or {}
    # Préférer l'état du MDS (mdsmap) à l'état global du filesystem.
    raw_state = mdsmap.get('state') or mdsmap.get('status')
    if raw_state is None:
        raw_state = status.get('state') or status.get('status') or status.get('ds')
    if raw_state is None:
        raw_state = status.get('up') if 'up' in status else mdsmap.get('up')
    if isinstance(raw_state, bool):
        mds_state = 'up' if raw_state else 'down'
    else:
        mds_state = text(raw_state) or 'unknown'
    mds_count = as_int(status.get('mds_count'))
    if mds_count is None:
        mds_count = as_int(mdsmap.get('in'))
    if mds_count is None:
        mds_count = as_int(mdsmap.get('up'))  # certains builds : nombre, pas bool
    if mds_count is None:
        for key in ('daemons', 'mds', 'mds_status'):
            value = status.get(key) if isinstance(status.get(key), list) else mdsmap.get(key)
            if isinstance(value, list):
                mds_count = len(value)
                break
    ff = ['fs="%s"' % esc_str(fsname), 'status="%s"' % esc_str(mds_state)]
    if mds_count is not None:
        ff.append('mds_count=%di' % mds_count)
    emit('ceph_fs_v2', ','.join(ff), series='fs:%s' % fsname)
apps = jrun('osd', 'pool', 'application', 'ls', '--format json')
rgw = False
for a in apps if isinstance(apps, list) else []:
    if not isinstance(a, dict):
        continue
    enabled = a.get('enabled')
    if ((isinstance(enabled, (list, str)) and 'rgw' in enabled)
            or (isinstance(enabled, dict) and enabled.get('rgw'))):
        rgw = True
        break
# La collecte de santé RGW n'est pas implémentée : ne jamais transformer la
# détection en faux HEALTH_OK. Les consommateurs doivent lire unknown.
if rgw:
    emit('ceph_rgw_v2', 'present=1i,health="unknown",status="unknown"', series='rgw')

print('\n'.join(out))
PY
EOS
  # L'endpoint est injecté au moment du déploiement : le shell interactif ne
  # doit pas être nécessaire au moment où Telegraf exécute le collecteur.
  if [[ -n "${PROX4U_ENDPOINT_ID:-}" ]]; then
    CEPH_WITH_ENV=$(mktemp)
    {
      head -n 1 "$CEPH_SCRIPT"
      printf 'export PROX4U_ENDPOINT_ID=%q\n' "$PROX4U_ENDPOINT_ID"
      tail -n +2 "$CEPH_SCRIPT"
    } > "$CEPH_WITH_ENV"
    cat "$CEPH_WITH_ENV" > "$CEPH_SCRIPT"
    rm -f "$CEPH_WITH_ENV"
  fi
  chmod 755 "$CEPH_SCRIPT"
  ok "script santé Ceph v2 installé → $CEPH_SCRIPT ($(grep -m1 '^# VERSION:' "$CEPH_SCRIPT" | cut -d: -f2- | xargs))"
  # Auto-test immédiat : on contourne uniquement le throttle pour ce test et on
  # borne à 300 s (le collecteur a son propre cap de 240 s).
  CEPH_SELFTEST=$(mktemp)
  if PROX4U_CEPH_NO_THROTTLE=1 timeout 300 bash "$CEPH_SCRIPT" > "$CEPH_SELFTEST" 2>&1; then
    CEPH_NLINES=$(grep -c '^ceph_' "$CEPH_SELFTEST" || true)
    if [[ "${CEPH_NLINES:-0}" -gt 0 ]]; then
      ok "self-test ceph : ${CEPH_NLINES} lignes générées (ex: $(head -1 "$CEPH_SELFTEST" | cut -c1-72))"
    else
      warn 'self-test ceph : aucune ligne (pas de Ceph sur ce nœud, ou mon injoignable) — normal si non-Ceph'
    fi
  else
    warn "self-test ceph : ÉCHEC → $(tail -2 "$CEPH_SELFTEST" | tr '\n' ' ' | cut -c1-160)"
  fi
  rm -f "$CEPH_SELFTEST"
else
  echo "[dry-run] installerait le script $CEPH_SCRIPT (Ceph v2 — tags cluster_id/collector_node${PROX4U_ENDPOINT_ID:+, endpoint_id})"
fi

# ── 5f. Redémarrage en attente (consommé par le plugin exec) ──
# dpkg crée /var/run/reboot-required quand un redémarrage est requis (noyau /
# paquets mis à jour non appliqués). Le plugin exec exécute ce script à chaque
# cycle et écrit la table quasi statique `reboot_pending` (pending=1 si le
# fichier existe, 0 sinon). prox4u lit le dernier point par nœud (fenêtre 1 h)
# pour le check d'audit `pending_reboot`. Toujours une ligne (pending=0/1) :
# prox4u distingue « pas de reboot en attente » (0) de « inconnu » (pas de data).
REBOOT_SCRIPT=/usr/local/lib/prox4u-telegraf-reboot.sh
if [[ $DRY_RUN -eq 0 ]]; then
  cat > "$REBOOT_SCRIPT" <<'EOS'
#!/usr/bin/env bash
# Prox4u — redémarrage en attente (table reboot_pending pour Telegraf).
# Sortie : line protocol InfluxDB. Le champ pending=1i/0i est obligatoire
# (une ligne line-protocol sans champ n'est pas valide). Le tag node est
# ajouté par global_tags. Quasi statique (change à la mise à jour / au reboot).
set -euo pipefail
p=0
[[ -e /var/run/reboot-required ]] && p=1
printf 'reboot_pending pending=%si\n' "$p"
EOS
  chmod 755 "$REBOOT_SCRIPT"
  ok "script reboot en attente installé → $REBOOT_SCRIPT"
else
  echo "[dry-run] installerait le script $REBOOT_SCRIPT (redémarrage en attente)"
fi

# ── 5g. Mises à jour de sécurité en attente (consommé par le plugin exec) ──
# Compte les paquets de sécurité en attente (apt list --upgradable, repo
# « security »). Le plugin exec exécute ce script à chaque cycle et écrit la
# table `security_updates` (updates = nombre). prox4u lit le dernier point par
# nœud (fenêtre 1 h) pour le check d'audit `security_updates` (seuil warnCount).
# `apt list` lit les listes déjà cachées (pas de réseau) ; ~1–3 s. Toujours une
# ligne (updates=0 si rien) : prox4u distingue « 0 update » de « inconnu ».
UPDATES_SCRIPT=/usr/local/lib/prox4u-telegraf-updates.sh
if [[ $DRY_RUN -eq 0 ]]; then
  cat > "$UPDATES_SCRIPT" <<'EOS'
#!/usr/bin/env bash
# Prox4u — mises à jour de sécurité en attente (table security_updates pour
# Telegraf). Compte les paquets upgradables issus du dépôt « security ».
# Sortie : line protocol InfluxDB. Le champ updates=Ni est obligatoire. Le
# tag node est ajouté par global_tags. Quasi statique (change à chaque apt).
set -euo pipefail
count=0
if out="$(apt list --upgradable 2>/dev/null)"; then
  count="$(printf '%s\n' "$out" | grep -c 'security' || true)"
fi
[[ "$count" =~ ^[0-9]+$ ]] || count=0
printf 'security_updates updates=%si\n' "$count"
EOS
  chmod 755 "$UPDATES_SCRIPT"
  ok "script mises à jour sécurité installé → $UPDATES_SCRIPT"
else
  echo "[dry-run] installerait le script $UPDATES_SCRIPT (mises à jour sécurité en attente)"
fi

# ── 5h. État des pools ZFS (consommé par le plugin exec) ──
# `zpool status -p -H -o name,state` : l'état d'un pool (ONLINE / DEGRADED /
# OFFLINE / FAULTED / UNAVAIL) n'existe que dans zpool — le plugin zfs de
# Telegraf ne collecte que l'ARC (table `zfs`) et, en option, des counters I/O
# (table `zfs_pool`, SANS état). Ce script écrit la table `zpool` (tag pool,
# champ state) pour l'alarme « pool ZFS dégradé » (GitHub #4). prox4u lit le
# dernier point par (node, pool) sur une fenêtre de 1 h. ZFS non installé →
# silencieux (pas de ligne) : prox4u traite l'absence comme « pool inconnu »
# (pas de faux OK).
ZPOOL_SCRIPT=/usr/local/lib/prox4u-telegraf-zpool.sh
if [[ $DRY_RUN -eq 0 ]]; then
  cat > "$ZPOOL_SCRIPT" <<'EOS'
#!/usr/bin/env bash
# Prox4u — état des pools ZFS (table zpool pour Telegraf).
# Exécute `zpool status -p -H -o name,state` et sort le line protocol InfluxDB
# : une ligne par pool, tag pool=<nom>, champ state=<ONLINE|DEGRADED|...>.
# Le tag node est ajouté par global_tags. Quasi statique (change au changement
# d'état d'un pool) ; prox4u lit le dernier point par (node, pool) sur une
# fenêtre de 1 h pour l'alarme « pool ZFS dégradé » (GitHub #4).
set -euo pipefail

command -v zpool >/dev/null 2>&1 || exit 0   # ZFS non installé → silencieux
out="$(zpool status -p -H -o name,state 2>/dev/null)" || exit 0
[[ -n "$out" ]] || exit 0

while IFS=$'\t' read -r name state; do
  [[ -n "$name" && -n "$state" ]] || continue
  # Échappement tag line protocol (, = espace).
  esc="${name//,/\\,}"; esc="${esc//=/\\=}"; esc="${esc// /\\ }"
  printf 'zpool,pool=%s state="%s"\n' "$esc" "$state"
done <<< "$out"
EOS
  chmod 755 "$ZPOOL_SCRIPT"
  ok "script état pools ZFS installé → $ZPOOL_SCRIPT"
else
  echo "[dry-run] installerait le script $ZPOOL_SCRIPT (état des pools ZFS : zpool status)"
fi

# ── 5i. CVE par nœud via debsecan (tables node_cve + cve_packages) ─────────
# debsecan N'A PAS de format JSON (vérifié code 0.4.20 — formatters bugs /
# packages / summary / detail / report / simple) → parsing de `--format detail`
# (blocs multi-lignes : id du bug, notes « fixed » / « remotely exploitable » /
# « <urgency> urgency », version installée, versions corrigées). Comptages par
# URGENCE Debian (high/medium/low/none) — l'urgence n'est PAS la sévérité CVE
# (aucun palier « critical » côté debsecan — limite assumée, F2 GitHub #56).
# FAIL-GRACEFUL (piège #26 — nœuds parfois sans internet) : debsecan absent /
# suite inconnue / téléchargement du tracker en échec (exit ≠ 0) → exit 0 SANS
# écriture (prox4u affiche « pas de mesure », jamais de faux 0).
# THROTTLE 6 h (stamp /var/tmp) : debsecan = réseau + secondes, incompatible
# avec le cycle exec 10 s du reste des scripts. python3 est présent sur tout
# hôte Debian (debsecan est lui-même python). Override PROX4U_DEBSECAN_BIN
# (tests / E2E).
CVE_SCRIPT=/usr/local/lib/prox4u-telegraf-cve.sh
if [[ $DRY_RUN -eq 0 ]]; then
  cat > "$CVE_SCRIPT" <<'EOS'
#!/usr/bin/env bash
# Prox4u — CVE debsecan (tables node_cve + cve_packages pour Telegraf).
# Sortie : line protocol InfluxDB (les tags node/cluster sont ajoutés côté
# serveur — les tables Telegraf portent le tag node via global_tags).
#   node_cve      : total, urg_high, urg_medium, urg_low, fixable,
#                   remote_exploitable — TOUJOURS une ligne (total=0 = sain).
#   cve_packages  : tags package/bug/urgency + champs version/fixed (string),
#                   fixable/remotely/obsolete (0/1i) — une ligne par CVE×paquet.
set -uo pipefail

STAMP=/var/tmp/prox4u-cve-last-run
NOW="$(date +%s)"
LAST="$(cat "$STAMP" 2>/dev/null || echo 0)"
[[ "$LAST" =~ ^[0-9]+$ ]] || LAST=0
(( NOW - LAST >= 21600 )) || exit 0 # throttle 6 h

DEBSECAN="${PROX4U_DEBSECAN_BIN:-debsecan}"
command -v "$DEBSECAN" >/dev/null 2>&1 || exit 0

# Suite Debian : /etc/os-release (VERSION_CODENAME) → repli lsb_release.
suite=""
if [[ -r /etc/os-release ]]; then
  suite="$(. /etc/os-release && printf '%s' "${VERSION_CODENAME:-}")"
fi
[[ -n "$suite" ]] || suite="$(lsb_release -cs 2>/dev/null || true)"
[[ -n "$suite" ]] || exit 0

# Échec téléchargement tracker (pas de réseau) → exit ≠ 0 → silencieux.
out="$(timeout 120 "$DEBSECAN" --suite "$suite" --format detail 2>/dev/null)" || exit 0
printf '%s' "$NOW" > "$STAMP" 2>/dev/null || true

tmp="$(mktemp)"
printf '%s\n' "$out" > "$tmp"
python3 - "$tmp" <<'PY'
import re
import sys

try:
    text = open(sys.argv[1], encoding='utf-8', errors='replace').read()
except OSError:
    sys.exit(0)


def esc_tag(v):
    """Échappement TAG line protocol (\\ , = espace)."""
    return str(v).replace('\\', '\\\\').replace(',', '\\,').replace('=', '\\=').replace(' ', '\\ ')


def esc_str(v):
    """Échappement champ STRING (entre guillemets) : \\ et \" seulement —
    la virgule est SANS risque dans une valeur quoted (contrat escapeFieldString
    côté serveur prox4u)."""
    return str(v).replace('\\', '\\\\').replace('"', '\\"')


counts = {'total': 0, 'high': 0, 'medium': 0, 'low': 0, 'fixable': 0, 'remote': 0}
pkg_lines = []


def flush(b):
    urg = b.get('urgency') or 'none'
    counts['total'] += 1
    if urg in ('high', 'medium', 'low'):
        counts[urg] += 1
    if b.get('fixable'):
        counts['fixable'] += 1
    if b.get('remote'):
        counts['remote'] += 1
    pkg = b.get('pkg')
    if not pkg:
        return
    fixed = ','.join(b.get('fixed', []))
    pkg_lines.append(
        'cve_packages,package=%s,bug=%s,urgency=%s version="%s",fixed="%s",fixable=%di,remotely=%di,obsolete=%di'
        % (esc_tag(pkg), esc_tag(b['bug']), urg, esc_str(b.get('version') or ''), esc_str(fixed),
           1 if b.get('fixable') else 0, 1 if b.get('remote') else 0, 1 if b.get('obsolete') else 0)
    )


block = None
for raw in text.splitlines():
    line = raw.rstrip('\r')
    if not line.strip():
        if block is not None:
            flush(block)
            block = None
        continue
    if not line.startswith(' '):
        # Nouvelle entrée : `<bug>` ou `<bug> (notes)` — les lignes internes
        # (description, installed, fixed…) sont indentées de 2+ espaces.
        if block is not None:
            flush(block)
        m = re.match(r'^(\S+)(?: \((.*)\))?$', line)
        if not m:
            block = None
            continue
        notes = m.group(2) or ''
        block = {
            'bug': m.group(1),
            'fixable': 'fixed' in notes,
            'remote': 'remotely exploitable' in notes,
            'urgency': None,
            'pkg': None,
            'version': None,
            'fixed': [],
            'obsolete': False,
        }
        um = re.search(r'\b(low|medium|high) urgency\b', notes)
        if um:
            block['urgency'] = um.group(1)
        continue
    if block is None:
        continue
    s = line.strip()
    im = re.match(r'^installed: (\S+) (\S+)$', s)
    if im:
        block['pkg'] = im.group(1)
        block['version'] = im.group(2)
        continue
    fm = re.match(r'^fixed (?:in unstable|on branch):\s+(\S+) (\S+)', s)
    if fm:
        block['fixed'].append(fm.group(2))
        continue
    if s == 'package is obsolete':
        block['obsolete'] = True

if block is not None:
    flush(block)

print('node_cve total=%di,urg_high=%di,urg_medium=%di,urg_low=%di,fixable=%di,remote_exploitable=%di,present=1i'
      % (counts['total'], counts['high'], counts['medium'], counts['low'], counts['fixable'], counts['remote']))
for pl in pkg_lines:
    print(pl)
PY
rc=$?
rm -f "$tmp"
exit $rc
EOS
  chmod 755 "$CVE_SCRIPT"
  ok "script CVE debsecan installé → $CVE_SCRIPT"
else
  echo "[dry-run] installerait le script $CVE_SCRIPT (CVE debsecan --format detail, throttle 6 h)"
fi

if [[ $DRY_RUN -eq 1 ]]; then
  # Aperçu sans écrire (et sans exposer le token en clair sur la console).
  cat <<EOF
[dry-run] config serait générée vers $CONF :
  agent         : interval=10s, hostname=$NODE_TAG
  global_tags   : node=$NODE_TAG, node_source=telegraf
  outputs.influxdb_v2 : $INFLUX_URL (bucket=$INFLUX_BUCKET, org=$INFLUX_ORG, insecure_skip_verify=true)
  plugins       : smart, sensors, zfs, systemd_units, ping, disk, diskio, mem, cpu, system, net, exec (dm_names, iface_mac, hw_info, quorum, ceph_v2, reboot, updates, zpool, cve)
  (token masqué)
EOF
else
cat > "$CONF" <<EOF
# Prox4u — agent Telegraf (généré par deploiement/60-telegraf-nodes.sh)
# Nœud : $NODE_TAG  ·  Cible : $INFLUX_URL (bucket $INFLUX_BUCKET)

[agent]
  interval       = "10s"
  flush_interval = "10s"
  round_interval = true
  collection_jitter = "2s"
  hostname       = "$NODE_TAG"

[global_tags]
  node        = "$NODE_TAG"
  node_source = "telegraf"

# ── Sortie : InfluxDB 3 Core via le plugin influxdb_v2 (API de compatibilité) ──
# Noms d'options spécifiques au plugin influxdb_v2 (Telegraf ≥1.34) :
#   insecure_skip_verify (PAS tls_skip_verify) · retry_success (PAS retry_success_interval)
[[outputs.influxdb_v2]]
  urls                 = ["$INFLUX_URL"]
  token                = "$TELEGRAF_INFLUX_TOKEN"
  organization         = "$INFLUX_ORG"
  bucket               = "$INFLUX_BUCKET"
  insecure_skip_verify = true
  timeout              = "10s"

# ── Santé disque : attributs SMART prédictifs (smartmontools) ──
# Liste auto-détectée via smartctl --scan (SATA, SAS, NVMe, RAID, LUN, baies…).
[[inputs.smart]]
  devices = [$SMART_DEVICES]

$SENSORS_CONFIG

# ── ZFS : ARC + état des pools ──
[[inputs.zfs]]

# ── Unités systemd (tous les états — le filtrage se fait côté requête) ──
[[inputs.systemd_units]]

# ── Latence réseau : à réactiver quand Telegraf aura CAP_NET_RAW (ping ICMP) ──
# [[inputs.ping]]
#   urls = ["$PING_TARGET"]
#   count = 1
#   timeout = "2s"

# ── Mapping device-mapper → LV PVE (table dm_names) — I/O disque par VM ──
# Le script écrit du line protocol : dm-N → nom du LV (vg--vm--<vmid>--disk--<n>).
# Quasi statique (change à la création/suppression de disques) ; prox4u lit le
# dernier point par (node, dm) sur une fenêtre de 1 h.
[[inputs.exec]]
  commands = ["/usr/local/lib/prox4u-telegraf-dm-names.sh"]
  data_format = "influx"
  timeout = "10s"

# ── Mapping interface hôte → MAC (table net_if_mac) — réseau par interface VM ──
# Le script écrit du line protocol : iface → MAC (minuscules). Quasi statique
# (change au démarrage/arrêt des VMs) ; prox4u lit le dernier point par
# (node, iface) sur une fenêtre de 1 h.
[[inputs.exec]]
  commands = ["/usr/local/lib/prox4u-telegraf-iface-mac.sh"]
  data_format = "influx"
  timeout = "10s"

# ── Empreinte matérielle (table node_hardware) — modèle CPU + DMI ──
# Quasi-statique : prox4u lit le dernier point par nœud (fenêtre 1 h) pour la
# carte « Détails hôte » de la page nœud (identification matérielle).
[[inputs.exec]]
  commands = ["/usr/local/lib/prox4u-telegraf-hw-info.sh"]
  data_format = "influx"
  timeout = "10s"

# ── Détail du quorum cluster (table quorum_detail) — Qdevice + votes ──
# pvecm status (corosync) : l'API PVE ne donne que quorate + nodes. Ce script
# fournit l'état du Qdevice (en ligne / hors ligne) et le détail des votes
# (expected/total/threshold). Quasi statique (change au changement de
# membership) ; prox4u lit le dernier point par nœud (fenêtre 10 min) pour
# l'état réel du Qdevice + l'alerte « Qdevice hors ligne ».
[[inputs.exec]]
  commands = ["/usr/local/lib/prox4u-telegraf-quorum.sh"]
  data_format = "influx"
  timeout = "10s"

# ── Santé du cluster Ceph v2 (tables ceph_*_v2 — issue GitHub #8) ──
# NB (heredoc config NON quoté) : JAMAIS de backticks ci-dessous. Le collecteur
# est borné à 240 s en Python ; Telegraf attend 300 s pour laisser 60 s de marge.
# Throttle interne 60 s PAR FSID, tags cluster_id/collector_node et endpoint_id
# optionnel. Nœud sans Ceph → script silencieux (aucune table écrite).
[[inputs.exec]]
  commands = ["/usr/local/lib/prox4u-telegraf-ceph.sh"]
  data_format = "influx"
  timeout = "300s"

# ── Redémarrage en attente (table reboot_pending) — check d'audit ──
# /var/run/reboot-required (dpkg) : 1 si un reboot est requis, 0 sinon.
# Quasi statique ; prox4u lit le dernier point par nœud (fenêtre 1 h).
[[inputs.exec]]
  commands = ["/usr/local/lib/prox4u-telegraf-reboot.sh"]
  data_format = "influx"
  timeout = "10s"

# ── Mises à jour sécurité en attente (table security_updates) — check d'audit ──
# apt list --upgradable (dépôt « security ») : nombre de correctifs en attente.
# Quasi statique ; prox4u lit le dernier point par nœud (fenêtre 1 h). Timeout
# 30 s (apt list peut prendre quelques secondes).
[[inputs.exec]]
  commands = ["/usr/local/lib/prox4u-telegraf-updates.sh"]
  data_format = "influx"
  timeout = "30s"

# ── État des pools ZFS (table zpool) — alarme « pool dégradé » (GitHub #4) ──
# zpool status -p -H -o name,state : l'état d'un pool (ONLINE/DEGRADED/…) n'est
# fourni que par zpool (le plugin zfs ne collecte que l'ARC + counters I/O).
# Quasi statique ; prox4u lit le dernier point par (node, pool) (fenêtre 1 h).
[[inputs.exec]]
  commands = ["/usr/local/lib/prox4u-telegraf-zpool.sh"]
  data_format = "influx"
  timeout = "10s"

# ── CVE par nœud via debsecan (tables node_cve + cve_packages) — F2 #56 ──
# NB (heredoc config NON quoté, expansion $NODE_TAG etc.) : JAMAIS de
# backticks ni de substitution dollar-parenthèse dans ce corps — bash les
# exécute, donc si debsecan est installé son rapport multi-lignes est injecté
# en plein TOML → « line NNN: invalid TOML syntax ». Écrire les commandes
# entre guillemets « » (cf. correctif 2026-12-12).
# debsecan « --format detail » (pas de JSON natif) — parsing python3 dans le
# script. Throttle 6 h INTERNE au script (stamp /var/tmp) : les cycles exec
# 10 s suivants sortent immédiatement. Timeout 130 s (debsecan 120 s + marge).
# Dépendance optionnelle : « apt install debsecan » (+ cron debsecan-update).
[[inputs.exec]]
  commands = ["/usr/local/lib/prox4u-telegraf-cve.sh"]
  data_format = "influx"
  timeout = "130s"

# ── Réseau : counters par interface (table net) — trafic par NIC ──
# Toutes les interfaces : NICs physiques, ponts (vmbr*) ET tap des VMs
# (vnet*/tap*/veth*) — les tap sont la source du trafic PAR INTERFACE de
# chaque VM (MAC du tap = MAC de l'interface VM, config PVE). Prox4u calcule
# les débits par delta des counters bytes_recv/bytes_sent.
[[inputs.net]]

# ── Complément local exact (recoupe l'API PVE, mais au niveau host) ──
[[inputs.disk]]
  ignore_fs = ["tmpfs","devtmpfs","devfs","overlay","squashfs","iso9660"]
[[inputs.diskio]]
[[inputs.mem]]
[[inputs.cpu]]
  percpu = true
  totalcpu = true
[[inputs.system]]
EOF

ok "config générée → $CONF"
fi

# ── 5b. Validation de la config générée (garde-fou anti-config cassée) ─────
# `telegraf --config ... --test` parse la config puis fait UN cycle de test :
# une erreur de syntaxe TOML sort immédiatement (code 1, message dans stderr).
# Objectif : ne jamais laisser une config invalide atteindre systemd (boucle de
# restart). En cas d'échec → RESTAURATION de la sauvegarde pré-existante et
# sortie : le nœud garde sa télémétrie actuelle.
if [[ $DRY_RUN -eq 0 ]] && command -v telegraf &>/dev/null; then
  # La validation joue UN cycle complet de collecte et reste bornée à 90 s pour
  # rester un contrôle de syntaxe rapide. Les caps de collecte Ceph (240 s Python
  # / 300 s Telegraf) sont distincts de ce test. timeout=124 → cycle lent,
  # syntaxe présumée OK (une erreur TOML sort en <1 s) → warning et poursuite ;
  # échec rapide → rollback.
  timeout 90 telegraf --config "$CONF" --test >/dev/null 2>/tmp/prox4u-telegraf-test.err
  rc=$?
  if [[ $rc -eq 124 ]]; then
    warn "validation limitée à 90 s (cycle de collecte lent : debsecan/ceph) — syntaxe présumée OK, poursuite"
  elif [[ $rc -ne 0 ]]; then
    warn "config générée INVALIDE : $(tail -2 /tmp/prox4u-telegraf-test.err | tr '\n' ' ')"
    if [[ -n $CONF_BAK ]]; then
      cp -a "$CONF_BAK" "$CONF"
      warn "rollback → $CONF_BAK restaurée — service NON redémarré (télémétrie actuelle conservée)"
    else
      warn "aucune sauvegarde antérieure — config invalide laissée en place, service NON redémarré"
    fi
    rm -f /tmp/prox4u-telegraf-test.err
    exit 1
  else
    ok "validation config : syntaxe OK (telegraf --test)"
  fi
  rm -f /tmp/prox4u-telegraf-test.err
fi

# ── 6. Exécution en root : accès SMART / disques / capteurs ────────────────
# Sur un nœud Proxmox (hypervisor dédié), Telegraf a besoin d'accéder aux devices
# raw (/dev/sdX, /dev/nvmeX) pour smartctl, et aux capteurs hwmon. Le user
# telegraf par défaut ne peut pas → override systemd pour User=root.
if [[ $DRY_RUN -eq 0 ]]; then
  override_dir=/etc/systemd/system/telegraf.service.d
  mkdir -p "$override_dir"
  printf '[Service]\nUser=root\nGroup=root\n' > "$override_dir/override.conf"
  systemctl daemon-reload
  ok "override systemd : telegraf tourne en root (accès SMART + capteurs)"
fi

# ── 7. (Re)démarrage du service ────────────────────────────────────────────
run systemctl enable telegraf
run systemctl restart telegraf

# ── 8. Self-test ───────────────────────────────────────────────────────────
if [[ $DRY_RUN -eq 0 ]]; then
  sleep 12   # laisse le 1er cycle (interval 10s) produire + flusher
  if systemctl is-active --quiet telegraf; then
    ok "service telegraf : actif"
  else
    warn "service telegraf : INACTIF — journal : journalctl -u telegraf -n 30 --no-pager"
  fi
  # Vérifie que des points sont arrivés dans le bucket cible (requête depuis le nœud).
  if curl -sk -o /dev/null -w "%{http_code}" -H "Authorization: Bearer $TELEGRAF_INFLUX_TOKEN" \
       -H 'Content-Type: application/json' \
       --data-binary "{\"db\":\"$INFLUX_BUCKET\",\"q\":\"SELECT count(*) AS n FROM smart_device\"}" \
       "$INFLUX_URL/api/v3/query_sql" | grep -q "200"; then
    ok "écriture InfluxDB : OK (table 'smart_device' interrogable)"
  else
    warn "écriture InfluxDB : non confirmée — vérifier le token / la portée réseau (port 8181 exposé via INFLUX_LAN_BIND)"
  fi
fi

echo
echo "→ Prochaine étape (depuis le serveur prox4u) : valider que les mesures arrivent"
echo "    cd prox4u && TOK=\$(grep '^INFLUX_TOKEN=' .env | cut -d= -f2)"
echo "    curl -sk https://localhost:8181/api/v3/query_sql -H \"Authorization: Bearer \$TOK\" \\"
echo "      -H 'Content-Type: application/json' \\"
echo "      -d '{\"db\":\"raw\",\"q\":\"SELECT table_name FROM information_schema.tables WHERE table_name IN ('\''smart_device'\'','\''sensors'\'','\''zfs'\'','\''zpool'\'','\''systemd_units'\'','\''disk'\'','\''diskio'\'','\''cpu'\'','\''mem'\'','\''system'\'','\''dm_names'\'','\''net'\'','\''net_if_mac'\'','\''node_hardware'\'','\''quorum_detail'\'','\''ceph_health_v2'\'','\''ceph_check_v2'\'','\''ceph_mon_v2'\'','\''ceph_osd_v2'\'','\''ceph_pg_v2'\'','\''ceph_pool_v2'\'','\''ceph_io_v2'\'','\''ceph_net_v2'\'','\''ceph_ver_v2'\'','\''ceph_fs_v2'\'','\''ceph_rgw_v2'\'','\''reboot_pending'\'','\''security_updates'\'','\''node_cve'\'','\''cve_packages'\'')\"}'"
if [[ $DRY_RUN -eq 1 ]]; then
  echo "(--dry-run : service non démarré, config non écrite)"
fi
