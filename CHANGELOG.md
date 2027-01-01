# Changelog

Toutes les versions notables de Prox4u sont documentées dans ce fichier.
Le format s'inspire de [Keep a Changelog](https://keepachangelog.com/) ; le
projet suit le [versionnement sémantique](https://semver.org/).

## [1.3.0] — 2027-01-01

### Réseau

- Nouveau plugin canonique `network_v2` avec rollback `?v=network`, API additive
  `/api/network-topology/v2`, topologie dual-stack IPv4/IPv6 et inventaire enrichi.
- Ajout des interfaces hôtes avec IP connue mais sans VM (ex. `ens19` /
  `192.168.100.0/24`), recherche des IPs multiples et lignes dépliables qualifiées
  par endpoint pour éviter les dépliages croisés.
- Fiabilisation des deep-links, filtres, erreurs de collecte et concurrence PVE
  (`PveLimiter`), sans modifier la route legacy `/api/network-topology`.

## [1.2.0] — 2026-12-30

Plans 59 → 74 : phase 7 (P2→P4), InfluxDB (cron/réparation, multi-instances,
refonte v3), dérive de configuration V2, « Le mur », outillage de déploiement
et zone d'administration serveur (clusters.json + .env). Détail par chantier :
`STATUS.md` et plans `59`→`74`.

### Phase 7 & vue d'ensemble

- SIM V2 (fenêtre, comparaison, export CSV/XLS/PDF, coût marginal) + réserve
  stockage (plan 60) ; piste Résilience WIF-F/DRF-F/DRF-G/TOP-F4-F6 (plan 61) ;
  OVW-E (5 widgets + dispositions) + clôture rollback v(N-1) (plan 62) ;
  DRF-V2 (comparer deux dates, acceptation stricte auto des fins de fenêtre) +
  récence des alertes OVW (plan 71).

### InfluxDB

- INF-D V2 (ns préservés + plage par table) + réparation cron sauvegarde
  (plan 65) ; INF-E V2 (reports plan 54 : cron, copies, plages/sauvegarde,
  plan 68) ; INF-F sélecteur d'instance par politique de sauvegarde (plan 69) ;
  G4 refonte page InfluxDB par onglets `influxdb_v3` (plan 70).

### Interface

- Module « Mur d'écrans » (multi-pages manipulables, plan 64) + chantier
  DASHBOARD redirigé vers « Le mur » (plan 66) ; closures catalogue paresseuses
  + banc de rendu (plan 67) ; backlog V2 — 4 lots (plan 63).

### Déploiement & administration

- Outillage configuration & déploiement : `00-doctor.sh` (préflight),
  `22-wizard.sh` (5 flux guidés), `03-docker-install.sh` (plan 72).
- Onglet admin « Serveurs Proxmox » : CRUD `clusters.json` (endpoints PVE + PBS
  + topologie), tokens write-only, sondes, reload à chaud sans redémarrage
  (plan 73).
- **Sync auto de la topologie** (module `topologysync`) : les nœuds nouveaux
  des clusters PVE sont ajoutés automatiquement à `topology.nodes[]`
  (rechargement à chaud) ; les nœuds obsolètes sont signalés, jamais supprimés.
- **Éditeur `.env` write-only total** (module `envadmin`, plan 74 — lot ③ du
  plan 73) : catalogue des 45 clés (allowlist), valeurs jamais relues, merge
  ligne à ligne, audit par noms de clés, redémarrage requis — fusionné dans
  l'onglet « Serveurs Proxmox ».

### Hygiène

- 4 erreurs de typecheck préexistantes corrigées dans les tests `shared`.

## [1.1.0] — 2026-12-28

Clôture des plans 14 → 58 (phases 1 → 7) : socle transverse, fiabilité des
alarmes, restructurations modules v2, nouvelles métriques d'alarme et
enrichissements VM / inventaire / résilience. Détail par chantier : `STATUS.md`
et plans `14`→`58`.

### Socle et structure

- Socle transverse S1–S10 (plan 14) : store de documents, services worker K2,
  tâches K3 + artefacts K4, bus mémoire, limiteurs, briques shared, composants UI ;
- `hypervision_v5` : catalogue unique des cartes, réglages par carte, matrice
  des nœuds, carte de chaleur, alertes groupées, table des endpoints (plans 15, 21→26).

### Alarmes (Centreon NSCA)

- Fiabilité : renvoi + heartbeat d'état, envoi deux phases, séparation
  définition/état (plan 16) ; état **Inconnu** + remplacement de VM (plan 17) ;
- KPIs honnêtes + fenêtres de maintenance (plan 29) ; deux niveaux
  WARNING/CRIT + perfdata Nagios (plan 47) ;
- Nouvelles métriques : `config_drift_critical`, PBS, `influx_*` (lag de
  consolidation, source silencieuse, âge sauvegarde), `whatif_critical_exposed`,
  duplication / packs / groupes (plan 57), compteurs santé 24 h (plan 57) ;
- Tableau v2 `centreon-nsca_v2` (plan 32).

### InfluxDB et sauvegardes

- Flux disque sauvegarde/restauration/export + tâches système (plan 20) ;
  garde-fous des actions destructives (plan 29) ;
- Restauration maîtrisée : cibles, tables, plage, essai à blanc (plan 53) ;
  politique de sauvegarde daily/weekly + vérification SHA-256 + copie externe
  (plan 54) ; multi-instances : restauration routée par instance (plan 55) ;
- Simulateur de rétention de sauvegardes PBS (plan 43).

### VMs et inventaire

- Widgets Résumé VM (tags/notes, disques, identité) + tableau 19 colonnes,
  presets, vues sauvegardées, exports WYSIWYG (plan 51) ;
- VMS-E : widget Protection, onglets Disques/Historique, comparaison 2–4 VMs
  (plan 58a) ; VMS-F : rightsizing p95 + navigation J/K (plan 58e) ;
- Inventaire : export XLS SpreadsheetML 2003 (plan 58b), exports programmés
  worker K2/K3 keep 10 (plan 58c), snapshots journaliers keep 30 + diff (plan 58d).

### Résilience et dérive

- Dérive : vue tous clusters, cohérence inter-clusters, historique +
  attribution, fenêtres planifiées (plan 52) ;
- What-if : résilience RTO/RPO, scénario `backup_failure`, panne de nœud +
  verdict PRA, réseau physique (plans 45/46) ;
- Topologie : symétrie de migration à chaud, santé et redondance (plan 48).

### Vue d'ensemble et santé

- Volet Backup (plan 27) + pénalité Health Score « Backup » désactivée par
  défaut (plan 28) ;
- Carte « Résilience » N+1 capacitaire + risque groupé par endpoint (plan 49).

### Shell et documentation

- Contenu pleine largeur (zone morte du centrage supprimée), prose Docs
  recentrée ;
- Documentation bilingue FR/EN par module ; i18n 3075 clés.

## [1.0.0] — 2026-12-12

Première version stable. Prox4u est une supervision **lecture seule** de
parcs Proxmox VE (multi-endpoints / multi-clusters) : collecte poller →
InfluxDB 3 Core → API REST + WebSocket → interface web React, kit de
déploiement autonome git-only, documentation bilingue FR/EN.

### Hypervision

- Vue d'ensemble multi-endpoints : KPIs, santé, PRA N-1 et PRA global
  cross-endpoints (absorption par site), surallocation, capacity planning
  CPU/RAM/stockage par élément, badge quorum + Qdevice corosync, matrice
  « Nœuds — tous les clusters » avec sparklines 7 j (CPU/RAM), carte des
  sites (schématique, PRA), sélecteur de cluster sur les graphiques 7 j ;
- Détail endpoint (17+ blocs, grilles personnalisables drag/resize par
  user) et détail nœud unifié (KPIs, table VMs, monitor : système, CPU par
  cœur, I/O disques, réseau par interface, températures, ZFS ARC, PSI) ;
- Latence API PVE (endpoint + nœuds), comparaison N-1 en pointillés sur
  les graphiques CPU/RAM.

### Inventaires

- Inventaire Proxmox consolidé multi-endpoints (OS agent invité, disques,
  interfaces, tags) ; arborescence vCenter + détail VM plein écran
  (Résumé / Monitor / Configuration / Réseau / Snapshots) ; inventaire
  réseau (topologie React Flow, analyse d'impact, simulation PRA) ;
  inventaire stockage (datastores vCenter + drill-down) ; favoris par user
  (VMs / nœuds / pages, serveur `/api/user-config`).

### Supervision nœuds (agent Telegraf)

- SMART (santé, températures, usure NVMe), températures chips, ZFS ARC et
  pools, unités systemd, load/swap/iowait, I/O disques par device,
  quorum corosync détaillé, CVE par nœud (debsecan, drill-down + liens
  Debian Security Tracker), empreinte matérielle, historiques graphiques ;
- Seuils capteurs personnalisés (perso ≤ firmware).

### Audit & bonnes pratiques

- Moteur d'audit pur (19 checks : QEMU agent, conteneurs privilégiés,
  host-type CPU, bridges, thin pool, overcommit mémoire, versions,
  autostart, snapshots bloqués, réplication, bonds, ARC, erreurs/SMART,
  unités échouées, reboot pending, updates sécurité, certificats TLS,
  dérive horloge) + score + page `/audit` + constats cliquables +
  acknowledgements (écarts acceptés).

### Alarmes & Centreon

- Engine v2 : hystérésis (zone morte anti-flapping), durée minimale de
  firing, ack, auto-résolution ; ~20 métriques (nœud, VM, cluster :
  online, CPU, RAM, disque, température, SMART, ZFS, systemd, quorum,
  qdevice, snapshots, réplication, bonds, ARC, latence API, boucle de
  redémarrage, fraîcheur snapshot, tâches échouées + fenêtre, backup…) ;
- Provisioning Centreon (CLAPI ou API REST v1), suppression cohérente
  Prox4u↔Centreon, gestion des hôtes orphelins ;
- Notifications : webhooks + **SMTP manuel** (STARTTLS/TLS, AUTH PLAIN,
  garde SSRF) avec fan-out par règle et bouton Tester.

### Backups (PVE vzdump + PBS)

- Page `/backups` : jobs, état par guest (âge fichier fiable, dernier
  essai, jobs couvrants, taille), « VMs sans backup », export CSV ;
- Supervision **PBS** lecture seule (rôles built-in `Audit` +
  `DatastoreAudit`) : datastores/capacité, guests triés par âge, jobs
  prune/sync/verify, forecast de saturation, tâches ;
- Fusion PBS dans la table PVE (storages de type `pbs`), taille par guest
  via `/snapshots`, **liste complète des sauvegardes disponibles**
  (snapshots conservés : date, taille, propriétaire, protégée), compteurs
  « Backups (30 j) » par guest et par type de tâche, libellés « NomVm (Id) » ;
- Refresh forcé (court-circuit du cache 15 min).

### Timeline, tâches, dérive, coûts

- Flight recorder unifié (tâches PVE, alarmes, up/down nœuds, admin) ;
- Task center PVE (fenêtres 1 h/24 h/7 j/30 j) ; centre de tâches PBS ;
- Drift de configuration (baseline auto + diffs par catégorie) ;
- Coûts & énergie (ventilation € CPU/RAM/stockage, right-sizing, énergie)
  + export PDF par impression navigateur + graphiques PNG ;
- What-if / analyse d'impact (panne datastore, bridge, nœud ; classement
  SPOF ; criticité par tag admin).

