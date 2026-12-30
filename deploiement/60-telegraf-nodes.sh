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
if [[ $DRY_RUN -eq 0 ]]; then
  if sensors-detect --auto --no-beep >/dev/null 2>&1; then
    ok "sensors-detect : capteurs détectés"
  else
    warn "sensors-detect : rien détecté (le plugin sensors restera vide, SMART disques non concerné)"
  fi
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

# ── 5e-bis. Santé du cluster Ceph (tables ceph_* — issue GitHub #8) ──────────
# CLI `ceph` (nœud mon) : santé + checks + flags, monitors, OSDs (usage/état/
# latences via df+dump+tree+perf), PGs, pools (df detail), I/O clients (pool
# stats), réseaux configurés, versions, CephFS/RGW si présents. AUCUN exporter
# mgr (décision issue #8) : échantillonnage direct CLI, throttle interne 60 s
# (pattern cve). Nœud sans CLI ceph (ou mon injoignable) → script silencieux.
# Parsing JSON : python3 (présent sur tout nœud PVE) ; toute commande KO =
# section sautée (dégradation douce, jamais de ligne invalide).
CEPH_SCRIPT=/usr/local/lib/prox4u-telegraf-ceph.sh
if [[ $DRY_RUN -eq 0 ]]; then
  cat > "$CEPH_SCRIPT" <<'EOS'
#!/usr/bin/env bash
# Prox4u — santé du cluster Ceph (tables ceph_* pour Telegraf). Sortie : line
# protocol InfluxDB (le tag node est ajouté par global_tags). Silencieux si pas
# de CLI ceph, mon injoignable, ou python3 absent. Throttle interne 60 s.
# VERSION: 2026-12-30.l (pool : objets + quotas conditionnels — anti-régression shape)
set -euo pipefail
command -v ceph >/dev/null 2>&1 || exit 0
command -v python3 >/dev/null 2>&1 || exit 0
STAMP=/var/tmp/prox4u-ceph.stamp
NOW=$(date +%s)
LAST=$(cat "$STAMP" 2>/dev/null || echo 0)
[[ "$NOW" -ge $((LAST + 60)) ]] || exit 0
# Sonde avec timeout dur : un `ceph` qui attend un mon injoignable peut bloquer
# sans limite (vu au déploiement 2026-12-30) — 15 s max, puis silence.
# `-k 5` : SIGKILL de secours — certains builds du CLI ceph ignorent SIGTERM.
timeout -k 5 15 ceph -s >/dev/null 2>&1 || exit 0
echo "$NOW" > "$STAMP"

# Cap global 240 s : les appels python sont déjà bornés à 20 s chacun, le cap
# protège contre une pile d'appels lents (mon dégradé) — SIGKILL de secours.
timeout -k 5 240 python3 - <<'PY'
import json, subprocess, sys

def _cmd(*args):
    # Les appels passent '--format json' en UN argument (avec espace) : on
    # découpe chaque argument sur ses espaces pour obtenir argv réel
    # (ceph refuse '--format json' en argument unique → rc≠0 → tout vide).
    return ['ceph'] + [a for arg in args for a in arg.split()]

def jrun(*args):
    """Appel ceph --format json ; None si KO (section sautée)."""
    try:
        p = subprocess.run(_cmd(*args), capture_output=True, text=True, timeout=20)
        if p.returncode != 0:
            return None
        return json.loads(p.stdout)
    except Exception:
        return None

def run(*args):
    try:
        p = subprocess.run(_cmd(*args), capture_output=True, text=True, timeout=20)
        return p.stdout if p.returncode == 0 else None
    except Exception:
        return None

def esc_tag(v):
    return str(v).replace('\\', '\\\\').replace(',', '\\,').replace('=', '\\=').replace(' ', '\\ ')

def esc_str(v):
    return str(v).replace('\\', '\\\\').replace('"', '\\"')

