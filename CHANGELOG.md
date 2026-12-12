# Changelog

Toutes les versions notables de Prox4u sont documentées dans ce fichier.
Le format s'inspire de [Keep a Changelog](https://keepachangelog.com/) ; le
projet suit le [versionnement sémantique](https://semver.org/).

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
