# Déploiement sur un nouveau serveur

Procédure bout-en-bout pour déployer l'application sur un serveur dédié, **hors infrastructure Proxmox**, sans git (transfert du kit `deploiement/` — l'application voyage dans son tarball) et sans interface graphique (comptes et tokens créés par commandes).

> English version: [DEPLOY.en.md](./DEPLOY.en.md)

> **Ce dossier `deploiement/` est le livrable de déploiement — tout y est, autonome. On déplace le dossier entier sur la cible et on déploie depuis lui** :
> - `DEPLOY.md` — cette procédure ;
> - `00-doctor.sh` — **préflight read-only** : « tout est-il prêt ? » (§0) ;
> - `03-docker-install.sh` — installe Docker + plugin compose sur un serveur neuf (idempotent) (§0/§1) ;
> - `22-wizard.sh` — **wizard d'onboarding** : un point d'entrée, 5 flux guidés (§0) ;
> - `10-proxmox-token.sh` — à exécuter **sur chaque serveur Proxmox** (§2) ;
> - `11-proxmox-topology.sh` — à exécuter **sur le serveur applicatif** : sonde topologie lecture seule + génération du bloc `topology` de `clusters.json` (§2.1) ;
> - `12-pbs-token.sh` — à exécuter **sur le serveur PBS** (Proxmox Backup Server) : compte + token API lecture seule, section `pbs` de `clusters.json` (§2.2) ;
> - `20-package-release.sh` — à exécuter **sur la machine de dev** pour produire le tarball dans `releases/` (§3) ;
> - `releases/prox4u-<date>.tar.gz` — **l'application elle-même** (produite par 20) ;
> - `30-env-setup.sh`, `40-tls-init.sh`, `50-influxdb-init.sh` — installation **sur le serveur applicatif**, numérotés dans l'ordre d'exécution, prennent le dossier d'installation en argument (§5) ;
> - `prox4u.service` — unit systemd du serveur applicatif (§8).

```
Serveur cible (app)                Serveurs Proxmox VE × N
┌─────────────────────────┐        ┌──────────────────┐
│ /opt/prox4u    │  API   │ pveum (token     │
│  app Node.js :8080      │◄──────►│ lecture seule)   │
│  InfluxDB Docker :8181  │  8006  └──────────────────┘
│  Explorer Docker :8888  │
└─────────────────────────┘
```

**Réseau** : sortant TCP **8006** depuis le serveur de l'app vers chaque Proxmox (API PVE) · **8007** vers le serveur PBS (si la section `pbs` de `clusters.json` est renseignée) · entrant TCP **8080** depuis les postes des utilisateurs.

---

## 0. Préflight & onboarding guidé (plan 72)

Deux entrées nouvelles pour un déploiement **greenfield** (serveur neuf, client n'ayant que
Proxmox et Centreon) — tout le reste de cette procédure inchangé.

### 0.1 Préflight read-only — `00-doctor.sh`

```bash
./deploiement/00-doctor.sh            # lisible (✅/⚠️/❌) — codes : 0 vert · 1 avertissements · 2 blocage
./deploiement/00-doctor.sh --json     # sortie machine · --quiet : avertissements/blocages seuls
```