out = []
# Tag « k » = index de ligne : deux lignes d'un même run portent des tags
# DISTINCTS → séries distinctes → aucune fusion même si Telegraf tronque le
# timestamp à la seconde (observé : champs ns écrasés en base). Anti-fusion
# robuste indépendamment de la précision d'écriture.
_K = [0]
def _k():
    _K[0] += 1
    return _K[0] - 1

# --- santé globale + checks + flags ------------------------------------------
st = jrun('-s', '--format json')
detail = jrun('health', 'detail', '--format json')
if isinstance(st, dict):
    health = st.get('health') if isinstance(st.get('health'), dict) else {}
    status = health.get('status') or ''
    checks = health.get('checks') if isinstance(health.get('checks'), list) else []
    # shape dict (cf. ProxMenux audit_checks_pve storage.ceph_health) :
    # {code: {severity, summary: {message}}} — acceptée en plus de la liste squid.
    if not checks and isinstance(health.get('checks'), dict):
        for code, body in health['checks'].items():
            if isinstance(body, dict):
                summ = body.get('summary')
                if isinstance(summ, dict):
                    summ = summ.get('message')
                checks.append({'code': code, 'severity': body.get('severity'),
                               'summary': summ if isinstance(summ, str) else ''})
    if isinstance(detail, dict):
        d_checks = (detail.get('health') or {}).get('checks') if isinstance(detail.get('health'), dict) else None
        if isinstance(d_checks, list) and d_checks:
            checks = d_checks
    usage_pct = None
    df = jrun('df', '--format json')
    if isinstance(df, dict):
        s = df.get('stats') if isinstance(df.get('stats'), dict) else {}
        tot = s.get('total_bytes') or 0
        used = tot - (s.get('total_avail_bytes') or 0) if tot else 0
        if tot:
            usage_pct = round(100.0 * used / tot, 1)
    pg_total = (st.get('pg') or {}).get('num_pgs') if isinstance(st.get('pg'), dict) else None
    if not pg_total and isinstance(st.get('pgmap'), dict):
        pg_total = st.get('pgmap').get('num_pgs')
    # comptage OSDs depuis osd dump (ceph -s n'a PAS de clé 'osd' sur ce build —
    # vérifié 2026-12-30 : clés = fsid/health/.../osdmap/pgmap/...)
    dump = jrun('osd', 'dump', '--format json')
    dump_osds = dump.get('osds') if isinstance(dump, dict) and isinstance(dump.get('osds'), list) else []
    dump_osds = [o for o in dump_osds if isinstance(o, dict)]
    n_osd_total = len(dump_osds)
    n_osd_in = len([o for o in dump_osds if o.get('in')])
    flags = dump.get('flags') if isinstance(dump, dict) and isinstance(dump.get('flags'), list) else []
    # NB : JAMAIS de champ string vide en line protocol — le parser Telegraf
    # rejette flags="" (« metric parse error: expected timestamp »). On
    # n'émet que les champs non vides.
    hf = []
    if status:
        hf.append('status="%s"' % esc_str(status))
    if flags:
        hf.append('flags="%s"' % esc_str(','.join(flags)))
    hf.append('osd_total=%di' % n_osd_total)
    hf.append('osd_in=%di' % n_osd_in)
    hf.append('osd_out=%di' % max(0, n_osd_total - n_osd_in))
    hf.append('pg_total=%di' % int(pg_total or 0))
    if usage_pct is not None:  # jamais de 'nan' : le parser 1.40 le rejette
        hf.append('usage_pct=%s' % usage_pct)
    out.append('ceph_health %s' % ','.join(hf))
    for c in checks:
        if not isinstance(c, dict):
            continue
        code = c.get('code') or 'unknown'
        sev = 'err' if str(c.get('severity', '')).upper() in ('ERR', 'HEALTH_ERR') else 'warn'
        cf = ['code="%s"' % esc_tag(code), 'severity="%s"' % sev]
        summ = c.get('summary') or ''
        if summ:
            cf.append('summary="%s"' % esc_str(summ))
        out.append('ceph_check,k=%d %s' % (_k(), ','.join(cf)))