### Intégrations & exploitation

- **Status page publique** (clé par user admin, uptime 30 j, incidents
  14 j, bandeau maintenance) ;
- **Export Prometheus/OpenMetrics** (13 familles, token scrape admin,
  dashboard Grafana fourni) ;
- InfluxDB 3 Core supervisé (santé, tables, shards, actions admin :
  export/import/drop avec sauvegarde) ;
- Export Prometheus, audit admin HMAC, user-config par user.

### Interface

- Design system sombre/clair, i18n FR/EN exhaustive, recherche globale
  Ctrl+K (entités + pages + fuzzy), menu réordonnable par drag & drop
  (mémorisé par user), favoris menu, grilles personnalisables par page et
  par user, reconnexion WebSocket rapide (backoff ≤ 5 s + relance session).

### Documentation & déploiement

- Module Documentation in-app : 16+ notices bilingues FR/EN avec
  screenshots ; kit de déploiement autonome (`deploiement/` : TLS PVE,
  tokens PVE/PBS, Telegraf nœuds, build cible) + `DEPLOY.md` FR/EN ;
- Tests : 858 (shared) + 841 (serveur) ; E2E réel labo sur chaque lot.

### Limites connues

- **Ceph** : non supervisé (API PVE Ceph en timeout sur le cluster 2 nœuds
  du labo — diagnostic nœuds à faire) — reste de la Phase 1B ;
- **Règles d'alarme PBS** (datastore presque plein, job en échec) pas
  encore branchées au moteur d'alarmes (forecast affiché en attendant) ;
- **Mock PBS** non industrialisé (mock ad-hoc utilisé pour le dev/E2E) ;
- Jobs vzdump `--all`/pool : runs non attribuables à une VM dans
  « dernier essai » (limite PVE, documentée).

[1.0.0]: https://github.com/prox4u/prox4u/releases/tag/v1.0.0