**N'ÉCRIT RIEN** (GET/PING uniquement). 5 sections : système (node, pnpm, docker+compose,
conteneur InfluxDB healthy, DNS du domaine si Caddy déployé, port 8080, systemd, disque/RAM) ·
configuration (`.env` clés requises/CHANGE_ME, `clusters.json` champs+tokens+mots-clés
topologie, validation JSON de tous les stores `data/*.json` + configs racine, permissions
sensibles ≤ 600) · services (InfluxDB + token, API PVE par endpoint via `/cluster/resources`,
PBS — deux séparateurs d'auth essayés, service systemd) · **TLS : expiry du certificat à
J-30** (certificat app + certificat PKI client si `/etc/prox4u/tls/fullchain.pem`, contrôle
SAN) · **topologie vs API** (nœuds PVE absents de `clusters.json`) et **nœuds sans agent
Telegraf** (table `system` des 30 dernières minutes dans InfluxDB).

### 0.2 Bootstrap greenfield — Docker (`03-docker-install.sh`)

Le prérequis « Docker + compose » (§1) est désormais **installé automatiquement** sur un
serveur neuf : `sudo ./deploiement/03-docker-install.sh` (idempotent — skip si déjà présent,
apt/dnf/yum détectés, `--dry-run`, service activé, user au groupe docker). Hors-ligne : le
script s'arrête proprement et affiche la marche à suivre (paquets à déposer à la main).

### 0.3 Wizard — `22-wizard.sh` (5 flux)

```bash
./deploiement/22-wizard.sh            # menu texte · ou flux direct : install|cluster|nodes|tls|centreon
# options : --dry-run (affiche la chaîne sans exécuter) · --yes (confirme tout)
```

Orchestre les scripts de ce kit **avec confirmation par étape** — aucune logique métier
dupiquée, relançable (étapes déjà faites sautées) :

| Flux | Chaîne |
|---|---|
| `install` | doctor (bloquant si ❌) → 03 docker → 25 build → 30 env → 40 TLS auto-signé → `docker compose up -d influxdb` (+ attente *healthy*) → 50 token → install-service → vérif `/api/health` |
| `cluster` | guide 10 (root **sur le PVE**, scp+ssh) → upsert `clusters.json` (backup `.bak`, chmod 600) → 11 topologie → option PBS (12, root **sur le PBS**) → restart + vérif |
| `nodes` | 11 `--write` sur l'endpoint choisi → **commande Telegraf exacte à exécuter en root sur chaque nouveau nœud** (impossible à distance) → doctor (topologie + agents) |
| `tls` | résolution DNS du domaine interne (sinon : entrée à demander au client) → génération **clé + CSR** openssl (SAN `DNS:<domaine>`, la clé ne quitte **jamais** le serveur) → envoi du CSR à la PKI client → dépôt du cert signé (`/etc/prox4u/tls/fullchain.pem`) → expiry + SAN → reload Caddy si déployé |
| `centreon` | guide 70 (root **sur le central Centreon**) → config onglet admin « Centreon (NSCA) » → probe API REST (`X-AUTH-TOKEN`) |

**TLS public (PKI client)** : le domaine interne (ex. `prox4u.m6`) exclut l'ACME public —
le certificat est délivré **manuellement par la PKI du client** (flux `tls` ci-dessus).
Le reverse proxy Caddy (`42-tls-pki.sh`, lot 72 C) est **en attente** : serveur cible choisi
+ certificat client reçu. `40-tls-init.sh` (auto-signé) reste le repli labo/hors-ligne.

---

## 1. Prérequis du serveur cible

| Prérequis | Version | Installation |
|---|---|---|
| Node.js | ≥ 20 (imposé par `engines` de `package.json`) | paquet système recommandé (Nodesource) → `/usr/bin/node` |
| pnpm | ≥ 9 (épinglé 12.4.2 via `packageManager`) | `npm install -g pnpm` (ou `corepack enable`) |
| Docker + plugin compose | récent | `docker compose version` doit répondre — **ou `03-docker-install.sh` qui l'installe** (§0.2) |

## 2. Tokens Proxmox — par cluster, sans GUI

Sur **chaque** serveur Proxmox, en root. Le script est idempotent et s'auto-teste :

```bash
# depuis la machine de développement (le script est dans le kit) :
scp deploiement/10-proxmox-token.sh root@<pve>:/tmp/
ssh root@<pve> /tmp/10-proxmox-token.sh
```

Le script crée, par commandes `pveum` (aucune GUI) :

1. le rôle **« admin readonly » `Prox4uReader`** — lecture seule sur tout le datacenter : `DA.Read,DA.Audit,VM.Audit,VM.GuestAgent.Audit,Sys.Audit,SDA.Audit,SDI.Audit,SN.Audit`. Le `DA.Read` est la clé : `/cluster/resources`, `/cluster/status`, `/nodes`, `/pools` et `/storage` l'exigent — le rôle prédéfini `PVEAuditor` n'inclut que des privilèges *Audit* (pas `DA.Read`) → un token `PVEAuditor` renvoie **401** sur `/cluster/resources`. Reprise du rôle historique `ManagerReader`, calibré sur les endpoints de l'app — voir encadré ci-dessous ;
2. l'utilisateur dédié **`prox4u@pve`** (indépendant de LDAP/AD, révocable seul) ;
3. le **token API** `prox4u` + droits sur tout le datacenter (le rôle accordé par `acl modify` — voir piège ci-dessous) ;
4. un **auto-test** (`GET /cluster/resources` + `/nodes/<n>/status` + `agent/get-fsinfo` sur une VM QEMU en cours d'exécution) qui confirme que les droits suffisent.

> Les PVE déjà déployés avec le compte historique `manager@pve` **conservent leur compte** (pas de migration) — `clusters.json` référence le compte par endpoint.

> **Accorder les droits à un user de monitoring existant** (ex. `supervision@pam`, déjà utilisé dans `.env`/`clusters.json`) : le user doit avoir le rôle **`Prox4uReader`** (lecture seule datacenter, `DA.Read` inclus) :
>
> ```bash
> pveum acl modify / --user supervision@pam --roles Prox4uReader
> ```
>
> Si tu utilises **ton propre rôle** (pas `Prox4uReader`), vérifie qu'il inclut au minimum **`DA.Read`** (liste des nœuds/VMs — sans lui, `/cluster/resources` renvoie 401 avec un token) **et** `VM.GuestAgent.Audit` (occupation disque QEMU) — sinon l'inventaire se vide ou le disque QEMU ne se remplit pas :
>
> ```bash
> pveum role modify <TonRole> --privs "DA.Read,DA.Audit,VM.Audit,VM.GuestAgent.Audit,Sys.Audit,SDA.Audit,SDI.Audit,SN.Audit"
> pveum acl modify / --user supervision@pam --roles <TonRole>
> ```

La valeur du token est affichée **une seule fois** — le script affiche un **bloc `clusters.json` prêt à coller** (id/nom/URL de l'endpoint **auto-détectés** : nom du cluster PVE, IP hôte) ; avec `--write-clusters <fichier>`, il écrit/fusionne directement le fichier (upsert par id d'endpoint, `chmod 600`, jamais de placeholder) :

```
"user"       : "prox4u@pve"
"tokenId"    : "prox4u"
"tokenValue" : "<valeur>"
```

Variables optionnelles du script : `PVE_APP_USER` (défaut `prox4u@pve`), `PVE_TOKEN_ID` (défaut `prox4u`), `PVE_COMMENT`, `PVE_TOKEN_VALUE` (re-valider un token **existant sans rotation** — sa valeur n'est pas re-consultable), `PVE_URL` / `PVE_ENDPOINT_ID` / `PVE_ENDPOINT_NAME` (identité de l'endpoint dans `clusters.json`). Mode d'aperçu : `./deploiement/10-proxmox-token.sh --dry-run`.

> ### Occupation disque réelle des VMs QEMU — agent invité
>
> Le RRD Proxmox `disk` ne mesure l'usage disque **que des conteneurs LXC** ; pour les **VMs QEMU il vaut 0** (PVE n'agrège l'usage disque QEMU qu'au niveau du datastore, jamais par VM). L'app lit donc l'occupation disque réelle des QEMU via l'**agent invité** (`qemu-guest-agent`) :
>
> - **Endpoint** : `GET /nodes/{n}/qemu/{vmid}/agent/get-fsinfo` — renvoie **un filesystem par partition** (point de montage + périphérique + `used-bytes`/`total-bytes`). Seuls les fs rattachés à un disque VM (champ `disk` non vide) sont retenus. Les vrais montages réseau (NFS/CIFS) n'ont pas de champ `disk` → automatiquement exclus.
> - **Graphe par partition** : l'onglet Monitor affiche **un graphe par filesystem** (ex. `/` sur `sda1`, `/NFS` sur `sda6`) — espace utilisé + taille du fs (allocation de la partition), avec légende. Les données sont stockées dans la mesure InfluxDB `vm_fs` (une série par point de montage) + un agrégat total dans `vm_metrics` (`disk_bytes`/`disk_alloc_bytes`).
> - **Privilège requis** : `VM.GuestAgent.Audit` **uniquement** (lecture agent). **Pas besoin** de `VM.GuestAgent.Unrestricted` (c'est le privilège d'exécution de commandes dans le guest, inutilisé ici). Le kit l'accorde via le rôle `Prox4uReader` (inclus dans la liste des privilèges).
> - **Fréquence** : l'agent est interrogé **au plus toutes les 5 min** par VM (throttle côté poller) — l'usage disque change lentement, inutile de le relancer à chaque tick de 5 s.
> - **LXC** : pas d'agent — un seul filesystem rootfs, usage venu du champ `disk` (utilisé) / `maxdisk` (alloué) de `/cluster/resources`, déjà réel.
> - **Si l'agent est absent / VM arrêtée / PVE sans l'endpoint** : le champ est simplement omis (le graphe « démarre plus tard », comme l'I/O) — aucune erreur.
>
> **⚠️ Contrainte PVE 9.1.1** : sur cette build, les endpoints REST agent `agent/fs-info` (« not implemented ») et `agent/exec` (HTTP 596 « Broken pipe ») sont **cassés** — seul **`agent/get-fsinfo`** fonctionne. C'est pour cela que l'app utilise `get-fsinfo` (et non `fs-info`/`exec`). Sur les versions où `agent/exec` fonctionne, rien ne change côté app.
>
> **⚠️ Piège `pveum acl modify`** : `pveum acl modify <path> --user <u> --roles <R>` **REMPLACE** les rôles de l'utilisateur sur ce path. Lancer `pveum acl modify /vms --user prox4u@pve --roles <R>` avec un `<R>` qui n'inclut **pas** `VM.Audit` **supprime** le droit de liste des VMs → `/cluster/resources` ne renvoie plus aucune VM → **inventaire vide**. C'est pourquoi le script passe **le rôle complet en une seule commande** (`--roles Prox4uReader`). Pour ajouter un droit sans casser la lecture : soit le rôle inclut déjà `VM.Audit` (cas de `Prox4uReader`), soit utiliser l'ACL additive `pveum acl add <path> --user <u> --roles <R>` (qui **ajoute** un path/rôle sans remplacer).

### 2.1 Sonde topologie — lecture seule (`11-proxmox-topology.sh`)

Une fois le token créé, ce script **sonde** l'endpoint (100 % lecture seule — `GET` uniquement, aucun `pveum`, pas de root, pas de rotation de token) et **génère/met à jour le bloc `topology`** de `clusters.json` (PRA). À exécuter depuis le **serveur de l'app** (pas un nœud Proxmox), piloté par `clusters.json` — **menu texte** pour choisir le cluster (multi-endpoints en prod) :

```bash
# serveur de l'app (user prox4u, /opt/prox4u) :
deploiement/11-proxmox-topology.sh                          # menu texte : choisir l'endpoint
deploiement/11-proxmox-topology.sh --endpoint VM-REC-46     # non interactif (cron, runbook)
deploiement/11-proxmox-topology.sh --endpoint VM-REC-46 --emit    # bloc topology prêt à coller
deploiement/11-proxmox-topology.sh --endpoint VM-REC-46 --write  # écrit dans clusters.json
deploiement/11-proxmox-topology.sh --endpoint VM-REC-46 --json   # sortie machine
```

Le rapport affiche : **accès** (API + token, + version PVE si l'endpoint `/version` est accessible — check *soft*, certaines PVE renvoient 401 sur `/version` même avec un token valide sans bloquer le script), **cluster** (nom, quorum), **nœuds** (nom · IP · état/maintenance · VMs/CTs · comment PVE), **stockages partagés** (capacité/utilisé), et la **cohérence avec `clusters.json`** (nœuds API manquants, nœuds obsolètes, `A_CHANGER` restants, dérive IP/URL). Les **nœuds quorum** (0 VM + 0 CT) sont détectés et marqués — témoins sans capacité d'absorption (s'ils sont dans un bâtiment séparé, le PRA du site principal sera `crit` — comportement attendu).

`--write` ne touche **que le champ `topology`** de l'endpoint sélectionné (jamais `user`/`token`/`url`), avec backup `clusters.json.bak` et `chmod 600`. Fusion prudente : les valeurs réelles existantes ne sont **jamais** écrasées (ordre : valeur existante ≠ `A_CHANGER` → comment PVE du nœud → mot-clé `A_CHANGER`).

Codes de sortie : `0` = OK · `1` = erreur dure (fichier, API, token) · `2` = dérive ou `A_CHANGER` restant (cron-able).

### 2.2 Token PBS — Proxmox Backup Server (`12-pbs-token.sh`)

Si un **Proxmox Backup Server** est supervisé (section `pbs` de `clusters.json`), ce script s'exécute **en root sur le serveur PBS** (miroir de `10-proxmox-token.sh`, idempotent, auto-test). Il crée, par commandes `proxmox-backup-manager` (aucune GUI) :

1. l'utilisateur dédié **`prox4u@pbs`** (realm local PBS, sans mot de passe — token uniquement) ;
2. le **token API** `prox4u` — valeur affichée **une seule fois** (UUID non re-consultable) ;
3. les **ACL lecture seule** — PBS n'accepte que des rôles built-in : `Audit` sur `/` (liste des tâches, statut) + `DatastoreAudit` sur `/datastore` (datastores, capacity, contenu des snapshots, jobs — **sans** lecture des données de backup). Aucun privilège d'écriture. Les ACL sont posées sur l'utilisateur **et** sur le token (« API tokens require their own ACL entries ») ;
4. un **auto-test** avec le nouveau token (`GET /admin/datastore` + `/<store>/status` + `/nodes/localhost/tasks` + les endpoints jobs `/admin/prune` `/admin/sync` `/admin/verify` `/status/datastore-usage`, et une écriture tentée qui doit renvoyer **403** — preuve de la posture lecture seule). L'en-tête d'auth est `Authorization: PBSAPIToken <tokenid><séparateur><secret>` — la doc PBS indique `:` comme séparateur, la convention PVE est `=` : le script essaie les deux et retient celui qui répond 200.

```bash
# depuis la machine de développement (le script est dans le kit) :
scp deploiement/12-pbs-token.sh root@<pbs>:/tmp/
ssh root@<pbs> /tmp/12-pbs-token.sh
```

Le script affiche un **bloc `clusters.json` prêt à coller** (id/nom/URL auto-détectés) ; avec `--write-clusters <fichier>`, il fusionne la section `pbs` directement (upsert par id, `chmod 600`, jamais de placeholder — les clés `endpoints`/`default` ne sont jamais touchées). Variables optionnelles : `PBS_APP_USER` (défaut `prox4u@pbs`), `PBS_TOKEN_ID` (défaut `prox4u`), `PBS_COMMENT`, `PBS_TOKEN_VALUE` (re-valider un token existant sans rotation), `PBS_URL` / `PBS_ID` / `PBS_NAME`. Aperçu : `./deploiement/12-pbs-token.sh --dry-run`.

Rotation : `proxmox-backup-manager user delete-token prox4u@pbs prox4u && proxmox-backup-manager user generate-token prox4u@pbs prox4u` puis relancer le script avec `PBS_TOKEN_VALUE=<valeur>` (ou recoller le bloc affiché).

## 3. Obtenir le code

Utilisateur dédié à la cible (commun aux deux voies) :

```bash
sudo useradd -r -s /usr/sbin/nologin proxmox
```

**Voie principale — git** (le dépôt est autonome : source + kit de déploiement + templates, aucun tarball nécessaire) :

```bash
sudo mkdir -p /opt/prox4u
sudo git clone https://git.prox4u.com/prox4u/prox4u.git /opt/prox4u
# ou le mirror public : https://github.com/prox4u/prox4u.git
```

**Alternative — tarball** (pas de git sur la cible) : le dossier `deploiement/` est
**autonome** (procédure + scripts + tarball de l'application + unit systemd) : on déplace
**tout le dossier**, rien d'autre.

```bash
# machine de développement :
./deploiement/20-package-release.sh    # build + deploiement/releases/prox4u-<date>.tar.gz

# on déplace le kit entier sur la cible :
scp -r deploiement root@<cible>:/tmp/
```

Le tarball (dans `deploiement/releases/`) contient source + `dist/` pré-buildé ; il n'a aucun secret (`.env`, `clusters.json`, `data/`, `logs/` sont hors paquet — garde-fou intégré au script).

## 4. Installation de l'application

**Voie git** (principale) — build sur la cible :

```bash
cd /opt/prox4u
sudo ./deploiement/25-build.sh       # pnpm install (complet) + build shared → server → web
sudo chown -R proxmox:proxmox /opt/prox4u
```

**Voie tarball** (alternative — `dist/` pré-buildé) :

```bash
# serveur cible, depuis le kit :
cd /tmp/deploiement
sudo mkdir -p /opt/prox4u
sudo tar -xzf releases/prox4u-*.tar.gz -C /opt/prox4u
cd /opt/prox4u
pnpm install --prod                  # dépendances runtime uniquement (dist est pré-buildé)
sudo chown -R proxmox:proxmox /opt/prox4u
```

Un utilisateur unique porte l'app **et** les données : le conteneur InfluxDB tournera avec le même uid/gid (§5), ce qui évite tout conflit de permissions sur `data/`.

## 5. Configuration locale

Les scripts sont **numérotés dans l'ordre d'exécution** — les lancer un par un, **depuis le kit**, avec le dossier d'installation en argument :

```bash
cd /tmp/deploiement

# .env : créé depuis le template, INFLUX_UID/GID (uid/gid de l'user proxmox),
# EXPLORER_SESSION_KEY et AUDIT_HMAC_KEY (signature du journal d'audit admin,
# issue #15 — jamais écrasée si déjà présente) sont remplis automatiquement :
./30-env-setup.sh /opt/prox4u proxmox

# certificats auto-signés (app + InfluxDB) — ajouter le SAN si accès distant :
TLS_SAN_EXTRA="IP:<ip-du-serveur-app>" ./40-tls-init.sh /opt/prox4u

# token admin InfluxDB (met à jour .env automatiquement) :
./50-influxdb-init.sh /opt/prox4u

# ownership des données pour le conteneur non-root :
# (data/ est créé par 30-env-setup.sh s'il est absent — clone git vierge)
sudo chown -R proxmox:proxmox /opt/prox4u/data
```

> L'argument dossier est optionnel : depuis l'arborescence installée (`/opt/prox4u/deploiement/…`), les scripts opèrent sur leur dossier parent par défaut.

Seule vérification manuelle restante dans `.env` : confirmer `TLS_KEY` / `TLS_CERT` / `INFLUX_CA_CERT` / `INFLUX_URL` (déjà pré-remplis avec les bonnes valeurs).

> Le SAN est important : les navigateurs des utilisateurs accèdent à l'app via l'IP/hostname du serveur (pas `localhost`) — sans SAN correspondant, le navigateur refuse le certificat.

**InfluxDB : deux bases, créées et consolidées automatiquement** — `raw` (toutes les métriques brutes, rétention 31 j) et `consolidated` (métriques consolidées 5 min, rétention **infinie**, pour l'historique long terme). Les deux sont créées au démarrage de l'app ; le consolidateur tourne toutes les 5 min (reprise après arrêt via `data/consolidation-state.json`, backfill par tranches d'un jour après un long arrêt) ; la lecture bascule automatiquement sur `consolidated` pour les longues périodes. Repli RRD Proxmox si InfluxDB est indisponible.

### InfluxDB 3 Core — limites et gestion (cible 500 VMs 24/7)

InfluxDB 3 Core a des limites dures (5 bases / 2000 tables / 500 colonnes — sans impact ici)
et des limites de **temps** qui comptent : `--query-file-limit` (défaut 432 fichiers = 72 h ;
1 fichier Parquet / table / bloc de 10 min), **pas de compaction**, **pas de DELETE**,
rétention **immuable**. L'app gère ces manques sans dépendance (détail :
`docs/plan-limites-influxdb3.md`) :

- **Backpressure d'écriture** : file dimensionnée (`INFLUX_QUEUE_MAX`, défaut 20 000) +
  lots plus gros (`INFLUX_FLUSH_MAX_LINES`, défaut 1 000) + dead-letter après
  `INFLUX_FLUSH_MAX_RETRIES` (défaut 3) échecs consécutifs. Compteurs d'abandon exposés
  dans `/api/health` (section `influx`) + alertes.
- **Requêtes long terme chunkées** : les fenêtres > ~69 j sont découpées en tranches de
  `INFLUX_QUERY_CHUNK_DAYS` (défaut 30 j = 4 320 fichiers < `INFLUX_QUERY_FILE_LIMIT`) —
  la vue « 1 an » des historiques capteurs/SMART fonctionne.
- **Auto-monitoring** : `GET /api/influxdb` (état, compteurs d'écriture, stats lecture,
  headroom fichiers) + self-telemetry `influxdb_self` (1 ligne/tick) + alertes
  `influxdb-down` / `influxdb-write-drops` / `influxdb-file-limit`.
- **Archivage** : un archiver exporte `consolidated` au-delà de `INFLUX_ARCHIVE_AGE_DAYS`
  (défaut 90 j) vers des CSV (1 fichier / table / jour) dans `INFLUX_ARCHIVE_DIR`
  (défaut `data/influx-archive/`), toutes les `INFLUX_ARCHIVE_INTERVAL_HOURS` (défaut 6 h),
  avec reprise d'état (`data/archive-state.json`).
- **Sauvegardes** : `POST /api/influxdb/actions/database/backup` crée un ZIP persistant
  (1 CSV/table + manifeste) dans `INFLUX_BACKUP_DIR` (défaut `data/influx-backups/`),
  restaurable via `database/restore` (réinjection line-protocol) ; `database/drop` accepte
  `backup: true` (sauvegarde préalable obligatoire). Téléchargeable depuis l'UI
  (`GET /api/influxdb/actions/download?file=backup-*.zip`).
- **Module « InfluxDB » (vision + action)** : page `/influxdb` (KPIs, graphiques 24 h/7 j/30 j,
  bases, archivage, sauvegardes) + widget de la vue d'ensemble. Les **actions** (flush, archivage,
  sauvegarde/restauration de bases, recréation/suppression de bases et tables —
  `POST /api/influxdb/actions/*`) sont réservées
  au rôle admin **ou** aux membres des groupes `INFLUX_ACTION_GROUPS` (défaut
  `Administrateurs,Exploitations`, noms séparés par `,` ; vide = admin seul). Chaque action
  est tracée dans l'audit admin (`influxdb.action`). Détail : `docs/plan-module-influxdb.md`.

**Stratégie de rétention** :

| Niveau | Rétention | Mécanisme |
|---|---|---|
| `raw` | 31 j | purge native InfluxDB (rétention immuable à la création) |
| `consolidated` | ∞ (surveillée) | buckets 5/15 min ; headroom fichiers suivi via `/api/influxdb` |
| `data/influx-archive/` | au-delà de 90 j | export CSV interrogeable hors InfluxDB (DuckDB/Excel) |

> Si la croissance de `consolidated` (∞) devient critique : la recréer à rétention finie
> (ex. 2 ans) — bouton « Recréer une base » du module InfluxDB (réservé aux groupes
> `INFLUX_ACTION_GROUPS`) — et s'appuyer sur l'archive CSV pour l'au-delà.

## 6. Endpoints surveillés

> **UI (plan 73)** : l'onglet admin **« Serveurs surveillés »** (/admin) fait ce collage
> depuis l'interface — CRUD `clusters.json` (endpoints + PBS + topologie), tokens en
> **écriture-seule** (jamais relus), bouton **Tester** (sonde lecture seule), **Sonder PVE**
> (pré-remplit la topologie), **Appliquer sans redémarrage** (rechargement à chaud du
> poller). Les scripts CLI ci-dessous restent la voie hors-UI / bootstrap.

```bash
cd /opt/prox4u
cp clusters.example.json clusters.json    # remplir un bloc par cluster (§2)
chmod 600 clusters.json
```

- **`clusters.json` → `topology` (recommandé)** : topologie physique par endpoint — la liste des nœuds du cluster + `site` / `batiment` / `salle` de chacun. Les **sites PRA en sont dérivés** (groupement par site + bâtiment). `10-proxmox-token.sh` auto-détecte les nœuds (API PVE `/cluster/nodes`) et questionne la localisation (raccourci « même endroit pour tous », ou env `PVE_SITE` / `PVE_BATIMENT` / `PVE_SALLE` en non interactif) — le bloc `clusters.json` qu'il émet inclut déjà `topology`. **Le `comment` PVE de chaque nœud (`GET /nodes/{n}` → `comment`, posé via `pvesh set /nodes/<nœud> -comment "Site X / Bâtiment Y / Salle Z"`) est lu et sert de valeur par défaut du prompt** : découpé sur « / », « - » ou « , » (espacés) → `site`/`batiment`/`salle` ; valeur simple → `site` ; absent → mot-clé `SITE_A_CHANGER` / `BATIMENT_A_CHANGER` / `SALLE_A_CHANGER`. Validez à vide → la valeur par défaut affichée est écrite ; si c'est un mot-clé, l'app **avertit au démarrage** de le corriger (modifiable par la suite dans `clusters.json` + restart).

  | Champ | Type | Rôle |
  |---|---|---|
  | `topology.nodes[].name` | string | Nom du nœud PVE (hostname, tel que dans Proxmox). |
  | `topology.nodes[].url` | string (optionnel) | URL API du nœud (`https://<ip>:<port>`) — **failover cold-start** : l'app initialise sa liste de bascule avec ces URL au démarrage (si le nœud primaire est HS au boot, elle bascule sur un nœud valide sans avoir fait de poll réussi). Émise automatiquement par `10-proxmox-token.sh` (IP lue dans `/cluster/resources`). |
  | `topology.nodes[].site` | string | Site (lieu physique). |
  | `topology.nodes[].batiment` | string | Bâtiment — **unité PRA** (incendie, coupure électrique). |
  | `topology.nodes[].salle` | string | Salle (informationnel — non utilisée par le PRA). |

  **Exemple** (`clusters.example.json`) :
  ```json
  "topology": {
    "nodes": [
      { "name": "pve-node1", "url": "https://192.168.1.80:8006", "site": "Site principal", "batiment": "A", "salle": "S10" },
      { "name": "pve-node2", "url": "https://192.168.1.81:8006", "site": "Site principal", "batiment": "A", "salle": "S10" },
      { "name": "pve-node3", "url": "https://192.168.1.82:8006", "site": "Site principal", "batiment": "B", "salle": "S20" }
    ]
  }
  ```

  **Règles** :
  - Le template `clusters.example.json` contient des **mots-clés à remplacer** (`SITE_A_CHANGER`, `BATIMENT_A_CHANGER`, `SALLE_A_CHANGER`) + les noms de nœuds réels (tels que dans Proxmox) ; l'app **avertit au démarrage** si des mots-clés restent non remplis.
  - Le **PRA ne se calcule que si les nœuds sont répartis sur ≥ 2 bâtiments** (tous les nœuds dans le même bâtiment → `na` — « même endroit → pas de PRA »).
  - Les salles d'un même bâtiment partagent le risque (incendie, coupure) : le groupement PRA se fait au niveau **bâtiment**, pas salle.
  - Le **PRA global** (cross-endpoints) réutilise la même dérivation : si un bâtiment tombe, les autres bâtiments de **tous** les endpoints peuvent absorber (prérequis : stockage identique d'un site à l'autre — le disque est exclu du calcul).
  - **Failover API** : si le nœud de l'URL primaire est HS, l'app bascule sur les autres nœuds du cluster (même token, valable cluster-wide) — les `url` de la topologie rendent cette bascule possible **dès le démarrage** (cold-start) ; la découverte runtime (IPs de `/cluster/status`) complète la liste à chaque poll. L'UI affiche un badge « API via \<hôte\> » quand elle tourne via un nœud de repli.
  - Après modification de `clusters.json` → **restart** de l'application.

- **`sites.json`** (repli legacy, modèle `sites.example.json`) : mapping nœuds → bâtiments, utilisé **uniquement pour les endpoints sans `topology` dans `clusters.json`** (rétro-compat). Chaque site (bâtiment) se rattache à un endpoint via le champ `endpoint`.

  | Champ | Type | Rôle |
  |---|---|---|
  | `id` | string | Identifiant stable (slug) du site — utilisé dans les URLs, le tag InfluxDB et l'id de site du PRA. |
  | `name` | string | Nom d'affichage (le bâtiment). |
  | `endpoint` | string | Id de l'endpoint rattaché (cf. `clusters.json`). **Omis = par défaut** (le site s'applique à tous les endpoints). |
  | `nodes` | string[] | Noms des nœuds PVE appartenant à ce bâtiment (tels que dans Proxmox). |

  **Exemple** (`sites.example.json`) :
  ```json
  {
    "sites": [
      { "id": "batiment-a", "name": "Bâtiment A — datacenter", "endpoint": "cluster-prod", "nodes": ["pve-node1", "pve-node2"] },
      { "id": "batiment-b", "name": "Bâtiment B — annexe", "endpoint": "cluster-prod", "nodes": ["pve-node3"] },
      { "id": "site-agence", "name": "Site agence", "endpoint": "cluster-agence", "nodes": ["pve-agence1"] }
    ]
  }
  ```

  **Règles** :
  - **Mapper tous les nœuds** vers un bâtiment : un nœud non mappé apparaît dans l'encart « nœuds non mappés » de l'UI et n'est **pas couvert par le PRA**.
  - Le **PRA ne se calcule que si les nœuds sont répartis sur ≥ 2 sites** (cluster mono-nœud, ou tous les nœuds sur le même site → `na`).
  - Après modification de `sites.json` → **restart** de l'application.

- **`overcommit.json`** (déjà dans le paquet) : seuils de surallocation + code couleur d'usage ; défauts sains fournis, ajustable à chaud (hot-reload, pas de restart).

- **`health.json`** (déjà dans le paquet, modèle `health.example.json`) : **seuils + pénalités du Health Score et du PRA** ; défauts sains fournis, **ajustable à chaud (hot-reload, pas de restart)**. Fichier optionnel — absent → défauts intégrés.

  | Bloc | Champs | Rôle |
  |---|---|---|
  | `thresholds` | `warn`, `crit` | Usage CPU/RAM cluster : ≥ `warn` → pénalité warn, > `crit` → pénalité crit (%). |
  | | `praWarn`, `praCrit` | Absorption PRA : ≥ `praWarn` → warn, > `praCrit` → crit (%). |
  | | `healthNominal`, `healthDegraded` | Libellé du score : ≥ nominal → Nominal, ≥ degraded → Dégradé, sinon Critique. |
  | `penalties` | `nodeDown`, `quorumLost`, `qdeviceDown`, `cpuCrit`/`cpuWarn`, `ramCrit`/`ramWarn`, `diskCrit`/`diskWarn`, `praCrit`/`praWarn` | Points retirés à 100 pour chaque motif de pénalité. |

  **Règles** : `crit ≥ warn`, `praCrit ≥ praWarn`, `healthNominal ≥ healthDegraded` (validé au chargement). Après modification → **appliqué au tick suivant, sans restart**.

- **`audit.json`** (déjà dans le paquet, modèle `audit.example.json`) : **checks du score de configuration** (module Audit / best-practices) ; défauts sains fournis, **ajustable à chaud (hot-reload, pas de restart)**. Fichier optionnel — absent → défauts intégrés.

  | Bloc | Champs | Rôle |
  |---|---|---|
  | `penalties` | `crit`, `warn`, `info` | Points retirés à 100 par constat de chaque sévérité. |
  | `labelNominal`, `labelDegraded` | — | Libellé du score : ≥ nominal → Conforme, ≥ degraded → À améliorer, sinon À revoir. |
  | `checks` | un bloc par check (`enabled` + seuils) | Activer/désactiver chaque check + ajuster ses seuils (ex. `stuck_snapshots.maxAgeDays`, `disk_service_life.warnPct`/`critPct`, `zfs_arc_max.maxPctOfRam`). |

  **Règles** : chaque check peut être désactivé (`"enabled": false`) ; les seuils n'ont d'effet que si le check est activé. Après modification → **appliqué au tick suivant, sans restart**. Le catalogue complet des checks (pourquoi / comment / seuils) est dans le skill `audit`.

### 6.1 Vérification TLS des API Proxmox (`caFile`) — recommandé

Par défaut (`TLS_REJECT_UNAUTHORIZED=false`), Prox4u **accepte les certificats auto-signés des API Proxmox sans les vérifier** : un attaquant positionné sur le réseau entre les deux serveurs (MITM) pourrait se faire passer pour le nœud PVE et **récupérer le token PVEAPIToken** (accès complet au cluster). L'app **avertit au démarrage** quels endpoints ne sont pas vérifiés.

La parade, par endpoint : le **`caFile`** dans `clusters.json` — le PEM de l'autorité qui a signé le certificat de l'API PVE (le **CA racine du cluster**, partagé par tous les nœuds : `/etc/pve/pve-root-ca.pem` sur n'importe quel nœud). Un `caFile` posé → **la vérification TLS est activée pour ce endpoint automatiquement**, même sans toucher au `.env`.

```bash
cd /opt/prox4u
./deploiement/41-tls-pve-ca.sh --dry-run     # affiche les actions (tout le parc)
./deploiement/41-tls-pve-ca.sh               # tous les endpoints
./deploiement/41-tls-pve-ca.sh mon-cluster   # sélection d'endpoints (ids clusters.json)
```

Pour chaque endpoint, le script :
1. **récupère le CA** par ssh (`ssh root@<nœud> cat /etc/pve/pve-root-ca.pem`) → `certs/pve-<id>.pem` (chmod 600) ;
2. **le vérifie** contre le certificat réellement présenté par l'API (`openssl s_client … -CAfile …`) — un mauvais CA fait **échouer** le endpoint (clusters.json non patché) ;
3. **patche `clusters.json`** (`caFile` ajouté, sauvegarde `clusters.json.bak-<horodatage>` avant).

**Repli manuel** (ssh non configuré) : copier `/etc/pve/pve-root-ca.pem` d'un nœud PVE (shell web PVE, `scp`…) vers `certs/pve-<id>.pem`, puis relancer le script (il détecte le fichier, vérifie et patche) — ou `--pem <id>=<fichier>`.

**Au redémarrage**, pour chaque endpoint avec `caFile` : le CA est lu et validé ; fichier absent ou PEM invalide → **erreur explicite au démarrage** (pas d'échec TLS silencieux au premier poll).

**Bascule globale (imposition à tout le parc)** : une fois **tous** les endpoints pourvus de `caFile`, mettre `TLS_REJECT_UNAUTHORIZED=true` dans `.env` et redémarrer. Le serveur **refuse alors de démarrer** si un endpoint n'a pas de `caFile` (erreur listant les concernés) — la vérification ne peut pas régresser silencieusement. Aucun développement requis pour cette bascule.

### 6.2 Périmètre global, situation physique, backup partagé (plan 21)

La vue d'ensemble v5 expose un **périmètre global** (clusters en multi-sélection +
site + environnement) appliqué à TOUS les widgets, partageable par URL
(`?scope=`) et mémorisé par utilisateur. Trois champs add-only dans
`clusters.json` (tous **optionnels** — rétro-compatibles) :

- **`env`** (par endpoint) : environnement (`prod`, `lab`…) — facet du périmètre ;
- **`topology`** (par endpoint — sonde §2.1) : localisation physique des nœuds
  (`site` / `batiment` / `salle`) — facet site, PRA par cluster et carte «
  Situation physique » (site → bâtiment → salle). Les nœuds absents de la
  topologie vont au bucket « non mappés » (filet de sécurité PRA) ;
- **`serves` / `shares`** (entrées de la section `pbs`) : clusters couverts par
  le serveur de sauvegarde + part de capacité de restauration par cluster (%).
  Un serveur couvrant ≥ 2 clusters est signalé **partagé** (risque corrélé) ;
  les parts bornent la capacité de restauration visible de chaque cluster (pas
  de double-comptage). Note : l'absorption PRA CPU/RAM reste **intra-cluster**
  (le disque est exclu du calcul PRA — un serveur backup n'ajoute pas de
  CPU/RAM) ; les sites/bâtiments partagés entre ≥ 2 endpoints sont signalés
  (risque corrélé : la perte d'un bâtiment touche plusieurs clusters).

## 7. Démarrage + vérification

```bash
cd /opt/prox4u
./up.sh                                # InfluxDB (Docker) + Explorer + application (build dist — §4)
curl -k https://localhost:8080/api/health
docker compose ps                      # influxdb → "healthy"
tail -n 50 logs/server.log
```

Vérifications attendues :

- `/api/health` → `200` ;
- `docker compose ps` → conteneur InfluxDB **healthy** ;
- `logs/server.log` → ligne `InfluxDB prêt : bases raw (31 j) + consolidated (∞)` (ou « repli RRD » si InfluxDB désactivé) ;
- navigateur sur `https://<ip-du-serveur>:8080` (certificat auto-signé : accepter l'exception) → badge **LIVE**, endpoints listés dans la sidebar, Health Score calculé ;
- `logs/server.log` : un tick par endpoint sans erreur d'authentification PVE.

> Le port API InfluxDB 8181 est lié **localhost + `INFLUX_LAN_BIND`** (l'app se connecte en local via 127.0.0.1). `INFLUX_LAN_BIND` est auto-rempli par `30-env-setup.sh` avec l'IP du serveur : cela expose l'API au réseau interne **uniquement pour les agents Telegraf des nœuds Proxmox** (écriture des métriques locales : SMART, températures, ZFS…). Mettre `INFLUX_LAN_BIND=` à vide pour revenir à localhost-only. Explorer (8888) reste accessible.

## 8. Persistance au boot (service systemd SYSTÈME)

```bash
# 1. build à jour (le service exécute dist, pas la source) :
./deploiement/25-build.sh

# 2. installer + activer le service (en root) — user + dossier d'installation :
sudo ./deploiement/install-service.sh proxmox /opt/prox4u

systemctl status prox4u
```

Le script `install-service.sh` (idempotent) : vérifie le build → **libère le port 8080** (arrête le service user `prox4u` de la variante labo §8.1 + toute instance dev tsx) → **remplit le template de l'unit** (`__APP_USER__`/`__APP_DIR__`/`__NODE_BIN__`) et le copie dans `/etc/systemd/system/` → `daemon-reload` + `enable` + `start` → vérifie `/api/health`.

L'unit (`deploiement/prox4u.service`, **template** — plus de valeur codée en dur) : `Restart=always` (RestartSec 5), `WantedBy=multi-user.target` → **démarrage au boot (sans login)** + redémarrage auto en cas de crash.

> **Après tout changement serveur** : `pnpm --filter @prox4u/server build && sudo systemctl restart prox4u`.
> Logs : `journalctl -u prox4u -f` (et `logs/server.log`).

InfluxDB et Explorer sont des conteneurs Docker avec `restart: unless-stopped` → ils démarrent avec le service Docker au boot. L'unit systemd redémarre l'app en cas de crash (`Restart=always`) et au boot.

### 8.1 Variante labo — service systemd USER (sans sudo)

Pour les environnements sans sudo (labo) : unit **user** (`deploiement/prox4u.user.service`), même comportement (`Restart=always`, démarrage auto), qui exécute le **build** depuis le repo (pas `/opt/prox4u`).

```bash
mkdir -p ~/.config/systemd/user
sed -e "s|__APP_DIR__|$(pwd)|g" -e "s|__NODE_BIN__|$(command -v node)|g" \
  deploiement/prox4u.user.service > ~/.config/systemd/user/prox4u.service
systemctl --user daemon-reload
systemctl --user enable --now prox4u
systemctl --user status prox4u
```

- **Retirer le cron** `* * * * * server.sh start` / `@reboot server.sh start` avant activation (conflit sur le port 8080 : le cron relancerait le dev tsx par-dessus le service).
- Après tout changement serveur : `pnpm --filter @prox4u/server build && systemctl --user restart prox4u` (le service exécute `dist`, pas la source).
- Développement (hot-reload) : `systemctl --user stop prox4u && npm run dev`.
- Boot **sans session ouverte** (1×, sudo) : `sudo loginctl enable-linger $USER`.
- Logs : `journalctl --user -u prox4u -f` (et `logs/server.log`).

## 9. Opérations courantes

| Opération | Commandes |
|---|---|
| **Mise à jour** | **Voie git** : `cd /opt/prox4u && git pull && ./deploiement/25-build.sh && sudo systemctl restart prox4u` · **Voie tarball** : `./deploiement/20-package-release.sh` (dev) → `scp deploiement/releases/prox4u-*.tar.gz cible:/tmp/` → `sudo tar -xzf /tmp/prox4u-*.tar.gz -C /opt/prox4u` → `pnpm install --prod` → `sudo chown -R proxmox:proxmox /opt/prox4u` → `sudo systemctl restart prox4u` |
| **Rotation d'un token PVE** | sur le PVE : `pveum user token del prox4u@pve prox4u && pveum user token add prox4u@pve prox4u --privsep 0` (compte historique : `manager@pve manager`) → mettre à jour `clusters.json` (ou relancer le script avec `PVE_TOKEN_VALUE=<valeur>`) → `sudo systemctl restart prox4u` |
| **Mise à jour topologie** | sur le serveur de l'app : `./deploiement/11-proxmox-topology.sh` (menu) ou `--endpoint <id> --write` — lecture seule côté PVE, écrit seul le champ `topology` (backup `.bak`) → `sudo systemctl restart prox4u` si `topology` modifiée (PRA) |
| **Supprimer un endpoint** | retirer le bloc de `clusters.json` (auth + `topology`) (+ son site dans `sites.json` si repli legacy) → restart |
| **Logs** | `logs/server.log` (app) · `docker compose logs influxdb` |
| **Sauvegarde** | tout l'état est dans `data/` (InfluxDB, état du consolidateur, **archive CSV `data/influx-archive/`**, certificats TLS, token admin) — copier `data/` + `.env` + `clusters.json` + `sites.json` |

> **PBS (phase 1B)** : le token Proxmox Backup Server se créera de la même façon par commandes (`pbs config add-user` + token via API) — procédure à compléter quand PBS sera déployé.

### Dépannage « pnpm / corepack »

`./deploiement/20-package-release.sh` (ou `./deploiement/25-build.sh`, ou `pnpm` tout court) échoue avec :

```
Error: Cannot find module '…/.cache/node/corepack/pnpm/<ver>/bin/pnpm.cjs'
```

**Cause** : le `corepack` installé est trop ancien (typiquement le paquet apt `node-corepack` 0.24.0) et attend l'ancien binaire `bin/pnpm.cjs`, alors que pnpm 12.x livre `bin/pnpm.mjs`. Le projet épingle `pnpm@12.4.2` (champ `packageManager`).

**Correctif** — mettre corepack à jour :

```bash
sudo apt install -y npm
sudo npm install -g corepack@latest
sudo apt remove -y node-corepack     # retire le shim /usr/bin/pnpm 0.24.0
corepack enable
pnpm -v                              # doit afficher 12.4.2
```

Alternative sans corepack (pnpm autonome) :

```bash
curl -fsSL https://get.pnpm.io/install.sh | env PNPM_VERSION=12.4.2 sh -
sudo apt remove -y node-corepack     # évite que le shim masque le pnpm standalone
exec $SHELL -l                       # recharge le PATH
```

## 10. Agent des nœuds (Telegraf)

Optionnel mais recommandé : l'API PVE n'expose pas les **métriques locales** (SMART disques,
températures, ZFS ARC, unités systemd, I/O hôte, réseau par NIC, détail du quorum cluster,
reboot en attente, mises à jour de sécurité en attente). L'agent **Telegraf** les collecte sur
chaque nœud PVE et les pousse dans l'InfluxDB (base `raw`).

> Sans l'agent, l'application fonctionne en **mode dégradé** : pas de SMART/températures, pas
> d'I/O par disque ni de trafic par interface de VM, et les 5 checks d'audit fondés sur l'agent
> (`disk_errors`, `disk_service_life`, `failed_units`, `pending_reboot`, `security_updates`)
> restent silencieux.

### 10.1 Exécution

Sur **chaque nœud PVE** (bare-metal — pas dans une VM/CT), en **root**, avec le script du kit :

```bash
export TELEGRAF_INFLUX_TOKEN="<token admin InfluxDB>"   # = INFLUX_TOKEN du .env de l'app
bash 60-telegraf-nodes.sh            # ou --dry-run pour l'aperçu (rien n'est exécuté)
```

Le kit **embarque le .deb telegraf** (`deploiement/packages/telegraf_*.deb`) : placez-le dans
le répertoire courant, à côté du script, ou dans `packages/` (ou pointez
`TELEGRAF_DEB=/chemin/telegraf.deb`) → le script fait `dpkg -i` **sans dépôt InfluxData ni
internet** (nœuds prod sans accès / accès lent). Le dépôt InfluxData n'est utilisé qu'en repli
(pas de .deb local).

Le script est **idempotent et relançable** (redéploiement) : le `telegraf.conf` existant est
sauvegardé (`.bak.<ts>`), les scripts exec sont écrasés, Telegraf est (re)démarré. Si Telegraf
est déjà installé, il ne retélécharge **pas** la clé GPG InfluxData et ne relance pas `apt`
(le réseau LAN→internet peut être instable). Avant toute installation, une **sonde fail-fast**
vérifie que l'InfluxDB est joignable depuis le nœud (sinon `die` — pas d'apt/config/service
pour découvrir l'échec à la fin).

### 10.2 Variables d'environnement

| Variable | Requête | Défaut | Note |
|---|---|---|---|
| `TELEGRAF_INFLUX_TOKEN` | **oui** | — | token API InfluxDB (= `INFLUX_TOKEN` du `.env` de l'app). **Différent en prod** → passer le token de prod |
| `INFLUX_URL` | non | `https://192.168.1.180:8181` | adresse de l'InfluxDB — **30-env-setup.sh pose l'IP `INFLUX_LAN_BIND` du site** dans le script (le défaut git = labo) ; passer en variable pour surcharger |
| `INFLUX_BUCKET` | non | `raw` | base cible |
| `INFLUX_ORG` | non | `influxdb` | organisation (plugin `influxdb_v2`) |
| `PING_TARGET` | non | = host:port de `INFLUX_URL` | cible du ping (plugin actuellement désactivé — pas de `CAP_NET_RAW`) |
| `NODE_TAG` | non | `hostname` | tag `node` écrit dans InfluxDB — **doit correspondre au nom du nœud dans PVE** (sinon les données ne sont pas consommées par l'app) |
| `TELEGRAF_DEB` | non | .deb dans le répertoire courant, à côté du script, ou dans `packages/` | chemin d'un .deb telegraf local → `dpkg -i` sans dépôt InfluxData (le kit embarque `deploiement/packages/`) |

> La clé GPG InfluxData (empreinte `24C9…F927`) est la clé de signature **officielle du
> fournisseur** — identique dans tous les environnements, et plus téléchargée au redéploiement.

### 10.3 Vérification

Le script se **self-teste** en fin d'exécution (service actif + écriture InfluxDB confirmée).
Puis, depuis le serveur prox4u, confirmer que les tables sont alimentées :

```bash
cd prox4u && TOK=$(grep '^INFLUX_TOKEN=' .env | cut -d= -f2)
curl -sk https://localhost:8181/api/v3/query_sql -H "Authorization: Bearer $TOK" \
  -H 'Content-Type: application/json' \
  -d '{"db":"raw","q":"SELECT table_name FROM information_schema.tables WHERE table_name IN ('\''smart_device'\'','\''sensors'\'','\''zfs'\'','\''zpool'\'','\''systemd_units'\'','\''disk'\'','\''diskio'\'','\''cpu'\'','\''mem'\'','\''system'\'','\''dm_names'\'','\''net'\'','\''net_if_mac'\'','\''node_hardware'\'','\''quorum_detail'\'','\''reboot_pending'\'','\''security_updates'\'','\''node_cve'\'','\''cve_packages'\'')"}'
```

**17 tables** attendues (10 plugins natifs + 7 scripts exec : dm_names, net_if_mac,
node_hardware, quorum_detail, reboot_pending, security_updates, zpool) **+ 2 conditionnelles**
`node_cve` + `cve_packages` (script CVE debsecan — présentes si `debsecan` est installé sur le
nœud, cf. note ci-dessous). Les checks d'audit fondés sur l'agent s'activent au tick suivant du
poller (caches 5 min). Dépannage sur le nœud : `journalctl -u telegraf -n 30 --no-pager`.

> **CVE debsecan (optionnel, F2 #56)** : les tables `node_cve` + `cve_packages` (widget
> « CVE — par nœud » + section nœud) exigent `apt install debsecan` sur chaque nœud —
> **dépendance optionnelle** : sans elle le script exec sort immédiatement (fail-graceful,
> aucun impact). debsecan télécharge les vulnérabilités depuis security-tracker.debian.org
> (**internet requis** — nœuds sans internet : pas d'écriture, jamais de faux 0) et le script
> est **throttlé 6 h** (stamp `/var/tmp/prox4u-cve-last-run`). Conseillé : cron hebdomadaire
> `debsecan-update` (rafraîchit la base locale des vulnérabilités). Les comptages sont par
> **urgence Debian** (high/medium/low) — debsecan n'a PAS de palier « critical » (ce n'est pas
> la sévérité CVE). Vérification : `SELECT * FROM node_cve` (1 ligne/nœud/exécution,
> `total=0` = nœud sain). Deux effets à connaître : (1) la fenêtre de lecture côté
> prox4u est de **24 h** (le throttle de 6 h écrit un point toutes les 6 h — une
> fenêtre plus courte laisserait le widget vide la majeure partie du temps) ;
> (2) la validation `telegraf --test` du kit **exécute une fois** le script CVE
> (stdout jeté, mais stamp de throttle consommé) → la **première mesure réelle
> arrive jusqu'à 6 h après le déploiement** — c'est normal, pas une panne.

## 11. Centreon — compte, token API & NSCA (module « Alarmes & Centreon »)

Optionnel : le module « Alarmes & Centreon » (famille `centreon-nsca`) provisionne des
services passifs sur un **central Centreon** (versions **22 → 26**) et y envoie des trames
NSCA. Le script du kit prépare le central de façon **idempotente** :

1. groupe de permission `groupeprox4u` (CLAPI `ACLGROUP`) ;
2. compte `prox4u` (**admin global** : `contact_admin=1`) + rattachement au groupe. Le flag
   admin se pose via CLAPI `CONTACT -a setparam -v "prox4u;admin;1"` — **le paramètre CLAPI
   s'appelle `admin`, PAS `contact_admin`** (colonne DB ; l'autre nom est sans effet).
   **Obligatoire** : sans lui, la nouvelle API `/api/latest/` renvoie **403** sur toutes les
   ressources même avec un token valide (gotcha validé sur Centreon 26.10) ;
3. **token API** généré + inséré en base (`security_token` + `security_authentication_tokens`,
   schéma 21.10+ ; fallback table `token` ≤ 20.x) — affiché **une seule fois** — **seul accès DB**
   du script (pas d'équivalent CLAPI pour générer un token) ;
4. **mot de passe NSCA** généré + écrit dans `nsca.cfg` sur le **central** (le listener NSCA
   tourne sur la machine du central — best-effort, le daemon `nsca` est un add-on
   centreon-engine, à installer si absent) ;
5. **user de monitoring NON-ADMIN** (console Centreon, vision hosts/services) : compte
   (CLAPI `CONTACT`, `admin=0`) + rattachement au groupe ACL (défaut `ALL` = All Resources +
   Simple User) + **topologie menu « Monitoring »** (lecture seule — les tables `acl_topology*`
   sont vides par défaut en 26.10, sans elle le menu est vide et toutes les pages affichent
   « Perdu(e) dans l'espace ») + recalcul des ACL (`centAcl.php`). Mdp saisi au setup
   (**vide = pas de user créé**).

> **CLAPI d'abord** : groupe + comptes passent par CLAPI (`ACLGROUP`/`CONTACT`), la cible NSCA
> est le central lui-même (IP machine) — **pas de liste DB des pollers**. La DB est touchée
> pour le token **et** l'ACL du user monitoring (topologie + rattachement — pas d'API/CLAPI
> pour ça en 26.10), plus la rotation/suppression via `--rotate-token`/`--remove`.
>
> ⚠ **API legacy `/api/restapi` supprimée en 26.10** (404) : le transport REST v1 de l'app
> (`provision.ts`, Basic auth sur `/api/restapi/*`) ne fonctionne plus sur les versions récentes
> → refonte sur `/api/latest/` + `X-AUTH-TOKEN` (issue #8). Le NSCA (TCP 5668) est indépendant.

### 11.1 Marche à suivre (admin, sur le central)

Le script est **autonome** (un seul fichier, ~800 lignes) — dépendances `curl`, `python3`,
`openssl`, `mysql`, toutes présentes par défaut sur un central Centreon. Il doit tourner **en
root sur le central** (accès DB requis pour le token + l'ACL du user monitoring).

**Étape 1 — Amener le script sur le central.** Depuis la machine de dev (ou le serveur
Prox4u, où le kit vit dans `deploiement/`) :

```bash
scp deploiement/70-centreon-setup.sh root@<ip-central>:/root/
```

**Étape 2 — Aperçu (rien n'est exécuté, aucun prompt).** Sur le central, en root :

```bash
bash /root/70-centreon-setup.sh --dry-run
```

**Étape 3 — Exécution réelle (interactive).** L'admin saisit, au fil des prompts :

```bash
bash /root/70-centreon-setup.sh
```

1. **Identifiant admin** Centreon (défaut `admin`) + **mot de passe** (saisie masquée) ;
2. **Mot de passe du compte `prox4u`** (saisie + confirmation) ;
3. **Mot de passe du user monitoring** `noc` (saisie + confirmation — **vide = pas de user
   créé**) ;
4. **Mot de passe DB** (uniquement si l'accès auto échoue — repli : identifiants
   `centreon.conf.php`/`centreon`, puis root via socket unix).

Le script crée groupe (CLAPI) + compte admin (CLAPI) + user monitoring (CLAPI + ACL SQL) +
token (DB) + mdp NSCA (sur le central), puis **auto-vérifie** (token accepté par la nouvelle
API `/api/latest/` via l'en-tête `X-AUTH-TOKEN` + listener NSCA en TCP) et affiche un **récap**
en fin d'exécution.

**Étape 4 — Saisir le récap dans Prox4u.** Copier la config du récap dans
**Admin → Centreon (NSCA)** (cf. §11.3). Le token et le mdp NSCA n'y figurent **qu'une fois**
(§11.3).

**Étape 5 — Vérifier le daemon NSCA** (best-effort) : le script écrit `nsca.cfg` sur le central,
teste le listener (TCP) et redémarre le daemon `nsca` s'il tourne déjà (pour charger le nouveau
mdp). L'installation du daemon `nsca` (add-on centreon-engine) reste à la charge de l'admin
(avertissements à l'écran).

**Relance / maintenance** (idempotent — relançable sans effet de bord) :

| Flag | Effet |
|---|---|
| *(aucun)* | recrée ce qui manque, réutilise token/mdp NSCA existants |
| `--dry-run` | aperçu, rien n'est exécuté |
| `--rotate-token` | nouveau token API (l'ancien est révoqué) |
| `--rotate-nsca` | nouveau mdp NSCA (réécrit `nsca.cfg`) |
| `--remove` | nettoie groupe/compte/token/**user monitoring** (les services créés par le module sont **conservés**) |
| `--token-only` | **token seul**, non-interactif (pas de groupe/compte/NSCA) — voir §11.4 |

### 11.2 Variables d'environnement

| Variable | Défaut | Note |
|---|---|---|
| `CENTRON_URL` | `http://localhost/centreon` | base URL du central **pour le script** (il tourne sur le central → `localhost` OK) |
| `REST_URL_PROX4U` | calculée (IP central + chemin de `CENTRON_URL`) | URL REST à **saisir dans Prox4u** (joignable par le réseau, pas `localhost`) |
| `GROUP_NAME` | `groupeprox4u` | nom du groupe de permission |
| `USER_LOGIN` | `prox4u` | login du compte (admin global) |
| `USER_EMAIL` | `prox4u@localhost` | email du compte |
| `MON_USER_LOGIN` | `noc` | login du **user de monitoring non-admin** (console) |
| `MON_USER_EMAIL` | `noc@localhost` | email du user monitoring |
| `MON_GROUP` | `ALL` | groupe ACL de rattachement (défaut Centreon = All Resources + Simple User) |
| `MON_TOPO_NAME` | `Monitoring` | nom du groupe topologie (menu) créé/rattaché |
| `NSCA_PORT` | `5668` | port du listener NSCA |
| `NSCA_CFG_PATH` | `/etc/centreon/nsca.cfg` | chemin de `nsca.cfg` sur le central |
| `NSCA_CHECK_COMMAND` | `/usr/bin/centengine -c /etc/centengine/centengine.cfg --external-command` | soumission du check à centengine — **à vérifier** selon l'env |
| `DB_USER` / `DB_NAME` / `DB_PASS` | lus dans `/etc/centreon/centreon` puis `centreon.conf.php` | identifiants DB (token) — repli root via socket unix, sinon prompt |

### 11.3 Config Prox4u (Page 3 + `.env`)

Après exécution, renseigner dans Prox4u le récap affiché :
**Transport** REST (URL = **URL externe du central**, user = `prox4u`) + **NSCA** (serveur =
**IP du central**, port). Les **champs non-secrets** (URL, user, hôte, port) se saisissent dans
l'UI (Admin → Centreon (NSCA)).

**Les secrets (token / mots de passe) vont dans le `.env` du serveur Prox4u** — ils ne
transitent plus par l'interface :

```bash
# .env du serveur Prox4u (valeurs du récap du script)
CENTREON_REST_TOKEN="<token API du récap>"                # token API (REST)
CENTREON_NSCA_PASSWORD="<mdp NSCA du récap>"              # mdp NSCA
CENTREON_CLAPI_PASSWORD="<mdp admin>"                     # mdp CLAPI (si transport CLAPI)
```

> ℹ️ **Prévalence `.env`** : si une variable `CENTREON_*` est renseignée, elle **prévaut** sur
> la valeur saisie dans l'UI (stockée dans `data/centreon-nsca.json`). L'UI affiche alors
> « Fourni via .env ({{var}}) » sous le champ concerné. Les valeurs UI restent un repli si le
> `.env` est vide. Redémarrer le serveur après modification du `.env`.

> ⚠ **URL REST ≠ `localhost`** : le serveur Prox4u est sur une **autre machine** que le
> central → l'URL à saisir doit être joignable par le réseau (ex. `http://192.168.1.130/centreon`),
> **pas** `http://localhost/centreon`. Le script l'affiche dans le récap (`REST URL … ← à
> saisir`) — même scheme + chemin que `CENTRON_URL`, hôte = IP réelle du central. Surcharge :
> `REST_URL_PROX4U` (si le central est joint via un hostname/proxy).

> ⚠ Le token et le mdp NSCA ne sont affichés **qu'une fois** (et stockés en base). En cas de
> perte, relancer avec `--rotate-token` / `--rotate-nsca`.
>
> ⚠ **NSCA** : le daemon `nsca` (add-on centreon-engine) doit être installé + démarré sur le
> central. Le script écrit `nsca.cfg`, teste le listener (TCP) et redémarre le daemon s'il
> tourne déjà ; l'installation du daemon reste à la charge de l'admin (best-effort).

### 11.4 Token API seul — mode `--token-only`

Pour ne toucher **qu'au token** (sans recréer groupe/compte/NSCA), `70-centreon-setup.sh`
offre un mode **non-interactif** `--token-only` (à exécuter en root sur le central, comme le
§11.1 — seul l'accès DB est requis, pas d'identifiants admin à saisir). Il suppose que le
compte `prox4u` **existe déjà** (créé par le mode complet ou manuellement) ; sinon il s'arrête
avec un message clair.

```bash
bash /root/70-centreon-setup.sh --token-only                 # crée le token (ou réutilise l'existant)
bash /root/70-centreon-setup.sh --token-only --rotate-token  # régénère le token (l'ancien est révoqué)
bash /root/70-centreon-setup.sh --token-only --remove        # supprime le token
bash /root/70-centreon-setup.sh --token-only --dry-run       # aperçu, rien n'est exécuté
```

Le token est inséré en base (schéma 21.10+ `security_token` + `security_authentication_tokens`,
fallback table `token` ≤ 20.x), auto-vérifié contre la nouvelle API (`/api/latest/` + en-tête
`X-AUTH-TOKEN`) et affiché **une seule fois** en fin de script.

> Cas d'usage typique : token perdu ou compromis → `bash /root/70-centreon-setup.sh
> --token-only --rotate-token` sur le central, puis reporter le nouveau token dans Prox4u
> (Admin → Centreon (NSCA)).

## 12. Annexe — Matrice des fichiers (git / généré / secret)

**Dans git** (distribués avec le dépôt) :

| Fichier | Rôle |
|---|---|
| `packages/{shared,server,web}/src` | source de l'application |
| `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `package.json` | dépendances épinglées |
| `.env.example`, `clusters.example.json`, `audit.example.json`, `sites.example.json`, `health.example.json` | templates de configuration |
| `audit.json`, `health.json`, `sites.json`, `overcommit.json` | configs par défaut (sans secret, hot-reload) |
| `deploiement/` (scripts 00→70, units, DEPLOY.md) | kit de déploiement (préflight `00-doctor.sh`, docker `03-docker-install.sh`, wizard `22-wizard.sh`) |
| `docker-compose.yml`, `up.sh`, `server.sh` | démarrage (InfluxDB + application) |

**Générés sur la cible** (hors git — recréés par les scripts / l'app) :

| Fichier | Généré par |
|---|---|
| `.env` | `30-env-setup.sh` (depuis `.env.example`) |
| `clusters.json` | `10-proxmox-token.sh` (`--write-clusters`, ou bloc prêt à coller affiché, ou manuel depuis le template) · champ `topology` : `11-proxmox-topology.sh --write` (backup `.bak`) |
| `data/` (dossier) | `30-env-setup.sh` |
| `data/tls/*` | `40-tls-init.sh` |
| `data/influxdb/admin-token.json` | `50-influxdb-init.sh` |
| `data/auth.json` | l'app — 1er démarrage (compte `admin`/`proX4u`, changement forcé) |
| `data/centreon-nsca.json` | `70-centreon-setup.sh` ou l'UI admin |
| `data/{admin-audit.jsonl,admin-audit.anchor.json,audit-acks,sensor-thresholds,user-configs,nsca,…}` | l'app (auto-créés) |
| `packages/*/dist` | `25-build.sh` |
| `/etc/telegraf/*` (nœuds PVE) | `60-telegraf-nodes.sh` (scripts exec embarqués) |

**Secrets** (jamais dans git) : `.env` (tokens PVE/InfluxDB/Centreon, `AUDIT_HMAC_KEY`), `clusters.json`
(tokens PVE), `data/tls/*` (clés privées), `data/influxdb/admin-token.json`,
`data/centreon-nsca.json`.

**Sauvegarde** (migration d'instance) : `data/` + `.env` + `clusters.json` + `sites.json` (§9).