# --- monitors ------------------------------------------------------------------
mon = jrun('mon', 'stat', '--format json')
if isinstance(mon, dict):
    # shape vérifiée 2026-12-30 : {"quorum":[{"rank":0,"name":"..."}],...}
    q = mon.get('quorum') if isinstance(mon.get('quorum'), list) else None
    if q is not None:
        for e in q:
            if isinstance(e, dict) and e.get('name'):
                out.append('ceph_mon,k=%d mon="%s",rank=%di,in_quorum=true' % (
                    _k(), esc_tag(e['name']), int(e.get('rank') or 0) + 1))
    else:
        for i, name in enumerate(mon.get('quorum_names') if isinstance(mon.get('quorum_names'), list) else []):
            out.append('ceph_mon,k=%d mon="%s",rank=%di,in_quorum=true' % (_k(), esc_tag(name), i + 1))

# --- OSDs (osd df : usage/poids · dump : up/in · tree : hôte · perf : latences) --
# NB : « ceph osd df » (pas « ceph df ») — seul osd df renvoie « nodes ».
dfn = jrun('osd', 'df', '--format json') or {}
dumo = jrun('osd', 'dump', '--format json') or {}
tree = jrun('osd', 'tree', '--format json') or {}
perf = jrun('osd', 'perf', '--format json')
perf_by = {}
if isinstance(perf, list):
    perf_by = {p.get('osd'): p for p in perf if isinstance(p, dict)}
elif isinstance(perf, dict):
    # certains builds renvoient un dict clé=valeur (ou {"osds": […]}) — on
    # accepte les deux formes sans supposer la shape.
    inner = perf.get('osds') if isinstance(perf.get('osds'), list) else None
    for k, v in (inner if inner is not None else perf.items()):
        if isinstance(v, dict):
            perf_by.setdefault(v.get('osd', k), v)
host_of = {}
def walk(n):
    for ch in n.get('children') or []:
        if not isinstance(ch, dict):
            continue
        if ch.get('type') == 'host':
            for oc in ch.get('children') or []:
                if isinstance(oc, dict):
                    host_of[oc.get('id')] = ch.get('name')
        walk(ch)
if isinstance(tree, dict):
    walk(tree)
osds_list = dumo.get('osds') if isinstance(dumo, dict) and isinstance(dumo.get('osds'), list) else []
upin = {o.get('osd'): (o.get('up'), o.get('in')) for o in osds_list if isinstance(o, dict)}
# NB : perf_by est déjà construit ci-dessus (forme liste/dict tolérée) —
# PAS de réassignment ici (version antérieure qui crashait sur le dict).
nodes = dfn.get('nodes') if isinstance(dfn, dict) and isinstance(dfn.get('nodes'), list) else []
for n in nodes:
    if not isinstance(n, dict):
        continue
    oid = n.get('id')
    if oid is None:
        continue
    used = n.get('used') or n.get('used_bytes')
    tot = n.get('kb') or n.get('total') or n.get('size') or n.get('av')
    # « ceph osd df » (squid) : clé « utilization » = % direct ; sinon calcul
    # used/total (formes anciennes : used/total, kb/av…).
    usage = None
    u = n.get('utilization')
    if isinstance(u, (int, float)):
        usage = round(float(u), 1)
    elif isinstance(used, (int, float)) and isinstance(tot, (int, float)) and tot:
        usage = round(100.0 * float(used) / float(tot), 1)
    up, ino = upin.get(oid, (None, None))
    st_state = 'in' if ino else 'out'
    pf = perf_by.get(oid) or {}
    fields = ['osd=%di' % oid]
    if usage is not None:
        fields.append('usage_pct=%s' % usage)
    w = n.get('weight') if isinstance(n.get('weight'), (int, float)) else n.get('reweight')
    if isinstance(w, (int, float)):
        fields.append('weight=%s' % w)
    fields.append('state="%s"' % st_state)
    if up is not None:
        fields.append('up=%s' % ('true' if up else 'false'))
    if pf.get('commit_latency_ms') is not None:
        fields.append('commit_ms=%s' % pf.get('commit_latency_ms'))
    if pf.get('apply_latency_ms') is not None:
        fields.append('apply_ms=%s' % pf.get('apply_latency_ms'))
    # NB : osd reste un CHAMP entier (colonne existante en base — un tag
    # « osd » entrerait en conflit de type). L'anti-fusion osd.0/osd.1 est
    # assurée par le timestamp ns unique ajouté à chaque ligne (bas de script).
    head = 'ceph_osd,k=%d,host=%s' % (_k(), esc_tag(host_of[oid])) if host_of.get(oid) else 'ceph_osd,k=%d' % _k()
    out.append('%s %s' % (head, ','.join(fields)))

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
        state = row.get('name') or row.get('state_name') or ''
        cnt = row.get('num') if row.get('num') is not None else row.get('count')
        if state and cnt is not None:
            out.append('ceph_pg,k=%d state="%s",count=%di' % (_k(), esc_tag(state), int(cnt)))

# --- pools (capacité/usage) --------------------------------------------------------
dfd = jrun('df', 'detail', '--format json')
if isinstance(dfd, dict):
    for p in (dfd.get('pools') if isinstance(dfd.get('pools'), list) else []):
        if not isinstance(p, dict):
            continue
        s = p.get('stats') or {}
        pname = p.get('name') or ''
        if not pname:
            continue
        used = s.get('bytes_used')
        tot = s.get('total_bytes')
        if tot is None and used is not None:
            tot = used + (s.get('max_avail') or 0)
        pct = round(100.0 * used / tot, 1) if (used is not None and tot) else None
        pf = ['pool="%s"' % esc_tag(pname)]
        if pct is not None:
            pf.append('used_pct=%s' % pct)
        pf.append('used_bytes=%d' % int(used or 0))
        pf.append('total_bytes=%d' % int(tot or 0))
        # objets + quotas (ceph df detail → pools[].stats) — champs conditionnels
        # (omis si absents/invalide, jamais nan) : pas de régression si la shape
        # du build diffère.
        objs = s.get('objects')
        if isinstance(objs, (int, float)):
            pf.append('objects=%d' % int(objs))
        qmo = s.get('quota_max_objects')
        if isinstance(qmo, (int, float)) and qmo > 0:
            pf.append('quota_max_objects=%d' % int(qmo))
        qmb = s.get('quota_max_bytes')
        if isinstance(qmb, (int, float)) and qmb > 0:
            pf.append('quota_max_bytes=%d' % int(qmb))
        out.append('ceph_pool,k=%d %s' % (_k(), ','.join(pf)))

# --- I/O clients par pool (échantillonné — pas de débit natif Ceph) ----------------
ios = jrun('osd', 'pool', 'stats', '--format json')
if isinstance(ios, list):
    for p in ios:
        if not isinstance(p, dict):
            continue
        cio = p.get('client_io') or {}
        name = p.get('pool_name') or p.get('name') or ''
        if not name:
            continue
        rd = cio.get('read_bytes_sec')
        wr = cio.get('write_bytes_sec')
        ops = cio.get('op_per_sec')
        if ops is None:
            ops = (cio.get('read_op_per_sec') or 0) + (cio.get('write_op_per_sec') or 0)
        iof = ['pool="%s"' % esc_tag(name)]
        if rd is not None:
            iof.append('read_bps=%s' % rd)
        if wr is not None:
            iof.append('write_bps=%s' % wr)
        if ops is not None:
            iof.append('ops=%s' % ops)
        if len(iof) > 1:
            out.append('ceph_io,k=%d %s' % (_k(), ','.join(iof)))

# --- réseaux configurés (public/cluster) ---------------------------------------------
for scope, key in (('public', 'public_network'), ('cluster', 'cluster_network')):
    v = run('config', 'get', 'mon', key)
    if v and v.strip():
        out.append('ceph_net,k=%d scope="%s",network="%s"' % (_k(), scope, esc_str(v.strip())))

# --- versions ------------------------------------------------------------------------
vers = jrun('versions', '--format json')
if isinstance(vers, dict):
    for comp, m in vers.items():
        if isinstance(m, dict) and m:
            out.append('ceph_ver,k=%d component="%s",version="%s"' % (_k(), esc_tag(comp), esc_str(next(iter(m)))))

# --- CephFS (si présent) / RGW (si détecté) --------------------------------------------
fsl = jrun('fs', 'ls', '--format json')
if isinstance(fsl, list):
    for f in fsl:
        if not isinstance(f, dict):
            continue
        fsname = f.get('name') or ''
        if fsname:
            out.append('ceph_fs,k=%d fs="%s",mds_count=0i' % (_k(), esc_tag(fsname)))
apps = jrun('osd', 'pool', 'application', 'ls', '--format json')
if isinstance(apps, list):
    if any(isinstance(a, dict) and 'rgw' in (a.get('enabled') or []) for a in apps):
        out.append('ceph_rgw present=1i')

print('\n'.join(out))
PY
EOS
  chmod 755 "$CEPH_SCRIPT"
  ok "script santé Ceph installé → $CEPH_SCRIPT ($(grep -m1 '^# VERSION:' "$CEPH_SCRIPT" | cut -d: -f2- | xargs))"
  # Auto-test immédiat : on exécute le script installé (throttle purgé) et on
  # affiche le résultat réel — évite qu'un script cassé/obsolète passe en
  # silencieux (les tables ceph_* n'arrivent jamais sans signal ici).
  CEPH_SELFTEST=$(mktemp)
  rm -f /var/tmp/prox4u-ceph.stamp
  if timeout 90 bash "$CEPH_SCRIPT" > "$CEPH_SELFTEST" 2>&1; then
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
  echo "[dry-run] installerait le script $CEPH_SCRIPT (santé cluster Ceph — issue #8)"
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
  plugins       : smart, sensors, zfs, systemd_units, ping, disk, diskio, mem, cpu, system, net, exec (dm_names, iface_mac, hw_info, quorum, reboot, updates, zpool, cve)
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

# ── Températures (lm-sensors) : CPU + disques ──
[[inputs.sensors]]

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

# ── Santé du cluster Ceph (tables ceph_* — issue GitHub #8) ──
# NB (heredoc config NON quoté) : JAMAIS de backticks ci-dessous — ils seraient
# exécutés comme substitution à la génération (vu 2026-12-30 : ceph nu qui
# bloque le déploiement). CLI ceph sur le nœud mon, throttle interne 60 s :
# santé + checks, monitors, OSDs, PGs, pools, I/O clients, réseaux, versions.
# Nœud sans Ceph → script silencieux (aucune table écrite). Timeout 30 s.
[[inputs.exec]]
  commands = ["/usr/local/lib/prox4u-telegraf-ceph.sh"]
  data_format = "influx"
  timeout = "30s"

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
  # La validation joue UN cycle complet de collecte (dont debsecan ~120 s au
  # premier run, ceph <1 s) : on la BORNE à 90 s pour que le déploiement ne
  # paraisse pas bloqué. timeout=124 → cycle lent, syntaxe présumée OK (une
  # erreur TOML sort en <1 s) → warning et poursuite ; échec rapide → rollback.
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
echo "      -d '{\"db\":\"raw\",\"q\":\"SELECT table_name FROM information_schema.tables WHERE table_name IN ('\''smart_device'\'','\''sensors'\'','\''zfs'\'','\''zpool'\'','\''systemd_units'\'','\''disk'\'','\''diskio'\'','\''cpu'\'','\''mem'\'','\''system'\'','\''dm_names'\'','\''net'\'','\''net_if_mac'\'','\''node_hardware'\'','\''quorum_detail'\'','\''reboot_pending'\'','\''security_updates'\'','\''node_cve'\'','\''cve_packages'\'')\"}'"
[[ $DRY_RUN -eq 1 ]] && echo "(--dry-run : service non démarré, config non écrite)"
