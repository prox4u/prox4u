# Prox4u — État d'avancement

> **Dernière mise à jour : 2027-01-01 (Network v2, consolidateur Influx, Storage et Ceph — documentation et suivi cohérents)**
> Application de supervision vCenter-like pour Proxmox VE (managers/DSI).
> Conception de référence : `.opencode/skills/proxmox-web/SKILL.md`

## Livraisons du 2027-01-01

- `network_v2` reprend les correctifs v1 de robustesse : endpoint inconnu sans
  repli sur le premier endpoint, `net`/`filter` présents mais invalides = aucune
  correspondance, codec de filtre JSON compatible legacy, recherche par couples
  pont+VLAN exacts, bandeau `cachedStale` et état vide du graphe.
- La collecte v2 conserve `configError` par VM lorsque la configuration ou les
  IPs live sont illisibles, avec limitation de concurrence `PveLimiter`.
- Les notices FR/EN de `network` et `storage`, ainsi que les skills `network_v2`,
  `ceph` et `storage`, sont synchronisées. Le diff quotidien et What-if legacy
  restent disponibles dans `network` v1, pas dans `network_v2`.
- Livraisons publiées sur Gitea et GitHub :
  - `6a42610` — alignement deep-links, filtres et erreurs de `network_v2` ;
  - `d75c305` — propagation de `raw_used_bytes` dans `datastore_metrics` ;
  - `e77ebfd` — documentation Storage de la propagation `raw_used_bytes` ;
  - `39e68ab` — base de connaissances Ceph et ses références.
- Validation : **3 365 tests** (1 685 shared + 1 628 server + 52 web), typecheck
  et build complets OK. Les commits initiaux `a9fea71` (network v2) et `d102471`
  (release 1.3.0) sont également publiés.

## Ceph v2 — état du chantier (2026-12-31)

- Collecteur `deploiement/60-telegraf-nodes.sh` : mesures `ceph_*_v2`, tags `cluster_id` (FSID), `collector_node`, `endpoint_id` optionnel ; hôte OSD émis dans le champ stable `osd_host_name` (l’ancien tag `osd_host` reste lu pour le rollback) ; timeout Telegraf 300 s / cap Python 240 s ; throttle par FSID ; moniteurs hors quorum et états inconnus conservés.
- API : `GET /api/ceph/v2?endpoint=...` expose `clusters[]` ; `GET /api/ceph-history/v2?endpoint=...&days=...&cluster=...` isole l’historique par FSID et fusionne les AVG/COUNT par shard. Les populations scoped et unscoped sont lues séparément, avec repli progressif pour les anciennes tables sans `endpoint_id` ; une agrégation incomplète ou ambiguë donne des valeurs `null`. Le mapping serveur associe `collector_node` aux nœuds de la topologie endpoint : mapping global unique conservé, sinon repli ligne par ligne uniquement pour un collecteur prouvé unique ; collecteur absent/partagé ou topologie autre endpoint vide → rejet et erreur explicite. Les routes legacy `/api/ceph` et `/api/ceph-history` restent pour le rollback, mais exigent un mapping endpoint ↔ nœuds unique et non vide : `nodes=[]` ou des nœuds partagés refusent toute lecture legacy.
- UI : `hypervision_v6` (v5 et `/wall` intactes) avec sélection explicite du FSID, OSD locaux via le champ stable `osd_host_name` (ancien tag `osd_host` encore lu), tous les états PG et `unknown` distinct. Les configurations v6 utilisent `overviewV6`, `endpointViewV6` et `nodePageV6`, initialisées une fois depuis v5 puis indépendantes.
- Garde-fous de lecture : le repli legacy (`clusterId='legacy'`) n’a lieu que si les lectures v2 aboutissent sans ligne ; une table v2 absente est une absence confirmée. Une présence v2 est aussi détectée **sans borne 1 h pour chaque section** : une ancienne ligne `ceph_*_v2` bloque donc le repli. Une erreur de requête/shard renvoie au contraire une vue v2 vide avec erreurs, sans lire les tables legacy. Les chaînes numériques vides deviennent `null`, les compteurs HEALTH absents/zéros/incohérents ou accompagnés de checks bloquent un `HEALTH_OK` (y compris Centreon), le pire usage frais des pools est conservé et les collecteurs `unknown` ne sont jamais fusionnés.
- Isolation par FSID : les sections incomplètes et erreurs attribuables à des lignes non scopées ignorées, y compris les dernières activités des collecteurs, restent dans `incompleteByCluster`/`errorsByCluster`. Elles ne contaminent pas un autre FSID ; si une ligne ignorée peut appartenir à un FSID absent de `clusters[]`, la projection top-level est forcée ambiguë (`health=null`) plutôt que de présenter un OK mono-cluster exhaustif.
- Alarmes Centreon v2 : le formulaire de création et d’édition propage `target.clusterId` (FSID) ; un FSID vide reste compatible avec le repli mono-cluster, et l’ambiguïté multi-clusters ne produit aucun échantillon/faux OK.
- Parsing CRUSH : formes plats avec enfants IDs, arborescence imbriquée et formes mixtes acceptées ; un enfant sans type OSD identifiable reste `osd_host_name="unknown"`, jamais une attribution devinée. La clé `k` est un SHA256 stable de 64 caractères, indépendant de l’ordre d’émission et du changement d’hôte OSD.
- **État historique au 2026-12-31 : aucun commit ni push à cette date. Pilotes Telegraf `.201`, `.202` et proxmox + serveur/web labo rechargés, API Ceph v2 et Storage RBD validés ; aucune production touchée. Les routes legacy restent disponibles, avec leurs erreurs explicites si un schéma obligatoire est absent.**

### Validation locale (2026-12-31)

- `pnpm --filter @prox4u/shared build` : OK.
- `pnpm test` : **1 671 shared + 1 614 serveur + 44 web = 3 329 tests**, tous verts.
- `pnpm typecheck` et `pnpm build` : OK (avertissement Vite sur les chunks > 500 kB, sans échec).
- Simulation CLIfake : formes CRUSH flat/nested/mixtes, champ `osd_host_name`, `k` stable lors d’un changement d’hôte, versions multiples et absence de collision ; `bash -n deploiement/60-telegraf-nodes.sh` et `git diff --check` : OK.
- Pilote labo `.201` (VM KVM, pas un vrai nœud PVE) : dry-run corrigé `rc=0`, déploiement `rc=0`, Telegraf `active`, configuration validée, self-test Ceph `13` lignes et écriture InfluxDB confirmée. Sauvegardes : `/tmp/prox4u-telegraf-ceph.sh.pre-corrected.20261231184307` et `/tmp/telegraf.conf.pre-corrected.20261231184307`.
- Mesures relues dans InfluxDB : `ProxSite1` avec `endpoint_id=clusterproxmox`, `ProxSite2` et `proxmox` sans `endpoint_id` ; `ProxSite1` HEALTH_OK avec 2 OSD/33 PG. Le plugin `inputs.sensors` est absent sur cette VM sans `hwmon`, comme prévu. Les avertissements Telegraf restants sont des dépréciations de syntaxe `inputs.exec`, pas des erreurs.
- Test pilote `.202` / ProxSite2 (labo) : déploiement manuel terminé, Telegraf actif et écriture InfluxDB confirmée dans la trace. Relecture serveur : `/api/ceph/v2?endpoint=clusterproxmox` répond `200`, un seul FSID, collecteurs `ProxSite1` + `ProxSite2`, HEALTH_OK 2 OSD/33 PG, aucune erreur. Les lignes brutes `ProxSite2` sont sans `endpoint_id` puisque la variable n’a pas été définie : le mapping sans `PROX4U_ENDPOINT_ID` est validé.
- Test pilote proxmox `192.168.1.80` (vrai nœud physique PVE en labo) : déploiement manuel terminé, Telegraf actif, capteurs disponibles (`2 318` points en 10 min), self-test Ceph `8` lignes et écriture InfluxDB OK. Les mesures `proxmox` sont sans `endpoint_id` ; l’API v2 conserve son FSID distinct et `HEALTH_WARN` / `TOO_FEW_OSDS` avec `health` incomplet, sans faux OK.
- Serveur labo rechargé avec le nouveau `dist` (`/api/health` 200). API v2 validées en session de test : `/api/ceph/v2?endpoint=clusterproxmox` et `/api/ceph-history/v2?endpoint=clusterproxmox&days=1` répondent `200`, un seul FSID `0b143bdd-…`, collecteurs `ProxSite1` + `ProxSite2`, HEALTH_OK 2 OSD/33 PG, réseaux conformes aux lignes brutes, aucune erreur. `/api/ceph/v2?endpoint=proxmox` et son historique répondent `200` avec l’autre FSID `906b9bd6-…`, sans contamination ; l’état courant reste `HEALTH_WARN` avec `incompleteSections=['health']` car les compteurs sont nuls. `PROX4U_ENDPOINT_ID` est absent du code serveur : le scoping passe par `endpoint` + topologie.
- Mapping `proxmox` : `clusters.json.topology` est `null`, mais `sites.json` associe déjà `site-principal` au nœud `proxmox` ; les logs runtime confirment « 1 site(s) depuis sites.json ». Le repli de topologie prouve donc le mapping non scopé. L’état `HEALTH_WARN` / `TOO_FEW_OSDS` (0 OSD, 0 PG) est un état Ceph réel et reste affiché avec `health` incomplet, jamais comme un OK.
- Routes legacy conservées : `/api/ceph-history?endpoint=clusterproxmox&days=1` répond `200`. `/api/ceph` répond `200` avec erreurs explicites sur `ceph_net`/`ceph_rgw` quand la colonne obligatoire `node` est absente ; aucune valeur n’est devinée. Cette limite de schéma doit être traitée avant de considérer le rollback legacy comme pleinement fonctionnel.

- Correctifs finaux RBD/multi-cluster : le collecteur utilise désormais `stored` et `stored + max_avail` pour la capacité logique, avec `raw_used_bytes` conservé séparément. Sur `.201`, dry-run et déploiement sont `rc=0`, Telegraf actif ; les nouvelles mesures donnent `used_pct=1.4`, `used_bytes=1433018092`, `raw_used_bytes=2866057944` et `total_bytes=101953003244`, cohérent avec `pvesm`. Les deep-links sont qualifiés par endpoint, le filtre d’historique est strict et les tests couvrent ces cas. **3 329 tests, typecheck et build verts ; rechargement du serveur VMIA toujours bloqué par sudo.** L’historique exclut aussi les points RBD legacy sans base logique et les signale dans l’UI, sans suppression InfluxDB ni série synthétique.

### Production — validation encore bloquée

- Production : aucun SSH et aucun déploiement. En labo, `.201` a été accédé en SSH avec autorisation ; `.202` et proxmox ont été déployés manuellement depuis leurs consoles.
- Aucun test de charge réel avec de nombreux clusters/nœuds et 1 000 VM ; seul un test synthétique existe. Pilote, canari et rollback réels non validés.
- La cible reste une production multi-clusters/multi-nœuds avec au plus deux sessions actives ; les données absentes, ambiguës ou obsolètes doivent rester `unknown`/`null`.

### Déploiement labo — PILOTES `.201`, `.202`, PROXMOX + API/UI VALIDÉS, PRODUCTION NON DÉPLOYÉE

1. **Fait côté serveur labo** : build rechargé et API `/api/ceph/v2` + `/api/ceph-history/v2` validées ; v5 et les routes legacy conservées pour le rollback.
2. **Fait sur `.201`** : script copié dans `/tmp/60-telegraf-nodes-corrected.sh`, sauvegardes Telegraf/Ceph effectuées.
3. **Fait sur `.201`** : `TELEGRAF_INFLUX_TOKEN` réutilisé sans affichage, dry-run puis exécution root avec `PROX4U_ENDPOINT_ID=clusterproxmox` conservé pour le pilote. `PROX4U_ENDPOINT_ID` reste optionnel : le serveur utilise le mapping endpoint/nœuds de la topologie et refuse les lignes ambiguës.
4. **Fait sur `.201`, `.202` et proxmox** : Telegraf actif et mesures `ceph_*` relues dans InfluxDB ; API Ceph v2 et Storage RBD validés en labo. Le déploiement production reste à faire séparément, avec rollback legacy sans DROP/DELETE InfluxDB.

## Lancer le service

```bash
./up.sh                                  # démarrage complet : InfluxDB (Docker) + Explorer + application
./server.sh start|stop|restart|status    # application seule → https://localhost:8080
```

- App en **HTTPS** (cert auto-signé, SAN localhost + IP VM) ; InfluxDB en HTTPS sur 8181 ; **Explorer** (UI InfluxDB 3) en HTTPS sur 8888
- Logs / pid : `logs/` (à la racine du projet, rien dans /tmp)
- Cron : `@reboot` + keepalive minute par minute sur `server.sh start` (idempotent) ; le conteneur InfluxDB se relance seul au boot (`restart: unless-stopped`)
- Dev (hot reload) : `pnpm dev` · Build : `pnpm build` · Vérif : `pnpm typecheck && pnpm test` (3 365 tests : 1 685 shared + 1 628 serveur + 52 web, au 01/01/2027)

---

## ✅ Fait — Module Ceph (issue GitHub #8) — TERMINÉ et validé en labo (2026-12-30)

Santé du cluster de stockage Ceph, **sans exporter mgr** (décision utilisateur) — CLI `ceph` sur le nœud mon.

### Où en est-on (checklist de reprise)
- [x] Collecte Telegraf `.k` déployée sur ProxSite1/ProxSite2/proxmox — tables `ceph_*` écrites toutes les ~60 s
- [x] Données validées en base : HEALTH_OK, osd.0 **+** osd.1, lab-rbd **+** .mgr, 33 PG, mon ProxSite1
- [x] Serveur : `/api/ceph` (flags en requête séparée) + widget KPI + boutons ⓘ accessibles — prox4u redémarré
- [x] Docs : post-mortem (`docs/postmortem-module-ceph-2026-12-30.md`), idées ProxMenux (`IDEES-proxmenux.md`), plans A–F ci-dessous
- [x] Point **D** (objets+quotas par pool) — script `.l` fait, gates verts ; **redéploiement nœuds requis**
- [x] Point **A** (pénalité Health Score Ceph) — commit `873f94c` ; section `health.json` `ceph` activée par défaut
- [x] Point **E** (tuile OSDs locales page nœud) — commit `873f94c`
- [x] Point **F** (check d'audit `storage.ceph_health`) — commit `873f94c` ; audit.json + config.ts + i18n
- [x] Point **C** (historique + capacité) — commit `d816b58` : `GET /api/ceph-history` (date_bin adaptatif)
      + widget add-only `ceph-capacity` (page endpoint v5) — 5 tests route
- [x] Point **B** (alarmes Centreon Ceph) — commit `c7fb78f` : 4 métriques (`ceph_health` /
      `ceph_osd_out` / `ceph_pg_degraded` / `ceph_pool_usage`, cible cluster), champ « Pool Ceph »
      au formulaire, moteur v2 inchangé (hystérésis/ack/maintenance) — **TABLEAU A–F COMPLET**
- [x] **Fixes UI graphe historique** (retours utilisateur 31/12) : arrondi des flottages InfluxDB
      (`1.7999…` → `1.8`, route `round2`/`roundInt` + KPI/tooltip 1 déc. — `ab3c859`) ; axe Y
      auto-adapté **avec plancher 10 %** / plafond 100 % (ni `max:100` figée ni auto pur — `1c26d09`,
      `4c04c06`)
- [ ] **Validation visuelle UI par l'utilisateur** (widget KPI + infobulles ⓘ + graphe historique
      + formulaire alarmes Ceph) → puis **commentaire + clôture issue #8**
      ⚠️ après les fixes : `sudo systemctl restart prox4u` (arrondi, serveur) + **Ctrl+Maj+R** (web)
- [ ] **Décision en attente (31/12)** : l'utilisateur a demandé « les autres graphiques ». Réponse
      donnée : seul « Historique Ceph » (usage cluster + par pool) existe ; la **projection de
      capacité** (« jours avant 90 % », prévue au plan C) est **reportée non buildée**, et il n'y a
      pas de courbes OSD/PG/I/O dans le temps. **En attente du choix utilisateur** (projection ?
      courbes OSD/PG/I/O ?) avant de coder quoi que ce soit.

### État final (validé en base, 22:27 UTC le 30/12)
- `ceph_health` : HEALTH_OK, osd_total=2, in=2, out=0, pg_total=33, usage 1.8 % (ProxSite1+2)
- `ceph_osd` : **osd.0 ET osd.1** (usage/weight/state/up) — les 2 au même timestamp (fix anti-fusion)
- `ceph_pool` : **lab-rbd (2.8 %) ET .mgr** ; `ceph_io` : idem ; `ceph_mon` : ProxSite1 rank 1 ;
  `ceph_pg` : active+clean ×33 ; `ceph_ver` : 19.2.7 squid ; `ceph_net` : public 192.168.1.0/24
- Widget KPI (bandeau santé + tuiles + barres) déployé ; serveur prox4u redémarré 23:26 CET
- Nœud `proxmox` : son propre Ceph dégénéré (mon seul, HEALTH_WARN) — exclut de la vue cluster
  par le filtre tag `node` ; visible dans l'endpoint `proxmox` uniquement (comportement voulu)

### Composants
- **Collecte** : script Telegraf exec `prox4u-telegraf-ceph.sh` — template `deploiement/60-telegraf-nodes.sh`
  **VERSION 2026-12-30.l** (objets+quotas pool, champs conditionnels), commit `6df8b72`, md5 `57f69eac39583f8f9d02fe12d75db652` ; throttle 60 s ;
  silencieux sans Ceph/python3 ; **self-test intégré** (exécute le script installé à l'installation,
  affiche N lignes ou l'échec + marqueur VERSION)
- **Format line protocol (spécifique Telegraf 1.40 / InfluxDB 3 Core — ne pas réintroduire)** :
  champs séparés par des **virgules** (jamais d'espace entre champs) ; jamais de `nan`, jamais de
  champ string vide ; **tag `k` = index de ligne** sur chaque mesure multi-lignes (anti-fusion :
  mêmes tags + même timestamp = point fusionné, et Telegraf écrit en précision seconde) ;
  dims métier en champs (schéma figé : pas de DROP/DELETE, conflit champ↔tag = HTTP 400)
- **Serveur** : `GET /api/ceph?endpoint=` (module `modules/ceph`, cache 1 min, filtre node de l'endpoint,
  dégradation douce par table, **flags lus en requête séparée** — la colonne peut ne pas exister)
- **Web** : `shared/ceph.ts` (tons) ; widgets add-only `ceph` (cluster) + `ceph-node` (nœud) ;
  `ceph-panel.tsx` = KPI visuels (commit `7831339`) + **boutons ⓘ accessibles** avec infobulles
  portal FR/EN `ceph.hint.*` (`0c35071` — portal fixed car l'overflow-hidden de la carte rognait
  l'infobulle CSS) ; i18n `ceph.*` FR/EN ; docs storage FR/EN + skill `storage` §8
- **Docs** : post-mortem complet `docs/postmortem-module-ceph-2026-12-30.md` (7 problèmes, approches
  échouées, méthodes de diagnostic) ; idées ProxMenux `IDEES-proxmenux.md`

### Reprise / opérations (commandes clés)
```bash
# Vérifier les données (depuis VMIA) :
TOK=$(grep '^INFLUX_TOKEN=' .env | cut -d= -f2)
curl -sk https://localhost:8181/api/v3/query_sql -H "Authorization: Bearer $TOK" -H 'Content-Type: application/json' \
  -d '{"db":"raw","q":"SELECT node, osd, usage_pct FROM ceph_osd WHERE time > now() - INTERVAL '"'"'5m'"'"'"}'

# Redéployer le script v2 sur UN nœud pilote (console du nœud, sans SSH) :
# copier deploiement/60-telegraf-nodes.sh dans /tmp/60-telegraf-nodes.sh via la console ;
# sur le nœud, en root :
# export TELEGRAF_INFLUX_TOKEN="…"
# PROX4U_ENDPOINT_ID est optionnel ; le mapping serveur utilise la topologie endpoint/nœuds.
# bash /tmp/60-telegraf-nodes.sh --dry-run
# bash /tmp/60-telegraf-nodes.sh
# systemctl restart telegraf   # si la configuration a changé
# grep -m1 'VERSION:' /usr/local/lib/prox4u-telegraf-ceph.sh  → 2026-12-31.v2

# Après modif du serveur/web : cd packages/server && npm run build ; cd ../web && npm run build ; sudo systemctl restart prox4u
```

**Actions requises** — commits `873f94c` (A/E/F), `d816b58` (C), `c7fb78f` (B), `ab3c859`
(arrondi), `1c26d09`+`4c04c06` (axe Y) : builds déjà faits sur VMIA →
**`sudo systemctl restart prox4u`** (serveur : pénalité Health Score, `/api/ceph-history` arrondi,
check d'audit, alarmes Ceph) + **Ctrl+Maj+R** dans le navigateur (web : widget « Historique Ceph »,
arrondi KPI/tooltip, axe Y plancher 10 %). **Pilote script Ceph v2 et API v2 validés en labo ; canari production et rollback legacy à valider séparément.**

### Reportés (hors périmètre actuel)
- Débit/latence par réseau + stats RGW par user/bucket (exigeraient exporter prometheus mgr / radosgw-admin)
- Lignes de test en base (TESTNODE/KTESTPOOL/PREC/TEMB/RIDHOST/osd 90-91) : invisibles dans l'UI
  (pas de tag `node` → filtrées), DROP/DELETE non supportés par InfluxDB 3 Core → résiduelles assumées
- Issue GitHub #8 : à commenter + clôturer après validation UI finale (décision utilisateur : « après validation »)
- Reliquats NFS assumés : entrée clusters.json obsolète, règle PBS orpheline `pbs-labo`, artefact KPI « Stockage 94-99 % »

## ✅ Pistes Ceph — points possibles + plans (TABLEAU A–F COMPLET — 2026-12-31)

### Contrainte « pas prometheus » — DÉCISION actée 2026-12-30 : on fait sans, définitivement

**Peut-on s'en passer avec une autre solution ? OUI** — pour tout, sauf le split réseau exact :

| Besoin | Solution sans prometheus | Statut / limite |
|---|---|---|
| Débit réseau « Ceph-like » | **① Plugin Telegraf `net`** (déjà collecté, zéro nouveau composant) : trafic par interface taggé du sous-réseau Ceph (`ceph_net` public 192.168.1.0/24) → à étiqueter « trafic interface (approx.) » ; **② `ceph tell osd.* perf dump`** (admin socket = CLI) : compteurs d'octets par OSD agrégés = débit cluster réel (throttle nécessaire) | ① = proxy interface (tout le trafic de l'interface) ; ② = agrégat cluster. Le **split public/cluster exact** n'existe qu'en perf counters mgr — assumé hors portée (dashboard Ceph natif en dépannage) |
| Débit cluster par OSD (finesse) | ② ci-dessus (`perf dump` : op_in_bytes/op_out_bytes/latences par OSD) | CLI — faisable si besoin un jour |
| RGW par user/bucket | `radosgw-admin user stats` / `bucket stats` — **CLI pur** | Rien au labo (pas de RGW) ; redevient accessible si RGW déployé |
| Latences OSD | `ceph osd perf` | **Déjà collecté** (commit_ms/apply_ms) |
| I/O clients par pool | `ceph osd pool stats` | **Déjà collecté** |
| Dashboard web Ceph natif (option dépannage) | Module `mgr/dashboard` (API HTTPS propre, **pas** prometheus) | Non activé au labo ; activable à la demande (`ceph mgr module enable dashboard`) |
| Tout le plan A–F | CLI `ceph` + Telegraf | **Aucune dépendance prometheus** |

### Points candidats (valeur décroissante)
| # | Point | Apport | Effort |
|---|---|---|---|
| A | Pénalité Health Score si Ceph WARN/ERR (façon quorum) | Le score global reflète le stockage | Faible |
| B | Règles d'alarme Centreon Ceph (santé, OSD down, PG degraded, pool > seuil) | Surveillance active (hystérésis/ack/maintenance) | Faible-moyenne |
| C | Graphiques historique + capacity planning Ceph | Tendance + projection « jours avant 90 % » | Moyenne |
| D | Objets + quota par pool | Croissance par pool, pas seulement octets | Faible |
| E | UX page nœud : tuile OSDs locales (1/1) | Lève l'ambiguïté cluster/nœud | Très faible |
| F | Check d'audit `storage.ceph_health` | 2ᵉ regard (page Audit) | Faible |

### Plans détaillés

**A — Pénalité Health Score Ceph** (pattern `backup` du plan 28 / quorum) — ✅ FAIT (commit `873f94c`)
1. `shared/health.ts` : `computeHealthScore` accepte un argument optionnel `ceph`
   (`{status, osdOut}`) — HEALTH_WARN −10, HEALTH_ERR −25, OSD out −5 chacun (plafonné) ;
   section `health.json` `ceph` (défaut activé, seuils/pénalités surchargeables, hot-reload)
2. `poller.ts` : appel `fetchCephData` par endpoint (déjà en cache serveur 1 min) → transmis au score
3. Détail des pénalités + badge : rendus automatiquement (mécanisme existant)
4. Tests shared (fixtures ceph warn/err/osd-out) ; gates tsc/tests/build

**B — Alarmes Centreon Ceph** (pattern règles capteurs GitHub-4) — ✅ FAIT (commit `c7fb78f`)
1. `modules/centreonnsca` : 4 métriques Ceph (`ceph_health`, `ceph_osd_out`,
   `ceph_pg_degraded`, `ceph_pool_usage`) — source InfluxDB raw (tables `ceph_*` via
   `fetchCephData`, cache 60 s par endpoint) ; cibles `kind=cluster` (+ `target.pool`
   pour `ceph_pool_usage`) ; moteur v2 inchangé (hystérésis, ack, maintenance, heartbeat)
2. UI `/alarms` : les 4 métriques au sélecteur (CLUSTER_METRICS) + champ « Pool Ceph »
   (rule-form) ; provisioning Centreon automatique (mécanisme existant)
3. Tests : shared +7 · engine +6 · routes +3

**C — Historique + capacity planning Ceph** — ✅ FAIT (commit `d816b58`)
1. Route serveur `GET /api/ceph-history?endpoint=&days=1..30` : `ceph_health.usage_pct` +
   `ceph_pool.used_pct` par pool depuis `raw` — bins date_bin adaptatifs (1 h/3 h/1 j),
   filtre node de l'endpoint, cache 5 min, tables absentes → séries vides (jamais de 500)
2. Web : widget add-only `ceph-capacity` (page endpoint v5) — graphe % (ligne cluster +
   pointillées par pool), KPI usage + pool le plus plein, sélecteur 1j/7j/30j, refresh 5 min.
   Projection régression « jours avant 90 % » = non fait (reportée — capacity.ts par pool
   demanderait un modèle par pool ; à replanifier si besoin)
3. Note UI « collecte depuis le JJ/MM » : non faite (historique court visible nativement)

**D — Objets + quota par pool** — ✅ FAIT (commit `6df8b72`)
1. Script Telegraf (VERSION `.l`) : `ceph df detail` → `objects`, `quota_max_objects`,
   `quota_max_bytes` dans la ligne `ceph_pool` (champs virgulés, omis si absents — jamais nan)
2. `modules/ceph/data.ts` : colonnes + types ; `shared/ceph.ts` : champs `CephPool`
3. Panneau : colonne « objets » + badge quota si défini ; self-test + smoke test forme quota

**E — Tuile OSDs locales (page nœud)** — ✅ FAIT (commit `873f94c`)
1. `ceph-panel.tsx` : quand `node` est fourni, tuile OSDs = `x/y` **locaux** (liste filtrée par
   host) + sous-titre « cluster : 2/2 » ; sections cluster inchangées
2. Zéro backend ; validation visuelle page nœud

**F — Check d'audit `storage.ceph_health`** — ✅ FAIT (commit `873f94c`)
1. `shared/audit.ts` : check `ceph_health` (INFO conforme si HEALTH_OK, WARN si WARN, CRIT si ERR
   + checks nommés en preuve) ; `CHECKS_META` (pourquoi/seuil) ; section `audit.json` (activation)
2. `poller.ts` : `fetchCephData` par endpoint (réutilise le cache A) → résultat dans le snapshot audit
3. Page `/audit` + colonne Audit : pris en charge automatiquement ; tests shared

## Incident clos 2026-12-30 — VM NFS (témoin de quorum)

Redémarrage brutal du labo → VM NFS sans réseau (ifupdown hors service + stanzas `allow-hotplug`) ; QDevice en échec TLS ; NFS membre « demi-nœud » (sans pvedaemon/pveproxy/pvestatd) → alerte Prox4u « Nœud NFS hors ligne ». Corrigé **sans changer l'application** : ifupdown réinstallé + `auto` ens18/ens19 ; `pvecm delnode NFS` + `pvecm qdevice setup 192.168.1.190` (qnetd externe, quorum 3 votes / seuil 2) ; corosync/qdevice-client désactivés sur NFS ; dépôt enterprise bookworm fantôme désactivé. Reliquat assumé : alerte « Stockage à 94-99 % » = artefact KPI poller (LUN iSCSI compté engagé à 100 % — `getStorage()` branche iscsi `used = Σ tailles VG`), correctif à réouvrir en issue.

---

## ✅ Fait — Phase 1 « Écran d'accueil Manager » (livrée, vérifiée sur le cluster réel)

### Monorepo & stack
- pnpm workspaces : `packages/shared` (types + logique pure), `packages/server` (Fastify + TS), `packages/web` (Vite + React 18 + Tailwind v4)
- Graphiques : Tremor 3.18.7 (aire, donut, barres) + ECharts 6 (jauge, projections pointillées, markArea seuils)
- i18next FR/EN (toggle dans la topbar), thème clair shadcn-style

### `packages/shared`
- Types complets (snapshot dashboard, KPI, PRA, capacité, alertes…)
- Logique pure testée : **health score** (pénalités déterministes), **PRA N-1 multi-site** (allocation CPU/RAM toutes VMs, disk exclu), **capacity planning** (régression linéaire 30 j, jours avant 90 %)
- Clés i18n FR/EN · **20 tests vitest passants**

### `packages/server`
- `proxmox-client.ts` : API PVE 9 (token `PVEAPIToken`, TLS auto-signé géré) — `/cluster/status`, `/cluster/resources`, `/nodes/{n}/status`, `/storage`, `/pools`, `rrddata`
- `poller.ts` : tick 5 s, snapshot agrégé, tampon journalier 30 j (backfill RRDDATA au démarrage), top consommateurs, agrégats pools, alertes
- `ws-hub.ts` : push WebSocket `/ws` (snapshot immédiat + push 5 s)
- Routes REST : `/api/health`, `/api/dashboard`, `/api/capacity` (cache 5 min), `/api/trends` (cache 5 min)
- SPA servie par Fastify (`packages/web/dist`)
- `mock-source.ts` : 3 scénarios (nominal / dégradé / critique) — 2 bâtiments × 3 nœuds, PRA ok/warn/crit, nœud down → `MOCK=true MOCK_SCENARIO=…`

### `packages/web` — dashboard
- **Health Score** : jauge ECharts + libellé Nominal/Dégradé/Critique + détail des pénalités
- **4 KPIs** : nœuds actifs · allocation CPU/RAM (barres) · stockage (% + To libres) · VMs en marche/arrêtées
- **PRA N-1** : jauges d'absorption par site 🟢🟠🔴 + bannière globale (mono-site → « non applicable »)
- **Capacity planning 30 j** : 3 courbes lissées + projections pointillées + bandes seuils 80/90 % + badges « à 90 % dans ~X j » / pente
- **Top 5 consommateurs** : table par VM (nœud, pool, CPU, RAM) + barres par pool (équipe)
- **Tendance 7 j** : aire lissée CPU/RAM cluster + donut répartition OS/types
- **Santé des nœuds** : table (état, CPU, RAM, disque système, uptime)
- **Alertes actives** : liste visuelle (nœud down, seuils, PRA)

### Vérifications effectuées
- `pnpm typecheck` + `pnpm test` + `pnpm build` : OK
- Rendu réel validé par capture headless (Chromium/Playwright) : dashboard complet sur données réelles, **zéro erreur console**
- WS validé : snapshot immédiat + push 5 s · Mock validé sur les 3 scénarios
- Cluster réel branché : nœud `proxmox` online, score 100, stockage 26 % (2.8/10.8 To), 4 VMs

### Bugs notables corrigés (à retenir)
| Bug | Cause / fix |
|---|---|
| Nœuds non détectés | PVE 9 : `/cluster/status` renvoie `name` (pas `node`) |
| `no-details` inconnu | PVE 9 a retiré le paramètre sur `/cluster/resources` |
| Graphiques Tremor noirs/gris | Classes de couleur générées **à l'exécution** (`fill-blue-500`…) → `@source inline("…")` dans `index.css` + tokens sémantiques `tremor-*` dans `@theme` |
| Barres/aire débordantes | Root Tremor impose `h-80` → passer la hauteur en prop `className="h-40"` (twMerge) |
| Graphe capacité vide | `useEChart` initialisait au mount alors que le div n'existait qu'après l'arrivée des données → init paresseux |
| i18n non interpolé | i18next exige `{{var}}` (double accolade) |
| pnpm 12 refusait les build scripts | `allowBuilds: esbuild: true` dans `pnpm-workspace.yaml` |

### Opérations
- `server.sh` à la racine : start/stop/restart/status, idempotent, logs dans `logs/server.log`
- Config : `.env` (PVE_URL, PVE_USER, PVE_REALM, PVE_TOKEN_ID, PVE_TOKEN_VALUE, MOCK, MOCK_SCENARIO, PORT)
- Topologie sites : `sites.json` (actuellement 1 site « Site principal » → nœud `proxmox`)

---

## ✅ Fait — InfluxDB 3 Core + TLS + déploiement Docker (livré, validé de bout en bout sur la VM)

### Historique des métriques dans InfluxDB
- **Docker Compose** : image `influxdb:3.11.5-core`, port 8181 (HTTPS), conteneur **non-root** (`user: ${INFLUX_UID:-1500}:${INFLUX_GID:-1500}`), token admin en secret bind-mount
- **Double base** : `raw` (rétention 31 j, écriture du poller toutes les 5 s) + `consolidated` (rétention ∞, fenêtres 5 min agrégées par `influx-consolidator.ts`)
- **Lecture API** : InfluxDB d'abord (`date_bin`), repli RRD Proxmox si base vide + champ `source` dans la réponse + badge UI
- Particularités 3 Core retenues : pas d'org/bucket (concepts v2), `/api/v3/query_sql` en JSON `{db, q}`, Bearer exigé même sur `/health`, timestamps UTC sans suffixe → parser comme UTC (`influxTsToUnix`)

### TLS partout
- App (8080) + InfluxDB (8181) en HTTPS, certs auto-signés 10 ans avec SAN (`localhost`, `127.0.0.1`, `VMIA`, `192.168.1.180`, `192.168.100.180`)
- `scripts/tls-init.sh` (certs, `TLS_SAN_EXTRA`) · `scripts/influx-init.sh` (token admin + sync `.env`)
- L'app fait confiance au CA InfluxDB local via `INFLUX_CA_CERT` (undici) ; un client externe doit accepter le cert auto-signé

### Déploiement & opérations
- **TOUT dans le répertoire projet** (pas de named volumes) : `data/tls/`, `data/influxdb/` (chown 1500:1500), `data/explorer/` (chown 1500:1500), `data/consolidation-state.json`
- `up.sh` : prérequis (env, certs, token, ownership) → conteneur → attente `/health` → Explorer (optionnel) → app
- **Explorer** (`influxdata/influxdb3-ui:1.9.0`, mode admin, port 8888 HTTPS) : UI officielle InfluxDB 3 — requêtes SQL + visualisations ; connexion préconfigurée dans `data/explorer/config/config.json` vers `https://influxdb:8181` (SAN `DNS:influxdb` dans le cert) ; clé de session `EXPLORER_SESSION_KEY` dans `.env` ; HTTPS via env `SSL_CERT_PATH`/`SSL_KEY_PATH` (certs montés sur `/etc/nginx/ssl/{cert,key}.pem`)
- Stockage UTC / affichage heure locale du navigateur (choix acté, voir skill §8)

### Validation E2E sur la VM (`VMIA`)
- Conteneur healthy, écritures temps réel dans `raw` (quelques secondes d'ancienneté), consolidateur actif, tous les endpoints API en `source: influx`
- Accès réseau validé : `https://192.168.1.180:8181/health` et `https://VMIA:8181/health` → 200

### Pièges rencontrés (corrigés — ne pas réintroduire)
| Piège | Fix |
|---|---|
| Crash loop conteneur : user non-root ne lit pas la clé TLS en 600 | clés TLS en **644** (`tls-init.sh` génère ainsi) |
| Crash loop conteneur : `data/influxdb/` owned par l'hôte | `chown -R 1500:1500 data/influxdb` + user hôte `influxdb` (uid/gid 1500) |
| Conflit d'ownership sur l'état du consolidator | état dans `data/consolidation-state.json`, **hors** de `data/influxdb/` |
| Décalage 2 h sur les graphiques | InfluxDB renvoie des ISO sans suffixe → `influxTsToUnix` (parse UTC) |
| `server.sh` healthcheck en http:// alors que l'app sert HTTPS | `server.sh` lit `TLS_CERT` du `.env` → https + `--cacert` |
| Explorer : image `influxdb3-ui:1.11.0` introuvable sur Docker Hub | tag stable le plus récent = **1.9.0** (vérifier les tags avant de pinner) |
| Explorer : HTTPS silencieux en HTTP-only si certs mal montés | l'entrypoint attend les env **`SSL_CERT_PATH`/`SSL_KEY_PATH`** (montés sur `/etc/nginx/ssl/{cert,key}.pem`, chemins exacts de nginx.conf) ; sinon il coupe le bloc HTTPS et écoute 8080 |
| Explorer : crash au démarrage « /db not writable » | `data/explorer/` doit être chown **1500:1500** (conteneur non-root `influxui`, idem InfluxDB) |

---

## ✅ Fait — Multi-cluster / nœuds autonomes + menu gauche (livré, typecheck/build/tests OK)

### Config `clusters.json`
- `clusters.json` (chmod 600, **gitignored**) : liste d'endpoints `{id, name, url, token}` (token API inline `user@realm!tokenid=value`) ; template commité `clusters.example.json`
- Repli mono-endpoint : sans `clusters.json`, un endpoint `default` est construit depuis `PVE_*` du `.env` (comportement d'avant conservé)
- Validation zod fail-fast au démarrage (URL/token invalides → crash explicite, pas de demi-démarrage)
- `sites.json` : champ `endpoint` rattache chaque site/bâtiment à son endpoint (PRA par endpoint)

### Backend
- `config.ts` : `EndpointConfig[]` + `defaultEndpointId` ; `proxmox-client.ts` instancié **par endpoint**
- `poller.ts` réécrit multi-endpoints : état isolé par endpoint (snapshot, buffer journalier 30 j, lastError), tick **parallèle**, snapshot global `MultiDashboardSnapshot` ; un endpoint en panne n'impacte pas les autres
- `ws-hub.ts` : push `MultiDashboardSnapshot` (tous les endpoints + défaut)
- Routes : `/api/dashboard` (multi), `/api/endpoints` (liste compacte pour la sidebar), `/api/capacity|trends|metrics?endpoint=<id>[&node=<n>]` (404 si id inconnu) ; caches par endpoint (+ nœud pour metrics)
- Snapshot enrichi : `NodeHealth` porte ip/cpus/mem/loadavg/version ; `DashboardSnapshot.vms[]` (compactes, par nœud) pour la page nœud
- InfluxDB : tag `cluster` sur chaque écriture ; consolidator `GROUP BY t, cluster, node(, vmid, name)` ; requêtes filtrées `WHERE cluster = ?` avec `COALESCE(cluster, '<defaultId>')` pour les lignes legacy (pas de backfill RRD)
- Mock : 2 endpoints démo (`demo-a` 2 bâtiments/6 nœuds, `demo-b` 1 bâtiment/2 nœuds) — `MOCK=1`

### Frontend
- `react-router-dom@^6` : `/` → vue d'ensemble, `/e/:endpointId` → dashboard complet de l'endpoint (ancienne page `dashboard.tsx` remplacée par `pages/endpoint.tsx`)
- **Sidebar** (`components/layout/sidebar.tsx`) : logo, « Vue d'ensemble », section « PROXMOX » (une entrée par endpoint avec dot de statut 🟢/🟠/🔴 + score, sous-entrées par nœud), footer état WS
- **Topbar** réécrite : santé globale (pire label + min des scores), compteur serveurs Proxmox/nœuds, badges mock/WS, contrôles langue/thème/layout
- **Terminologie UI** : « Endpoint(s) » jamais affiché → « Proxmox » / « Serveurs Proxmox » (FR/EN) ; le terme technique reste en interne (code, config, API)
- `pages/overview.tsx` : KPIs agrégés pondérés (`aggregateKpis`), cartes santé par endpoint, alertes union préfixées par endpoint, table endpoints (nœuds, VMs, score)
- **Page nœud** (`pages/node.tsx`, route `/e/:endpointId/n/:nodeId`) : KPIs CPU/RAM/disk/charge du nœud, historique CPU/RAM/réseau (`/api/metrics?node=`), VMs hébergées ; sous-entrées par nœud dans la sidebar (dot de sévérité)
- **Surallocation (overcommit)** : `KpiSummary.cpuAllocatedCores/ramAllocatedBytes` + `NodeHealth.cpuAllocCores/ramAllocBytes` (Σ allocations VMs, templates exclus) ; carte `OvercommitCard` du dashboard endpoint, colonnes « CPU × / RAM × » de la vue d'ensemble, badges dans l'en-tête page nœud. Teintes : ≥2× warn, ≥3× crit
- Store/hooks : état multi dans `store/dashboard.ts` (`multi`, données lourdes par endpoint id), `useMulti()` / `useEndpoint(id)` ; `loadHeavy(endpointId)` au montage + refresh 5 min

### Vérifications effectuées
- `pnpm typecheck` + `pnpm test` (20 shared + 24 server) + `pnpm build` : OK
- Smoke test mock (`MOCK=1`) : `/api/dashboard` multi, `/api/endpoints`, metrics/capacity par endpoint, 404 endpoint inconnu, fallback `defaultEndpointId` en mode mock
- **Validé sur le cluster réel** : endpoint `proxmox` (clusters.json) online, score 100, 5/6 VMs ; `/api/metrics?endpoint=proxmox` en `source: influx` ; SPA `/` et `/e/proxmox` en 200 ; écritures InfluxDB taggées `cluster=proxmox` (lignes legacy sans tag lues via COALESCE)
- **Surallocation validée** : cluster réel `proxmox` → CPU ×1.46 (35 vCPU / 24 cœurs), RAM ×0.62 (84/135 Go) ; nœuds ClusterProxmox sans VMs → ×0.00 ; mode mock cohérent (×0.1–0.9 selon charge simulée)

### Pièges rencontrés (corrigés)
| Piège | Fix |
|---|---|
| `@proxmox/shared` résolu via son **dist** (tsup) par server/web | rebuilder shared après toute modif de types, sinon typecheck server/web sur du dist périmé |
| Mode mock : `defaultEndpointId` de `clusters.json` (`proxmox`) absent de la liste mock | fallback au 1er endpoint dans `index.ts` si le default n'existe pas |
| Cluster multi-nœuds compté « 2/3 nœuds » + score pénalisé | `/cluster/status` renvoie en 1re entrée le **cluster lui-même** (sans `online`) sur un vrai cluster → filtrer `type === 'node'` dans `getNodes()` et `getStorage()` (inexistant sur un nœud standalone) |
| `loadavg` renvoyé par l'API PVE en **tableau de chaînes** (`["1.62","2.17","1.95"]`) → crash `.toFixed` côté navigateur | helper `loadavg()` dans `proxmox-client.ts` (conversion via `num()`, qui accepte désormais les nombres en chaîne) ; tuple `[number, number, number] \| null` garanti |

---

## ✅ Fait — Politique de surallocation externalisée (`overcommit.json`) (livré, validé mock + cluster réel)

### Fichier de config `overcommit.json` (racine, commité)
- Source unique des **ratios de surallocation** (échelles par ressource) ET du **code couleur d'usage** :
  ```json
  { "usage": { "warnPct": 70, "critPct": 90 }, "hostRamProvisionPct": 10,
    "cpu": { "okMax": 2, "warnMax": 4 }, "ram": { "okMax": 1, "warnMax": 1.2 },
    "disk": { "okMax": 1, "warnMax": 1.5 } }
  ```
- Sémantique : `ratio ≤ okMax` → 🟢 · `≤ warnMax` → 🟠 · au-delà 🔴 (bornes incluses côté OK/warn)
- **Hot-reload sans restart** : mtime vérifié à chaque tick du poller (5 s) ; fichier modifié et valide → appliqué + log ; invalide → config précédente conservée + warning (pas de retry tant que le mtime ne change pas) ; absent au démarrage → defaults intégrés
- Validation zod fail-fast au démarrage (même pattern que `clusters.json`)

### Formules actées (remplacent l'échelle unique <2×/≥2×/≥3× de la Phase 1)
| Ressource | Formule | 🟢 | 🟠 | 🔴 |
|---|---|---|---|---|
| CPU | Σ vCPU alloués / cœurs physiques | ≤ 2× | 2–4× | > 4× |
| RAM | (Σ maxmem + provision hôte 10 %) / RAM physique | ≤ 1× | 1–1.2× | > 1.2× |
| Disk | Σ maxdisk / capacité pools thin (LVM-thin/ZFS/Ceph RBD) | ≤ 1× | 1–1.5× | > 1.5× (« — » si aucun thin) |

- Provision hôte RAM : constante `hostRamProvisionPct` (défaut 10 %) dans le numérateur — vision prudente, cohérente avec le PRA
- Disk : dénominateur = Σ total des datastores **thin uniquement** (`THIN_STORAGE_TYPES` dans shared) ; sans sens sur stockage thick → « — »

### Implémentation
- `shared/overcommit.ts` : types + fonctions pures testées (`overcommitTone`, `usageSeverity`, `computeOvercommit`, `isThinStorage`) — **14 tests** ; `KpiSummary.diskAllocatedBytes` / `diskThinTotalBytes` ; `MultiDashboardSnapshot.overcommit` (poussé en WS)
- Server : chargement + hot-reload dans `config.ts` (`reloadOvercommitConfig` appelé à chaque tick du poller) ; sévérité des nœuds pilotée par la config
- Web : **plus aucun seuil codé en dur** — hook `useOvercommitConfig()` ; `OvercommitCard` 3 blocs (barres à échelles propres, pleine à 2× la borne crit), colonnes CPU ×/RAM ×/Disque × de la vue d'ensemble, badges page nœud, KPIs/barres/table nœuds/storage/bandes du graphe capacité tous lisent la config
- `severityForPct` supprimé (doublon) ; `THRESHOLDS` conservé pour les formules déterministes health score / PRA (seuils fixes documentés)

### Vérifications effectuées
- `pnpm typecheck` + `pnpm test` (34 shared + 24 server) + `pnpm build` : OK
- Smoke mock (8090) : config dans le snapshot, hot-reload validé (modif → appliqué en <5 s), fichier invalide → config précédente conservée + warning, restauration → rechargée
- **App réelle redémarrée** : cluster `proxmox` → disk ×0.34 (4/11.8 To thin), config bien poussée

### Pièges rencontrés (corrigés)
| Piège | Fix |
|---|---|
| `health.test.ts` en décalage avec les champs `NodeHealth`/`KpiSummary` ajoutés au jalon multi-cluster (typecheck cassé avant ce travail) | fixtures complétées (cpus, mem*, loadavg, allocations) |

---

## ✅ Fait — Drag & drop + resize des blocs sur les deux pages (livré, validé en navigateur)

### Problème signalé
« Les graphiques doivent être déplaçables et redimensionnables — cela n'est pas le cas. » Diagnostic : la **vue d'ensemble (`/`, page d'accueil) n'avait aucune grille** (CSS grid statique) ; le dashboard endpoint fonctionnait déjà mais avec une mauvaise visibilité des poignées + un bug CSS qui écrasait nos overrides.

### Corrections
- **Vue d'ensemble (`overview.tsx`)** : passage en `ResponsiveGridLayout` (mêmes réglages que l'endpoint : 12 colonnes, rowHeight 90, marge 16) — 4 KPIs + cartes endpoints (dynamiques `ep-<id>`, 3/rangée) + alertes + table, tous déplaçables/redimensionnables
- **Layout par défaut calculé** pour la vue d'ensemble (`overviewDefaultLayout` : positions des cartes endpoints dérivées du nombre d'endpoints) **fusionné avec les positions persistées** — un nouvel endpoint reprend son emplacement naturel sans écraser le travail de l'utilisateur ; memo stabilisé sur les ids (pas de re-layout à chaque push WS 5 s)
- **Cartes endpoint de la vue d'ensemble** : plus de `<Link>` sur toute la carte (qui annulait le drag via `cancel: a`) — seul le titre est cliquable, en-tête `draggable`
- **Bug CSS (les deux pages)** : `main.tsx` importait `index.css` AVANT `react-grid-layout/css/styles.css` → nos overrides sombres (placeholder indigo au lieu du rouge, poignée 14 px) étaient silencieusement écrasés par le CSS de base. Ordre inversé.
- **Visibilité** : poignée de resize visible en permanence (opacité 0,45 → 1 au survol, au lieu d'invisible jusqu'au hover) ; curseur grab/grabbing sur les en-têtes

### Vérifications effectuées (Playwright, instance mock HTTP 8090)
- Vue d'ensemble : drag ✓ (carte Démo A déplacée), resize ✓ (KPI Stockage 300×196 → 511×302), **persistance après reload ✓** (positions identiques, 8/8 items), bouton « Réinitialiser la disposition » ✓
- Dashboard endpoint : drag ✓, resize ✓, placeholder indigo pendant le drag ✓ (overrides CSS bien appliqués : poignée 14 px / opacité 0,45)
- `pnpm typecheck` + `pnpm test` (34 shared + 24 server) + `pnpm build` : OK ; app réelle redémarrée (8080)

### Pièges rencontrés (corrigés)
| Piège | Fix |
|---|---|
| `<Link>` sur toute la carte endpoint → mousedown dans un `<a>` annule le drag (`cancel` selector) | titre seul cliquable, en-tête `draggable` |
| `layouts` recalculé à chaque push WS (nouvelle identité d'objet) → risque de re-layout pendant un drag en cours | memo sur la clé des ids endpoints + objet `layouts` memoïsé |
| Import CSS RGL après `index.css` → overrides écrasés (même spécificité, cascade) | ordre inversé dans `main.tsx` |

---

## ✅ Fait — Procédure de déploiement sur serveur externe (livré, tarball testé de bout en bout)

### Périmètre (arbitrages utilisateur)
App déployée **hors infrastructure Proxmox** (serveur dédié), **sans git** pour l'instant (transfert par tarball), doc **FR/EN**. Objectif : zéro GUI — comptes et tokens créés par commandes.

### Livrables
- **`deploiement/10-proxmox-token.sh`** (root sur chaque PVE, idempotent, `--dry-run`) : rôle `ManagerReader` (`DA.Read,DA.Audit,VM.Audit,Sys.Audit,SDA.Audit,SDI.Audit,SN.Audit` — 100 % lecture seule, calibré sur les endpoints de l'app) + user dédié `manager@pve` + token API (`--privsep 0`) + ACL datacenter + **auto-test** (`/cluster/resources` → DA.Read, `/nodes/{n}/status` → Sys.Audit) ; valeur du token affichée une seule fois avec les 3 champs `clusters.json` + commande de rotation
- **`deploiement/20-package-release.sh`** : build + tarball daté dans `releases/` (source + `dist/` pré-buildé, exclusions secrets/état, **garde-fou** qui abandonne le paquet si un fichier sensible est détecté)
- **`deploiement/DEPLOY.md`** (FR/EN) : 9 étapes — prérequis réseau (sortant 8006, entrant 8080), tokens PVE, transfert tarball, user dédié `proxmox`, config locale (`.env`, TLS avec SAN = IP du serveur, InfluxDB init), endpoints (`clusters.json` 600 + `sites.json` + `overcommit.json`), démarrage + vérifications, systemd, opérations courantes (mise à jour, rotation token, sauvegarde `data/`)
- **`deploiement/proxmox-manager.service`** : unit systemd (user `proxmox`, `WorkingDirectory=/opt/proxmox-manager`, `Restart=always`) ; InfluxDB/Explorer déjà en `restart: unless-stopped` dans le compose
- README : prérequis + structure mis à jour (pointeurs `10-proxmox-token.sh` / `DEPLOY.md`)

### Vérifications effectuées
- `10-proxmox-token.sh --dry-run` : commandes affichées copiables (`printf %q`), idempotence simulée ✓ — **à exécuter sur le PVE réel au prochain déploiement** (pas d'accès shell PVE depuis la machine de dev)
- **Simulation serveur cible complète** : tarball → extraction dans un répertoire propre → `pnpm install --prod` → démarrage mock → `/api/health` 200 + endpoints OK ✓
- `pnpm typecheck` + `pnpm test` (34 shared + 24 server) + `pnpm build` : OK

### Pièges rencontrés (corrigés)
| Piège | Fix |
|---|---|
| Serveur frais : crash au démarrage (`ENOENT data/tls/influxdb-cert.pem`) même avec InfluxDB désactivé — le CA était chargé dès que `INFLUX_CA_CERT` était renseigné, or `.env.example` le pré-remplit et `data/` est hors tarball | `index.ts` : `trustInfluxCa` uniquement si `config.influx.enabled` (cohérent avec « InfluxDB optionnel » du README) — détecté par la simulation de déploiement |
| Malentendu « deux backends Proxmox » → implémentation de 2 tokens (`full`/`history`) alors que l'utilisateur voulait **deux buckets InfluxDB** — qui existent déjà (`raw` 31 j toutes métriques + `consolidated` ∞ 5 min, consolidateur auto) | Revert complet du dual token (script, config, client, template, tests, docs) ; ajout d'une sous-section FR/EN dans DEPLOY.md §5 documentant les deux bases InfluxDB |

---

## ✅ Fait — Scripts à noms parlants + ordre numéroté (livré, docs FR/EN à jour)

### Périmètre (arbitrage utilisateur)
« Il faut des noms parlants : action sur Proxmox → `proxmox` dans le nom, action sur InfluxDB → `influxdb`, et si ordre → numéroter. Un humain doit comprendre facilement l'organisation et lors d'exécution. » + validation des propositions A/B/C/D de la veille.

### Renommage (numéro = ordre d'exécution DEPLOY.md, pas de 10 pour insérer)
| Avant | Après | Machine |
|---|---|---|
| `scripts/pve-token.sh` | **`scripts/10-proxmox-token.sh`** | chaque serveur Proxmox (§2) |
| `scripts/package.sh` | **`scripts/20-package-release.sh`** | machine de dev (§3) |
| — (nouveau, prop. A) | **`scripts/30-env-setup.sh`** | serveur app (§5) |
| `scripts/tls-init.sh` | **`scripts/40-tls-init.sh`** | serveur app (§5) |
| `scripts/influx-init.sh` | **`scripts/50-influxdb-init.sh`** | serveur app (§5) |

`up.sh` / `server.sh` (racine) conservés : commandes d'opération courante, pas des étapes numérotées.

### Améliorations A/B/C/D
- **A — `30-env-setup.sh [user]`** : crée `.env` depuis le template s'il est absent ; remplit `INFLUX_UID`/`INFLUX_GID` (uid/gid du user cible, défaut user courant) et `EXPLORER_SESSION_KEY` (`openssl rand -hex 32`) si vides/`CHANGE_ME` — **jamais écrasés** si déjà définis à une autre valeur ; affiche les étapes suivantes.
- **B — compose** : port API InfluxDB `8181:8181` → **`127.0.0.1:8181:8181`** (l'app se connecte en localhost, l'API n'est plus exposée au réseau ; Explorer passe par le service Docker `influxdb:8181`, 8888 reste ouvert).
- **C — `up.sh`** : refuse de démarrer Explorer si `EXPLORER_SESSION_KEY` vide/`CHANGE_ME` (message explicite avec la commande à utiliser) au lieu de lancer une UI d'admin avec clé faible.
- **D — DEPLOY.md §7** : vérifications attendues côté InfluxDB (`docker compose ps` healthy + log « InfluxDB prêt : bases raw (31 j) + consolidated (∞) ») + mention du binding 8181 localhost ; §5 réécrit avec la séquence numérotée.

### Vérifications effectuées
- `bash -n` sur chaque script ✓ · `10-proxmox-token.sh --dry-run` ✓ · `30-env-setup.sh` testé dans un répertoire temporaire (pas sur le `.env` réel de dev) ✓
- grep final : plus aucune occurrence des anciens noms dans les fichiers vivants ✓
- `docker compose config` valide après le binding 8181 ✓ · conteneur InfluxDB recréé + health re-vérifié ✓
- Pas de code TS touché → pas de typecheck/test requis

### Pièges rencontrés (corrigés)
| Piège | Fix |
|---|---|
| `30-env-setup.sh` écraserait un `INFLUX_UID/GID` déjà personnalisé (ex. machine de dev `1500`) et casserait la cohérence avec l'ownership de `data/` | valeur du template (`1500`) ou vide → remplacée ; **autre valeur conservée** + avertissement |

---

## ✅ Fait — Dossier `deploiement/` : kit de déploiement regroupé (livré, tarball re-testé)

### Périmètre (arbitrage utilisateur)
Regrouper dans un sous-répertoire `deploiement/` **tous** les fichiers et procédures du déploiement — c'est **un livrable autonome** : procédure + tous les scripts (PVE, dev, serveur app) + unit systemd, rien en dehors.

### Déplacements (état final — feedback utilisateur : « il faut tous les éléments dans deploiement, c'est un livrable »)
| Avant | Après |
|---|---|
| `DEPLOY.md` (racine) | `deploiement/DEPLOY.md` (+ en-tête listant le contenu du dossier) |
| `deploy/proxmox-manager.service` | `deploiement/proxmox-manager.service` (dossier `deploy/` supprimé) |
| `scripts/10-proxmox-token.sh` | `deploiement/10-proxmox-token.sh` (tourne sur le PVE) |
| `scripts/20-package-release.sh` | `deploiement/20-package-release.sh` (outil de dev) |
| `scripts/30-env-setup.sh`, `40-tls-init.sh`, `50-influxdb-init.sh` | `deploiement/…` (installation serveur app) — **dossier `scripts/` supprimé** |

`deploiement/` est désormais **le livrable de déploiement, autonome — déplaçable tel quel** : procédure + les 5 scripts numérotés + unit systemd **+ le tarball de l'application dans `releases/`**.

### Correction « kit déplaçable » (feedback utilisateur : « si je déplace le contenu de ce répertoire, je n'arrive pas à déployer »)
Première version insuffisante : les scripts étaient **ancrés à l'arbre de l'app** (`cd "$(dirname $0)/.."` = « mon parent est la racine ») et l'application n'était pas dans le dossier → déplacer le kit cassait tout. Corrections :
- **Scripts 30/40/50** : 1er argument optionnel `[dossier-install]` (défaut = dossier parent du kit → usage depuis `/opt/proxmox-manager/deploiement/…` inchangé) ;
- **`20-package-release.sh`** : tarball produit **dans `deploiement/releases/`** (exclu du tarball lui-même, pas de récursion) → le kit contient l'application ;
- **Flux cible** : `scp -r deploiement root@cible:/tmp/` → depuis le kit : extraction `releases/*.tar.gz` vers `/opt/proxmox-manager`, puis `./30-env-setup.sh /opt/proxmox-manager proxmox` → `40` → `50` → `up.sh` ;
- DEPLOY.md §3-§5 réécrits autour du « déplacer le kit » ; `.gitignore` : `deploiement/releases/`.

### Vérifications effectuées
- `bash -n` sur tous les scripts ✓ · `10-proxmox-token.sh --dry-run` ✓
- **Simulation cible complète du kit déplacé** (dans /tmp, hors de l'arbre) : copie du kit → extraction du tarball depuis `releases/` → 30/40/50 avec dossier d'installation explicite → `.env`, `data/tls/`, token créés au bon endroit ✓
- Exécution réelle de `20-package-release.sh` : tarball dans `deploiement/releases/`, sans récursion, garde-fou secrets OK ✓
- Grep final : zéro occurrence des anciens chemins dans les fichiers vivants ✓
- Pas de code TS touché

---

## ✅ Fait — Graphes ressources en tête + risque de surallocation dynamique (livré, validé cluster réel)

### Périmètre (arbitrage utilisateur)
« Graphes ressources en tête des dashboards + algorithme de risque de surallocation dynamique » — le ratio statique (alloué/physique) ne suffit pas : analyser l'usage réel.

### Graphes 7 j en rangée 0 (`resource-chart.tsx`)
- **Vue d'ensemble (`/`)** et **dashboard endpoint** : graphes CPU / RAM / disque en tête de la grille (avant les KPIs), `res-cpu/res-ram/res-storage` w4 h3
- **Usage réel** = aire colorée par sévérité (🟢/🟠/🔴 selon `usage` d'`overcommit.json`, défaut 70/90) · **allocation** = ligne pointillée indigo (neutre, hors échelle de sévérité) · bandes seuils 70/90 %
- Données : `/api/metrics?timeframe=week&endpoint=<id|all>` — `endpoint=all` = agrégat tous endpoints (vue d'ensemble) ; `MetricsPoint.storagePct` ajouté (`disk_pct` dans le SQL + l'agrégation)
- **Migration layout** : `LAYOUT_VERSION=2` + merge gate zustand persist → les layouts v1 persistés sont jetés au rechargement, nouveau layout par défaut appliqué

### Algorithme de risque dynamique (`/api/overcommit-risk`, cache 5 min)
- **Demande pire cas** = Σ p95 7 j par VM en marche (InfluxDB `raw.vm_metrics`, SQL `quantile_cont`) vs capacité physique : CPU = Σ cpu_p95 × cœurs / cœurs physiques · RAM = Σ mem_p95 / RAM physique ; stockage = usage réel + jours avant 90 % (capacity planning existant)
- **Niveaux** (configurables dans `overcommit.json` → section `risk`, hot-reload) : 🟢 pire cas <80 % et ratio <2× · 🟠 ≥80–100 % ou ratio 2–3× · 🔴 >100 % ou ≥3×
- Fonction pure `riskSeverity(usagePct, ratio, th)` testée (bornes incluses, seuils custom, `na`) — **6 tests**
- **Cas limites** : VM en marche sans historique → usage courant comme borne basse ; 0 VM en marche → demande nulle (🟢) ; pas de `vm_metrics` pour le cluster (`clusterproxmox`) → `insufficientData=true` + sévérité `na`

### UI
- **Vue d'ensemble** : colonne « Risque » dans la table endpoints (pire sévérité des 3 ressources, 🟢 Faible / 🟠 Modéré / 🔴 Élevé) + `loadRisk` au montage puis toutes les 5 min
- **Endpoint** : 3 graphes en tête + carte surallocation enrichie d'une ligne « pire cas (p95 7 j) : X % » par ressource (teinte = sévérité dynamique) + note « historique < 7 j » si `insufficientData`

### Vérifications effectuées
- `pnpm typecheck` + `pnpm test` (**40 shared** dont 6 nouveaux `riskSeverity` + 24 server) + `pnpm build` : OK
- **Cluster réel** : `/api/overcommit-risk?endpoint=proxmox` → CPU pire cas 1 % (0,2/24 cœurs), RAM 49,8 % (67/135 Go), disque 28 % — p95 par VM identiques aux requêtes InfluxDB directes ; `clusterproxmox` → demande nulle (0 VM en marche)
- `/api/metrics?endpoint=all` = agrégat des 4 nœuds (valeurs distinctes d'un endpoint seul) ; lignes legacy sans tag cluster correctement attribuées via `COALESCE(cluster, 'proxmox')`
- Playwright : 3 graphes en tête des deux pages (lignes d'allocation CPU 132 % / RAM 61 % / disque 34 % en vue d'ensemble), colonne « Risque » = Faible sur les 2 endpoints, lignes « pire cas » de la carte

### Pièges rencontrés (corrigés)
| Piège | Fix |
|---|---|
| **Course au montage** : le fetch `loadRisk`/`loadHeavy` résolvait avant le 1er push WS → la garde `multi?.endpoints.some(...)` jetait les données jusqu'au retry 5 min (systématique pour le risque, cache chaud ~30 ms) | stockage inconditionnel dans le store (données indexées par endpoint id, lues seulement quand l'endpoint est affiché) |
| `@proxmox/shared` consommé via son **dist** (tsup) par server/web | rebuilder shared après toute modif de types avant typecheck server/web |

---

## ✅ Fait — Topologie réseau auto-découverte (livrée, validée mock + cluster réel)

### Périmètre (demandes utilisateur successives)
« Schéma de câblage switches/liens → remonter la configuration réseau via l'API Proxmox » (remplace le schéma de câblage manuel) → puis : topologie **VLAN-aware** + filtre multi-sélection + analyse d'impact incident, **lien VM↔interface** (arêtes cliquables + tableau par interface), **nœuds déplaçables** (drag), et enfin « les petites boîtes net0/net1 doivent être collées à la VM » (libellés d'interface).

### Backend (`packages/server`)
- `proxmox-client.ts` : `getNetwork()` (`GET /nodes/{n}/network`) — NICs physiques = `type: "eth"`, appartenance NIC→pont dans `bridge_ports`, IP dans `cidr`/`address`/`gateway` ; parsing `bridge=` des `net*/mp*` (LXC `type=veth`) dans la config VM
- **Builder pur testé** (`shared/network.ts`, 22 tests) : switches **inférés** (même nom de pont + même sous-réseau = même switch) → nœuds → ponts → segments (pont+VLAN) → VMs ; trafic nœud = RRD netin/netout, trafic VM = agrégat `/cluster/resources`
- Route `/api/network-topology` (cache 5 min) : topologie par endpoint + **analyse d'impact incident** (nœud/pont/NIC tombé → VMs impactées/dégradées) + simulation PRA N-1

### Frontend — React Flow (`components/dashboard/topology-flow.tsx`, page `/topology`)
- **Layout hiérarchique déterministe** (fonction pure) : switches → nœuds → ponts → [segments] → VMs ; couche segment **adaptative** (rendue seulement si des VLANs existent, sinon pont→VM direct)
- Liens animés ∝ débit, pastilles de statut, clic → panneau détail latéral (switch/nœud/pont/segment/VM/interface)
- **Filtre multi-sélection** (VLANs / ponts / NICs) : VMs masquées + éléments supérieurs orphelins estompés
- **Analyse d'impact incident** : sélecteur d'incident → VMs impactées 🔴 / dégradées 🟠 surlignées + détail dans le panneau
- **Simulation PRA N-1** : sélection d'un bâtiment → assombrissement du site tombé + switches orphelins hors service
- **Lien VM↔interface** : arêtes segment/pont→VM cliquables (infos `edge.data` : vmid/iface/bridge/vlan/mac/ip) → panneau « Interface réseau » (pont, VLAN, MAC, IP, impact si cette interface tombe) + surlignage de l'arête ; **tableau par interface** dans le détail VM (`iface | pont | VLAN | MAC | IP` — toutes les interfaces, corrige le MAC limité à `nets[0]`)
- **Nœuds déplaçables** : mode contrôlé canonique (`useNodesState` + `onNodesChange`/`applyNodeChanges`) ; bouton « Réinitialiser le layout » (re-seed du layout déterministe)
- **Libellés d'interface collés à la VM** (arête custom `IfaceEdge`) : `BaseEdge` avec `labelX=targetX`, `labelY=targetY−14` → le libellé (net0, net1…) est rendu juste au-dessus de la boîte VM au lieu du milieu de la courbe ; `data.labelDx` décale horizontalement les libellés d'une VM multi-interfaces (±18 px par interface) pour éviter le chevauchement. Les arêtes switch→pont gardent le bezier par défaut (libellé ports centré)

### Fix allocation disque (graphes ressources)
- `resource-chart.tsx` utilisait `storageTotalBytes` (tout le stockage) au lieu du ratio canonique **thin-only** → désormais `allocPct = computeOvercommit(kpis, config)` (une seule source de vérité ; corrige aussi la ligne RAM) ; `null` si aucun thin (pas de ligne)
- Validé live mock : CPU 33 % / RAM 41 % / disque **6 %** (thin-only 1.38/20 TiB) = exact avec le calcul canonique

### Vérifications effectuées
- `pnpm typecheck` + `pnpm test` (**62 shared** dont 22 network + **24 server**) + `pnpm build` : OK
- **Live mock (HTTP 8093)** : 50 nœuds / 44 arêtes / 100 handles ; clic arête → panneau interface ✓ ; libellés collés aux VMs (gap ~8 px écran, écartement multi-NIC ✓) ; **drag souris CDP réelle** (nœud déplacé de ~917×457 px flow, arêtes + libellés suivent) ✓ ; reset layout ✓ (position d'origine exacte) ; filtre VLAN 20 après drag ✓ (3 VMs visibles) ; dashboard = allocation canonique ✓
- **Cluster réel (HTTPS 8080)** : app saine, `/api/network-topology` OK

### Pièges rencontrés (corrigés — ne pas réintroduire)
| Piège | Fix |
|---|---|
| **React Flow v12 rend 0 arête silencieusement** (aucune erreur console en prod) : nœuds custom sans `<Handle>` DOM → `isNodeInitialized()`/`getEdgePosition()` échouent (`handleBounds` undefined) | composant `FlowHandles` (2 handles invisibles target Top / source Bottom, `opacity:0; pointerEvents:none`) sur les 5 types de nœuds |
| **Drag inopérant en mode contrôlé** : sans `onNodesChange`, React Flow n'applique aucun déplacement (`triggerNodeChanges` ne met à jour le store que si `hasDefaultNodes`) | `useNodesState` + `applyNodeChanges` canonique |
| Arêtes re-mesurées/perdues au re-rendu (filtre/impact) | `renderNodes` préserve l'identité d'objet quand aucune surcharge n'est nécessaire → React Flow garde le nœud interne (dimensions + handles) ; re-seed au changement de topologie conserve `measured` des anciens nœuds |
| Libellés net0/net1 « flottants » au milieu de longues courbes bezier | arête custom `IfaceEdge` : libellé à `(targetX+labelDx, targetY−14)` = collé au-dessus de la VM ; `labelDx` étale les VMs multi-interfaces |
| Tests de drag avec événements synthétiques (`dispatchEvent`) peu fiables avec d3-drag (exige `view: window`) et l'outil MCP `browser_drag` ne déplace pas le nœud du tout | valider le drag avec la **souris CDP réelle** (`page.mouse.move/down/up` + étapes intermédiaires) — fonctionne parfaitement |

---

## ✅ Fait — Inventaire réseaux → VMs + recherche unifiée + hypervision (livré, validé mock multi-endpoints)

### Périmètre (demande utilisateur)
« Une table **au-dessus du graphe** listant **tous les réseaux** et les **VMs qui les utilisent**, un **module de recherche/filtre** sur VLAN / réseau / VM, et des **fonctions d'hypervision** (pack A–F) pour une hypervision **multi-endpoints**. » Puis : **distinction réseau interne Proxmox (gestion) vs externe** (badge « Interne Proxmox »/« Externe ») et **déroulé de sélection de réseau** (le monde réel aura 200 VLAN — la recherche libre ne suffit pas). Conception de référence : `.opencode/skills/network-topology/SKILL.md` (§5). **Zéro changement backend** : `/api/network-topology` renvoie déjà toutes les topologies + débits ; tout est calculé côté client.

### `packages/shared` — logique pure testée (`network-inventory.ts` + `network.ts`)
- `NetworkRow` = un réseau (segment pont+VLAN) : `bridge`, `vlan`, `key` (`segmentKey`), `kind` (`management|external`), `subnets[]`, `nodes[]`, `vms[]` (les `ParsedVmNet` du segment), `trafficIn/Out` (agrégat), `severity` (`ok|warn|crit|na`), `impactedCount`/`degradedCount`.
- `buildNetworkInventory(topo)` (un endpoint) · `buildNetworkInventoryAll(topologies, endpointNames)` (**vue agrégée multi-endpoints**) · `filterNetworkRows<T>(rows, query, multiFilter?)` (générique, conserve les champs agrégés ; `multiFilter.network` = sélection exacte d'un segment).
- `segmentImpact` : impact d'un segment (sémantique identique à `impactAnalysis` : impactée = toutes ifaces coupées, dégradée sinon).
- **Classification interne/externe** : `ipInSubnet(ip, cidr)` (false si malformé) + `managementSegments(topo)` — le réseau interne Proxmox = le segment (pont, VLAN natif) portant l'**IP de gestion** d'un nœud (`TopologyNode.ip`) ; l'API PVE n'a pas de flag → inféré. En pratique = `vmbr0` natif, le reste (VLAN, stockage, autres ponts) = externe.
- **Déroulé (200 VLAN)** : `encodeNetSel`/`decodeNetSel` — encodage URL-safe de la sélection (`vmbr0:n` = natif, `vmbr0:10` = VLAN 10 ; decode → null si malformé).
- Tests vitest (fix : tri `null`-safe `sort((a,b)=>(a??-1)-(b??-1))`).

### `packages/web` — composant + intégration
- **`components/dashboard/network-inventory.tsx`** : table au-dessus de `TopologyFlow`. **Ligne repliée** = réseau + agrégats (**Type** (badge « Interne Proxmox »/« Externe »), sous-réseau, nœuds, nb VMs + running/stopped, trafic, état, impact). **Ligne dépliée** (clic) = sous-tableau des VMs : **`Interface · VM · IP · MAC · Nœud · État`** (interface en 1re colonne — présentation type vCenter, on est dans la zone réseau).
- **Déroulé de sélection de réseau** (`<select>` « Tous les réseaux ») : liste dédoublonnée des réseaux de la vue courante — conçu pour 200 VLAN. Sélectionner un réseau filtre la table, **déplie la ligne** (VMs visibles immédiatement) et **filtre le graphe au segment exact**. Sélection remise à zéro au changement de vue.
- **Recherche unifiée** (pont, VLAN, IP, nom VM, vmid, nœud, sous-réseau) : filtre la **table** (exact) **et le graphe** (filtre dérivé `{bridges, vlans}` depuis les réseaux correspondants, prime sur le MultiSelect tant qu'active). **Filtre graphe** : `TopologyFilter` a une dimension `networks` (segments exacts, déroulé) distincte de `bridges`/`vlans` (OR, approximation de la recherche). Priorité : `netGraphFilter ?? searchGraphFilter ?? filter`.
- **Graphe** : icône bouclier (`Shield`) sur les nœuds pont/segment de gestion + entrée de légende « Réseau interne Proxmox (gestion) ».
- **Fonctions d'hypervision A–F** : **A** vue agrégée « Tous les serveurs » (colonne Serveur, **pas de graphe** — le graphe est par-endpoint ; le sélecteur de vue absorbe l'ancien sélecteur d'endpoint) · **B** état + trafic par réseau · **C** impact en ligne (zéro calcul serveur) · **D** export CSV (**inventaire plat : une ligne par interface VM**, colonne `type` incluse, BOM UTF-8 + échappement) · **E** deep-link `?view=` + `?q=` + `?net=` (`useSearchParams`, écriture en `replace`) · **F** stats running/stopped.
- **i18n** `topo.inv.*` (FR/EN : colonnes, états, recherche, export, vue agrégée, stats, impact, déroulé, **Type**) + `topo.iface.col.vm` + `topo.legend.management` dans `shared/src/i18n/{fr,en}.ts`.

### Vérifications effectuées
- `pnpm typecheck` + `pnpm test` (**88 shared** + **24 server**) + `pnpm build` : OK (**rebuilt `shared` tsup** après modif de types — consommé via `dist`).
- **Playwright (mock multi-endpoints, `MOCK=1 MOCK_SCENARIO=degraded`)** : table au-dessus du graphe ✓ · vue « Tous les serveurs » agrégée (colonne Serveur, pas de graphe) ✓ · vue par-endpoint (table + **graphe React Flow intact** : switches/ponts/segments/VMs/arêtes) ✓ · **recherche** filtre la table (deep-link `?q=nfs` → seule la ligne nfs) ✓ · **ligne dépliée** liste les VMs du segment (Interface avant VM) ✓ · **colonne Type** : `vmbr0 natif` → « Interne Proxmox », VLAN + nfs → « Externe » ✓ · **graphe** : bouclier sur les nœuds de gestion + légende ✓ · **déroulé réseau** : sélection « vmbr0 · VLAN 10 » filtre table + déplie + **filtre le graphe au segment exact** (seules les VMs du VLAN 10 restent) ✓ · deep-link `?net=vmbr0:10` rechargé au montage ✓ · « Tous les réseaux » remet à zéro ✓ · sélecteur incident + simulation PRA + reset layout conservés ✓.

### Pièges rencontrés (corrigés)
| Piège | Fix |
|---|---|
| `@proxmox/shared` consommé via son **dist** (tsup) par web : signature `filterNetworkRows` périmée → TS2339 `endpointName` sur `NetworkRow` | `pnpm --filter @proxmox/shared build` après toute modif de types, avant typecheck/build web |
| `filterNetworkRows` non générique perdait les champs `endpointId`/`endpointName` de la vue agrégée au filtrage | signature générique `<T extends NetworkRow>(rows: T[]): T[]` |

---

## ✅ Fait — Vue stockage type vCenter (livrée, validée mock multi-endpoints + cluster réel)

### Périmètre (demande utilisateur)
« Une vue stockage **type vCenter** : tableau de datastores avec **barre de capacité colorée**, icône de type, nœud/partagé, **drill-down des VMs** sur chaque datastore, **recherche** + **déroulé de type**, vue agrégée, **deep-link**, **export CSV**, seuils de code couleur **modifiables**. » Conception de référence : `.opencode/skills/storage-view/SKILL.md`. **Panneau Ceph + graphes I/O = 2ᵉ temps, hors périmètre.**

### `packages/shared` — logique pure testée (`storage-inventory.ts`, 18 tests)
- `StorageRow` = un datastore : `type`, `kind` (`shared`/`local`), `nodes[]`, `content[]`, `used`/`total`/`pct`/`hasCapacity`, `vms[]` (les `StorageVmRef`), `running`/`stopped`, `diskAllocated`.
- `buildStorageInventory(storages, vms)` (un endpoint) · `buildStorageInventoryAll(endpoints, endpointNames)` (**vue agrégée**, **clés composites** `endpointId/key`) · `filterStorageRows<T>(rows, query, filter?)` (recherche libre + `filter.type` exact) · `sortStorageRows<T>(rows, config, sort)` (**tri des en-têtes** : datastore/server/type/capacity/vms/state, asc/desc, départage par nom) · `storageSeverity({pct, hasCapacity}, config)` — **délègue à `usageSeverity`** (seuils `usage.warn/crit` d'`overcommit.json`, hot-reload) → « na » si pas de capacité. **Aucun seuil en dur.**

### `packages/server`
- **Route `/api/storage-inventory`** (cache 5 min/endpoint) : renvoie par endpoint `{ storages, vms }` (VMs slim : vmid, name, node, status, diskBytes, storage). Le groupement VM→datastore est côté client.
- **`PveStorage.nodes?: string[]`** : `getStorage()` remonte le champ `nodes` de `/storage` (chaîne espace-séparée → tableau).
- **PVE 9 a retiré `storage` de `/cluster/resources`** → le datastore du disque est **dérivé de la config VM** (cache 1 h, déjà fetché pour cpuAlloc/os) : `diskStorageOf(config, type)` (exportée, 10 tests) parse le disque principal (qemu `scsi0`/`virtio0`/…, lxc `rootfs` ; formats `storage:vol` et `pool/vol` ; ISO ignorés). `getResources()` : `if (!v.storage && cached.value.diskStorage) v.storage = cached.value.diskStorage`.

### `packages/web` — composant + page
- **`components/dashboard/storage-inventory.tsx`** : table type vCenter. **Datastore en 1ʳᵉ colonne** (identifiant primaire), Serveur juste après (vue agrégée). **Ligne repliée** : Datastore (icône de type + nom) · Serveur · Type (badge `primary` si shared) · Nœud (badge « Partagé » / nom(s) / `—`) · **Capacité** (**barre colorée** = signature visuelle) · Contenu · VMs (total + running/stopped) · État (🟢/🟠/🔴). **En-têtes triables** (clic ↕/↑/↓) sur Datastore, Serveur, Type, **Capacité** (défaut desc = les plus pleines d'abord), VMs, État — tri **client-side** instantané (pas de virtualisation à 100+ lignes). **Ligne dépliée** = sous-tableau des **VMs sur ce datastore** (`VM · VMID · Disque · Nœud · État`), **paginé à 50 VMs** + « Afficher plus » (garde-fou prod : baie à milliers de VMs).
- **Déroulé de type** (liste dédoublonnée de la vue courante, remise à zéro au changement de vue) · **recherche libre** (datastore/type/nœud/contenu/nom VM/vmid) · **vue agrégée** « Tous les serveurs » ↔ endpoint · **export CSV** (inventaire plat : une ligne par VM sur un datastore, BOM UTF-8) · **deep-link** `?view=` + `?q=` + `?type=` (écrit en `replace`).
- **i18n** `storage.*` (FR/EN : la page). La **carte compacte** de l'endpoint page est repassée dans `storageCard.*` (collision de namespace évitée).

### Vérifications effectuées
- `pnpm typecheck` + `pnpm test` (**113 shared** dont 7 `sortStorageRows` + **34 server** dont 10 `diskStorageOf`) + `pnpm build` : OK (**rebuilt `shared` tsup** après modif de types).
- **Playwright (mock multi-endpoints, `MOCK=1 MOCK_SCENARIO=degraded`)** : page 200 · API 200 (ceph avec `nodes[]`) · tableau affiché · **drill-down** ceph → sous-tableau VMs · **recherche** « db- » → seul ceph · **filtre type** rbd → 1 ligne · **deep-link** `?view=demo-b` → pas de ceph.
- **Cluster réel (HTTPS 8080)** : `/api/storage-inventory` 200, toutes les VMs rattachées à leur datastore (parse config) · **Datastore en 1ʳᵉ colonne** · **tri** capacité (desc = plus pleine en tête, asc = inconnues d'abord) + nom A→Z · **drill-down** paginé validés en navigateur.

### Pièges rencontrés (corrigés — ne pas réintroduire)
| Piège | Fix |
|---|---|
| **404 sur `/api/storage-inventory` en prod** : le serveur tournait sur l'ancien code (tsx = pas de hot-reload) alors que le front (dist buildé) était nouveau | `pnpm build` **puis** `./server.sh restart` — relancer le serveur après toute modif des routes |
| **0 VMs en production** : PVE 9 ne renvoie plus `storage` dans `/cluster/resources` → `if (!r.storage) continue` jetait toutes les VMs | `diskStorageOf` parse le datastore du disque principal de la config VM (cache 1 h) ; jointure `getResources` |
| **Clés React en double en vue agrégée** (datastore homonyme `local`/`local-lvm` sur proxmox ET clusterproxmox) → rendu/filtrage cassés | `buildStorageInventoryAll` produit des **clés composites** `endpointId/key` (test dédié) |
| Collision de namespace i18n `storage.*` entre la page et la carte compacte existante | carte compacte repassée dans `storageCard.*` |
| **Échelle prod (100+ datastores, baies à milliers de VMs)** : rendre toutes les VMs d'une baie au drill-down figerait la page | tri/recherche en **fonctions pures mémoïsées** (pas de virtualisation à 100–500 lignes) + **drill-down paginé à 50 VMs** (« Afficher plus » + compteur) |

---

## ✅ Fait — Architecture plugin du frontend (livrée, validée A/B Playwright)

Refonte **Strangler Fig** : les 3 modules métier du frontend sont des **plugins** chargés par un host, avec feature flags. Ordre de migration : hypervision → network → storage ; chaque module = 2 commits indépendants (ajout du plugin flag OFF → suppression du legacy validé + passage du flag en défaut ON).

### `packages/web/src`
- **Host** : `core/plugin/` (contrat zod `PluginManifest`, registry, loader statique try/catch par plugin, eventBus, logger), `core/config/features.ts` (flags `VITE_USE_PLUGIN_*`), `core/ui/{PluginSlot,PluginMenu,VersionSwitch,ModuleDisabled}`, bootstrap `loadPlugins()` dans `main.tsx` avant le premier rendu
- **Plugins** : `plugins/hypervision/` (routes `/`, `/e/:endpointId`, `/e/:endpointId/n/:nodeId`, menu order 10), `plugins/network/` (`/topology`, order 20), `plugins/storage/` (`/storage`, order 30)
- **Flags = disjoncteurs** : défaut ON (le legacy a été supprimé après validation de chaque module) ; `=false` → écran de repli `ModuleDisabled` propre, pas de route morte
- Le frontend ne parle jamais directement à PVE/InfluxDB : `ctx.api` (client REST partagé) + store WS du host (`core/data`)

### Vérifications effectuées
- À chaque étape : typecheck + build OK + A/B Playwright vs baseline (backend mock 9088, deux instances Vite) — `/`, `/e/:id`, `/e/:id/n/:node`, `/topology`, `/storage` identiques (structure ; seules les valeurs dynamiques du mock varient entre captures)
- Interactions vérifiées : filtrage par endpoint sur topologie + stockage
- Dev plain (`pnpm dev`, aucune variable) = comportement d'origine

### Pièges rencontrés (corrigés — ne pas réintroduire)
- Ordre du menu sidebar : `<PluginMenu />` doit être rendu **avant** les liens legacy pendant la migration (orders 10/20/30 → ordre affiché identique à l'origine dans tous les états de migration)
- `trends-panel.tsx` = code mort (importé nulle part) — supprimé après la migration
- Avant le 1er push WS (~5 s), `multi` est null : les tabs par endpoint affichent l'`endpointId` en attendant le nom (comportement d'origine, identique baseline/plugins)

---

## ✅ Fait — Stockage VM comme série de référence des graphiques « Disque » (`storage_metrics`) (livré, testé — **commité**)

### Problème
La courbe « Disque » utilisait `disk_pct` = **rootfs** du nœud (disque système), qui ne reflète pas l'usage réel du stockage VM.

### Correction (3 couches)
- **Écriture (poller)** : nouvelle mesure InfluxDB `storage_metrics` (tag `cluster` ; champs `used_bytes`, `total_bytes`) = stockage VM au niveau endpoint (KPIs), écrite à chaque tick (5 s). Mode mock exclu.
- **Lecture (routes dashboard)** : `storagePctByTime` — **Σ used / Σ total pondéré par capacité** par bucket (pas une moyenne non pondérée des rootfs) ; `mergeStorageSeries` remplace `storagePct` dans `/api/metrics`.
- **Prévision capacity** : la série disque de `/api/capacity` = `storage_metrics` si disponible, sinon la série legacy rootfs.
- Le consolidateur agrège aussi `storage_metrics` vers la base `consolidated`.

### Sémantique (décision actée)
- Bucket sans série `storage_metrics` → `storagePct: null` (gap ECharts) — **jamais mélangé au rootfs**.
- Repli rootfs legacy **uniquement** si la série est absente au total (historique antérieur au déploiement).
- Vue nœud (`?node=`) exclue de la fusion (le stockage VM est une métrique d'endpoint).

### Vérifications effectuées
- `pnpm exec tsc -b --noEmit` + `pnpm test` (**39/39** dont `routes.test.ts` nouveau) + `pnpm build` : OK
- E2E sur InfluxDB prod : **en attente** (nécessite le pointage `INFLUX_URL` sur l'instance de production)

### Pièges rencontrés (corrigés — ne pas réintroduire)
| Piège | Fix |
|---|---|
| Après pointage InfluxDB prod, la courbe « Disque » s'accumule depuis le 1er tick (7 jours pour une vue complète) — ce n'est pas un bug | Documenté dans les skills `general` §10 et `operations` §7 |

---

## ✅ Fait — Base de connaissance `skills/` (livrée, trackée — **commitée**)

Base de connaissance pour la **reprise du travail** (humain ou IA) : source unique de vérité à la racine du repo (trackée, livrée en production) — **pas** dans `.opencode/` (gitignoré, symlinks locaux uniquement).

| Skill | Périmètre |
|---|---|
| `general` | Architecture globale : contrat plugin, monorepo, flux de données, design system, i18n, overcommit, déploiement, pièges transverses |
| `hypervision` | Plugin hypervision : `/`, `/e/:endpointId`, `/e/:endpointId/n/:nodeId` + composants (KPIs, graphiques 7 j, PRA, capacity, surallocation) |
| `network` | Plugin network : `/topology` — graphe React Flow, inventaire réseaux→VMs, analyse d'impact incident, simulation PRA N-1 |
| `storage` | Plugin storage : `/storage` — table vCenter des datastores, drill-down VMs, export CSV |
| `operations` | Runbook production : kit de déploiement `deploiement/`, pointage InfluxDB externe, systemd/server.sh, day-2, dépannage (WS, repli RRD, TLS SAN, tokens PVE) |
| `shared` | Package `@proxmox/shared` : fonctions pures testées par fichier, types partagés, THRESHOLDS, i18n fr/en |
| `api` | Contrat API REST + WebSocket `/ws` : endpoints, formes de réponse, caches 5 min, repli InfluxDB→RRD |

- Format : frontmatter YAML (`name` + `description` « Use when… ») + sections numérotées (§) — inventaire et règles de maintenance dans `skills/README.md` (skill mise à jour **dans le même commit** que le module).
- `.opencode/skills/*` = symlinks → `../../skills/*` (auto-découverte locale OpenCode, gitignoré).
- Objectif projet documenté dans `skills/README.md` : logiciel modulaire type vCenter pour Proxmox ; les nœuds branchés servent **uniquement à tester l'API et la collecte métriques** ; échelle cible **~500 VMs / ~200 VLANs** (estimation) avec impacts concrets (payload WS, topologie React Flow = point dur).

---

## ✅ Fait — Audit de reprise : README racine aligné (livré — **commité**)

Audit « prêt pour la reprise » du 2026-10-24 : le README racine ne pointait ni vers `skills/` ni vers `STATUS.md`, et deux tableaux étaient périmés. Corrections :
- Nouvelle section **Documentation** en tête (pointeurs `skills/` + `STATUS.md` + `deploiement/DEPLOY.md`)
- Table API complétée : `/api/overcommit-risk`, `/api/network-topology`, `/api/storage-inventory`
- Schéma des mesures : ligne `storage_metrics` ajoutée (+ précisions `disk_pct` = rootfs, `vm_metrics` running uniquement)
- Arborescence : `skills/`, `STATUS.md`, `overcommit.json` ajoutés

Parcours de reprise validé : **README → `skills/README.md` (inventaire) → skill du module concerné → `STATUS.md`**.

---

## ✅ Fait — Renommage du projet : Proxmox Manager → **Prox4u** (livré — **commité**)

Décision utilisateur (2026-10-24) : le projet s'appelle **Prox4u**. Renommé avant tout déploiement public (aucune instance installée, rien de publié → zéro migration).

### Périmètre du renommage
- **Nom d'affichage** « Proxmox Manager » → « Prox4u » : README, STATUS, skills (7 SKILL.md + README), `index.html` (`<title>`), i18n `app.title` (fr/en — sidebar), log de démarrage serveur, en-têtes des scripts, échantillon de design.
- **Identifiants techniques** `proxmox-manager` → `prox4u` : unit systemd renommée `deploiement/prox4u.service`, dossier d'installation `/opt/prox4u`, tarball `prox4u-<date>.tar.gz`, node-id InfluxDB du compose, commandes `systemctl`.
- **Non renommé (volontaire)** : user système `proxmox` (propriétaire des données), scope npm `@proxmox/*`, user/token PVE `manager@pve` (**supplanté pour les nouveaux déploiements en 2026-12 — GitHub #24 : `prox4u@pve` ; les PVE existants gardent leur compte**), sections historiques de ce fichier (enregistrements datés).

### Vérifications effectuées
- Grep final : plus aucune occurrence « Proxmox Manager » / `proxmox-manager` dans les fichiers trackés hors historique STATUS.md ; artefacts gitignorés purgés par rebuild (`dist/` — `<title>Prox4u</title>` confirmé dans le build web ; `.playwright-mcp/` = snapshots de test datés, ignorés)
- Typecheck + tests + build : OK (152 tests : 113 shared + 39 server, 0 échec)

---

## ✅ Fait — Mise en place locale Prox4u sur 8080 (HTTPS) + arrêt de l'ancienne app (2026-10-24)

Décision utilisateur : **Prox4u prend le port 8080** (l'ancienne app `/home/opencode/projet/proxmox/` est remplacée).

### Bug corrigé dans `server.sh` (**à committer**)
`./server.sh start` mourait **silencieusement** (exit 1, aucun log) : la ligne `TLS_CERT="$(grep -E '^TLS_CERT=' .env | head -1 | cut …)"` — sans `TLS_CERT` dans `.env`, `grep` renvoie 1 → `pipefail` + `set -e` tuent le script avant tout démarrage. Corrigé avec `|| true` (+ commentaire).

### Environnement local (hors repo, gitignoré)
- **`.env`** : ajout `TLS_CERT=data/tls/app-cert.pem` + `TLS_KEY=data/tls/app-key.pem` → l'app sert **HTTPS sur 8080**. Le cert existant couvre déjà les SAN `localhost`, `127.0.0.1`, `192.168.1.180`, `192.168.100.180` (valide jusqu'en 2036) — rien à régénérer.
- **Cron de l'ancienne app désactivé** : les 2 lignes du crontab utilisateur ont été **commentées** (pas supprimées) :
  ```
  #@reboot /home/opencode/projet/proxmox/server.sh start
  #* * * * * /home/opencode/projet/proxmox/server.sh start
  ```
  Backup : `/tmp/opencode/crontab-backup-20261024.txt` (**volatile** — les lignes ci-dessus suffisent pour restaurer). Sans ça, l'ancienne app reprenait le 8080 toutes les minutes.
- **Auto-démarrage Prox4u (même mécanisme que l'ancienne app)** :
  ```
  @reboot /home/opencode/projet/proxmox-plugin-arch/server.sh start
  * * * * * /home/opencode/projet/proxmox-plugin-arch/server.sh start   # watchdog — `start` est idempotent (« déjà en cours » → exit 0)
  ```
  Vérifié : `npx` résolu sous cron (`/usr/bin/npx`), watchdog testé. Le serveur sert aussi le **frontend pré-buildé** (`fastifyStatic` → `packages/web/dist`) : après un changement de code, refaire `pnpm build` pour que le 8080 reflète les modifications (le 5173 Vite reste le flux dev).
- **README** : section « Développement » remplacée par **« Lancement & développement »** (2026-10-25) — mode standard (8080 = API + frontend pré-buildé, `server.sh`, `pnpm build` après changement), mode dev (Vite 5173 + proxy `VITE_API_PROXY`/`VITE_WS_PROXY`), tableau auto-start (systemd prod / cron watchdog dev), commandes utilitaires. Quickstart corrigé (`cd Prox4u`).
- **État de marche** : backend Prox4u sur `https://localhost:8080` (`./server.sh start`, mode réel → PVE 192.168.1.80 + clusterproxmox), Vite dev sur `http://0.0.0.0:5173` avec proxy `VITE_API_PROXY=https://localhost:8080` / `VITE_WS_PROXY=wss://localhost:8080`. Mock 9088 inutile (`clusters.json` pointe sur les PVE réels).

## ✅ Fait — Module « Inventaire des VM » (style vCenter) (livré, validé cluster réel + Playwright — **commité**)

Décisions utilisateur (2026-10-25) : v1 = **inventaire en consultation pure** (pas d'actions power — les tokens PVE actuels sont lecture seule `ManagerReader`) + **vue détail complète** à onglets.

### Données
- `VmSummary` (snapshot WS, push 5 s) enrichi : `diskBytes`, `maxdiskBytes`, `cpuAllocCores`, `os`, `uptimeSec` — données déjà en mémoire du poller (`cluster/resources` + jointure config), **zéro nouvel appel API** pour la liste.
- Nouvel endpoint REST **`GET /api/vm-config?endpoint=&vmid=`** (module `modules/vminventory/routes.ts`) : état live (snapshot courant) + config (`getVmConfig`, cache 1 h) + snapshots (**nouvel appel PVE** `/nodes/{n}/{type}/{vmid}/snapshot`, à la demande, cache 5 min ; pseudo-entrée PVE `current` filtrée).
- `DataSource.getVmSnapshots()` ajouté à l'interface + `ProxmoxClient` (réel) + `MockSource` (déterministe : vmid%4==0 → 2 snapshots, vmid%4==2 → 1).
- `VmConfigInfo` déplacé du serveur (`data-source.ts`) vers `@proxmox/shared/types.ts` (règle : types jamais dupliqués server/web) + nouveau type `VmDetailResponse`.

### Fonctions pures + tests (`shared/vm-inventory.ts`, 13 tests)
- `filterVmRows` (recherche nom ou vmid exact, filtres nœud/statut/type), `sortVmRows` (8 clés ; diskBytes manquant toujours en fin de liste quel que soit le sens), `buildVmTree` (Datacenter → endpoints → nœuds, compteurs en marche/total).

### Plugin web `vm-inventory` (pattern du plugin storage)
- Route `/vms`, menu « Inventaire VM » (order 40), flag `VITE_USE_PLUGIN_VM_INVENTORY` (défaut ON).
- Layout vCenter : **tree** à gauche (Datacenter → cluster → nœud, clic = périmètre + expansion), **tableau** au centre (Nom, ID, Nœud, Type VM/LXC, Statut, CPU %, Mémoire utilisé/max, Disque utilisé/max ; filtres statut/type + recherche ; colonnes triables ; stats « X en marche · Y arrêtées »), **panneau détail** à droite au clic sur une ligne (onglets Configuration / Réseau / Snapshots, barres d'utilisation colorées).
- État (sélection tree, recherche, filtres, VM détaillée) synchronisé dans l'URL → deep-link.
- i18n fr/en : `nav.vmInventory` + ~50 clés `vm.*`.

### Validation
- typecheck OK (3 packages), **163 tests** (124 shared + 39 server), build OK, backend redémarré.
- Smoke API cluster réel : `/api/vm-config?vmid=100` → live + config (2 NICs net0→vmbr0 / net1→nfs, datastore « rapide ») + snapshots [].
- Playwright (Chromium headless) : 7 lignes au tableau, panneau détail ouvert au clic, **zéro erreur console** (captures `/tmp/opencode/vm-inventory.png` + `vm-detail.png`).
- Limite côté données connue : `diskBytes=0` sur certaines VMs (PVE 9 renvoie 0 dans `/cluster/resources` selon le stockage) — l'UI affiche « 0 o / X To », pas de crash.

### Roadmap (hors périmètre de cette itération)
- ~~Actions power (start/stop/reboot) : token PVE **écriture** + endpoints POST + UI de confirmation → itération dédiée.~~
  **Décision utilisateur (2026-12-10 — issue GitHub #9 « Phase 3 Opérations VM » clôturée) : Prox4u
  RESTE EN LECTURE SEULE.** Les opérations (console, power, snapshot, migration) passent par **l'UI PVE**,
  qui conserve son auth, ses ACL et son audit propres ; token PVE inchangé (`Prox4uReader`, lecture seule).
  Options écartées après analyse sécurité : realm d'authentification PVE (mot de passe en transit —
  prérequis `caFile`/TLS vérifié — + gouvernance JIT « tout compte PVE entre ») et console noVNC embarquée
  (proxy WebSocket + privilège `VM.Console` = blast radius serveur, scope + journal d'audit à construire).
  Côté console : bouton « Console web » du détail VM = lien profond vers la console HTML5 de l'UI PVE
  (`/?console=kvm|lxc&vmid=…&node=…`, commit `d62683a` — l'ancien hash `#next;` n'existe pas en UI PVE 9)
  + infobulle « session UI PVE requise » (`61c3003`). Réouverture possible si le périmètre change.

---

## ✅ Fait — Authentification multi-utilisateurs (port complet de l'ancienne app) (livrée, validée E2E — **commitée**)

Décision utilisateur : **restaurer l'authentification** en portant l'implémentation de l'ancienne app (`/home/opencode/projet/proxmox/`, lecture seule). Comptes migrés tels quels (hashes argon2id compatibles, verify OK).

### Dépendances (exception validée)
- **`argon2` ^0.45.1** + **`@fastify/cookie` ^11.1.3** — installées **hors-ligne** (pas de réseau dans l'environnement) : copie des packages depuis le `.pnpm` de l'ancienne app + insertion manuelle dans `pnpm-lock.yaml` (packages + snapshots + importers) + `pnpm install --offline --trust-lockfile`. `allowBuilds: { argon2, esbuild }` dans `pnpm-workspace.yaml`. Prébuild linux-x64 d'argon2 OK sous Node 24.

### Server (`modules/auth/`)
- **Store** (`store.ts`) : `data/auth.json` (gitignoré, chmod 600, écriture atomique tmp→rename) — users/groups/modules/userGroups/userModules/groupModules. Seed 1er démarrage : `admin`/`proX4u` (changement forcé) + catalogue `DEFAULT_MODULES`. **Réconciliation** du catalogue au chargement, **au niveau famille** (les entrées de version `<famille>_vN` d'une famille connue sont conservées, leurs préférences aussi). `setUserModules` accepte les ids de version (`<famille>_vN`) — validation par famille via `parsePluginVersion`. `syncModuleCatalog(ids)` : crée les entrées de catalogue manquantes (état hérité de la famille), idempotent.
- **Routes** : `POST /api/auth/login` (throttle 5 échecs/15 min → 429), `GET /api/auth/me`, `POST /api/auth/logout`, `PUT /api/auth/preferences` (moduleIds = familles ou versions `_vN`), `PUT /api/auth/password`, **`PUT /api/auth/catalog-sync`** (session : le web envoie les ids de tous ses plugins enregistrés → le serveur crée les entrées manquantes, `{ok, created}`) ; admin : `GET /api/admin/state`, CRUD users/groups, `PATCH /api/admin/modules/:id` (**globallyEnabled par entrée = par version**, id exact).
- **Guard** : publics = `/api/auth/login` + `/api/health` ; tout le reste `/api/*` exige une session cookie httpOnly `pvm_session` (TTL 12 h, `AUTH_SESSION_TTL_HOURS`) ; `/api/admin/*` rôle admin. **WS protégé** (`verifyClient` sur le cookie session).

### Web
- `lib/auth-api.ts` (authApi + adminApi), `store/auth.ts` (zustand : user, authorizedModules, visibleModuleIds, **visibleVersionIds**), `core/plugin/catalog-sync.ts` (sync web→serveur au boot et après login), `components/auth/*` (login-form, protected-route = `ProtectedRoute` + `ModuleRoute`, change-password-form, module-selector = une case par version), pages `/login` + `/profile` (onglets Profil / Mot de passe / Modules).
- **Page admin** (`/admin`, 3 onglets) : **Catalogue des modules**, Groupes, Utilisateurs.
- Visibilité **par version** : le catalogue serveur tient une entrée par version (v1 = id de famille, vN = `<famille>_vN`), chacune avec SON `globallyEnabled`. Une version est **autorisée** si activée globalement OU si sa famille est attribuée à un groupe ; **visible** = autorisée ∩ sélectionnée par son id EXACT dans les préférences. `authorizedModules` (`/me`) = les entrées autorisées au niveau VERSION (`authorizedModuleEntries`, shared) — ce sont les lignes de « Mon profil → Modules » : une ligne ne sert que si la version peut être visible (v1 OFF + v2 ON → seule la ligne v2 s'affiche). La rubrique Modules **ré-hydrate `/me` à chaque ouverture** (`ModuleSelector` → `refresh()` au mount) : un module activé/désactivé dans le catalogue admin y est visible immédiatement, sans action préalable sur un module existant, quel que soit le navigateur. `/me` renvoie aussi `visibleVersionIds` (ids exacts — filtre menu + versions rendues sur les routes partagées) et `visibleModuleIds` (familles dérivées — ModuleRoute + liste d'endpoints du sidebar). Après un toggle admin, le store re-hydrate `/me` (sidebar à jour immédiatement).
- Topbar : `UserActions` (profil, logout).

### Validation
- typecheck 3 packages OK · **208 tests** (152 shared + 56 server, dont argon2 hash/verify + store auth) · build OK
- E2E HTTP (user temporaire) : login 200, `/me` 200, `/api/dashboard` 200, `/api/admin/state` 403 (rôle user), 401 sans session ✓

---

## ✅ Fait — Versionnement des modules `_vN` + `vm-inventory_v2` « Console web » (livrés, validés E2E navigateur — **commités**)

Convention utilisateur : **toute modification d'un module existant crée un nouveau plugin `<id>_vN+1`** — jamais de modification en place ; la v1 reste intacte = rollback. **Toutes les versions sont disponibles sans activation admin** (décision 2026-10-25) : la plus récente est canonique par défaut sur l'URL partagée.

### `packages/shared` (`module-versions.ts`, fonctions pures testées)
- `PLUGIN_ID_RE`, `parsePluginVersion` (famille + numéro), `defaultPluginVersion` (la plus récente = version canonique, remplace `activeVersionFor`), `groupPluginFamilies` ; `DEFAULT_MODULES` dans `auth.ts`.

### Host web
- `registry.ts` : statuts `registered | active | available | failed` — `active` = version canonique de la famille (la plus récente), `available` = autres versions (A/B + rollback) ; `initialized()` alimente routes et menu.
- `loader.ts` : groupement par famille ; **toutes les versions sont initialisées** (manifeste validé pour toutes) — la plus récente → statut `active` (canonique), autres → `available`.
- `main.tsx` : `loadPlugins(PLUGINS, createPluginContext())` avant le premier rendu (registry statique ensuite).
- `app.tsx` : routes protégées, `ModuleRoute` par famille ; sur une route multi-versions, **seules les versions sélectionnées dans le profil sont rendues** (défaut = canonique si sélectionnée, sinon première sélectionnée ; `?v=` non sélectionné → repli sur le défaut).

### Plugin `vm-inventory_v2` (v0.2.0)
- Copie de la v1 + **bouton « Console web (UI PVE) »** dans l'en-tête du détail VM → `${endpoint.url}/#next;nodes/<node>/<type>/<vmid>/console` (nouvel onglet, `noopener,noreferrer`) ; désactivé sans URL endpoint (mode démo). Référence visuelle : captures vSphere.
- i18n `vm.console.web` / `vm.console.unavailable`.

### UI admin — catalogue par version (2026-10-25)
- **Catalogue des modules** : une **carte par entrée du serveur** (chaque version = une carte dissociée, badge `vN` seulement en famille multi-versions + semver du manifeste). **Aucun tag « Active », aucun bouton « Activer »** — toutes les versions sont disponibles, la plus récente est canonique par défaut. Le toggle « pour tout le monde » est **par version** (état indépendant — voir entrée ci-dessous).

### Mode A/B — les versions dans le menu de gauche (2026-10-25)
Demande utilisateur : voir **les deux « Inventaire VM » dans la sidebar** avec leur indicateur de version, pour comparer directement.
- **Host** : `registry` — statut `available` (version initialisée mais non canonique) + méthode `initialized()` ; `loader` initialise **toutes** les versions (dépendances satisfaites par n'importe quelle version initialisée de la famille) ; `disposePlugins` dispose toutes les versions initialisées.
- **Routes** : `core/ui/VersionSwitch.tsx` — quand plusieurs versions partagent un chemin, la route rend la version demandée via `?v=<id de plugin>` (défaut = version canonique, la plus récente). L'URL canonique de la famille ne change pas (`/vms`).
- **Menu** (`PluginMenu.tsx`) : une entrée par version **visible pour l'utilisateur** (autorisée ∩ sélectionnée dans le profil — `visibleVersionIds`), badge `vN` sur chaque ligne (v1 neutre, vN+ accentué, même style que le catalogue admin) ; la version canonique porte le lien canonique, les autres `?v=<id>` ; détection « active » sur pathname + search (NavLink ne compare que le pathname).
- La **version canonique** (la plus récente) est la référence : lien canonique, défaut du VersionSwitch, cible des deep-links. Toutes les versions restent navigables — aucune activation admin.

### Validation E2E navigateur (Playwright, cluster réel)
- Catalogue : entrée `vm-inventory_v2` visible avec badge v2 + bouton « Activer » ✓ · activation depuis le catalogue → badge « Active » sur la v2, v1 en rollback ✓ · `/vms` servi par la v2 : tableau live + **bouton « Console web (UI PVE) » présent et activé** ✓ (captures `/tmp/opencode/e2e-catalog-*.png`, `e2e-console-v2.png`)
- Menu A/B (v2 active en prod) : sidebar = deux entrées « Inventaire VM » badgées v1/v2 pointant vers des URLs différentes (`/vms?v=vm-inventory` vs `/vms`) ✓ · v1 : détail VM **sans** bouton console ✓ · v2 : bouton « Console web (UI PVE) » présent et activé ✓ (captures `/tmp/opencode/e2e-menu-ab-*.png`)
- Piège E2E retenu : un user sans préférences est redirigé vers `/profile` par les ModuleRoutes → sélectionner d'abord ses modules (`PUT /api/auth/preferences`).

### Retrait du mécanisme « version active » + sélection par version respectée partout (2026-10-25)
Demande utilisateur : **pas de tag « Active », pas de bouton « Activer »** — toutes les versions d'un module sont disponibles par défaut.
- **Suppression complète** : champ `activeVersions` (AuthFile, AuthPayload `/me`, store serveur, `/api/admin/state`), route `PUT /api/admin/modules/:family/active`, broadcast WS `modules-changed` (+ listener SPA), `fetchActiveVersions()` (`main.tsx`), reload conditionnel (`app.tsx`), badge « Active » + bouton « Activer » (catalogue), clés i18n `admin.versions.*` + `admin.tab.versions`.
- **Règle canonique calculée** : `defaultPluginVersion(famille, ids)` = la version la plus récente enregistrée (fonction pure testée, remplace `activeVersionFor`) — rien à persister, rien à configurer.
- **Bug corrigé** : `AuthStore.setUserModules` rejetait silencieusement les ids de version (`vm-inventory_v2`) des préférences utilisateur (validation par id exact de famille) → validation par FAMILLE via `parsePluginVersion` (test serveur dédié). C'est ce qui empêchait de sélectionner la v2 dans Mon profil.
- **Routes respectent la sélection du profil** (`app.tsx`) : sur une route multi-versions, seules les versions cochées sont rendues ; défaut = canonique si cochée, sinon première cochée ; `?v=` vers une version non cochée → repli sur le défaut. (Sélecteur zustand avec référence stable `EMPTY_MODULE_IDS` — un `?? []` dans le sélecteur faisait boucler `useSyncExternalStore`, React #185.)
- **E2E Playwright 24/24 + 13/13** (compte temporaire, `vm-inventory` activé globalement le temps des tests) : catalogue = 5 cartes dissociées, espace v1→v2 = 12 px identique aux autres cartes (non collées), aucun tag Active / bouton Activer ; **sélection V1 seule** → menu 1 entrée badgée v1 + `/vms` sert la v1 (+ repli `?v=…_v2` → v1) ; **sélection V2 seule** → menu 1 entrée badgée v2 + `/vms` sert la v2 (+ repli `?v=vm-inventory` → v2) (captures `/tmp/opencode/e2e-catalog-*.png`, `e2e-select-*.png`).
- **État prod restauré après E2E** : compte temporaire supprimé, `vm-inventory.globallyEnabled=false` (choix utilisateur), champ `activeVersions` retiré de `data/auth.json`.

### Toggles « pour tout le monde » indépendants par version (2026-10-25)
Bug signalé : cliquer sur `vm-inventory` dans le catalogue basculait aussi `vm-inventory_v2` et réciproque — l'état `globallyEnabled` était partagé au niveau famille.
- **Modèle de données** : `modules[]` tient désormais **une entrée par version** (v1 = id de famille, vN = `<famille>_vN`), chacune avec SON `globallyEnabled`. Les entrées de version sont créées par **sync web→serveur** (`PUT /api/auth/catalog-sync`, le serveur ne connaît pas les versions — seul le registry web le sait) : héritage nom/description/état de la famille, idempotent. Appelée au boot (App) et après login (store) ; `created > 0` → re-hydrate `/me`.
- **shared** (`auth.ts`, fonctions pures testées) : `computeVisibleVersionIds` (entrée autorisée ∩ sélection par id EXACT ; repli sur l'état de la famille pour une version sélectionnée sans entrée, état pré-sync), `computeVisibleModuleIds` dérivé des versions visibles, `authorizedModuleIds` normalise en famille (une entrée v2 globale autorise la famille).
- **Server** : `syncModuleCatalog` + réconciliation **famille-aware** (avant, elle supprimait au redémarrage les entrées de version ET les préférences `_vN` — bug latent introduit par l'acceptation des ids de version) ; `/me` enrichi de `visibleVersionIds` ; `authorizedModules` filtré par famille.
- **Web** : catalogue = une carte par entrée serveur, toggle indépendant (PATCH id exact) + re-hydrate `/me` après bascule (sidebar à jour immédiatement) ; menu et routes pilotés par `visibleVersionIds` (plus de sélecteur `selectedModuleIds` ad hoc) ; module-selector : lignes = entrées autorisées servies par `/me` ; GroupManager dédupliqué en familles (les groupes autorisent des familles entières).
- **E2E Playwright 24/24** (`/tmp/opencode/e2e-toggle-independent.cjs`, déterministe : état initial imposé via API, vérité = état serveur pollé, reload complet avant assertions de menu) : v1 OFF → carte v2 inchangée ON, menu = v2 seule, `/vms` sert la v2 ; v2 OFF → v1 inchangée, menu vide, `/vms` → `/profile` ; v1 ON → v2 inchangée OFF, menu = v1 seule, `/vms` sert la v1 (captures `e2e-toggle-*.png`).
- **État prod restauré après E2E** : compte temporaire supprimé, `vm-inventory` + `vm-inventory_v2` activés pour tout le monde (choix utilisateur), 208→**219 tests** (159 shared + 60 server).

### Rubrique « Mon profil → Modules » toujours à jour + lignes par version réelle (2026-10-26)
Bug signalé : après ajout/suppression d'un module dans le catalogue, la rubrique Modules du profil ne le montrait que **après une action sur un module existant** — seul le `setPreferences` (cocher une case) ré-hydratait le catalogue côté client.
- **Refresh à l'ouverture** : `ModuleSelector` appelle `refresh()` (`GET /me`) au mount — la rubrique est toujours à jour quand on l'ouvre, dans n'importe quel navigateur (store zustand par onglet, aucune synchro inter-onglets).
- **Bug plus profond révélé par l'E2E** : `authorizedModules` (`/me`) était filtré par FAMILLE — avec v1 OFF et v2 ON, la ligne v1 s'affichait quand même (cocher ne servait à rien : la version n'est jamais visible). Nouvelle fonction pure `authorizedModuleEntries` (shared, testée) : les entrées autorisées au niveau VERSION (activée globalement OU famille par groupe) alimentent `/me` ; `computeVisibleVersionIds` la réutilise.
- **E2E Playwright 12/12** (`/tmp/opencode/e2e-profile-modules-refresh.cjs`, deux sessions simultanées du même compte, clics de catalogue vérifiés sur l'état serveur) : v1 OFF → la ligne v1 disparaît de la rubrique **sans aucune action**, y compris dans la seconde session (remontage de la rubrique sans reload) ; v1 réactivée → les lignes reviennent, case v1 toujours cochée (sélection conservée) (capture `e2e-profile-modules-refresh.png`).
- **Piège E2E retenu** : un clic Playwright sur un toggle peut être avalé par un re-render → cliquer « à l'aveugle » une seule fois donne de faux négatifs ; vérifier l'état serveur et re-cliquer tant que l'effet n'est pas là.
- **État prod restauré** : compte temporaire supprimé, v1 + v2 activés pour tout le monde, **222 tests** (162 shared + 60 server).

---

## ✅ Fait — `vm-inventory_v2` approche vCenter : VMs dans l'arbre + détail plein écran (livré, validé tests/build — **commité**)

Demande utilisateur (2026-10-26) : « v2, je souhaite une approche vcenter » + capture vSphere Client en référence → les VMs sont des **feuilles cliquables de l'arborescence** et leur détail **remplace le tableau** (plein écran), avec onglets + grille de panneaux Résumé (style vSphere).

### shared (`vm-inventory.ts`)
- `VmTreeNode` : nouveau kind `'vm'` + champs `vmid`, `type`, `status` (feuilles uniquement) ; id d'une feuille = `<endpointId>/<node>/<vmid>`.
- `buildVmTree(…, opts)` : nouvelle option `includeVms` (**défaut false** → comportement v1 inchangé). Si activée : feuilles VM sous chaque nœud, triées par nom puis vmid ; compteurs nœud/endpoint/datacenter inchangés.
- Tests : 13 → **15** (ids/tri/compteurs des feuilles + défaut sans `includeVms` = pas de feuilles).

### Plugin `vm-inventory_v2` (v0.2.0)
- **Tree** (`vm-tree.tsx`) : feuilles VM avec icône (QEMU `MonitorSmartphone` / LXC `Container`) + pastille d'état (🟢 running / 🟠 paused / gris arrêtée) ; conteneur scrollable (`max-h-[calc(100vh-240px)]` — parcs à centaines de VMs).
- **Page** (`vm-inventory.tsx`) : `buildVmTree({ includeVms: true })` ; clic feuille → `?vm=<vmid>` (+ rescoping de l'arbre sur son nœud) ; clic nœud → retour au tableau (efface `?vm`). VM sélectionnée → le détail **remplace le tableau** (plein écran), l'arbre reste à gauche. Deep-link inchangé (`?tree=&q=&status=&type=&vm=`).
- **Détail** (`vm-detail.tsx`) réécrit en page plein écran : en-tête (retour ←, icône, nom + `#vmid · endpoint/nœud`, badge statut, bouton « Console web (UI PVE) ») + onglets **Résumé** / Configuration / Réseau / Snapshots. Résumé = grille de 6 panneaux style vSphere : OS invité · Détails de la machine virtuelle (état d'alimentation, géré par, nom DNS, adresses IP, chiffrement) · Matériel VM (CPU, mémoire, disque 1 + datastore, adaptateur 1 + pont, compatibilité) · Utilisation (dernière mise à jour + barres CPU/mémoire/stockage) · Objets liés (cluster → `/e/:id`, hôte → `/e/:id/n/:node` cliquables, réseaux, stockage) · Détails VM (pool, classe, ID, uptime).
- i18n fr/en : `vm.tab.summary`, `vm.back` + ~29 clés `vm.sum.*`.
- **v1 : zéro changement de comportement** (seul un garde-fou TS pour le kind `'vm'` — branche inatteinte, la v1 ne passe jamais `includeVms`).

### Validation
- typecheck 3 packages OK · **224 tests** (164 shared + 60 server) · build web OK.
- Bundle servi par le serveur en cours **sans restart** (statiques lus depuis disque) ; nouvelles chaînes présentes dans le bundle servi (`vm.sum.guestOs`, « Détails de la machine virtuelle »).
- Validation visuelle : à faire par l'utilisateur sur `/vms` (mdp admin changé sur cette instance — pas de compte Playwright).

---

## ✅ Fait — Onglet Monitor VM (InfluxDB) + export CSV des graphiques (livré, validé tests/build/typecheck — **commité**)

Demande utilisateur (2026-10-26) : « il manque monitoring pour les VM. on utilise les informations d'influxdb. il faut prévoir un export des data sur les graphiques de monitor. » puis « la vue d'ensemble a la connexion à influxdb. il faut dans monitor: CPU, RAM, Disques, réseaux » → onglet **Monitor** dans le détail VM (v2), positionné comme vSphere (Résumé | **Monitor** | Configuration | Réseau | Snapshots), 4 graphes + bouton **Exporter CSV**.

### Données (extension du schéma `vm_metrics` — écriture poller étendue)
- `raw.vm_metrics` (push 5 s, rétention 31 j) : tags `cluster/node/vmid/name`, champs `cpu_pct` (% du CPU alloué), `mem_bytes` + **nouveaux** `disk_read_bps` / `disk_write_bps` (octets/s) et `net_in_bps` / `net_out_bps` (**bits/s — unité PVE**, même convention que `node_metrics`) — écrits par le poller pour chaque VM **running** (valeurs déjà parsées dans `PveVmResource`, zéro nouvel appel API). `consolidated.vm_metrics` : mêmes champs agrégés en AVG 5 min.
- Les points antérieurs à l'extension n'ont pas les champs I/O/réseau → `null` dans la réponse (le graphe démarre plus tard, pas à 0).
- `VmSummary` enrichi des 4 débits live (`netInBps/netOutBps/diskReadBps/diskWriteBps`) — dispo aussi via WS.

### Serveur (`modules/vminventory/routes.ts` + poller + consolidator)
- **`GET /api/vm-metrics?endpoint=&vmid=&timeframe=`** : `date_bin` + AVG des 6 champs en SQL (même pattern que `TF_SQL` du dashboard) — `hour` → raw/1 min (~60 pts), `day` → raw/5 min, `week` → raw/1 h, `month` → **consolidated**/1 j (< 300 pts). Filtre `COALESCE(cluster, défaut) = endpoint` (lignes legacy) + `vmid`.
- Réponse `{ timeframe, vmid, points: [{ time, cpuPct, memBytes, diskReadBps, diskWriteBps, netInBps, netOutBps }], source: 'influx' | 'insufficientData' }` — **pas de repli RRD** (les RRD PVE sont au niveau nœud, pas VM) ; série vide ou InfluxDB indisponible → `insufficientData`. Cache 5 min par `(endpoint, vmid, timeframe)`.
- Poller : écriture `vm_metrics` étendue des 4 débits ; consolidator : AVG des 4 nouveaux champs dans la fenêtre 5 min.
- Fonctions pures exportées + testées : `VM_METRICS_TF` (mapping timeframes) + `vmMetricsRowsToPoints` (lignes SQL → points triés, nulls par champ conservés — dont les champs I/O absents des données pré-extension —, buckets sans horodatage écartés, entrée non mutée).

### Web (`vm-inventory_v2`)
- **`components/vm-monitor.tsx`** (nouveau) : timeframes **1 h / 24 h / 7 j / 30 j** (clés `metrics.tf.*` réutilisées), **4 graphes ECharts empilés un par ligne** (pleine largeur, ~260 px de haut — demande utilisateur « plus de profondeur », mêmes briques que `resource-chart`/`metrics-panel` : `useEChart` + `chartTheme`) — **CPU** (aire 0–100 % du CPU alloué, bandes de seuils overcommit.json 🟢🟠🔴), **Mémoire** (aire en octets + ligne pointillée indigo = RAM allouée si connue), **Disques** (2 séries lecture/écriture, couleurs `ct.diskRead`/`ct.diskWrite` ajoutées au thème), **Réseau** (2 séries RX/TX, `ct.netIn`/`ct.netOut`). **Auto-refresh 60 s** pendant que l'onglet est ouvert ; chargement **lazy** (composant monté uniquement à l'ouverture de l'onglet) ; état vide propre si `insufficientData`.
- **Export CSV** (demande : « mettre l'exportation sur le graphe et garder général ») : **par graphe** — petit bouton ⬇ dans l'en-tête de chaque carte, exporte les colonnes du graphe (`cpu` / `mem` / `disk` = lecture+écriture / `net` = rx+tx) ; **+ export général** dans la barre d'outils (toutes les colonnes, scope `all`). Timeframe affiché uniquement (« on exporte ce qu'on voit »), inventaire plat BOM UTF-8 + échappement (pattern des inventaires réseaux/stockage) : `timestamp ISO 8601` + colonnes ; fichier `vm-metrics-<nomVM>-<scope>-<timeframe>-<date>.csv`.
- `apiClient.fetchVmMetrics()` + re-export type `VmMetricsResponse` (`core/api/types.ts`) ; `formatBps` ajouté à `lib/utils.ts` (affichage decimal, même convention que le dashboard).
- i18n fr/en : `vm.tab.monitor` + 8 clés `vm.mon.*`.

### Validation
- typecheck 3 packages OK · **230 tests** (164 shared + 66 server, dont 6 `vm-metrics`) · build web OK.
- Serveur **relancé** (`./server.sh restart` — le code serveur a changé, contrairement aux statiques web) ; route `/api/vm-metrics` enregistrée (401 sans session comme les routes protégées).
- Écriture InfluxDB vérifiée de bout en bout : `SELECT … FROM vm_metrics` → les 6 champs présents avec valeurs réelles (VMs 100/102/103).
- Validation visuelle : à faire par l'utilisateur sur `/vms` → clic VM → onglet Monitor.

### ⚠️ Incident InfluxDB rencontré pendant la livraison (corrigé — à retenir)
Pendant les tests, le conteneur `proxmox-influxdb` était en **boucle de crash** (633 restarts depuis le boot du host à 10:15) : à chaque démarrage, le WAL replay sautait des fichiers corrompus puis le premier flush **collait** sur un fichier existant → `invoking shutdown: a WAL file this process was writing already exists` → exit 0 → restart. Cause racine : l'extinction non propre du **15 oct 20:17** (dernière écriture persistée) avait laissé 11 fichiers WAL vides/zero-filled (`00000066135-66145.wal`) ; la machine étant restée éteinte jusqu'au 26 oct, le conteneur n'a jamais pu démarrer proprement depuis le boot. **Correction** : conteneur arrêté → suppression des 11 fichiers (sauvegardés dans `/tmp/opencode/influx-wal-backup/`, données = quelques secondes du 15 oct) via un conteneur one-shot root (les fichiers sont owned uid 1500, pas de sudo) → redémarrage → healthy, flushes 5 s revenus. **Leçon** : si InfluxDB 3 Core crash-loop après un arrêt brutal du host, vérifier `docker logs` (mot-clé « already exists on the object store ») et nettoyer les WAL `< 12 octets` ou zero-filled dans `data/influxdb/proxmox-manager/wal/`. Conséquence collatérale : depuis le boot du matin, les métriques du dashboard tournaient en **repli RRD** (`source: rrd`) — l'app ne crashait pas, les graphes étaient juste moins précis.

---

## ✅ Fait — Nœuds Proxmox dans l'inventaire v2 « comme des VMs » (livré, validé tests/build/typecheck — **commité**)

Demande utilisateur (2026-10-26) : « oui de plus dans inventaireV2, il manque les noeuds proxmox. Il faut ajouter les noeuds proxmox, comme des VM. » → un nœud PVE est **sélectionnable dans l'arborescence comme une VM** et sa page détail plein écran (onglets Résumé / Monitor / VMs) remplace le tableau. **Zéro changement serveur** : tout existait déjà (`NodeHealth` dans le snapshot WS, `GET /api/metrics?node=` + `fetchMetrics(tf, epId, node)` pour l'historique InfluxDB, `VmTable` v2, clés i18n `node.*`).

### ⚠️ Correction — les PSI ne sont PAS exposés par l'API PVE 9.1.1 **au niveau nœud**
Vérifié **sur le cluster réel** (token de l'app) : `/nodes/{n}/status` et `/cluster/resources?type=node` ne contiennent aucun champ `psisome`/`psifull`, aucun endpoint dédié (501). L'affirmation antérieure « PVE expose les PSI par nœud » était fausse pour cette version. Pour obtenir les PSI **nœud** il faudrait lire `/proc/pressure/*` **sur chaque nœud** (SSH ou agent local) — hors périmètre d'une supervision par API ; conservé en roadmap avec cette contrainte documentée.
**Nuance découverte le 2026-10-26** : les PSI **par VM** SONT exposées et documentées dans `/nodes/{n}/qemu/{vmid}/status/current` (champs `pressurecpusome/full`, `pressureiosome/full`, `pressurememorysome/full` — « pressure stall average over the last 10 seconds », valeurs réelles vérifiées sur le cluster). Exploitable sans SSH si besoin (roadmap : KPI santé VM).

### Web (`vm-inventory_v2`, web uniquement — pas de restart serveur)
- **Page** (`vm-inventory.tsx`) : nouveau paramètre deep-link `?node=<endpointId>/<nomNœud>` (à côté de `?vm=`). Modèle de navigation : clic nœud → `?tree=ep/node` + `?node=…` (ferme `?vm`) · clic VM → garde `?node` si la VM vient de ce nœud, sinon l'efface · clic endpoint/DC → efface `?vm` et `?node` · bouton retour du détail VM → revient au détail nœud si `?node` est présent, sinon au tableau. Le composant `VmTree` est **inchangé** (le clic faisait déjà select + expansion) — seule la logique de page a changé : le clic nœud ouvre désormais le détail (le filtrage du tableau par nœud reste accessible via l'onglet VMs du détail).
- **Détail** (`components/node-detail.tsx`, nouveau) : même coque que `vm-detail.tsx` — en-tête (retour ←, icône `Server`, nom, `endpoint/nœud`, badge online/offline + sévérité, ratios de surallocation ×CPU/×RAM, IP · PVE x.y · uptime) + 3 onglets :
  - **Résumé** : 4 cartes KPI (CPU % + cœurs utilisés/total, RAM utilisée/total, Disque rootfs %, Charge moyenne 1/5/15 min) — snapshot WS live, zéro API ;
  - **Monitor** : montage lazy de `NodeMonitor` ;
  - **VMs** : `VmTable` v2 scopée au nœud (filtres/sort locaux) ; clic ligne → détail VM (`?vm=` conservé `?node` → retour au nœud).
- **Monitor nœud** (`components/node-monitor.tsx`, nouveau) : même expérience que le Monitor VM — **4 graphes empilés un par ligne + export CSV par graphe + export général**, timeframes 1 h / 24 h / 7 j / 30 j, auto-refresh 60 s. Graphes : CPU % (bandes de seuils overcommit.json), RAM %, Disque rootfs % (`storagePct` — repli RRD = usage rootfs nœud), Réseau RX/TX (bits/s). Alimenté par `fetchMetrics(tf, epId, node)` existant (`/api/metrics?node=`, InfluxDB d'abord + repli RRD → badge source). Fichiers CSV : `node-metrics-<nœud>-<scope>-<timeframe>-<date>.csv` (scopes `all/cpu/ram/disk/net`).
- **Factorisation** (`lib/monitor-charts.ts`, nouveau) : briques communes extraites de `vm-monitor.tsx` — `timeLabel`, `pctOption` (graphe 0–100 % + bandes de seuils optionnelles), `rateOption` (débits o/s·bits/s), `downloadCsvFile` (BOM UTF-8 + échappement). `vm-monitor.tsx` réécrit dessus, **comportement identique** (le graphe CPU conserve son remplissage `55` via `areaAlpha`).
- i18n fr/en : `vm.tab.vms` + `vm.node.insufficient` (le reste réutilise les clés existantes `metrics.*`, `node.kpi.*`, `nodes.*`, `vm.mon.export`).

### Validation
- typecheck web OK · **230 tests** (164 shared + 66 server — aucun code serveur/shared modifié) · build web OK (bundle `index-Cic4B7_5.js` servi sans restart).
- Validation visuelle : à faire par l'utilisateur sur `/vms` → clic nœud → 3 onglets.

---

## ✅ Fait — IP & MAC par interface dans le détail VM (Résumé + Réseau), via le guest agent (livré, validé tests/build/typecheck + E2E cluster réel — **commité**)

Demande utilisateur (2026-10-26) : « dans l'inventaire, il manque des informations comme adresse IP et MAC par interface. dans réseaux et résumé. »

### Constats sur le cluster réel — et correction d'un diagnostic erroné
- La config PVE donne déjà la **MAC par interface** (`net0: virtio=BC:24:…,bridge=vmbr0` / LXC `hwaddr=`) — parsée dans `ParsedVmNet.mac`, affichée dans l'onglet Réseau mais **absente du Résumé**.
- **Diagnostic initial (erroné, corrigé)** : « le guest agent ne rapporte pas ses interfaces (qemu-ga trop ancien) ». En réalité PVE 9 a simplement **supprimé** le champ `network-interfaces` de `/status/current` (absent de la réponse live ET du schéma API officiel — vérifié dans `pve-docs` master). Le qemu-ga des invités est parfaitement fonctionnel (`guest-network-interface` existe depuis QEMU 1.1).
- **Découverte décisive** : l'endpoint dédié **`GET /nodes/{n}/qemu/{vmid}/agent/network-get-interfaces`** (pass-through du guest agent) **existe dans PVE 9.1.1 et fonctionne sur ce cluster** — les 4 VMs QEMU rapportent IP+MAC par interface (ex. VM 102 : `ens18 bc:24:11:cd:93:70 → 192.168.1.190/24 + IPv6 global`, `ens19 → 192.168.100.190/24`). Réponse : `data.result[] = {name, hardware-address, ip-addresses[{ip-address, prefix, ip-address-type}]}`. VM arrêtée / LXC → erreur gérée → `[]`.
- Conséquence : **rien à installer côté invités** — les agents étaient déjà en place et opérationnels.

### Implémentation
- **Shared** (`network.ts`) : type `VmAgentNetIf {name, mac, ips[]}` + fonction pure **`matchAgentNetsByMac(nets, agentNets)`** — jointure interfaces agent ↔ config PVE par MAC (insensible à la casse, fusion multi-ifaces même MAC, dedup) ; les ifaces agent absentes de la config (docker0, veth…) sont ignorées. 5 tests dédiés.
- **Serveur** : `ProxmoxClient.getVmAgentNets(node, vmid)` (filtre `lo`, exclut loopback 127./::1 et link-local fe80::, `[]` en cas d'erreur) + méthode dans l'interface `DataSource` + mock déterministe (même MAC que config net0 via `mockMac`, IP `10.9.x.y/24`).
- **Route** `/api/vm-config` : champ `agentNets` ajouté à `VmDetailResponse` — fetch à la demande **QEMU running uniquement**, cache 60 s par (endpoint, vmid).
- **Web** (`vm-detail.tsx`, v2) :
  - **Résumé** : panneau **« Interfaces réseau »** — une ligne par interface : `net0 → vmbr0 (VLAN 100) · BC:24:… · 192.168.1.180/24` (IP = jointure guest agent pour QEMU, config statique pour LXC) ; la ligne « Adresses IP » = union des IPs par interface, repli sur `vm.ipAddresses` live (`/cluster/resources`).
  - **Réseau** : cartes par interface avec **IP réelle** (jointure agent) au lieu de « — » pour QEMU ; bandeau « IPs détectées (live) » conservé en complément quand `/cluster/resources` rapporte des IPs.
- i18n fr/en : `vm.sum.interfaces` + `vm.net.liveIps` (livraison précédente, toujours valables).

### Validation
- typecheck web OK · **235 tests** (169 shared dont 5 nouveaux + 66 server) · build web OK (bundle `index-soZEruZZ.js`).
- **E2E sur le cluster réel** (script tsx contre l'API PVE avec le token de l'app) : parsing correct sur les 4 VMs QEMU (IPv6 global conservé, fe80/loopback filtrés), LXC via path qemu → `[]`.
- Serveur **relancé** (`./server.sh restart` — code serveur modifié) ; health OK, mock:false.
- Validation visuelle : à faire par l'utilisateur sur `/vms` → clic VM → onglets **Résumé** (panneau Interfaces réseau avec IPs) et **Réseau**.

---

## ✅ Fait — Topologie réseau alimentée par les IPs du guest agent (livré, validé tests/build/typecheck + E2E cluster réel — **commité**)

Demande utilisateur (2026-10-26) : « il faut mettre à jour topologie reseau » → maintenant que les IPs par interface existent via le guest agent (section précédente), la page `/topology` les consomme **partout** : panneau de détail VM (table des interfaces), détail d'interface, inventaire réseaux→VMs (colonne IP), recherche unifiée et export CSV.

### Implémentation
- **Shared** (`network.ts`) : `TopologyVm.agentIps?: Record<string, string[]>` (iface → liste complète v4+v6) + helper pur **`primaryAgentIp(ips)`** (IPv4 d'abord, sinon première — 3 tests).
- **Serveur** :
  - `ProxmoxClient.getVmAgentNets` : cache 60 s **déplacée dans le client** (`agentNetsCache`, partagée par toutes les routes) ; la route `/api/vm-config` s'appuie dessus (cache locale supprimée, garde QEMU running conservée).
  - `computeTopology` (supervision) : pour chaque QEMU en marche, jointure `matchAgentNetsByMac(config.nets, agentNets)` via le helper pur exporté **`enrichVmAgentIps(nets, agentNets)`** — complète `nets[].ip` avec l'IP primaire quand la config n'en a pas + expose `agentIps`. LXC : inchangé (IP statique de config). VM arrêtée : aucun appel agent.
- **Web** (`topology.tsx`) : DetailPanel VM (table interfaces) et détail iface affichent la **liste complète** (`agentIps[iface].join(', ')`) quand le guest agent en rapporte plusieurs, sinon l'IP enrichie de config. Inventaire/CSV/recherche : alimentés automatiquement par `nets[].ip` enrichi (pas de changement).
- **Tests serveur** : nouveau `supervision/routes.test.ts` — 5 tests d'`enrichVmAgentIps` (primaire v4, non-remplacement config LXC, ifaces non jointes ignorées, référence inchangée si agent vide, iface sans IP absente).

### Validation
- typecheck web OK · **243 tests** (172 shared + 71 server) · build web OK.
- **E2E sur le cluster réel** (route `/api/network-topology` via fastify inject + ProxmoxClient avec le token de l'app) : VM 100 `192.168.1.180/24` + `192.168.100.180/24` · VM 102 `192.168.1.190/24` (primaire v4) + liste complète avec l'IPv6 global `2a01:cb14:…/64` · VMs 104/105 les deux interfaces · LXC 101 IP de config · LXC 103 sans IP → « — » (honnête).
- Serveur **relancé** (`./server.sh restart`) ; health OK, mock:false.
- Validation visuelle : à faire par l'utilisateur sur `/topology` → clic VM (ex. **NFS**) → table des interfaces + clic ligne = détail iface avec IPs.

### Ajout — LXC `ip=manual` / `ip=dhcp` affichées « manuelle » / « DHCP » (et non « — »)
Constat utilisateur : la LXC 103 (AMD-IA) n'avait pas d'IP affichée. Vérifié sur le cluster : sa config PVE est `net0 = …,ip=manual,type=veth`. Implémentation initiale : `ParsedVmNet.ipMode?: 'manual' | 'dhcp'` (parsing LXC) + `NetworkVmRef.ipMode` (inventaire) + affichage du libellé (`common.ip.manual`/`common.ip.dhcp`) dans le détail VM v2 (Résumé + Réseau), la topologie (table VM + détail iface) et l'inventaire réseaux→VMs. Validé E2E (VM 103 → `ipMode=manual`).

**Mise à jour (découverte PVE 9)** : contrairement au constat initial, **PVE ≥ 9 expose les interfaces live des LXC** via `GET /nodes/{n}/lxc/{vmid}/interfaces` — lecture côté hôte du netns du conteneur, **sans agent**, même avec `ip=manual` (même forme de réponse que l'endpoint QEMU guest-agent). Implémenté dans `ProxmoxClient.getLxcInterfaces` + parsing partagé `parseLiveNets` (filtre lo/loopback/link-local) ; la jointure par MAC et l'enrichissement topologie fonctionnent donc **aussi pour les LXC** (VM 103 → `192.168.1.188/24` + IPv6 global, validé E2E). Le libellé `ipMode` ne s'affiche plus que si l'endpoint est indisponible ou la VM arrêtée.

---

## ✅ Fait — Correction des graphiques Monitor des nœuds Proxmox (réseau à zéro + trous de données) (livré, validé E2E cluster réel — **commité**)

Demande utilisateur (2026-10-26) : « il y a des problèmes sur les graphiques de monitor des noeuds proxmox. Il faut corriger le bug. »

### Diagnostic
- **Bug #1 — réseau plat à zéro** : PVE ≥ 9 ne renvoie plus `netin`/`netout` dans `GET /nodes/{n}/status` (vérifié sur 9.1.1 ; `/nodes/{n}/status/current` inimplémenté, `/nodes/{n}/network` = config sans stats) → le poller écrivait 0 → graphique Réseau à zéro. Les RRD du nœud (`/nodes/{n}/rrddata?cf=AVERAGE`) contiennent encore les vraies valeurs (804 pts non nuls/jour).
- **Bug #2 — trous de données** : la base `raw` ne contenait que l'historique poller (arraché par les arrêts serveur) ; les timeframes `week`/`month` renvoyaient quelques points.
- **Bug #3 (découvert en route) — `cluster` mot-clé DuckDB** : les 2 requêtes `storage_metrics` de `/api/metrics` + `/api/capacity` échouaient en silence (`ParserError: found: cluster`) → repli rootfs permanent. `cluster` nu en SELECT est rejeté par le parser InfluxDB 3 (mot-clé contextuel) ; il faut `"cluster"` avec guillemets.
- **Bug #4 (découvert en route) — limite de fichiers Parquet d'InfluxDB 3 Core** : défaut `--query-file-limit=432` ≈ 72 h de données → toute requête 30 j sur `consolidated` échouait (`Query would scan 432 Parquet files, exceeding the file limit`) → le timeframe `month` tombait en repli RRD.

### Implémentation
- **Mesure dédiée `node_net`** (tags `cluster`+`node`, champs `net_in_bps`/`net_out_bps` bits/s) : le trafic réseau du nœud = **somme des VMs en marche** (même convention que le KPI réseau du dashboard, zéro appel API supplémentaire). Le poller (`poller.ts writeInflux`) n'écrit plus de net dans `node_metrics` (cpu/ram/disk uniquement) ; les lignes historiques `node_metrics` à net=0 restent en place (InfluxDB 3 Core **sans DELETE**) et ne sont plus lues pour le réseau → pas de dilution.
- **Lecture** (`dashboard/routes.ts metricsFromInflux`) : 2 requêtes parallèles (`node_metrics` cpu/ram/disk + `node_net` net) jointes en JS par `(bucket, nœud)` avant `aggregateNodeRows` (inchangé). `node_net` absente (installation fraîche) → réseau à zéro sans repli RRD.
- **Consolidateur** (`influx-consolidator.ts`) : bloc `node_metrics` sans net + nouveau bloc `node_net` (agrégation 5 min identique).
- **Backfill RRD one-shot** (script tsx, supprimé après usage) : par endpoint × nœud, fusion des timeframes RRD `day`/`week`/`month`/`year` par timestamp (le plus fin gagne) → écriture dans `raw` de `node_metrics` (cpu_pct/ram_pct/disk_pct calculés depuis les capacités **par point** : `maxcpu`/`memtotal`/`roottotal`) + `node_net` (netin/netout). 5 976 lignes, couverture : 1 min (24 h) · 30 min (30 j) · ~15 h (1 an). Reset de `data/consolidation-state.json` → le consolidateur ré-agrégé toute l'historique vers `consolidated` au redémarrage (tranches 1 j). **Piège évité** : le reset doit se faire **serveur arrêté**, sinon l'instance en cours réécrit son propre `lastTs` à l'arrêt.
- **`docker-compose.yml`** : `--query-file-limit=10000` sur le service InfluxDB (marge de plusieurs années à ~30 fichiers/jour/table). Appliqué aussi au checkout principal (le conteneur en production tourne depuis `/home/opencode/projet/proxmox`).
- **Quoting `"cluster"`** dans les 2 requêtes `storage_metrics` (SELECT + GROUP BY) — le pattern du consolidateur (`COALESCE(cluster, …)`) fonctionne tel quel (vérifié).

### Validation
- **E2E** (app in-process + fastify inject, session admin) : les 4 timeframes × 2 endpoints renvoient `source: influx` avec réseau non nul sur tous les points disponibles — `proxmox` : hour 59/61 · day 163/163 · week 43/43 · month 10/10 ; `clusterproxmox` : 37/61 · 156/160 · 40/40 · 9/9.
- **Cohérence des valeurs** : `node_net` (5.54e10 bits/s) = somme live des `netin` des VMs en marche (949 + 136 + 300 + 27 122 + 26 890 Mbit/s ≈ 55,4 Gbit/s — trafic réel des nœuds virtuels ProxSite1/2).
- 243 tests (172 shared + 71 server) · typecheck web OK · build web OK.
- **Note contexte** : les nœuds sont des nœuds de test/dev pas toujours allumés → les trous de données quand un nœud est éteint sont **attendus**, pas un défaut du pipeline. Architecture InfluxDB confirmée : 2 bases `raw` (31 j, points bruts) + `consolidated` (∞, **points tous les 5 min**).
- Validation visuelle : à faire par l'utilisateur — `/vms` → nœud → onglet Monitor (les 4 graphiques dont Réseau) + vue dashboard.

---

## ✅ Fait — Module « Alarmes & Centreon » (centreon-nsca) (livré, validé API + Playwright — **commité**)

Demande utilisateur (2026-10-30) : créer un module complet qui définit des règles de surveillance sur les VMs/nœuds Proxmox, génère des alarmes, et les transmet à **Centreon** via **NSCA (`send_nsca`)** en **checks passifs**, avec activation/désactivation des règles, choix d'un poller cible, et **provisionnement automatique du service Centreon** via **CLAPI** **ou** **API REST v1** (choix sur la page de config). Nom `centreon-nsca` (un backend Zabbix viendra ensuite — namespace `/api/alarms/*` générique).

### Itération 2 (2026-10-30) — pollers avec IP + renommage + ajout de mapping
Demande utilisateur : « pour la gestion des Pollers, il faut deux entrées — le nom et l'IP ; changer le nom du module **Alarmes & Checks NSCA → Alarmes & Centreon** ; pour le **Mapping VM → Hôte Centreon**, il faut un bouton **Ajouter** pour d'autres correspondances. »

- **Pollers = nom + IP** : `CentreonPoller.ip` (shared) ; la Page 3 affiche une entrée IP par poller + une ligne d'ajout (nom + IP). L'**IP du poller est la destination NSCA** des trames de ses règles (`engine.ts` : `poller?.ip || cfg.nsca.server`), avec repli sur le serveur NSCA du central si vide. `store.setPollers` conserve/nettoie l'IP. Test store dédié.
- **Renommage « Alarmes & Centreon »** : i18n fr/en (`nav.alarms`, `alarm.title`), manifest du plugin, `DEFAULT_MODULES` (shared/auth.ts), titre README + skill. Le nom du **catalogue** (data/auth.json, seedé avant le renommage) a été mis à jour manuellement — `syncModuleCatalog` ne met à jour que les entrées manquantes, pas les noms existants (point de vigilance pour les futurs renoms de module).
- **Mapping VM→Hôte : bouton « Ajouter »** : la Page 3 charge les cibles (`GET /api/alarms/targets`), propose un dropdown VM + champ hôte (auto-suggestion `suggestCenteronHost`), et ajoute la correspondance (persistance via `PUT /api/alarms/config`).

**Validation itération 2** : 313 tests (217 shared + 96 server) · typecheck web propre · build OK · Playwright — menu/catalogue « Alarmes & Centreon », onglet admin (IP des pollers pré-remplies, ligne d'ajout nom+IP, bouton Ajouter du mapping avec auto-suggestion et persistance), Page 2 inchangée.

### Périmètre livré
- **3 pages** : `/alarms` (tableau des règles : filtres, recherche, tri, indicateurs, activer/désactiver, Tester, Reprovisionner, Modifier, Supprimer), `/alarms/new` (formulaire de création → provisionne le service Centreon puis enregistre la règle + récap), et **Page 3 = onglet « Centreon (NSCA) »** de la page Administration (activation du module, transport CLAPI/REST v1, central, pollers, serveur NSCA, mapping VM→hôte Centreon).
- **Engine d'alarmes** (tick 15 s) : évalue les règles actives sur le snapshot poller (ring-buffer mémoire, pas de dépendance InfluxDB), machine à états ok⇄firing, envoie une trame `send_nsca` à chaque transition (alarme = code sévérité 1/2/3, récupération = 0). Fenêtre de confirmation (la condition doit persister X minutes).
- **Provisionnement** : CLAPI (mode **SSH** — Prox4u hors central — ou local) **ou** REST v1. Les deux créent le service passif (`passive_checks_enabled=1`, `active_checks_enabled=0`, `is_volatile=1`, `max_check_attempts=1`, `check_command=check_dummy!0`) puis **génèrent + déploient** la config du poller (`POLLERGENERATE`/`CFGMOVE` ou `config/generate`+`config/move`).
- **Sécurité** : mots de passe CLAPI/NSCA/token REST jamais loggués, jamais renvoyés en clair par l'API (masqués `••••••`, « inchangé » si renvoyés tels quels) ; échappement des `;` et retours à la ligne dans les noms d'hôte/service contre l'injection de trame NSCA.
- **Robustesse** : échec CLAPI/REST ou `send_nsca` → la règle reste enregistrée, statut provisioning/transmission `erreur` + message, aucun crash. Module désactivé = engine inerte.

### Fichiers
- `packages/shared/src/centreon-nsca.ts` (+ `.test.ts`, 23 tests) : types + fonctions pures (return code, échappement, trame, rendu template, nom de service, auto-suggestion hôte, évaluation fenêtre, `nscaCfgContent`, `clapiProvisionCommands`).
- `packages/server/src/modules/centreonnsca/` : `store.ts` (data/centreon-nsca.json), `metrics.ts`, `engine.ts`, `nsca.ts` (spawn send_nsca + détection du support `encrypt`), `provision.ts` (CLAPI ssh/local + REST v1), `routes.ts` (`/api/alarms/*`), `index.ts` (+ 19 tests).
- `packages/web/src/plugins/centreon-nsca/` : `index.ts` (manifest), `lib/nsca-api.ts`, `pages/{rules,create-rule,edit-rule}.tsx`, `components/rule-form.tsx`.
- `packages/web/src/components/admin/nsca-config.tsx` (Page 3) + onglet dans `pages/admin/index.tsx`.
- Câblage : `features.ts` (`VITE_USE_PLUGIN_CENTREON_NSCA`), `plugins.ts`, `app.tsx` (fallback ModuleDisabled), `DEFAULT_MODULES` (shared/auth.ts), i18n fr/en (`alarm.*`, `nav.alarms`, `admin.tab.nsca`).
- Docs : `skills/centreon-nsca/SKILL.md` (+ symlink + inventaire `skills/README.md`), section README « Module Alarmes & Checks passifs NSCA », `scripts/nsca-test.sh` (test manuel NSCA).

### Pièges corrigés pendant la livraison
- **Format `send_nsca.cfg`** : le séparateur imposé est ` = ` (pas un espace simple) → `server = hôte`, `port = 5668`… (le format à l'echec rejetait tout le fichier).
- **Support de `encrypt` variable** : certains builds de `send_nsca` (ex. le fork Debian `nsca-client`, celui de cet environnement) **ne connaissent pas** `encrypt` (ni en cfg, ni en CLI) et rejettent le fichier (`Unknown variable name 'encrypt'`) → **sonde de détection à l'exécution** (`probeEncryptSupport`) qui teste le binaire une fois et n'émet `encrypt` que si le build l'accepte. Portable entre builds.
- **Chemin du binaire** : `send_nsca` est dans `/usr/sbin` (pas toujours dans le PATH) → détection PATH + emplacements usuels + override `SEND_NSCA_BIN`.

### Validation effectuée
- **Tests** : 217 shared (dont 23 centreon-nsca) + 95 server (dont 19 centreonnsca) passent · typecheck web 100 % propre · build web OK.
- **API E2E** (session admin) : `GET /api/alarms` (règles+pollers+stats+config), `PUT /api/alarms/config` (activation+NSCA, mdp masqués à la relecture), `POST /api/alarms/rules` (création + **provisioning échoué proprement** sans central réel → `provisionStatus:error` + message SSH, règle conservée), `POST /api/alarms/rules/:id/test` (trame NSCA : le cfg passe le parsing, échec de connexion attendu sans daemon), `GET /api/alarms/targets` (VMs/nœuds réels + mappings).
- **Playwright** : les 3 pages validées — menu « Alarmes & Checks NSCA », Page 2 (tableau + indicateurs + filtres + actions), Page 1 (formulaire peuplé + auto-suggestion hôte/service), Page 3 (onglet admin : transport CLAPI/REST, central, NSCA, pollers, mapping).
- **Note** : le daemon NSCA n'est pas installé sur cet environnement (seul le client `send_nsca` l'est) → la réception côté Centreon est à valider avec un vrai daemon (script `scripts/nsca-test.sh` fourni). Le mot de passe du compte de test a été réinitialisé en local pour la validation (voir `data/auth.json` sur le serveur).

### Roadmap (hors périmètre de cette itération)
- Backend **Zabbix** (2ᵉ transport d'alarme) sur le même namespace `/api/alarms/*`.
- Nettoyage du service Centreon à la suppression d'une règle — **fait en #20** (2026-11-28 : suppression cohérente Prox4u↔Centreon, service retiré avant la règle + état « suppression en attente » + réessai auto — cf. section dédiée).
- Historique des alarmes / agrégats au-delà des 24 h.

---

## ✅ Fait — Agent PVE (colonne + alerte + compteur), menu déroulant, titres de page (livrés, validés tests/build + Playwright — **commités**)

Trois livraisons UI du 2026-10-30, toutes « sans rien casser » (routes, layout persisté et données inchangés).

### 1. Colonne « Agent PVE » + alerte critique + compteur (UI seule, zéro métrique NSCA)
- **Source unique `agentActive: boolean | null`** : `true` = QGA répond (`get-fsinfo` ok, y compris `[]`) · `false` = VM QEMU en cours mais agent non démarré (**critique**) · `null` = n/a (LXC, arrêtée, template) ou inconnu (cache pas réchauffé au démarrage).
- **Zéro appel API additionnel** : capturée dans le **réchauffage agent déjà existant du poller** (`refreshAgentData`, `EndpointState.agentActive: Map<vmid,boolean>`). La route inventaire dérive le sien de `fs !== null` qu'elle reçoit déjà.
- Ajoutée à `VmSummary`, `InvVm`, `KpiSummary` (`vmsAgentDown`).
- **Vue VM v2** : colonne « Agent PVE » (badge vert/rouge/« — »), triable (inactif d'abord en asc, nulls last).
- **Inventaire Proxmox** : même colonne + **filtre par colonne** (actif/inactif/n-a) + tri ; le compteur « Agent OK » de l'en-tête passe à l'état **exact** (`agentActive === true`) — remplace l'ancienne heuristique interfaces/disques.
- **Vue générale** : sous-ligne dans la carte « VMs & conteneurs » existante (pas de nouvelle carte, le layout persisté est conservé) — rouge « N VM(s) sans agent PVE » si > 0, sinon « agents PVE OK ».
- i18n : `vm.col.agent`/`vm.agent.*`, `pxinv.col.agent`/`pxinv.agent.*`, `kpi.vmAgentDown`/`kpi.vmAgentOk`.

### 2. Menu déroulant — section « PROXMOX » supprimée, sous-menu sous « Vue d'ensemble »
- La section « PROXMOX » (endpoints→nœuds) du sidebar est **supprimée** et transformée en **sous-menu repliable** niché sous l'item « Vue d'ensemble ».
- Mécanique générique sur `PluginMenuItem` : `submenu` (ReactNode) + `statusDot` (composant) — validées zod. **Chevron dédié** : clic label = navigation, clic chevron = repli/dépliage. **État persisté** `navTreeExpanded` dans `store/layout` (replié par défaut, mémorisé). `EndpointFleetDot` = pastille de santé **agrégée** (crit > warn > ok > neutre), visible même repliée.
- Liens = les mêmes routes (`/e/:endpointId`, `/e/:endpointId/n/:nodeId`) — zéro changement de route.
- `plugins/hypervision/index.ts` **renommé `index.tsx`** (JSX dans le manifest).

### 3. Titres de page (cohérence avec tous les modules)
- **Convention** (consignée dans le skill `general` §5) : **chaque page = `h1` à gauche (`text-lg font-semibold`) + ligne d'aide (`text-xs` muted)** ; bouton retour (←) sur les pages de détail.
- **Vue d'ensemble** : `h1` « Vue d'ensemble » + aide (`overview.hint`).
- **Cluster (endpoint)** : bouton retour → Vue d'ensemble + `h1` = nom du cluster + aide (`endpoint.hint`).
- **Nœud** : titre passé en `h1` (était `div text-xl`) — boutons retour + badges statut/surallocation + IP/version/uptime conservés.

### Vérifications effectuées
- `pnpm typecheck` (3 packages) + `pnpm test` (**224 shared + 112 server**) + `pnpm build` : OK. **4 tests ajoutés** (tri `agentActive` ×2, filtre agent, `agentOk` exact).
- **Playwright (cluster réel)** : menu replié/déplié validé (chevron, pastille, liens endpoints/nœuds) ; les 3 pages avec leur titre + aide ; colonne agent (5/5 VMs actives, `vmsAgentDown`=0, LXC/arrêtées = null).
- **Vérif live du vrai client** (`getAgentBundle`, même chemin que le poller) : proxmox 100/102/104/105/106 = agent actif, 101/103 (LXC) = n/a · clusterproxmox 100/2101 (arrêtées) = n/a → `vmsAgentDown` = 0.
- i18n : après ajout des clés `overview.hint`/`endpoint.hint`, **rebuild du `dist` shared obligatoire** (sinon la clé brute s'affiche) — voir skill `general` §10.

### Pièges rencontrés (corrigés)
- **JSX dans le manifest** : `submenu: <ProxmoxNavTree />` dans `index.ts` → `tsc TS1005` → renommé `index.tsx`.
- **Clé i18n brute affichée** : le web lit le `dist` buildé de `@proxmox/shared` → rebuild shared requis après toute clé i18n.
- **`vmsAgentDown` construit avant les `vmSummaries`** : le calcul est placé avant la construction de `kpis` (pas après), sinon les `agentActive` ne sont pas encore renseignés.

---

## ✅ Fait — Module « Capteurs nœuds » (node-sensors v1) + déploiement Telegraf (livré, validé cluster réel — **commité**)

Demande utilisateur : exposer les **métriques locales** que l'API PVE ne donne pas (SMART,
températures, ZFS ARC, unités systemd) dans un nouveau module du dashboard. **Option A** actée :
nouvelle famille de plugin `node-sensors` v1, **aucun module existant touché**.

### Périmètre livré
- **Telegraf bare-metal sur les 3 nœuds Proxmox** (`proxmox` 192.168.1.80, `ProxSite1`,
  `ProxSite2` — cluster 192.168.1.201) : 9 tables actives dans `raw` (`smart_device`, `sensors`,
  `zfs`, `systemd_units`, `disk`, `diskio`, `mem`, `cpu`, `system`). ProxSite2 sans capteurs
  (`sensors` vide — normal, pas de lm-sensors détecté).
- **Module web `node-sensors` v1** : page `/node-sensors` (menu order 70) avec 4 tableaux
  (SMART, capteurs, ZFS ARC, unités systemd) + filtre multi-choix des sections + filtres colonnes.
- **Consolidation Telegraf 15 min** : le consolidateur agrège `smart_device`, `sensors`, `zfs`,
  `systemd_units` de `raw` (31 j) vers `consolidated` (∞) — historique infini.
- **Filtres colonnes multi-choix** : dropdown `position:fixed` (pas de coupure par l'overflow du
  tableau), fond opaque `#0f1117`, option « Tous » en haut (coche = tout sélectionner, décoche =
  tout libérer). Même traitement pour le dropdown « Sections » (« Toutes »).

### Fichiers
- `deploiement/60-telegraf-nodes.sh` : script de déploiement Telegraf (bare-metal, `--dry-run`,
  idempotent). `TELEGRAF_INFLUX_TOKEN` (requis), `insecure_skip_verify`, override systemd
  `User=root` (accès aux devices raw).
- `packages/shared/src/node-sensors.ts` : types partagés (`SmartDevice`, `SensorReading`,
  `ZfsStatus`, `FailedUnit`, `NodeSensorsResponse`).
- `packages/server/src/modules/nodesensors/` : `routes.ts` (`GET /api/node-sensors`, cache 1 min,
  try/catch par section), `index.ts`.
- `packages/web/src/plugins/node-sensors/` : `index.ts` (manifest), `pages/node-sensors.tsx`.
- `packages/server/src/core/influx-consolidator.ts` : consolidation 15 min des tables Telegraf.
- Câblage : `features.ts` (`USE_PLUGIN_NODE_SENSORS`), `plugins.ts`, `DEFAULT_MODULES`
  (shared/auth.ts), i18n fr/en (`nav.nodeSensors`, `nodeSensors.*`).

### Pièges corrigés pendant la livraison
- **`source: 'empty'` systématique** : les colonnes ZFS s'appellent `arcstats_hits`,
  `arcstats_misses`, `arcstats_size` (pas `arc_hits`). Une requête sur une colonne inexistante
  levait une erreur qui faisait échouer la section → **try/catch par section** (pas un seul bloc).
- **`health_ok` boolean** : InfluxDB 3 renvoie un boolean `true` (pas un nombre) →
  `(r.health_ok as unknown) === true` + repli sur `1`/`'true'`/`'True'`.
- **Filtres superposés/illisibles** : le dropdown initial était transparent et coupé par
  l'overflow du tableau → `position:fixed` calculé depuis `getBoundingClientRect()`, fond opaque,
  `z-50`.

### À suivre (plan de travail)
- **Règles d'alarme** (SMART critique, température > seuil effectif, unité échouée) dans
  `centreonnsca` (skill `centreon-nsca`) — peut maintenant s'appuyer sur les **seuils perso**
  (livrés, section « Fait » ci-dessous) : le moteur lira `sensorThresholds` +
  `effectiveSensorThreshold`. → [`docs/plan-seuils-capteurs.md`](docs/plan-seuils-capteurs.md)
- **Seuils capteurs personnalisés** + **correctif tri-state SMART** : livrés, voir section
  « Fait » ci-dessous.
---

## ✅ Fait — Seuils capteurs personnalisés + correctif tri-state SMART (livré, **commité**)

Demande utilisateur : **abaisser le seuil d'alerte par capteur** (perso ≤ firmware, jamais
au-dessus), persisté et éditable. Puis, sur un constat de terrain — les disques virtuels
QEMU (`ProxSite1/2 sda`) affichaient « CRITIQUE 0°C » — un **correctif tri-state SMART** pour
anticiper du **vrai matériel** (RAID, disques sans SMART), pas un maquillage cosmétique.

### Périmètre livré
- **Seuils capteurs personnalisés** : seuil perso **≤ firmware** (clamp input `max` + clamp
  serveur au PUT, valeurs invalides ≤ 0 ignorées), persistance `data/sensor-thresholds.json`
  (écriture atomique tmp+rename, chmod 600, fail-fast). Onglet Administration « Seuils
  capteurs » (nœud/puce/capteur/temp/seuil firmware RO/seuil perso input + reset par ligne +
  tout). **Le tableau capteurs suit le seuil EFFECTIF** (perso sinon firmware) via
  `tempTone`/`effectiveSensorThreshold` ; sans seuil → repli historique 80/60 °C.
- **Routes** : `GET/PUT/DELETE /api/admin/sensor-thresholds` (+ `DELETE .../:node/:chip/:feature`)
  — guard rôle admin (préfixe `/api/admin/*`). Merge des seuils perso dans `GET /api/node-sensors`
  (`sensorThresholds`) — lecture accessible aux users du module.
- **Correctif tri-state SMART** : `healthOk` devient `boolean | null` — `true`=PASSED,
  `false`=FAILED, `null`=**inconnu** (disque virtuel / volume RAID / état illisible). NULL n'est
  **pas** un échec : mapper NULL → `false` affichait « CRITIQUE » sur des disques sans SMART
  (faux positif qui polluerait le monitoring sur du vrai matériel). Badge gris « Inconnu », la
  valeur est proposée dans le filtre santé. `parseHealthOk` (routes.ts) + consolidateur 15 min
  préservent le NULL. `0 °C` = pas de lecture (`smartTempDisplay`) → affiché « — ».
- **Fonctions pures shared testées** : `sensorKey`, `effectiveSensorThreshold`, `tempTone`,
  `smartHealthTone`, `smartTempDisplay`.

### Fichiers
- `packages/shared/src/node-sensors.ts` : types seuils + `healthOk` tri-state + fonctions pures.
- `packages/server/src/modules/nodesensors/thresholds.ts` : `SensorThresholdStore` (NOUVEAU).
- `packages/server/src/modules/nodesensors/routes.ts` : routes admin + merge + `parseHealthOk`.
- `packages/server/src/core/influx-consolidator.ts` : agrégat 15 min SMART préserve le NULL.
- `packages/web/src/components/admin/sensor-thresholds.tsx` : onglet admin (NOUVEAU).
- `packages/web/src/plugins/node-sensors/lib/sensor-thresholds-api.ts` : client API (NOUVEAU).
- `packages/web/src/plugins/node-sensors/pages/node-sensors.tsx` : seuil effectif + tri-state.
- `packages/web/src/pages/admin/index.tsx` : onglet ajouté.
- i18n fr/en : `sensorThresholds.*`, `nodeSensors.unknown`, `nodeSensors.threshold*`.

### Tests
- **236 shared + 127 server, tous verts** — dont 12 tests fonctions pures (seuils + tri-state),
  7 tests store, 8 tests routes admin (clamp, validation, merge), 5 tests parsing SMART tri-state
  (QEMU/RAID → `null`, PASSED/FAILED, représentations 1/0/'true'/'false', `0 °C` conservé).
- Correctif incident pré-existant : `auth/store.test.ts` (3 assertions liste modules) ne
  contenait pas `node-sensors` (ajouté à `DEFAULT_MODULES` lors de la livraison v1 antérieure).

### Pièges corrigés
- **Faux positif « CRITIQUE » sur disques sans SMART** : `health_ok = NULL` (QEMU, RAID) était
  mappé en `false` → « CRITIQUE ». Tri-state `boolean | null` + `smartHealthTone` → « Inconnu ».
- **Consolidateur `num(true)` → 0** : `num()` rendait 0 même pour un boolean `true` → le bucket
  15 min avait toujours `health_ok=0` (= FAILED). Maintenant `health_ok` n'est écrit que si la
  fenêtre en contient une valeur, avec le bon mapping true→1/false→0.

---

## ✅ Fait — Bug 1 : dédoublonnage du stockage iSCSI / VG LVM (livré, **commité**)

Bug signalé par l'utilisateur : le graphe « Disque — 7 jours » affichait une allocation à **916 %**,
et le cluster `clusterproxmox` montrait **655 GB** de stockage au lieu de ~333 GB. Diagnostic :
une cible iSCSI (`baie-iscsi`, type `iscsi`) porte un VG LVM (`Lun-iscsi`, type `lvm`) — PVE
remonte le **même volume de 322 GB deux fois** (datastore `iscsi` + datastore `lvm` dont le champ
`base` = « baie-iscsi:… »), et le poller sommait les deux → double-comptage.

### Correction
- **`PveStorage.duplicateOf?: string`** (shared/types.ts) : posé quand la capacité du datastore est
  déjà représentée par le datastore nommé (même volume physique vu deux fois).
- **Helper pur `iscsiHostVg(storages, iscsiName)`** (prox4u-client.ts, exporté, **4 tests**) :
  renvoie le VG LVM dont le champ `base` référence la cible iSCSI (`« {iscsi}:… »`). C'est le
  **signal robuste** — pas une heuristique de taille (total/used identiques). Le VG pointe vers une
  autre cible → `undefined` ; préfixe exact (`baie` ne matche pas `baie-iscsi`).
- **`getStorage()`** : pour chaque datastore `iscsi` qui a un VG dessus, `duplicateOf` = nom du VG
  lvm. La vue iSCSI est **écartée** (redondante) ; la vue **`lvm` est conservée** (c'est là que sont
  les disques VM, `scsi0: Lun-iscsi:vm-2101-disk-0`).
- **Poller** : `storWithCap` exclut tout datastore `duplicateOf` des sommes
  `storageTotalBytes`/`storageUsedBytes` (l.230). L'inventaire stockage (`/api/storage-inventory`)
  liste chaque datastore sans total agrégé → pas de double-comptage là (inchangé).

### Vérifications effectuées
- `pnpm --filter @proxmox/shared build` → `pnpm typecheck` → `pnpm -r test` (**242 shared + 136
  server verts**, +4 `iscsiHostVg`) → `pnpm build` → `./server.sh restart` : OK.
- **Vérifié live** (clusterproxmox) : `storageTotalBytes` 655,50 → **333,41 GB** ·
  `storageUsedBytes` 91,78 → **48,83 GB** · `storagePct` 14,6 % · `diskThinTotal` inchangé
  (4,69 GB → **Bug 2 intact**, à traiter ensuite).

### Piège retenu
- Ne **pas** dédoubonner par heuristique « même total + même used = doublon » : c'est fragile et
  **faux** sur du vrai matériel (deux baies identiques ≠ même volume). Le champ `base` du VG lvm
  est le seul signal fiable qu'il s'agit du même volume physique.

> **Bug 2 (ratio thin 916 %)** — résolu par la cartographie ci-dessous (ratio disk corrigé + n/a).

---

## ✅ Fait — Cartographie stockage : volumes physiques + ratio disk correct (livré, **commité**)

Suite du Bug 1/Bug 2. Demande utilisateur : « il faut un plan pour avoir une cartographie précise
du stockage » + « si un volume iSCSI de 300 Go porte un autre volume comme un LVM de 300 Go, on ne
peut pas dire qu'on a 600 Go, mais seulement 300 Go — il faut une analyse intelligente ».
Arbitrages : sémantique **thin = sur-allocation / thick = usage**, périmètre **A + B**, Phase B en
**section du `/storage` existant**, livraison **A puis B (A validée d'abord)**.

### Phase A — KPI disque correct (corrige le 916 %, 0 nouvel appel API)
- **`buildStorageVolumes(storages, alloc, config)`** (fonction pure shared, **11 tests**) : regroupe
  les datastores en **volumes physiques** (une cible iSCSI + son VG LVM = UN volume, capacité
  comptée **une fois** via `duplicateOf`/`iscsiHostVg`), classe **thin** (lvmthin/zfs/rbd →
  sur-allocation, peut >1) / **thick** (dir/lvm/nfs/iscsi/cifs → usage, ≤1), produit le ratio par
  volume + le **ratio global disk** = Σ disques sur thin / Σ capacité thin, **n/a si aucun disque
  sur un thin**.
- **Types partagés** : `StorageDiskAlloc`, `StorageVolume` ; `KpiSummary.diskThinAllocatedBytes`
  (nouveau) + `diskThinTotalBytes` redéfini (thin **qui hébergent des disques**) ;
  `DashboardSnapshot.storageVolumes`.
- **Poller** : agrège `diskAllocByStorage` depuis `VmSummary.disks[]` (Σ `size=`, templates
  exclus — la donnée était déjà collectée, simplement non agrégée), appelle `buildStorageVolumes`,
  dérive les KPI thin, pousse `storageVolumes`. **Mock** : `disks` synthétisés (démo).
- **`computeOvercommit`** : numérateur disk = `diskThinAllocatedBytes` (pas `diskAllocatedBytes`)
  → plus de mélange thick/thin. **UI** : carte surallocation + graphe disque corrigés, libellé n/a
  affiné.
- **Résultat clusterproxmox** : ratio disk **916 % → n/a** (les disques sont sur du thick) ;
  `Lun-iscsi`/`baie-iscsi` = **un volume de 322 GB** (pas 644), usage **13 %**.

### Phase B — Panneau « Volumes physiques » dans /storage
- **`components/storage-volumes.tsx`** : une carte par volume (nom + badge Thin/Thick + endpoint,
  capacité réelle comptée une fois avec barre utilisé/total, disques VM alloués + badge
  Sur-allocation ×N / Usage P% / n/a, nb VMs, **vues regroupées**). Calculé côté client depuis les
  données inventaire via `buildStorageVolumes` — **zéro nouvel appel API**. Respecte la vue
  (agrégée / endpoint). i18n `storage.volumes.*` (fr/en).

### Vérifications effectuées
- `pnpm --filter @prox4u/shared build` → `pnpm typecheck` → `pnpm -r test` (**255 shared** dont
  11 `storage-volumes` + 2 overcommit, **136 server** verts) → `pnpm build` → `./server.sh restart` : OK.
- **Cluster réel (8080)** : `/storage` → panneau volumes : `Lun-iscsi` = un volume **300 GB** (pas
  600), usage 13 %, « vues : baie-iscsi » ; vue `?view=clusterproxmox` n'affiche que ses volumes.
  Zéro erreur console.
- **Mock (8095)** : `ceph` (Thin) = sur-allocation **×0.05** (928 Go/20 To), `local-pve*` (Thick) =
  usage (64 %, 52 %…) ; `demo-b` (sans thin avec disques) → ratio n/a. Zéro erreur console.

### Pièges corrigés
- **Faux 916 %** : le ratio disk mélangeait tous les disques (numérateur) avec un dénominateur thin
  → corrigé : numérateur = disques **sur thin** uniquement, n/a si aucun.
- **Double-comptage 300/600 Go** : capacité du volume = celle de la vue de référence, **jamais la
  somme des vues** (regroupement via `duplicateOf`, pas d'heuristique de taille).

---

## ✅ Fait — Hiérarchie iSCSI → LVM (livré, **commité**)

Suite de la cartographie. Demande utilisateur : penser **vrai matériel** — un LUN iSCSI peut porter
**plusieurs VG LVM**, et la capacité du cluster doit refléter la **taille physique du LUN** (pas le
VG). Arbitrages user (3) : (1) taille LUN = **si connue, sinon Σ tailles VG** (borne basse + note
« LUN peut être plus grand ») ; (2) total stockage cluster = **taille LUN physique** ; (3)
hiérarchie affichée en **table + panneau volumes**. Sémantique : « utilisé » d'un LUN = **Σ tailles
des VG enfants (engagé)**, pas les données du VG (cas 600 Go LUN / 100 Go VG → 500 Go libres).

### Correction
- **`PveStorage.duplicateOf?: string[]`** (shared/types.ts) : posé **sur le LUN iSCSI** = la liste
  de ses VG enfants (un LUN peut porter plusieurs VG). Le LUN est le volume de référence.
- **`StorageVolume`** en **arbre** : `children: StorageVolume[]` remplace `duplicateViews` ;
  `totalSource?: 'lun' | 'vg-sum'` (borne basse quand la taille LUN est inconnue). `StorageRow`
  gagne `parentStorage?` (LUN dont le datastore est un VG enfant) pour la table.
- **`buildStorageVolumes(storages, alloc, config, lunSizes?)`** (fonction pure shared, **15 tests**) :
  construit l'**arbre iSCSI → LVM** (LUN parent, VG enfants, iSCSI brut autonome conservé). Capacité
  du LUN = `lunSizes[nom]` (valeur d'autorité) sinon **Σ tailles VG** (borne basse) ; utilisé du LUN
  = **Σ tailles VG (engagé)** ; ratio/tonalité par nœud ; ratio global disk recalculé sur l'arbre
  aplati (thin uniquement).
- **`storage-volumes.json`** (racine, optionnel) → `AppConfig.lunSizes` : `{ "lunSizes": { "<iscsi>": octets } }`,
  chargé au démarrage (pas de hot-reload — donnée de parc stable).
- **`iscsiHostVgs`** (prox4u-client.ts, exporté) : renvoie **tous** les VG dont `base` référence la
  cible iSCSI (`iscsiHostVg` = `[0]`, rétro-compat). `getStorage()` iSCSI : `duplicateOf` = liste des
  VG, used/total = **Σ tailles VG** (engagé / borne basse).
- **Poller** : **inversion du dédoublonnage** — `childVgNames` = ensemble des valeurs `duplicateOf`
  (les VG enfants) ; `storWithCap` **compte le LUN, exclut les VG** (avant : comptait le VG, écartait
  le LUN). Applique `lunSizes` aux totaux iSCSI. Dérive les KPI thin en **aplatissant l'arbre**.
- **Web** : panneau volumes en **arbre** (carte LUN parent **+ repliable** — chevron « Replier/Déplier
  le LUN », déplié par défaut — + VG enfants indentés, connecteur « └ » + « · sous {LUN} », note borne basse,
  **lu du snapshot WS** `storageVolumes` — source unique avec la config LUN, plus de recalcul
  client). Table iSCSI → LVM : **LUN parent dépliable**, VG enfants **indentés** (« · sous {LUN} », **cellule Serveur vide** — le serveur est déjà montré par le parent),
  drill-down VMs conservé. **Règle `expandable`** : une ligne est dépliable si VG enfants OU VMs OU **capacité connue** (`hasCapacity`) — un datastore « local » sans VM (dir ISOs/backups) s'ouvre sur son graphe Occupation. i18n `storage.volumes.*` (capacityLower, vgCapacity, committed, lunNote,
  vgChildren, collapse, expand…) + `storage.childOf`.

### Vérifications effectuées
- `pnpm --filter @proxmox/shared build` → `pnpm typecheck` → `pnpm -r test` (**259 shared** dont
  15 `storage-volumes` + 16 `prox4u-client`, **136 server** verts) → `pnpm build` → `./server.sh restart` : OK.
- **Cluster réel (8080)** : `/storage?view=clusterproxmox` → panneau : LUN `baie-iscsi` (Thick,
  « Capacité (borne basse) » 300/300 Go, note « LUN peut être plus grand », Usage 100 %, « 1 VG :
  Lun-iscsi ») + VG enfant `Lun-iscsi` (Capacité du VG 40/300 Go, Usage 13 %). Table : LUN
  `baie-iscsi` (100 % 300/300 Go) dépliable → VG `Lun-iscsi · sous baie-iscsi` (13,3 % 40/300 Go)
  indenté. **Zéro erreur console.**
- **KPIs clusterproxmox** : `storageTotalBytes` = **310,5 GB** (LUN 300 + local 6,2 + local-lvm 4,4 —
  le VG **n'est plus compté en double**) · `storageUsedBytes` = 304,6 GB · `diskThin` = 0 → ratio
  disk **n/a** (pas de faux 916 %).
- **Mock (8095)** : volumes autonomes (ceph rbd sur-allocation, local dir usage/na), aucun iSCSI →
  aucune régression. **Zéro erreur console.**

### Pièges corrigés
- **Double-comptage inversé** : l'ancienne version comptait le VG et écartait le LUN. La bonne
  référence physique est le **LUN** : on le compte, on écarte ses VG enfants (valeur de `duplicateOf`).
  Ne pas réintroduire ni le dédoublonnage à l'envers, ni une heuristique de taille.
- **VG privés de graphique** : l'inversion excluait aussi les VG des séries `datastore_metrics`
  (écrites depuis la liste dédoublonnée) → « Aucun historique » sur le VG, alors que c'est la vue
  où sont les disques. Corrigé : `writeInflux` reçoit **toutes les vues à capacité connue** (VG
  compris) ; le dédoublonnage ne s'applique qu'aux **sommes** KPI. Vérifié : `Lun-iscsi` a de
  nouveau sa série (40/300 Go = 13 %, tendance stable), 0 erreur console.
- **`local` sans VM sans graphe** : la condition `expandable` de la table ne tenait compte que des
  VMs et des VG enfants — un datastore « local » (dir ISOs/backups, **0 VM**) n'était pas
  dépliable, donc son graphe Occupation était inaccessible alors que l'API a 365 points. Corrigé :
  `expandable` inclut désormais la **capacité connue** (`hasCapacity`) — même règle sur les lignes
  enfants (VG sans VM). Vérifié : les 2 `local` (endpoints clusterproxmox + proxmox) s'ouvrent sur
  leur graphe (75 % et 15 %) + Capacity planning, « Aucune VM stockée sur ce datastore », 0 erreur console.
- **LUN « 100 % » trompeur** : sans taille connue, engagé = Σ VG = capacité affichée → ratio 100 %
  (crit). C'est la **borne basse honnête** — le panneau le signale (« LUN peut être plus grand ») ;
  renseigner `lunSizes` donne le vrai ratio.

---

## ✅ Fait — Historique des valeurs des capteurs ET des disques SMART (icône graphique + fenêtre)

Demande utilisateur : dans « Capteurs nœuds — métriques locales Telegraf », une **icône graphique
à côté des températures** qui ouvre une **nouvelle fenêtre** avec l'historique de valeur — d'abord
pour la table « Capteurs » (commit `792c449`), puis « **idem pour Santé disques (SMART)** ».
Rappel utilisateur : l'environnement de test vient d'être ouvert → **des trous dans les métriques
sont attendus** (nœuds éteints) — le graphe les montre tels quels, jamais comblés.

### Correction
- **`GET /api/node-sensors-history?node=&chip=&feature=&range=month|year`** (`modules/nodesensors/
  routes.ts`, `registerSensorHistoryRoute`) : série de température d'UN capteur. Pattern du
  `/api/storage-datastore-history` : **double source** — `raw` (rétention 31 j, points 10 s)
  bucketé en **10 min** + `consolidated` (rétention ∞, buckets 15 min du consolidateur) ; fusion
  dédoublonnée (le raw prime à `t` égal) ; **cache 5 min** par `node/chip/feature:range`.
  Identité requise (400 via `reply.code(400).send` — piège Fastify 5 : `return { statusCode }` ne
  set pas le code) + échappement SQL `sqlStr` (query string). `range` : `month` (31 j, défaut) /
  `year` (1 an). ~2900 pts / 31 j, ~8900 / 1 an (jamais les ~270k points 10 s bruts).
- **`SensorHistoryResponse`** (shared) : `points[{time,temp}]` **sparse** (les trous = données),
  `threshold` (seuil effectif perso ≤ firmware), `thresholdCustom`, `thresholdFirmware` (2ᵉ ligne
  du graphe si perso), `source`. Capteur sans `temp_crit` (ex. `tctl`) → `threshold: null`.
- **`GET /api/smart-device-history?node=&device=&range=month|year`** (`registerSmartHistoryRoute`) :
  même pattern pour un DISQUE (table `smart_device`, colonne `temp_c`) — la logique de fusion est
  extraite dans le helper partagé `mergedTempBuckets(ctx, table, where, window, tempField, keep)`.
  **Sans seuil** (les disques n'ont pas de `temp_crit`) → `SmartHistoryResponse { node, device,
  range, points, source }`. **0 °C exclus** (prédicat `keep(t) => t > 0` — 0 = pas de sonde, cf.
  `smartTempDisplay`) : un disque sans capteur ne doit pas tracer une ligne plate à 0 °C.
  400 `bad-device` si `node`/`device` absent.
- **Web** : icône `Activity` à côté de chaque température de la table « Capteurs » **ET** de la
  table « Santé disques (SMART) » (SMART : seulement s'il y a une lecture — 0 °C = pas de sonde) →
  `HistoryDialog` (refonte `SensorHistoryDialog` → `components/history-dialog.tsx`, **générique** :
  `HistoryTarget = { kind:'sensor'; sensor } | { kind:'smart'; device }`, fetch normalisé
  `fetchSensorHistory` / `fetchSmartHistory`, `markLine` — capteur : seuil effectif rouge +
  firmware gris si perso, SMART : ligne critique fixe **80 °C** (clé
  `nodeSensors.history.smartThreshold`) ; modal `components/ui/dialog.tsx` léger zéro-dépendance :
  overlay, X/Échap, scroll gelé) — identité, dernière mesure, toggle **31 j / 1 an** (style range
  stockage), graphe ECharts (couleur thème `ct.temp`, `connectNulls: false` → **les trous restent
  visibles**, note explicative des trous), états loading/erreur/vide. i18n `nodeSensors.history.*`
  + `nodeSensors.range.*` (fr/en, état vide généralisé). `fetchSmartHistory` dans l'apiClient.

### Vérifications effectuées
- `pnpm --filter @prox4u/shared build` → typecheck (shared/server/web) → tests (**143 server** dont
  4 `registerSensorHistoryRoute` + 3 `registerSmartHistoryRoute` : merge raw/consolidé, seuil
  perso, **exclusion 0 °C**, 400, empty ; **259 shared** verts) → `pnpm build` → `./server.sh
  restart` : OK.
- **API réelle** : capteurs inchangés — `k10temp-pci-00c3/tctl` (nœud `proxmox`) → 128 points sur
  7 jours, **~15 h de mesures réelles sur 7 j = les trous annoncés** (nœud de test éteint), série
  sparse non comblée, `threshold: null` (sans `temp_crit`). SMART : `nvme0n1` (proxmox) →
  **129 points** sur 31 j et 1 an (environnement jeune — données des derniers jours, trous réels),
  valeurs 29–37 °C, `source: influx` ; 400 `bad-device` sans `device`.
- **Navigateur** (fresh) : 17 icônes dans la table Capteurs + **3 dans SMART** (les 4 autres
  disques n'ont pas de sonde → « — », pas d'icône) ; clic icône SMART → fenêtre
  `proxmox/nvme0n1` (dernière mesure 37 °C, canvas ECharts, **1 seule requête** par période) ;
  switch « 1 an » → 2ᵉ requête + rendu ; Échap → fermeture ; icône capteur (régression) →
  fenêtre + graphe. **0 erreur console.**

### Pièges corrigés
- **Fastify 5 — `return { statusCode: 400 }` ≠ HTTP 400** : renvoyé dans le body, status 200.
  `reply.code(400).send(…)` (convention du codebase). Test + vérification live.
- **`chartTheme()` dans les deps d'un effet = boucle de re-fetch infinie** : la fonction renvoie
  un objet **nouveau** à chaque appel — dépendre de l'objet `ct` (plutôt que de `theme`, string
  stable) relance l'effet à chaque rendu (≈200 requêtes observées, fenêtre bloquée « loading »).
  Fix : deps `[target, range, t, theme]` (documenté dans le skill `node-sensors`).
- **~270k points par graphe** : les points Telegraf (10 s) bucketés en 10 min côté requête
  (`date_bin`) — jamais de série brute au navigateur (270k pts / 31 j / capteur).
- **Trous ≠ bug** : environnement de test jeune, nœuds éteints → la série est sparse ;
  `connectNulls: false` et **aucune interpolation** (anticiper du vrai matériel).

---

## ✅ Fait — « Unités systemd en échec » : seules les vraies alertes (filtre `active=failed` / `load=error`)

Question utilisateur (2026-11-13) : dans « Unités systemd en échec » (297 lignes), **ces services
existent-ils ? pourquoi « inactif » ?** — analyse faite sur les vrais nœuds (API prox4u + API PVE +
InfluxDB) puis correction du filtre (choix utilisateur : vraies alertes seulement).

### Constats (environnement de test, 3 nœuds PVE réels)
- **Source** : Telegraf sur chaque nœud, D-Bus `ListUnits()` (toutes les unités connues du manager,
  ~170/nœud), 10 s. L'ancien filtre `active='failed' OR load='error' OR sub='dead'` confondait
  « ne tourne pas » et « en échec » : **296 des 297 lignes étaient des états sains**.
- **225 `inactive (dead)` = état de repos NORMAL** : one-shots (exécutés au boot / par timer :
  apt-daily, logrotate, fstrim, systemd-*, initrd-*, xfs_scrub_all, zfs-import-cache…), unités à la
  demande (rescue, hibernate, getty-static, console-getty), services non activés dans cette config.
  Recoupement inter-nœuds (preuve que c'est de la configuration, pas un défaut) : `corosync`
  running sur ProxSite1/2 (cluster HA 2 nœuds) / dead sur proxmox (standalone) ; `iscsid`+
  `open-iscsi` running sur ProxSite1/2 (consommateurs des LUNs iSCSI) / dead sur proxmox ;
  `smartmontools` running sur proxmox / dead sur ProxSite1/2.
- **71 `load='not-found'` = n'existent PAS sur le nœud** (pas de fichier unit) : services
  « alternatives » non installés sur PVE (chrony au lieu de ntp/ntpsec/openntpd, ifupdown2 au lieu
  de NetworkManager, journal au lieu de syslog, headless sans plymouth…). Ils apparaissent car
  `ListUnits()` renvoie aussi les unités référencées par d'autres unités dont le fichier a disparu
  (vestiges de provisioning — jeu de 23 identiques sur les 3 nœuds, stables depuis le 06/11,
  persistant au travers des redémarrages = image commune).
- **Le seul vrai échec : `openipmi.service` sur `proxmox`** (active=failed) : démon openIPMI (KCS,
  `/dev/ipmi0`) sur un nœud Threadripper PRO sans BMC IPMI exploitable (env. de test). Cause exacte
  lisible uniquement sur le nœud : `journalctl -u openipmi` (tokens `supervision` sans privilège
  `Sys.Syslog` → endpoint PVE `/journal` en 403).
- **Asymétrie du vieux filtre** : 113 one-shots avec `RemainAfterExit=yes` sont `active (exited)`
  (non listés) alors que leurs semblables sans l'option sont listés — le contenu dépendait des
  options du fichier unit, pas de la santé des services.

### Correction
- **Filtre** (`modules/nodesensors/routes.ts`) : `AND (active = 'failed' OR load = 'error')` —
  **seules les vraies alertes** (unité échouée / fichier unit illisible). Plus de `sub='dead'`.
  Test sur le contrat du SQL (contient failed/error, ne contient plus `sub = 'dead'`).
- **Web** : note explicative sous le titre de la section (i18n `nodeSensors.failedUnitsHint` fr/en)
  — l'utilisateur comprend pourquoi la liste est courte.
- **Docs** : skill `node-sensors` (commentaire `FailedUnit`, table InfluxDB + note ⚠️ sémantique
  des états systemd_units) + cette section.

### Vérifications effectuées
- typecheck (shared/server/web) → tests (**144 server** = 143 + 1 contrat SQL ; **259 shared**
  verts) → `pnpm build` → `./server.sh restart`.
- **API live** : `/api/node-sensors` → `failedUnits` = **1** (`openipmi.service` sur proxmox),
  au lieu de 297.
- **Navigateur** (fresh) : section 1 ligne + note, 0 erreur console.

---

## ✅ Fait — Vue d'ensemble P0+P1+P2 (système/I/O disques/CPU par cœur) + Monitor VM P0 (I/O par disque) (livré, validé API + navigateur — **commité**)

Question utilisateur (2026-11-13) : la Vue d'ensemble affichait **zéro** métrique Telegraf
(100 % PVE) alors que l'agent collectait 32 tables dans `raw`. Périmètre validé : Vue
d'ensemble **P0** (carte Système par nœud : load 1/5/15 teinté vs cœurs, swap, iowait,
uptime) + **P1** (I/O disques par device physique) + **P2** (CPU par cœur) et Monitor VM
**P0** (I/O **par disque** de la VM, via mapping dm-N ↔ LV PVE).

### Shared (`system-metrics.ts` + 11 tests)
- Types `NodeSystemRow/Response`, `NodeDiskioRow/Response`, `VmDiskioPoint/Series/Response`.
- Pures testées : `parsePveMapperName` (LV `vg--vm--100--disk--0` → vmid/ctid, décodé depuis
  le **suffixe LV** car le VG peut contenir `--`), `mapperLabel`, `isPhysicalDevice`.
- i18n fr/en : `overview.system.*`, `overview.diskio.*`, `overview.cpubars.*` (+`.usage`),
  `vm.mon.perDevice.*` (+`.noData`), `vm.mon.busy/iops/await`.

### Serveur (`nodesensors/system-routes.ts` + `vmview/vm-diskio.ts`, 11 tests)
- `GET /api/node-system` — dernier point par nœud (fenêtre 10 min) sur `system`+`mem`+`cpu`
  (load, nCpus, uptime, iowait/user/system, swap total−free, usage par cœur = 100−idle−iowait)
  ; **cache 60 s** (données 10 s).
- `GET /api/node-diskio?node=&timeframe=` — I/O **par device physique** ; **SQL
  `diskioRateSql`** (exportée, testée) : counters Telegraf → **bucket d'abord**
  (`date_bin` + `MAX` colonaires) **puis `LAG`** de bucket en bucket ; débits = Δ/durée ;
  **delta négatif (reboot) → NULL** (`normRate`) ; **busy % = Δ`io_time`/durée (0–100,
  iostat)** — PAS `io_util` Telegraf (weighted_io_time, **observé 233 %** sur sda) ;
  dm-/loop-/md-/sr-/ram exclus SQL, **partitions (sda1, nvme0n1p1) filtrées côté TS**
  (double-comptage) ; 4 timeframes (hour 1min/1h · day 5min/24h · week 1h/7j · month
  1d/30j) **tous sur `raw`** (rétention 31 j) — diskio/mem/cpu/system non consolidées
  (consolidateur 15 min = jauges) ; **cache 5 min/(node,tf)** ; 400 `node`/`timeframe`.
- `GET /api/vm-diskio?endpoint=&vmid=&timeframe=` — I/O **PAR DISQUE d'une VM** : mapping
  `dm-N` → LV depuis **`dm_names`** (plugin **`exec` Telegraf**, quasi statique, lu fenêtre
  1 h, dernier point par (node, dm)) — l'API PVE ne l'expose pas ; filtre
  `kind==='vm' && id===vmid` (QEMU ; CT `base-` parsés non demandés) ; 1 requête
  `diskioRateSql` par nœud ; **cache 5 min/(ep,vmid,tf)** ; dégradations encodées, jamais
  comblées : `noMapping` (table absente = agent à (re)déployer — message lisible en UI, pas
  une erreur HTTP ; regex réelle `/cannot find table|not found|does not exist/i` car le
  message InfluxDB est `table 'public.iox.dm_names' not found`), `insufficientData`
  (mapping présent, aucun LV dm pour la VM / InfluxDB KO).

### Déploiement (`deploiement/60-telegraf-nodes.sh`)
- Header + dry-run (plugin list) ; **§5b** : installe `/usr/local/lib/prox4u-telegraf-dm-names.sh`
  (chmod 755) → line protocol `dm_names dm="dm-10" mapper_name="…" present=1i` (le champ
  `present` est **obligatoire** — une ligne sans champ est invalide) ; `[[inputs.exec]]` dans
  le conf généré ; requête finale de vérif étendue (`diskio`, `dm_names`). Idempotent,
  backupe le conf — **à relancer sur les 3 nœuds** pour activer le mapping (pas de SSH
  depuis le conteneur → fait par l'utilisateur).

### Web
- `apiClient.ts` : `fetchNodeSystem` / `fetchNodeDiskio` / `fetchVmDiskio`.
- **3 cartes Vue d'ensemble** : `system-nodes-card.tsx` (load teinté vs cœurs ≥1 warn ≥2
  crit, iowait ≥10/≥25, swap ≥50/≥80, uptime) · `node-diskio-card.tsx` (sélecteur nœud +
  tf, 2 graphes : débits lecture=plein/écriture=pointillé par device ; busy % + IOPS
  double axe, tooltip custom, **base de temps commune**, trous=null) · `cpu-cores-card.tsx`
  (barres horizontales <70 ok/<90 warn/≥90 crit, tooltip user/system/iowait).
- `overview.tsx` : rangée grid `y=5 h=5` (3 cartes w=4), epItems à y=10,
  `bottomY = 10+ceil(n/3)*3` ; **une seule fetch** `/api/node-system` (hook
  `useNodeSystem`, tick 60 s) passée aux 3 cartes.
- `store/layout.ts` : **`LAYOUT_VERSION` 2→3** (layouts persistés antérieurs jetés).
- `vm-monitor.tsx` : `PerDeviceDiskSection` après le graphe disque agrégat (1
  carte/device : débits + saturation + export CSV) ; `fetchVmDiskio` **isolé par
  `.catch`** dans le `Promise.all` (son échec ne casse pas le monitor).

### Vérifications effectuées
- shared build → typecheck (3 paquets) → **tests : 270 shared + 155 server** (11 + 11
  nouveaux) → `pnpm build` → `./server.sh restart` — tout vert.
- **API live** : `/api/node-system` (3 nœuds : proxmox 24 cœurs load ~5, ProxSite1/2
  6 cœurs, swap, iowait, uptime) · `/api/node-diskio?node=proxmox&timeframe=day`
  (nvme0n1/nvme1n1/sda uniquement, 201 points, busy 0.2–0.7 %, pas de dm/partitions) ·
  `/api/vm-diskio?endpoint=proxmox&vmid=100&timeframe=day` → `noMapping` (table absente,
  **attendu** tant que le re-déploiement Telegraf n'est pas fait).
- **Navigateur fresh** (admin) : vue d'ensemble = 3 cartes rendues avec vraies données,
  6 instances ECharts à taille réelle, **0 erreur console nouvelle** (2× 401 pré-login
  `/api/auth/me` + `/api/auth/catalog-sync` = pré-existant) ; VM `ia-u24-01` (#100) →
  Monitor = section « Disques I/O — par device (hôte) » rendue avec le message
  noMapping, 6 graphes monitor OK.
- Note : **deux VMs portent le vmid 100** (debian13 sur ProxSite1 arrêtée, ia-u24-01 sur
  proxmox) — la route ne filtre que par vmid, sans ambiguïté car le mapping dm est lu sur
  le nœud de la VM (1 VM = 1 nœud).

### Pièges rencontrés (corrigés — ne pas réintroduire)
- `dm-*/` dans un **commentaire bloc** TS = fermeture prématurée `*/` → esbuild fail
  (cf. skill `node-sensors` §7).
- Le message d'erreur InfluxDB 3 Core table absente est `Error during planning: table
  'public.iox.<name>' not found` (HTTP 400) — un regex `cannot find table` seul ne matche
  pas (cf. skill `node-sensors` §7).
- `io_util` Telegraf peut **dépasser 100 %** (weighted_io_time) — jamais de busy % depuis
  cette colonne ; partitions + dm + disque = **même I/O** (double-comptage).

---

## ✅ Fait — I/O disques + CPU par cœur : de la Vue d'ensemble au Monitor nœud (Vue VM v2) + carte Système dupliquée (livré, validé navigateur — **commité**)

Arbitrage utilisateur (2026-11-13, suite de la livraison précédente) : les cartes
**« I/O disques (nœud) »** et **« CPU par cœur »** sortent de la Vue d'ensemble pour aller
dans l'onglet **Monitor du nœud** (Vue VM v2 — le nœud est sélectionnable dans l'arbre comme
une VM) ; la carte **« Système — par nœud »** reste dans la Vue d'ensemble (seule vue
vraiment « parc ») ET est dupliquée en version mono-nœud (chips) dans le Monitor.

### Vue d'ensemble (`overview.tsx`)
- Plus que la carte « Système — par nœud » (tableau cross-node) — **pleine largeur w=12**
  sur la rangée y=5. `LAYOUT_VERSION` 3→4 (layouts persistés antérieurs jetés).
- Le hook `useNodeSystem` (1 fetch `/api/node-system` / 60 s) reste pour la carte.

### Monitor nœud (`node-monitor.tsx`) — 3 nouvelles sections, 2 sources indépendantes
- **Têtes d'onglet** : `NodeSystemCard` (nouveau, `vm-view_v2/components/node-system-card.tsx`)
  — chips du nœud affiché : load 1/5/15 teinté vs cœurs, cœurs, iowait, swap, uptime
  (mêmes seuils que la carte cross-node, dupliqués en fonctions pures locales).
- **Après le graphe CPU** : `CpuCoresCard` (déplacé) — usage courant par cœur, nœud fixe
  (prop `row`), **hauteur dynamique** (≥240 px, sinon 18 px/cœur — 432 px sur 24 cœurs,
  240 px sur 6), export CSV.
- **Après le graphe rootfs** : `NodeDiskioCard` (déplacé) — I/O par device physique, nœud
  fixe + **timeframe piloté par la barre d'outils de l'onglet** (pas de switcher local),
  export CSV.
- Sources **indépendantes** : le fetch `/api/node-system` (tick 60 s, cache 60 s serveur)
  est ajouté au node-monitor ; si la série PVE est vide (nœud trop récent/hors ligne), les
  sections Telegraf restent montées (états vides propres), et inversement.
- **Aucun changement serveur** (`/api/node-system` + `/api/node-diskio` existent déjà).

### Composants
- `git mv` des 2 cartes `plugins/hypervision/components/` → `plugins/vm-view_v2/components/`
  (aucun import inter-plugins dans le codebase — déplacer plutôt qu'importer).
- i18n : 2 nouvelles clés `vm.node.system` / `vm.node.system.hint` (fr/en) ; les sections
  graphiques réutilisent `overview.diskio.*` / `overview.cpubars.*` (une seule source de
  wording).

### Vérifications effectuées
- shared build → typecheck (3 paquets) → tests (**270 shared + 155 server**) → `pnpm build`
  → `./server.sh restart` — tout vert.
- **Navigateur fresh** (admin) : Vue d'ensemble = carte Système seule (3 nœuds réels,
  w=12), 3 graphes ressources, 0 erreur console nouvelle ; Monitor nœud `proxmox`
  (24 cœurs) = 7 sections dans l'ordre (Système → CPU → **CPU par cœur** → RAM → rootfs →
  **I/O disques** → Réseau), 7 instances ECharts initialisées avec données réelles
  (load 7.18/24 cœurs, cpubars 432 px, nvme0n1/nvme1n1/sda) ; le click « 7j » sur la barre
  d'outils a déclenché `/api/node-diskio?node=proxmox&timeframe=week` ✓ ; Monitor nœud
  `ProxSite1` (6 cœurs) = idem, cpubars 240 px (hauteur dynamique ✓) ; 0 warning console
  (aucune clé i18n manquante).

### Pièges rencontrés
- **Nom ambiguït dans l'arbre** : une VM #104 « ProxSite1 » existe sous le nœud `proxmox`
  ET un nœud « ProxSite1 » dans le cluster ClusterProxmox — le clic texte seul ouvre la VM
  ; le nœud se distingue par son compteur « 0/1 » dans l'arbre. (Aucun bug : l'ID de nœud
  vs de VM sont distincts dans la data.)

---

## ✅ Fait — Réseau PAR INTERFACE : Monitor nœud + Monitor de toutes les VMs (livré, validé API + navigateur — **commité**)

Demande utilisateur (2026-11-13) : « dans vue VMs, pour les graphiques avec le réseau, il faut
faire un graphique par interface pour le nœud et le VM pour tous ».

### Source de données (investigations live PVE 9.1.1 / 9.2.2)
- **L'API PVE n'expose pas le trafic par interface d'une VM** : `/cluster/resources` et
  `rrddata` = agrégat par VM seulement ; QGA `network-get-interfaces` « not implemented »
  (et sans compteurs de trafic de toute façon) ; `/nodes/{n}/qemu/{vmid}/network` idem.
- **Source retenue : côté hôte** — chaque carte de VM est un **device tap** (`vnet*`/`tap*`/
  `veth*`) dont le **MAC** est celui de l'interface VM (config PVE `net0`/`net1`). L'agent
  Telegraf lit les counters de toutes les interfaces (plugin **`net`**, `bytes_recv`/
  `bytes_sent`, 10 s) et un 2ᵉ script exec écrit **`net_if_mac`** (iface hôte → MAC,
  `/sys/class/net/*/address`, fenêtre 1 h, même pattern que `dm_names`).
- **Joint carte VM ↔ tap par MAC** (minuscules des deux côtés) — robuste bridge/SDN/OVS/LXC,
  indépendant du nommage des devices PVE.
- **Unités** : PVE `netin`/`netout` = **octets** cumulés depuis le boot (confirmé forum PVE)
  → cohérent avec `formatBps` (o/s) des graphes agrégés existants, pas de facteur 8.

### Serveur (même pattern que diskio : bucket d'abord + LAG, delta négatif → null, cache 5 min)
- `netRateSql` exportée/testée dans `system-routes.ts` (table `net`, colonne `"interface"`
  en quotes doubles, alias `iface`).
- **`GET /api/node-net?node=&timeframe=`** : trafic par **interface hôte** (NICs physiques +
  ponts vmbr*) — **vnet\*/tap\*/veth\*/lo exclus dans le SQL** (double-comptage avec la vue VM).
  Table absente → `insufficientData` (agent à (re)déployer), pas une erreur HTTP.
- **`GET /api/vm-net?endpoint=&vmid=&timeframe=`** (nouveau `vmview/vm-net.ts` + test) :
  snapshot poller → node/type de la VM, `getVmConfig` (cache 1 h) → cartes (bridge, MAC),
  `net_if_mac` → MAC → tap (`latestIfMacMapping`, pur + testé), 1 `netRateSql` sur les tap
  résolus. États : `noMapping` (tables absentes) / `insufficientData` (VM hors snapshot,
  aucune carte lue) ; **MAC non trouvée (VM arrêtée, SDN) = série `hostIface=null`, points
  vides — jamais de valeur inventée**. Enregistré dans `vmview/routes.ts` (prend le poller).

### Web
- Monitor nœud : nouvelle section **« Réseau — par interface »** (`node-net-card.tsx`,
  nouveau) après le graphe Réseau agrégé (gardé, source PVE) — **UN GRAPHIQUE PAR INTERFACE
  HÔTE** (RX=plein/TX=pointillé, 240 px), timeframe de l'onglet, CSV (t, iface, in_bps,
  out_bps), états vides lisibles.
- Monitor VM : nouvelle section **« Réseau — par interface »** (`PerIfaceNetSection` dans
  `vm-monitor.tsx`) après le graphe Réseau agrégé — **UN GRAPHIQUE PAR NIC** (net0 (vmbr0),
  net1 (nfs)…) avec note « tap hôte » au survol du titre ; fetch `fetchVmNet` **isolé**
  (`.catch` → null, comme vm-diskio) ; états lisibles : noMapping / aucune carte / « MAC non
  trouvée sur l'hôte » (VM arrêtée) / « aucune mesure » (agent en pause).
- i18n fr/en : `overview.netif.*` (section nœud) + `vm.mon.netPerIface.*` (section VM).

### Déploiement
- `deploiement/60-telegraf-nodes.sh` : **`[[inputs.net]]`** + 2ᵉ `[[inputs.exec]]` (script
  `/usr/local/lib/prox4u-telegraf-iface-mac.sh`) + dry-run/verif mis à jour. **Regroupe le
  redéploiement déjà dû pour `dm_names`** (un seul redéploiement utilisateur sur les 3 nœuds
  : dm_names + net + net_if_mac).

### Vérifications effectuées
- shared build → typecheck (3 paquets) → tests (**270 shared + 168 server**, +13 : netRateSql,
  node-net, vm-net) → `pnpm build` → `./server.sh restart` — tout vert.
- **API live** (agent non encore redéployé) : `/api/node-net?node=proxmox&timeframe=day` →
  `insufficientData` ✓ ; `/api/vm-net?endpoint=proxmox&vmid=100&timeframe=day` → `noMapping` ✓ ;
  400 sans node / 404 endpoint inconnu ✓.
- **Navigateur fresh** (admin) : Monitor nœud `proxmox` = section « Réseau — par interface »
  rendue avec l'état « Aucune interface mesurée sur la fenêtre (agent hôte à (re)déployer ?) »
  ✓ ; Monitor VM `ia-u24-01` (2 NICs) = section rendue avec « Mesure par interface
  indisponible — redéployer l'agent… » ✓ ; 0 erreur console nouvelle.
- **À voir après redéploiement** : les vraies séries par interface (vnet/tap + vmbr + NICs
  physiques) et le joint MAC sur les VMs en marche.

### Rework (retour utilisateur même jour) — « je veux ces interfaces » : 1 carte graphique PAR INTERFACE PVE

Avec 2 captures (page Réseau PVE + section Prox4u vide) : l’utilisateur veut la **liste des
interfaces du serveur** (nfs, nic0…nic3, vmbr0, wlp206s0), **chaque interface avec son
graphique** — pas un seul bloc générique « Réseau — par interface ».

- **Liste = API PVE `GET /nodes/{n}/network`** (déjà lue par `Prox4uClient.getNetwork()`,
  enrichie : `altnames` + `active` conservés ; `NodeNic`/`NodeBridge` + champs optionnels
  dans shared/network.ts). `registerNodeSystemRoutes(app, ctx, poller)` résout nœud →
  endpoint (`nodeEndpoint` via `poller.getMulti()`), `buildNodeNetIfaces(net, rows)` (pur,
  exporté, testé) : joint + union des kernels vus seulement dans les mesures en
  `kind:'other'` (ex. `fw*` internes au firewall PVE, vus live avec du vrai trafic).
- **Découverte live (joint)** : la table `net` était déjà peuplée (agent (re)déployé
  entre-temps) et rapporte `nic2` — **pas** `enx9c6b00dd220c` : sur un nœud PVE le device
  noyau est **renommé** selon /etc/network/interfaces ; `altnames` (noms dérivés du MAC)
  sont des noms **alternatifs**, pas les noms courants. Joint révisé : `kernels =
  [name, ...altnames]` (candidats, le joint passe sur n’importe lequel) — robuste aux deux
  schémas de nommage.
- **Web** (`node-net-card.tsx` refondue) : 1 `Card` par interface — titre = nom PVE +
  badge `pont/carte réseau/interface · actif`, joint `rows[].iface ∈ iface.kernels`,
  CSV par carte, état vide **par carte** (`overview.netif.ifaceNone` si d’autres mesures
  existent, `overview.netif.none` si rien). i18n fr/en : `overview.netif.{ifaceNone,
  kind.*,active,inactive}`.
- **Vérifications** : tests (**270 shared + 177 server**, +9 : buildNodeNetIfaces, nodeEndpoint,
  interfaces du node-net) ; **API live** : `/api/node-net?node=proxmox&timeframe=day` →
  13 interfaces (7 de la page Réseau PVE + 6 `fw*`), `nic2`/`vmbr0`/`nfs` jointes à leurs
  5 points, plus de doublon ; **navigateur fresh** : 13 cartes nommées, graphes réels sur
  les interfaces mesurées, « Aucune mesure … (interface inactive ?) » sur nic0/nic1/nic3/
  wlp206s0, 16 ECharts rendus, 0 erreur console.

### Pièges rencontrés
- **`normRate(null)` = 0, pas null** (`Number(null)` = 0) : les mocks de tests qui simulent
  un reset de counter doivent porter un **nombre négatif** (`out_bps: -1`), pas `null`.
- **Colonne `interface`** (table `net`) : tag Telegraf → colonne SQL à **guillemets
  doubles** (`"interface"`), aliasé immédiatement dans `netRateSql`.
- **Nommage noyau des nœuds PVE** : le device noyau est renommé selon /etc/network/
  interfaces → Telegraf (`net`) rapporte le NOM PVE (`nic2`), pas le nom dérivé du MAC
  (`enx9c6b00dd220c` = `altnames`). Le joint à une seule valeur `altnames[0]` perdait les
  séries (« nic2 » en plus dupliqué en `kind:'other'`) → joint en **candidats**
  `kernels = [name, ...altnames]`.
- **`active` PVE** : champ présent seulement si l’interface est UP (absent sinon) →
  `num01` renvoie `null` (pas `false`) → l’UI n’affiche « inactif » que sur explicite.

---

## ✅ Fait — Décryptage des interfaces pare-feu PVE `fw*` + échelle Y lisible des graphes < 1 o/s (livré, validé API + navigateur — **commité**)

Demande utilisateur (2026-11-13) : sur le réseau par interface, les interfaces du pare-feu
PVE (`fwbr102i0`, `fwln102i0`, `fwpr102p0`…) s'affichaient « interface » sans signification —
**libellé explicatif par carte + infobulle + bloc de décryptage dépliable** (texte de
décryptage fourni par l'user). Puis question avec capture du graphe `nfs` : « problème de
génération de graphique, c'est 0 ou problème ? » — courbe ondulée mais **tous les libellés
d'axe Y « 0 o/s »**.

### Décryptage pare-feu PVE `fw*`
- **Nomenclature PVE** : PVE ne peut pas appliquer le pare-feu sur le pont principal
  (vmbr* — les règles toucheraient toutes les machines du pont) : il crée par interface de
  machine une chaîne `fwbr<vmid>i<n>` (pont du pare-feu, le tap de la machine y est
  connecté, c'est ici que les règles s'appliquent) → `fwln<vmid>i<n>` (extrémité interne de
  la paire veth) → `fwpr<vmid>p<n>` (extrémité externe, connectée au vmbr*).
- **`parsePveFwIface(name)`** (serveur, system-routes.ts, exporté, testé) : regex
  `/^fw(br|ln|pr)(\d+)([ip])(\d+)$/` → `{ vmid, ifIndex, role:'bridge'|'line'|'port' }`,
  non-match → `null`. Le rôle vient du **préfixe** br/ln/pr (la lettre i/p n'est qu'un
  séparateur à consommer — robuste si PVE la change) ; n'importe quel nombre de chiffres
  (VM **et** LXC, net0…net12+).
- **`buildNodeNetIfaces`** : les devices noyau vus seulement dans les mesures (l'union) —
  fw* matchant → `kind:'firewall'` + `firewall: NodeNetFwInfo { vmid, ifIndex, role }`
  (type dans shared/system-metrics.ts, exporté) ; non-match → `kind:'other'` comme avant.
  **Défensif** : pas de faux positif (seule la signature exacte est décodée), pas de crash,
  pas de valeur inventée ; si PVE change la nomenclature dans une future version, les fw*
  repassent en « interface » générique (données gardées, seul le libellé explicatif est
  perdu). Le parse est appliqué **uniquement** à l'union des mesures, jamais à la config PVE.
- **Web** (`node-net-card.tsx`) : carte pare-feu = « pare-feu PVE · machine 102 · net0 ·
  pont (fwbr) » (calculé depuis le parse — aucun durcissement) + infobulle du titre =
  trajet du paquet (interpolé `{{vmid}}`/`{{n}}`) + `FwDecodeBlock` (`<details>`) affiché
  **seulement si des fw\* existent** sur le nœud : nomenclature (avec la liste des machines
  **réellement présentes** — dynamique), les 3 rôles, le trajet.
- **i18n** fr/en : `overview.netif.kind.firewall` + `overview.netif.fw.{machine,tooltip,
  naming,roles,roles.bridge,roles.line,roles.port}`.

### Axe Y « 0 o/s » (graphes sous 1 o/s)
- **Diagnostic** (capture `nfs`) : les données sont **réelles mais quasi nulles** (fenêtre
  1 h : max ~0,9 o/s, ~4 points non nuls) — **pas un bug de génération**. Mais
  (a) `formatBps` (web/lib/utils.ts) arrondissait les o/s à l'entier → tous les ticks <
  1 o/s affichaient « 0 o/s » (échelle illisible) ; (b) le `smooth` ECharts + l'axe auto
  (max = max des données) donnent l'aspect « grosse vague » à un pic minuscule.
- **Fix** : `formatBps` — 2 décimales sous 1, 1 décimale sous 100, sinon entier (cohérent
  avec Ko/s/Mo/s ; la base zéro reste « 0 o/s ») → l'axe `nfs` affiche désormais « 0.05 /
  0.10 / 0.15 / 0.20 / 0.25 o/s » (tous les libellés distincts, pic ~0.25 o/s lisible).
  S'applique au Monitor nœud, au Monitor VM et à l'I/O disques par device (`rateOption`
  partagée).
- **Conservé** : `smooth: true` (langage visuel établi des graphes) — c'est l'axe lisible
  qui fait foi, pas la forme de la courbe.

### Vérifications effectuées
- shared build → typecheck (3 paquets) → tests (**270 shared + 180 server**, +3 :
  `parsePveFwIface` ×2 + fw* dans `buildNodeNetIfaces`) → `pnpm build` → `./server.sh
  restart` — tout vert.
- **API live** : `/api/node-net?node=proxmox&timeframe=day` → 6/13 interfaces
  `kind:'firewall'` avec les métadonnées exactes (vmid 102/106, ifIndex 0, rôles
  bridge/line/port — les machines en pare-feu actives sur le cluster).
- **Navigateur** (fresh, re-login après restart) : 6 cartes « fwbr102i0 — pare-feu PVE ·
  machine 102 · net0 · pont (fwbr) » etc. ✓ ; bloc de décryptage déplié (nomenclature +
  rôles + trajet, machines 102/106) ✓ ; infobulle interpolée (« tap102i0 (machine 102) →
  fwbr102i0 (pare-feu) → … ») ✓ ; graphe `nfs` à l'axe lisible (0.05→0.25 o/s, pics ~0.25
  o/s = trafic réel quasi nul) ✓ ; 0 erreur console nouvelle.

### Pièges rencontrés (corrigés — ne pas réintroduire)
- **`*/` dans un commentaire bloc** — touché encore : `(fwbr*/fwln*/fwpr*)` dans un
  commentaire de system-metrics.ts cassait le build shared (2ᵉ fois après `dm-*/`) →
  écrire `(fwbr, fwln, fwpr)` (cf. skill `node-sensors` §7).
- **`{{x}}` → `{x}` en f-string Python lors de l'injection i18n** : les clés
  fw.tooltip/fw.naming étaient injectées en f-strings → accolades simples dans le fichier →
  i18next ne les interpolait pas (affichait `{vmid}` littéral). Injecter l'i18n en strings
  non-f (ou `{{{{x}}}}`) et vérifier le texte rendu dans le navigateur (bug silencieux au
  build).
- **Échelle sous 1 o/s** : ne jamais arrondir les o/s à l'entier dans `formatBps` — sur un
  pont au repos tous les libellés devenaient « 0 o/s » (diagnostic user : « c'est 0 ? »).
  2 décimales sous 1 o/s.

---

## ✅ Fait — Personnalisation d'interface par utilisateur (drag/resize/retirer → bibliothèque) : Vue d'ensemble v2 + Vue VM v3 (livré, validé API + Playwright — **commité**)

Demande utilisateur : sur les pages de graphiques (Vue d'ensemble `/` et Vue VM —
onglets Monitor VM / Monitor nœud), **chaque utilisateur personnalise son propre
environnement** : déplacer / redimensionner les cartes, retirer une carte (elle va
dans la **bibliothèque** de la page, réinsérable), réinitialiser la disposition —
**persisté par compte** côté serveur (robuste pour les utilisateurs présents ET
futurs : nouveau widget ajouté au code → apparu en bas du layout ; widget retiré du
code → basculé dans la bibliothèque, jamais de crash / layout cassé). Nom de la VM /
du nœud affiché en **sous-titre** de chaque carte ; données fetchées par
identifiants stables (vmid / nom de nœud), jamais par libellé.

### Versionnement (`_vN`)
- **`hypervision_v2`** (v0.2.0) : Vue d'ensemble = grille personnalisable. La v1
  reste en rollback A/B (`/?v=hypervision`).
- **`vm-view_v3`** (v0.3.0) : monitors VM + nœud = grilles personnalisables. La v2
  reste en rollback (`/vms?v=vm-view_v2`). Convention : toute modification d'un
  module crée `<id>_vN` ; l'admin active les versions (catalogue) et chaque user
  sélectionne les siennes (« Mon profil → Modules » — une case par version).

### Architecture (3 couches)
- **`packages/shared/src/user-config.ts`** (fonctions pures, 25 tests) : types
  (`UserConfig { schemaVersion, pages, lastUpdated }`, `PageConfig { layout[],
  library[] }`, `WidgetItem { widgetId,x,y,w,h }`), `parseUserConfig` (validation
  stricte), `mergePageConfig` (la règle « présents et futurs » : config nulle →
  défaut ; id du catalogue absent de la config → **ajouté en bas** taille défaut ;
  id de la layout absent du catalogue → **bibliothèque** ; id de la bibliothèque
  absent du catalogue → jeté ; clamp 1..12 / 1..40), scopes + `widgetIdFrom`
  (libellé → id stable), `defaultStackLayout`, `addWidget`/`removeWidget`/
  `clearScopePage`.
- **Serveur `modules/userconfig/`** : store **un fichier par user**
  (`data/user-configs/<userId>.json`, écriture atomique tmp+rename, tolérant à la
  corruption → null), routes `GET/PUT/DELETE /api/user-config` (401 sans session —
  guard global ; 400 `bad-config` via `parseUserConfig` ; `userId` = `req.authUser.id`,
  jamais de l'URL). Chacun gère SA config, aucun rôle requis.
- **Web** : `core/widgets/` (framework : `widget-grid` = ResponsiveGridLayout +
  frame de carte (handle drag `.drag-handle`, titre + **sous-titre VM/nœud**,
  bouton retirer, slot extra export CSV), `widget-library` (panneau latéral
  retirés/réinsérer), `widget-toolbar` (Bibliothèque + compteur, Réinitialiser avec
  confirmation, indicateur Enregistrement), `types` (`CoreWidgetDef`,
  `widgetIdFrom`, `layoutsEqual`), `customizable-page` (drapeau zustand — masque le
  reset v1 de la topbar), `export-csv-button`) ; `store/user-config.ts` (zustand :
  load au boot, **PUT débordé 800 ms + flush `pagehide` keepalive**, `dirty` garde
  contre le load tardif, invalidation multi-onglets) ; `lib/user-config-api.ts`.
- **Pages** : `hypervision_v2/pages/overview.tsx` (catalogue 12 widgets : res-*,
  kpi-*, sys-nodes, ep-<endpoint> dynamiques, alerts, table) ;
  `vm-view_v3/components/{vm,node}-monitor.tsx` (catalogues dynamiques :
  `diskio-<device>`, `fs-<mountpoint>`, `net-<iface>`, `netif-<iface>` —
  **scopes** : `overview` seul, `vmView « <ep>/<vmid> »`, `nodeView « <ep>/<nœud> »`
  — un renommage de nœud remet le layout à zéro, accepté/documenté). Les corps de
  carte ont été extraits en composants réutilisables (`CpuCoresBody`,
  `NodeSystemStatsGrid`, `FwDecodeBlock`…) — la frame fournit l'en-tête, le corps
  remplit la cellule (`min-h + flex-1`, ECharts ResizeObserver).

### Vérifications effectuées
- **Tests** : 295 shared (+25 user-config) + 196 server (+16 userconfig) + typecheck
  web propre + build OK.
- **API (curl, sessions réelles)** : GET null / PUT 200+lastUpdated / GET roundtrip /
  400 bad-config (schemaVersion invalide) / DELETE reset — PASS.
- **Playwright (3 scripts, ~76 assertions, tous verts)** :
  - *Vue d'ensemble* : 12 widgets rendus, **aucune sauvegarde fantôme au montage**,
    drag persisté (position changée + `lastUpdated`), resize w=6 persisté, retirer →
    bibliothèque (badge compteur + `library:['alerts']`), réinsertion depuis la
    bibliothèque, **ouverture/fermeture du panneau bibliothèque sans reflow ni
    sauvegarde parasite**, reload → layout conservé (rendu visuel w=6 ≈ 1,5× w=4),
    Réinitialiser → page supprimée de la config + retour au défaut, A/B v1
    (`/?v=hypervision` sans toolbar v2, reset topbar de nouveau visible).
  - *Vue VM v3* : deep-link `?vm=100` / `?node=proxmox/proxmox`, monitor VM = grille
    (4 statiques + dynamiques), **sous-titre = nom de la VM sur chaque carte (4/4)**,
    drag → scope `vmView « proxmox/100 »` persisté ; monitor nœud = grille (20
    widgets dont réseau-par-interface + CPU par cœur graphe rendu), **sous-titre =
    nom du nœud (4/4)**, drag → scope `nodeView « proxmox/proxmox »` persisté,
    persistance au retour.
  - *A/B + isolation* : `?v=hypervision_v2` explicite OK ; `?v=vm-view_v2` = monitor
    v2 statique (0 carte RGL) + bouton « Console web (UI PVE) » ; `?v=vm-view`
    (v1 non autorisée) → repli canonique v3 ; **jerome** : login → forçage
    `/profile?tab=password` → changement de mdp → accès libre ; config jerome
    vierge alors qu'admin a customisé ; drag jerome → SA config créée ; **config
    admin bit-à-bit identique** avant/après ; re-login jerome avec le nouveau mdp
    (plus de forçage) → sa config persiste.

### Pièges rencontrés (corrigés — ne pas réintroduire)
- **Sauvegarde fantôme RGL v2 (le gros)** : `react-grid-layout` est en **^2.2.4**
  (pas 1.5). RGL v2 rappelle `onLayoutChange` à TOUT changement de layout interne —
  y compris un **reflow de breakpoint** : ouvrir le panneau bibliothèque (w-64
  inline) fait passer le conteneur de 1368 à ~1096 px → breakpoint lg(12 col) →
  md(8 col) → le layout 12 col est clampé/compacté vers 8 col et **enregistré**
  (sys-nodes w=12→8, etc.) → au reload la grille s'affiche décalée. Double garde :
  (1) `breakpoint="lg"` **épinglé** sur `ResponsiveGridLayout` (design 12 col :
  plus jamais de reflow, le viewport étroit ne rend que des cartes plus étroites) ;
  (2) sauvegarde **uniquement** via `onDragStop`/`onResizeStop` (1ᵉʳ arg = layout
  final post-compaction) — les `onLayoutChange` internes (reflow, sync après
  ajout/retrait) ne sont plus enregistrés ; le parent gère déjà ces cas via
  onAdd/onRemove/onReset. La garde `layoutsEqual` reste en backstop (drop sans
  déplacement).
- **Deux « Réinitialiser la disposition »** : la topbar a un bouton de reset du
  store v1 (`useLayout`) — sans effet sur les pages v2 (user-config). → drapeau
  zustand `useCustomizablePage` posé par `WidgetToolbar` au montage : la topbar
  masque son bouton v1 quand une page personnalisable est montée (re-visible sur
  les pages v1 — validé A/B).
- **`PUT /api/auth/preferences` rejette les ids non autorisés** (400
  `not-authorized` listant les ids) : ex. la famille `network` globalement
  désactivée → retirer `network` de la sélection avant PUT. Le PUT est un
  **remplacement complet** de la sélection.
- **catalog-sync hérite de l'état famille** : `vm-view_v3` créée avec
  `globallyEnabled=false` (famille `vm-view` désactivée, seule `_v2` activée) →
  pour exposer v3 : `PATCH /api/admin/modules/vm-view_v3 {globallyEnabled:true}`
  + sélection user. `hypervision_v2` avait hérité `true` (famille active).
- **Type `Layout` RGL v2 = `readonly LayoutItem[]`** — les handlers
  `onDragStop`/`onResizeStop` reçoivent le layout en readonly (TS2345 si on type
  `LayoutItem[]`).
- **Playwright** : `:has-text()` = sous-chaîne **insensible à la casse**
  (« Serveurs Proxmox » matchait aussi « Alertes — tous les serveurs Proxmox ») →
  regex ancrée `^…$` sur le `<h3>` ; le bouton reset de la topbar (icon-only,
  accessible name = title) matchait le même pattern → drapeau ci-dessus +
  disambiguation.

---

## ✅ Fait — Verrouillage de comptes (cadenas) + comptes de test dédiés + règle « ne pas modifier les mdp » (livré, validé API — **commité**)

Contexte : lors des vérifications Playwright de la personnalisation d'interface, les mdp
des comptes `admin` et `jerome` ont été **écrasés** par des mdp de test (hachage
argon2id = un seul sens, pas de backup de `data/auth.json` → **irrécupérables**).
Demande utilisateur : (1) le documenter pour que ça ne se reproduise plus, (2) des
comptes de test dédiés, (3) un bouton « lock » dans la gestion des comptes.

### Verrouillage de comptes (cadenas)
- La mécanique existait déjà côté serveur (`active: false` → login **403 `disabled`** +
  **sessions actives invalidées immédiatement** : le guard renvoie 401 `no-session` et
  détruit la session au prochain appel API) — ce qui manquait = la **visibilité**.
- `user-manager.tsx` : le toggle activation/désactivation (icône discrète
  UserX/UserCheck, tooltip « Désactiver/Activer ») est devenu un bouton **cadenas**
  explicite : `Lock` (verrouiller) / `LockOpen` (déverrouiller) + badge d'état
  « **Verrouillé** » (crit) au lieu de « Désactivé » + message de login
  « **Compte verrouillé — contactez un administrateur** » (fr/en).
- Invariant conservé : un admin ne peut pas se verrouiller ni se dégrader lui-même
  (bouton désactivé + refus serveur `self-modification`).

### Comptes de test dédiés (créés, documentés dans skill `general` §11)
| Compte | Rôle | Usage |
|---|---|---|
| `test-admin` | admin | tests nécessitant le rôle admin (gestion users, catalogue, …) |
| `test-user` | user | tests utilisateur classique (+ bac à sable verrouillage) |

Mots de passe dans `data/auth.json` sur le serveur (gitignoré).

- `mustChangePassword=false` sur les deux (créés via `POST /api/admin/users`, puis flag
  passé à false dans `data/auth.json` + restart — `createUser` force `true` et aucun
  endpoint ne le lève). **Toute vérification automatisée (Playwright/curl) utilise ces
  comptes, jamais `admin`/`jerome`.**

### Règle documentée (skills `general` §11 + `operations` §7)
- **Ne JAMAIS modifier les mots de passe des utilisateurs existants pour tester** —
  argon2id un seul sens + `data/auth.json` sans backup = mdp perdu.
- Dépannage ajouté : 429 « Trop de tentatives échouées » = throttle 5 échecs/15 min
  **en mémoire** → restart du service = déblocage immédiat ; 403 « Compte verrouillé »
  → déverrouillage par un admin.

### Vérifications effectuées
- Tests shared (295) + server (196) verts, typecheck web propre, build
  (`index-Bq-v8Agf.js`).
- **API (curl)** : login test-admin 200 · login test-user 200 · `PATCH active=false`
  sur test-user → login **403 `disabled`** · `PATCH active=true` → login 200.

### Pièges rencontrés (corrigés — ne pas réintroduire)
- **`data/auth.json` est la source de vérité en mémoire** : l'éditer à chaud (serveur
  tournant) n'a aucun effet — le store charge au boot et ré-écrit le fichier à chaque
  mutation. Édition = stop serveur → fichier → start (ou API).
- **`createUser` force `mustChangePassword: true`** (sans flag d'entrée ni endpoint de
  reset) — un compte créé par l'API ne peut pas être utilisé tel quel en test sans le
  passage par le forçage ou l'édition du fichier.
- **Throttle login en mémoire** : 5 échecs de mdp (même en testant les bons mdp après
  des erreurs) bloquent 15 min par identifiant → un restart du service lève tout
  compteur (utile aussi pour « débloquer » un user après des essais ratés).

---

## ✅ Fait — Bibliothèque de widgets complétée (référence ProxMenux) : hypervision_v3 + vm-view_v4 + 4 endpoints (livré, validé API + Playwright 34/34 — **commité + déployé en production 2026-11-14**)

> 2026-11-14 — Analyse des 15 graphiques du dashboard ProxMenux (référence en lecture seule
> `/home/opencode/projet/ProxMenux`) → **7 graphiques manquants et réalisables** avec les données
> déjà collectées (Telegraf `raw` + poller PVE). Livrés dans **deux nouvelles versions** de plugins
> (règle `_vN`, versions existantes intactes → rollback A/B via `?v=` / VersionSwitch) :
> **`hypervision_v3`** (v0.3.0, Vue d'ensemble) et **`vm-view_v4`** (v0.4.0, Monitor nœud).

### Serveur — 4 nouveaux endpoints (module `nodesensors`, `system-routes.ts`)

Mêmes conventions que `node-diskio`/`node-net` : tables Telegraf `raw` uniquement, buckets
`HOST_DISKIO_TF` (hour → 1 min/1 h, day → 5 min/24 h, week → 1 h/7 j, month → 1 day/30 j),
cache 5 min, validation `node`/`timeframe` (400), `source: 'influx' | 'insufficientData'`.

| Endpoint | Données | Détail |
|---|---|---|
| `GET /api/node-temps?node=&timeframe=` | Températures **par chip** (table `sensors`) | `max(temp_input)` par (chip, bucket) ; null ≠ 0 (piège `Number(null)`=0 — `num()` null-safe + gardes `r.temp == null`) |
| `GET /api/smart-temps?node=&timeframe=` | Températures **par disque** (table `smart_device`) | `temp_c > 0` uniquement (0 °C = pas de capteur) ; modèle (`model`) porté par série |
| `GET /api/zfs-arc?node=&timeframe=` | ZFS ARC (tables `zfs_arc` / arcstats) | `sizeBytes` + `maxBytes` + **hit rate** = Δhits/Δmisses **dans le bucket** (max−min, pas de LAG) ; `hitRatePct: null` si compteurs 0 |
| `GET /api/node-system-history?node=&timeframe=` | **load 1/5/15 + nCpus** (table `system`) **+ swap** (table `mem`) | 2 requêtes isolées fusionnées (`mergeHostHistory`) — une table manquante ne fait pas perdre l'autre |

**Découverte runtime (ZFS)** : `arcstats_hits/misses` = **0 systématiquement** sur les 3 nœuds
depuis 2026-11-06 (le nœud `proxmox` n'a pas de pool ZFS — LVM uniquement) → la série hit rate
est **masquée** quand les compteurs sont nuls (pattern ProxMenux `hasZfsArc` : jamais de série
inventée). Validé : ARC 4,2 GiB courante / 13,5 GiB max, `hitRatePct: null`.

**Tests** : 19 nouveaux tests vitest (builders SQL, parsers, merge) → **215 tests serveur** (196 + 19).

### Web — 7 nouveaux widgets

**`vm-view_v4` (Monitor nœud, 6 widgets)** — `node-monitor.tsx` : 5 hooks hoistés
(`useNodeTemps`, `useSmartTemps`, `useZfsArc`, `useNodeHostHistory`, `useNodeSensorsLive` —
pattern `useNodeDiskio` : tick 60 s, effet sur `[node, timeframe, tick]`), helper local
`multiLineOption` (multi-séries + axe droit % optionnel + `markLine` de référence + tooltip
custom multi-unités) + `multiPalette` + `fmtTempTooltip`, 5 exports CSV, 6 corps
(`HostTempsBody`, `SmartTempsBody`, `ZfsArcBody`, `LoadBody`, `SwapBody`, `SmartHealthBody`) :

| id | Widget | Données | Spécificités |
|---|---|---|---|
| `temp-cpu` | Températures CPU & chips | `/api/node-temps` | une courbe par chip (8 sur `proxmox`) |
| `smart-temps` | Températures disques (SMART) | `/api/smart-temps` | une courbe par disque + modèle dans la légende, `markLine` seuil critique 80 °C |
| `smart-health` | Santé disques (SMART) | `/api/node-sensors` (live) | **table** (pas de graphe) : badge tri-state OK/Anomalie/Inconnu, temp (0 °C → « — »), usure NVMe % / secteurs (rouge si > 0), heures |
| `zfs-arc` | ZFS ARC | `/api/zfs-arc` | GiB (aire) + `markLine` ARC max + hit rate % axe droit **masquée si compteurs 0** |
| `load` | Charge moyenne | `/api/node-system-history` | load 1/5/15 + rappel « Cœurs : N » (charge lue vs capacité) |
| `swap` | Swap | `/api/node-system-history` | utilisé (octets) + % axe droit ; état distinct « Pas de swap configuré » si total = 0 |

Tous : w12 h4 minH 3, sous-titre = nom du nœud, état vide dédié (i18n), export CSV.
Ordre catalogue : après `net`, avant les `netif-*` dynamiques.

**`hypervision_v3` (Vue d'ensemble, 1 widget)** — nouveau composant
`components/temp-nodes-card.tsx` : `TempNodesBody` (table par nœud connu : **max capteurs**
avec **pire ton** selon seuil effectif par capteur — perso ≤ firmware, repli 80/60 °C — +
**max disques SMART** seuils fixes 80/60 °C ; compteurs en discret ; nœuds sans capteur → « — »).
Widget `temp-nodes` (w12 h4 minW 6 minH 3) + **rangée dédiée dans `overviewDefaultLayout`**
(pleine largeur, après « Système — par nœud »).

### Piège `mergePageConfig` corrigé (découvert par Playwright)
`mergePageConfig(null, …)` (nouveau utilisateur, aucun layout sauvegardé) renvoie **uniquement**
le `defaultLayout` — l'ajout des widgets manquants (étape 3) ne s'exécute que quand un layout est
**déjà sauvegardé**. Or le layout par défaut de la Vue d'ensemble est **codé en dur** (pas dérivé
du catalogue, contrairement au Monitor nœud où `defaultStackLayout(catalog)` inclut tout) → le
widget v3 serait **invisible pour les nouveaux utilisateurs**. Fix : `temp-nodes` ajouté dans
`overviewDefaultLayout` v3 (fichier local au plugin — v2 inchangé) ; les layouts déjà sauvegardés
reçoivent le widget en bas par le merge.

### Partage / i18n / apiClient
- `@prox4u/shared` : types `NodeTempPoint/Series/Response`, `SmartTempPoint/Series/Response`,
  `ZfsArcPoint/Response`, `NodeHostHistoryPoint/Response` + helpers purs `zfsHitRatePct` +
  `swapPct` (6 tests inclus) → **301 tests shared** (295 + 6)
- i18n FR/EN : `vm.node.{temps,smartTemps,zfsArc,load,swap}.*` (titres, hints, états vides,
  `load.l1/l5/l15`, `swap.used/pct/noSwap`, `smartHealth.{sectors,reallocated,pending,uncorrectable}`)
  + `overview.tempNodes.*` — le reste réutilise `nodeSensors.*` existant
- `apiClient.ts` : `fetchNodeTemps`, `fetchSmartTemps`, `fetchZfsArc`, `fetchNodeSystemHistory`

### Déploiement
- **Production (2026-11-14, commit `e90c686`)** : les 4 endpoints actifs après redémarrage du
  service ; les nouvelles versions sont **auto-provisionnées au catalogue** au 1er chargement
  de l'app (`PUT /api/auth/catalog-sync` — idempotent) ; ⚠️ **`vm-view_v4` est créé DÉSACTIVÉ**
  (héritage de la famille `vm-view`) → à activer dans **Administration → Catalogue des modules**
  (toggle « pour tout le monde ») ; `hypervision_v3` actif si la famille `hypervision` l'est.
  Chaque utilisateur voit les nouvelles versions quand il les coche dans **Mon profil → Modules**
  (sélection vide = rien de visible).
- **Runtime dev (validé)** :
  - Catalogue : `PUT /api/auth/catalog-sync` (12 ids) → `created: 2` ; **héritage** de
    `globallyEnabled` de la famille de base → `hypervision_v3` activé (famille `hypervision` vraie),
    `vm-view_v4` créé **désactivé** (famille `vm-view` fausse) → `PATCH /api/admin/modules/vm-view_v4`
    `{globallyEnabled:true}`
  - Préférences comptes de test (A/B complet) : `PUT /api/auth/preferences` avec
    `[hypervision_v2, hypervision_v3, vm-view_v2, vm-view_v3, vm-view_v4, node-sensors, storage,
    proxmox-inventory, centreon-nsca]` — **sélection vide = rien de visible**
    (`computeVisibleVersionIds` = autorisé ∩ sélection exacte)
  - Scopes user-config **inchangés** (`pages.nodeView`/`pages.vmView`/`pages.overview`) → les
    layouts v3↔v4 sont partagés ; nouveaux widgets ajoutés par le merge

### Vérifications effectuées
- 4 endpoints en live (`proxmox`) : chips 50–56 °C (8 chips, 61 pts/1 h) · 3 disques 37–47 °C +
  modèles (nvme0n1/nvme1n1 CT4000P310SSD8, sda TOSHIBA) · ARC 4,2/13,5 GiB `hitRatePct: null` ·
  load1 ≈ 6–9 / nCpus 24 / swap 8,6 Go total ; `ProxSite1` (pas de capteurs) → `insufficientData`
- **Playwright 34/34 PASS** : 6 widgets v4 rendus avec données réelles (CSV exportés et parsés :
  8 chips distincts, 3 disques + modèles, hit rate vide, `n_cpus`=24 sur toute la série, swap
  total constant) ; « Cœurs : 24 » ; états vides absents ; A/B v3 (6/6 widgets absents) +
  v2 (monitor statique, 0 carte) ; overview v3 carte `temp-nodes` (proxmox ≈ 81 °C/20 capteurs —
  amdgpu junction 88 °C live — 39 °C/3 disques, ProxSite1/2 « — ») + A/B v2 (carte absente) ;
  test-user : 6 widgets visibles
- `pnpm typecheck` (web) + `pnpm build` OK · 301 tests shared + 215 tests serveur

### À faire (ProxMenux — données manquantes, hors périmètre)
- **Latence réseau** (graphique ping ProxMenux) : plugin Telegraf `ping` à activer — nécessite
  `CAP_NET_RAW` sur les agents (section commentée dans `deploiement/60-telegraf-nodes.sh`)
- **GPU** : plugin `nvidia-smi` absent des agents (aucune carte NVIDIA sur le parc)

## ✅ Fait — Identité visuelle Prox4u : login robot analyste + wordmark, sidebar emblème + mascotte, favicon (livré, validé navigateur — **commité**)

> 2026-11-14 — Assets de marque fournis par l'utilisateur (PNG dans `images/` à la racine du repo)
> convertis en WebP et intégrés dans l'app. Commits `f2c7a0d` (web) + `93ebeca` (images sources)
> + `1b8e5da` (renvoi skill site web), poussés sur `origin/master`.

### Assets (`packages/web/public/` — servis par Vite)
- `favicon.png` + `apple-touch-icon.png` (emblème bouclier, alpha transparent) — `<link>` dans `packages/web/index.html`
- `images/logo-emblem.webp` (256×256, alpha propre) — sidebar
- `images/logo-wordmark.webp` — bandeau login
- `images/robot-analyst.webp` — page de login (split-screen)
- `images/robot-cosy-sidebar.webp` (480×480, **image en entier** — l'utilisateur a refusé le recadrage paysage) — sidebar

### Changements
- **Login** (`pages/login.tsx` + `components/auth/login-form.tsx`) : **split-screen** — formulaire à gauche, robot analyste `object-cover` à droite (masqué `< lg`) ; **mode sombre forcé localement** (classe `.dark` sur le wrapper, indépendant du thème utilisateur) ; bandeau **wordmark** en tête de carte (remplace l'ancienne icône Server indigo).
- **Sidebar** (`components/layout/sidebar.tsx`) : emblème sur **fond blanc** (`bg-white`) + mascotte cosy complète sous le menu, au-dessus de LIVE.
- **Piège rencontré** : l'emblème d'abord affiché en « tuile blanche » — le PNG original est déjà RGBA (fond transparent) mais l'alpha seul est illisible sur fond sombre → emblème régénéré (WebP alpha propre) + fond blanc explicite.
- Sources PNG (10 fichiers, dont doublons de fichiers existants) commitées dans `images/` à la racine.

### Vérifications
- `pnpm typecheck` + `pnpm build` OK
- Rendu vérifié en navigateur (sombre/clair/mobile) : login split-screen, sidebar emblème + mascotte, favicon
- Capture README rafraîchie : `docs/screenshots/login.png` (nouveau login)

### Rattaché — site vitrine (repo séparé)
- Le site vitrine `www.prox4u.fr` (repo `prox4u_web/prox4u_web`) a sa propre skill : `skills/website/SKILL.md` dans **son** repo — renvoi croisé ajouté dans `skills/README.md` §4.2 (commit `1b8e5da`).

## ✅ Fait — Bibliothèque de graphiques sur TOUTES les pages hypervision : `hypervision_v4` (livré, validé API + Playwright — **commité**)

> **2026-11-19** — Élargissement de la « Bibliothèque de graphiques » (grilles personnalisables drag/resize/bibliothèque/persistance par user) à **deux pages supplémentaires** : la page **cluster** `/e/:endpointId` (17 blocs) et la page **nœud** `/e/:endpointId/n/:nodeId` (grille unifiée — KPIs + table VMs + tous les graphiques du Monitor nœud, **KPIs et table aussi déplaçables/retraitables**). Implémenté en **`hypervision_v4`** (v0.4.0) ; v1/v2/v3 intactes (rollback A/B `?v=hypervision_v3`). Vue d'ensemble inchangée.

### Nouveaux scopes user-config (shared)
- `UserConfigPage` += `endpointView` (dashboard cluster, clé `endpointId`) + `nodePage` (page nœud, clé `endpointId/nomDuNœud` — **catalogue distinct de `nodeView`** → scope séparé pour ne pas polluer les bibliothèques).
- `parseUserConfig` / `getScopePage` / `setScopePage` / `clearScopePage` gèrent les deux nouvelles clés. **Pas de bump `USER_CONFIG_SCHEMA_VERSION`** (rétro-compatible). +2 tests (27 au total dans `user-config.test.ts`).

### Page cluster — 17 widgets (scope `endpointView`)
- `pages/endpoint.tsx` convertie en `WidgetGridLayout` ; catalogue 17 widgets = les 17 blocs v1/v3 dans l'ordre de `DEFAULT_LAYOUT` ; layout par défaut = `DEFAULT_LAYOUT.map(i → widgetId)`.
- **Extraction des 10 corps** (`*Body` exportés, version carte refactorisée pour wrapper le corps — zéro duplication) : `MetricsPanelBody` (autonome : propre état de timeframe + fetch), `HealthGaugeBody`, `PraPanelBody`, `CapacityChartBody`, `StorageCardBody`, `NetworkCardBody`, `AlertsListBody`, `TopConsumersBody`, `NodesTableBody`, `OvercommitCardBody`. Badges/compteurs d'en-tête → slot `extra`.
- Données inchangées : snapshot WS (5 s) + `loadHeavy`/`loadRisk` (5 min).

### Page nœud — grille unifiée (scope `nodePage`)
- `pages/node.tsx` : 4 KPIs + table VMs + 13 graphiques + widgets `netif-*` dynamiques (1 par interface hôte), **tous déplaçables/retraitables**.
- **Réemploi cross-plugin (vm-view_v4)** : 28 exports importés statiquement de `node-monitor.tsx` (hooks, corps, exports CSV, `TIMEFRAMES`, `ALL_COLS`) + `CpuCoresBody` + `FwDecodeBlock`. **Pas de `dependencies` dans le manifest** (import statique bundlé — le loader évalue les dépendances à l'initialisation, ordre sensible). **Piège versionnement** : un fix de ces corps → vm-view_v5 + hypervision_v5.
- `components/node-widgets.tsx` : `StatBody` (KPI), `VmTableBody` (table), `nodeDefaultLayout`.
- **Titres KPIs différenciés** : nouvelles clés i18n `node.kpi.{cpuLive,ramLive,diskLive,loadLive}` (fr « … (instantané) » / en « … (live) ») — évite la collision « CPU » KPI vs « CPU » graphe.
- Layout par défaut calculé seulement quand `ready` (premier chargement `node-net` — ids dynamiques `netif-*`).

### Vérifications effectuées
- `pnpm typecheck` (shared+server+web) + `pnpm test` (shared 303, server 215) + `vite build` : OK.
- Playwright : page cluster 17 widgets (bons titres) + toolbar (Bibliothèque + Réinitialiser) ; retrait→bibliothèque→réinsertion→reset **persistés** ; **persistance après restart serveur** ; A/B v3 (page cluster sans toolbar/boutons retirer, page nœud = ancien design statique sans grille). Page nœud : 21 widgets (4 KPIs + table VMs + 13 graphiques + 3 `netif-*`), KPIs/table avec données réelles, retrait persisté (scope `nodePage`).

### Piège majeur rencontré (corrigé — ne pas réintroduire)
| Piège | Cause / fix |
|---|---|
| Retrait non persisté (PUT bon corps → réponse `pages: {}` vide → grille repasse aux défauts) | Le serveur charge `@prox4u/shared` **depuis le dist** au démarrage (pas de hot-reload). L'ancien `parseUserConfig` (sans `endpointView`/`nodePage`) **jetait silencieusement** la page au PUT. Fix : **rebuild shared** (`pnpm --filter @prox4u/shared build`) **+ redémarrer le serveur en cours**. Le web consomme aussi le dist shared → rebuild obligatoire avant le typecheck web. (Sessions auth en mémoire → le restart déconnecte, re-login.) |

### Docs
- `skills/hypervision/SKILL.md` §11 (nouveau) + description ; `skills/general/SKILL.md` §12 (scopes + pages + piège rebuild shared) ; `skills/vm-inventory/SKILL.md` §11 (note réemploi cross-plugin).

## ✅ Fait — Graphiques métriques unitaires du cluster + tooltip date/heure : `hypervision_v4` en place (livré, validé Playwright — **commité**)

> **2026-11-19** — Sur la page cluster `/e/:endpointId` (hypervision_v4), ajout à la bibliothèque de graphiques de **graphiques métriques unitaires** « Métriques du cluster » — un par métrique (**CPU**, **RAM**, **Réseau** rx/tx) — et correction du **tooltip au survol** : affichage de la **date/heure lisible** (et non le timestamp unix brut) sur tous les graphiques métriques (unitaires ET combiné). Implémenté **en place dans `hypervision_v4`** (dérogation explicite de l'utilisateur à la règle `_vN` — pas de v5) ; le widget combiné « Métriques du cluster » est conservé.

### Périmètre
- **3 nouveaux widgets** au catalogue `endpoint.tsx` : `metrics-cpu` / `metrics-ram` / `metrics-net` (w4 h3, minW 3, minH 2) — **pas dans `DEFAULT_LAYOUT`** → nouvel utilisateur : dans la **bibliothèque** ; utilisateur existant : ajoutés **en bas de grille par le merge** `mergePageConfig` (comportement existant, validé).
- **`MetricsPanelBody`** (`components/metrics-panel.tsx`, local à hypervision — pas de couplage cross-plugin) reçoit une prop `metric: 'all' | 'cpu' | 'ram' | 'net'` (défaut `'all'` = combiné, comportement inchangé) :
  - `'cpu'` / `'ram'` → une seule série, axe unique en % (0–100) ;
  - `'net'` → rx/tx, axe unique en o/s (`formatBps` : Ko/s, Mo/s, Go/s) ;
  - `'all'` → combiné (CPU + RAM + réseau, double axe) — inchangé.
  - Séries/axes construits conditionnellement (`LineSeriesOption[]`, `yAxis[]`) ; `grid.right` 56 seulement en combiné (axe droit), 40 sinon.
- **Export CSV (unitaires uniquement)** : bouton `ExportCsvButton` (à côté du switcher de timeframe) + fonction locale `exportClusterCsv` via `downloadCsvFile` (`lib/monitor-charts.ts` — **pas** d'import cross-plugin de `exportNodeCsv` de vm-view_v4). Fichier `cluster-metrics-<endpointId>-<metric>-<tf>-<date>.csv`, header `timestamp,<colonnes>` (`cpu_pct` / `ram_pct` / `net_in_bps`+`net_out_bps`). Le combiné n'a **pas** de bouton export (exigence : unitaires uniquement).
- **Tooltip date/heure** (fix) : `tooltip.formatter` (remplace `valueFormatter`) — en-tête `tooltipTimeLabel` (1h/24h → `JJ/MM/AAAA HH:MM`, 7j/30j → `JJ/MM/AAAA`) **au lieu du timestamp unix brut** ; valeurs formatées **par série** (CPU/RAM en %, RX/TX en o/s — corrige le bug du combiné qui affichait le réseau en %). Pattern identique au `tooltipFormatter` du Monitor nœud vm-view_v4.
- **i18n** : `metrics.titleCpu` / `titleRam` / `titleNet` (fr « Métriques du cluster — CPU/RAM/Réseau » / en « Cluster metrics — CPU/RAM/Network »).

### Fichiers modifiés
- `packages/web/src/plugins/hypervision_v4/components/metrics-panel.tsx` (prop `metric`, `tooltipTimeLabel`, `exportClusterCsv`, `ExportCsvButton` unitaires, séries/axes conditionnels)
- `packages/web/src/plugins/hypervision_v4/pages/endpoint.tsx` (+3 widgets au catalogue → 20)
- `packages/shared/src/i18n/{fr,en}.ts` (+3 clés `metrics.title*`)
- **Aucun changement serveur** (`/api/metrics` inchangé).

### Piège rencontré (corrigé — ne pas réintroduire)
| Piège | Cause / fix |
|---|---|
| Canvas ECharts à 23 px après ajout d'un widget + resize du viewport | Le `ResizeObserver` du hook `useEChart` propage le resize, mais le canvas peut rester à la taille initiale. Une **re-navigation** (remontage) garantit la bonne taille. Vérifier la taille du canvas avant de tester le tooltip au survol. |

### Vérifications effectuées
- `pnpm typecheck` (shared+server+web) + `pnpm test` (shared 303, server 215) + `vite build` : OK.
- Playwright : 3 widgets unitaires dans la bibliothèque ; ajout→grille ; rendu (CPU % bleu, RAM % violet, Réseau o/s Ko/s RX vert/TX jaune) ; **tooltip unitaire** `19/11/2026 12:23` + `CPU : 16.9 %` ; **tooltip combiné** `19/11/2026 12:24` + CPU/RAM en % + RX/TX en Ko/s ; export CSV validé (`cluster-metrics-proxmox-cpu-hour-2026-11-19.csv`, header `timestamp,cpu_pct`, 60 lignes) ; combiné inchangé (4 séries, double axe, sans export) ; 0 erreur console nouveau build ; page nœud v4 intacte (0 erreur).

### Docs
- `skills/hypervision/SKILL.md` (description + §11.2 « Catalogue 20 widgets » + nouvelle §11.5 « Évolution v4 (en place) ») ; `skills/general/SKILL.md` (compteur 20 widgets).

## ✅ Fait — Détails hôte + Capacité et utilisation sur la page nœud (hypervision_v4) + collecte hw-info Telegraf (livré, validé Playwright — **commité**)

> **2026-11-19** — Sur la page nœud Proxmox (`/e/:endpointId/n/:nodeId`, hypervision_v4), ajout de **deux cartes** inspirées d'une capture vCenter : **« Détails hôte »** (identification hôte + matériel) et **« Capacité et utilisation »** (barres used vs capacité CPU/Mémoire/Stockage), avec **collecte des données manquantes** (modèle CPU + modèle matériel DMI) via Telegraf. Implémenté **en place dans `hypervision_v4`** (dérogation explicite de l'utilisateur à la règle `_vN`).

### Périmètre (arbitrage utilisateur)
- Périmètre validé : « Détails hôte + Matériel » + « Capacité et utilisation » + « Phase 2 collecte (cpu_names + DMI) » — Phase 2 = maintenant. « Objets associés (cluster) » **non** retenu ; « Configuration » vSphere (HA/FT/EVC) = non applicable Proxmox ; « Balises » / « Attributs personnalisés » barrés par l'utilisateur.

### Phase 2 — Collecte (données manquantes)
- **1 script `exec` Telegraf unique** `prox4u-telegraf-hw-info.sh` (pattern `dm_names`/`iface_mac`) plutôt que `cpu_names` — déterministe, une source ; lit `/proc/cpuinfo` (`model name`) + `/sys/class/dmi/id/{product_name,sys_vendor,board_name}` → table quasi-statique `node_hardware` (tags `cpu_model`/`product`/`vendor`/`board`, champ `present=1i` obligatoire) ; valeur illisible → `unknown` (mapée en `null` côté serveur — jamais de valeur inventée).
- **`GET /api/node-hardware`** (`system-routes.ts`) : dernier point par nœud sur `node_hardware` (fenêtre 1 h), cache 5 min `HW_CACHE_TTL_MS`, helper `strOrNull` (`unknown`/vide → null) ; `source: 'empty'` si la table est absente (agent pas encore (re)déployé) → le front affiche « — ».
- **`NodeHealth`** : `rootfsUsedBytes`/`rootfsTotalBytes` ajoutés (**requis** `number | null`, cohérent avec `mem*`) + mapping poller (déjà lues dans `getNodes()`) → la barre Stockage = rootfs (disque système).

### Phase 1 — Widgets
- **2 widgets** au catalogue `node.tsx` : `host-details` + `capacity` (w6 h4, minW 4, minH 3) **côte à côte** après les KPIs (y2) ; `vms` décalé y6, graphiques depuis y10 dans `nodeDefaultLayout` (`TOP_IDS` mis à jour). Nouvel user → position défaut ; user existant → ajout en bas par le merge `mergePageConfig`.
- **`HostDetailsBody`** (`components/node-widgets.tsx`) : identification (hyperviseur, IP, état, uptime, cœurs, NIC, VMs) + empreinte matérielle (modèle CPU + DMI). La version PVE brute `pve-manager/9.1.1/42dba46cf33dac83` est parsée en **« Proxmox VE 9.1.1 »** (helper `pveVersionLabel` — le champ `version` du snapshot est la valeur brute de `pveversion`). Contenu aligné en haut (`content-start`).
- **`CapacityBody`** + `CapacityRow` : 3 barres used vs capacité (CPU en **cœurs** — pas de fréquence collectée ; Mémoire + Stockage rootfs en octets), tons `usageSeverity` (seuils `overcommit.json`).
- **i18n** : `node.capacity.*` (10 clés) + `node.hostDetails.*` (10 clés) fr/en.

### Fichiers modifiés
- `packages/shared/src/system-metrics.ts` (`NodeHardwareRow`/`NodeHardwareResponse`) · `index.ts` (exports) · `types.ts` (`NodeHealth` + rootfs) · `health.test.ts` (rootfs dans `okNode`) · `i18n/{fr,en}.ts` (`node.capacity.*` + `node.hostDetails.*`)
- `packages/server/src/core/poller.ts` (mapping rootfs) · `modules/nodesensors/system-routes.ts` (`GET /api/node-hardware` + `HW_CACHE_TTL_MS` + `strOrNull` + `hwCache`) · `system-routes.test.ts` (+2 tests)
- `packages/web/src/core/api/apiClient.ts` (`fetchNodeHardware`) · `plugins/hypervision_v4/components/node-widgets.tsx` (`CapacityRow`/`CapacityBody`/`HostDetailsBody`/`pveVersionLabel` + `nodeDefaultLayout`) · `pages/node.tsx` (imports, `hwRows`/`hwRow` + effet 60 s, 2 defs catalogue, `hwRow` en deps)
- `deploiement/60-telegraf-nodes.sh` (script hw-info section 5d + `[[inputs.exec]]` + écho dry-run)

### Pièges rencontrés (corrigés — ne pas réintroduire)
| Piège | Cause / fix |
|---|---|
| `health.test.ts` cassé par les champs `NodeHealth` requis ajoutés | `okNode` complété (`rootfsUsedBytes`/`rootfsTotalBytes`) — même pattern que les ajouts `cpus`/`mem*`/`loadavg` du jalon multi-cluster |
| **Aucune table `exec` n'existait** (`node_hardware` ET les préexistantes `dm_names`/`net_if_mac` absentes de `SHOW TABLES` depuis le 13/11) malgré un Telegraf actif | **Format line protocol incorrect des 3 scripts `exec`** : `mesure tag="v" champ=1i` (espace après la mesure + tags quoted) — InfluxDB 3 Core lit `key="v"` comme un **champ string** pas un tag → ligne invalide (« Found trailing content » / « No fields were provided »), échec **silencieux** côté Telegraf. Fix : format canonique `mesure,tag=v,tag=v champ=1i` (virgule après la mesure, tags **non quoted**, valeurs échappées `\` `,` `=` espace via `esc()`) — identique au helper `buildLine`/`escapeTag` du poller. Validé en direct (write_lp + relecture). **Corrige aussi** vm-diskio (`dm_names`) + vm-net (`net_if_mac`) qui tournaient en `noMapping`. |

### À faire côté utilisateur
- **Re-déploiement `deploiement/60-telegraf-nodes.sh` sur les nœuds Proxmox requis** (idempotent) pour activer la collecte hw-info **et** réparer les tables `exec` préexistantes (`dm_names`/`net_if_mac`) — le fix line protocol est dans le script. Tant que l'agent n'est pas (re)déployé, les modèles s'affichent « — » (comportement attendu et validé).

### Vérifications effectuées
- `pnpm typecheck` (shared+server+web) + `pnpm test` (**shared 303, server 217** = 520) + `vite build` (bundle `index-CIWliVAZ.js`) : OK.
- Playwright : login test-admin, page `/e/proxmox/n/proxmox` — 2 widgets présents et bien positionnés (après KPIs, avant table VMs), **0 erreur console** ; Détails hôte (IP 192.168.1.80, ● en ligne, Uptime 4h, Cœurs 24, NIC 13, VMs 7, « Proxmox VE 9.1.1 », modèles « — ») + Capacité (CPU 6.3/24 cœurs, Mémoire 34.7/126 Go, Stockage 13.9/93.9 Go, barres teintées).

### Docs
- `skills/hypervision/SKILL.md` (2 widgets nœud + endpoint) ; `skills/node-sensors/SKILL.md` (`/api/node-hardware` + script hw-info).

## ✅ Fait — Vue d'ensemble production multi-clusters : sélecteur de cluster sur les graphiques 7 j + matrice nœuds tous clusters (hypervision_v4) (livré, validé Playwright — **commité**)

> **2026-11-19** — La vue d'ensemble (`/`, hypervision_v4) est adaptée à la production **multi-clusters multi-nœuds** : les 3 graphiques 7 j agrégés perdaient leur sens (moyenne de clusters hétérogènes — la ligne « allocation 150 % » agrégée ne correspond à aucun cluster réel). Deux ajouts, **100 % frontend** (zéro nouvelle API, zéro changement serveur), implémentés **en place dans `hypervision_v4`** (dérogation à la règle `_vN`).

### Périmètre (arbitrage utilisateur)
- Question posée : « dans vue d'ensemble, je ne sais pas si ces informations sont utiles, car en production il faudra gérer plusieurs vrais clusters avec des multi-nœuds » (capture des 3 graphiques 7 j agrégés). Choix utilisateur : **A + C (recommandé)** — A : sélecteur de cluster sur les 3 graphiques 7 j ; C : carte matrice nœuds tous clusters. Non retenu : B (graphiques retirés du layout par défaut), A seul, C seul.

### A — Sélecteur de cluster sur les graphiques 7 j
- `Select` (ui/input) dans l'**en-tête de page** (à côté de `WidgetToolbar`), label `overview.cluster` — options « Tous les clusters » (`'all'`) + un item par endpoint. État **page** `resEndpointId` (non persisté — user-config ne stocke que le layout) ; `resEp = eps.find(...)` → **fallback auto** « Tous » si l'endpoint disparaît.
- `resKpis = resEp ? (resEp.snapshot?.kpis ?? null) : kpis` → les 3 widgets `res-*` passent `endpointId` + `kpis` à `ResourceChartBody` : courbes (`/api/metrics?endpoint=<id>` déjà supportée), valeur courante (slot `extra`) et ligne d'allocation suivent le cluster.
- `ResourceChartBody.kpis` devient **optionnel** : cluster sans snapshot → pas de valeur courante / pas de ligne d'allocation, couleur neutre (jamais de valeur inventée).
- **Les KPIs restent agrégés** (par design — le sélecteur ne pilote que les 3 graphiques 7 j).

### C — Matrice nœuds tous clusters
- `components/node-matrix-card.tsx` → `NodeMatrixBody` : une ligne par nœud, **groupés par cluster** (triés par nom, nom du cluster sur la 1re ligne du groupe), colonnes Cluster · Nœud (lien `/e/:endpointId/n/:nodeId`) · État (● en ligne / badge crit hors ligne) · CPU · RAM · Disque (teintes `usageSeverity` — seuils `overcommit.json`) · VMs (en marche/total depuis `snapshot.vms` filtrées par nœud). Hors ligne → « — ». `overflow-y-auto` (50+ nœuds en production). **Données : snapshot WS uniquement** (`NodeHealth` + `VmSummary`) — zéro requête supplémentaire.
- Widget `nodes-matrix` (w12 h4, minW 6, minH 3) **dans `overviewDefaultLayout` à y5** (après la rangée KPIs — la vue « qui chauffe en ce moment ») ; `sys-nodes`/`temp-nodes`/endpoints/alertes/table décalés de 4. User existant → ajout en bas par le merge.

### Fichiers modifiés
- `packages/shared/src/i18n/{fr,en}.ts` (`overview.allClusters`, `overview.cluster`, `overview.nodesMatrix{,.hint,.none}`)
- `packages/web/src/plugins/hypervision_v4/components/node-matrix-card.tsx` (nouveau — `NodeMatrixBody`)
- `packages/web/src/plugins/hypervision_v4/components/resource-chart.tsx` (`kpis` optionnel)
- `packages/web/src/plugins/hypervision_v4/pages/overview.tsx` (état `resEndpointId` + `Select` en-tête, `resEp`/`resKpis` dérivés, catalogue `res-*` + `nodes-matrix`, `overviewDefaultLayout` y5)

### Vérifications effectuées
- `pnpm --filter @prox4u/shared build` + restart serveur + typecheck web + `vite build` (bundle `index-Dv12jOqv.js`) : OK.
- Tests : **shared 303, server 217** = 520 (inchangé — pas de suite de tests web).
- Playwright (2 endpoints, 3 nœuds) : sélecteur présent (3 options) ; bascule ClusterProxmox → valeurs courantes = celles du cluster (CPU 1 %/RAM 10 %/Disque 98 % = table endpoints) + courbes du cluster (disque 98 % rouge, allocation 42 % CPU/20 % RAM au lieu de l'agrégat 150 %) ; retour « Tous » → agrégat ; matrice : 3 lignes groupées (nom de cluster sur 1re ligne du groupe), teintes (89 % disque ProxSite1 warn), VMs 6/7·0/1·0/1, clic → `/e/proxmox/n/proxmox` ; 0 erreur console.

### Docs
- `skills/hypervision/SKILL.md` (§11.7 — sélecteur de cluster + matrice nœuds, frontmatter mis à jour).

## ✅ Fait — Capacity planning par élément (page cluster) + « Capacité du cluster » dans le détail VM (livré, validé Playwright — **commité**)

> **2026-11-19** — Le graphe de capacité de la page cluster traçait **CPU + RAM + disque ensemble** (3 lignes historiques + 3 projections + 3 badges) — illisible en production. Ajout de **3 graphiques par élément** (un par métrique), **100 % frontend** (zéro nouvelle API — `CapacityResponse` déjà chargée par `loadHeavy`), implémentés **en place dans `hypervision_v4`** (dérogation à la règle `_vN`) + réemploi dans le détail VM.

### Périmètre (arbitrage utilisateur)
- Question posée : « pour la vue d'ensemble du cluster proxmox, il faut du capacity planning dans un graphique séparé. Actuellement il y a un graphique avec cpu/ram/disk. On garde le graphique avec les 3 éléments, mais on crée un graphique capacity planning par élément. Idem pour la vue résumé des VM, il faudra ces 3 graphiques. » Clarifications : « vue résumé des VM » = **détail d'une VM, onglet Résumé** (vm-view_v4) ; les 3 graphiques montrent la **capacity planning du cluster** (endpoint de la VM), pas l'usage propre de la VM.

### Partie 1 — Page cluster : 3 graphiques par élément
- `CapacityChartBody` (`hypervision_v4/components/capacity-chart.tsx`) reçoit une prop **`metric?: CapacityMetric`** : **absente** → les 3 combinées (comportement **inchangé** — le widget `capacity` du layout par défaut reste tel quel) ; **présente** → **UNE seule métrique** (1 série historique + 1 projection en pointillés, 1 couleur, pas de légende, 1 badge + pente).
- **3 nouveaux widgets** `capacity-cpu` / `capacity-ram` / `capacity-disk` (w4 h3, minW 3, minH 2) au catalogue `endpoint.tsx` — **pas dans `DEFAULT_LAYOUT`** (pattern `metrics-cpu/ram/net`) : nouvel user → bibliothèque ; user existant → ajoutés en bas par le merge.

### Partie 2 — Détail VM : section « Capacité du cluster » (onglet Résumé)
- `vm-view_v4/components/vm-detail.tsx` : section pleine largeur sous les panneaux vSphere — **3 `CapacityChartBody`** (prop `metric`) en grille `md:grid-cols-3`.
- Données : `fetchCapacity(endpointId)` (capacity **au niveau cluster**) avec **cache module** (`capacityCache` Map, `CAPACITY_TTL_MS` 5 min) via le hook `useClusterCapacity` → pas de re-fetch en changeant de VM.
- **Réemploi cross-plugin** : import **statique** de `CapacityChartBody` depuis `../../hypervision_v4/components/capacity-chart` — nouvelle direction d'import (l'existant était hypervision_v4 → vm-view_v4), pas de cycle de modules, bundlé au build.

### Fichiers modifiés
- `packages/shared/src/i18n/{fr,en}.ts` (`capacity.titleCpu/titleRam/titleDisk`, `vm.sum.capacity{,.hint}`)
- `packages/web/src/plugins/hypervision_v4/components/capacity-chart.tsx` (prop `metric`)
- `packages/web/src/plugins/hypervision_v4/pages/endpoint.tsx` (+ 3 widgets `capacity-cpu/ram/disk`)
- `packages/web/src/plugins/vm-view_v4/components/vm-detail.tsx` (imports + `useClusterCapacity` + section Résumé)

### Vérifications effectuées
- `pnpm --filter @prox4u/shared build` + restart serveur + typecheck web + `vite build` (bundle `index-7C2_GKJC.js`) : OK.
- Tests : **shared 303, server 217** = 520 (inchangé — pas de suite de tests web).
- Playwright : page cluster `/e/proxmox` — 3 widgets dans la grille (ajoutés en bas par le merge, user existant), chacun **1 série + 1 projection + 1 badge** (CPU « à 90 % dans ~49 j » pente +1.38 %/j, RAM « tendance stable » pente −0.59 %/j, Disque « à 90 % dans ~280 j » pente +0.21 %/j), widget combiné inchangé ; détail VM (LXC #103) — section « Capacité du cluster » dans le Résumé avec les 3 graphiques (données du cluster) ; 0 erreur console.

### Docs
- `skills/hypervision/SKILL.md` (§11.8 — capacity par élément + réemploi, frontmatter mis à jour).
- `skills/vm-inventory/SKILL.md` (§11 — section « Capacité du cluster » du détail VM, frontmatter mis à jour).

## ✅ Fait — Graphiques personnalisables PARTOUT : Résumé VM + drill-down stockage + historique capteurs (livré, validé Playwright — **commité**)

> **2026-11-19** — « dans le module vue VM, il faut aussi la bibliothèque des graphiques, et pouvoir déplacer, redimensionner, ajouter et supprimer des graphiques. Pour faire simple, partout où il y a des graphiques il faut pouvoir les personnaliser. Et surtout, sauvegarder les emplacements quand l'utilisateur se reconnecte. » → extension du socle `core/widgets` (grille `WidgetGridLayout` + bibliothèque + persistance `/api/user-config`) à **3 nouvelles surfaces**, chacune avec **drag/resize/retirer (→ bibliothèque)/réinsérer/Réinitialiser** et **persistance par compte** (survit à la reconnexion).

### Fondations shared — 3 nouvelles clés de page `user-config`
- `packages/shared/src/user-config.ts` : `UserConfigPage` + **`vmSummary`** (scope `endpointId/vmid`) / **`storageView`** (scope `endpointId/datastore`) / **`sensorHistory`** (scope = `historyTargetKey` : capteur `node/chip/feature`, disque `node/device`) + type `ScopedPage` + refactor `getScopePage` (lookup `config.pages[page]` au lieu de la ternaire imbriquée) + `parseUserConfig` (les 3 clés dans la boucle de validation). **Zéro modif serveur** (il importe `parseUserConfig` du shared — rebuild shared suffit).
- i18n : `storage.drilldown.vms` (fr « VMs hébergées » / en « Hosted VMs »).
- Tests : **2 nouveaux** (`user-config.test.ts` — round-trip + isolation des scopes + parse) → **shared 305** (était 303).

### Partie 1 — Détail VM : onglet Résumé en grille personnalisable (vm-view_v4)
- `vm-detail.tsx` : **tout l'onglet Résumé** (7 panneaux vSphere + section capacité) → grille `WidgetGridLayout` avec **10 widgets** : `vm-os` / `vm-details` / `vm-hardware` / `vm-interfaces` / `vm-usage` / `vm-related` / `vm-info` (7 panneaux) + `capacity-cpu` / `capacity-ram` / `capacity-disk` (3 `CapacityChartBody` réemployés de `hypervision_v4`).
- `Panel` (carte + titre) remplacé par **`PanelBody`** (wrapper `<dl>` pour la validité des `<dt>`/`<dd>` de `Row` — le frame de widget fournit la carte + titre + handle de drag + retirer).
- Scope **`vmSummary « endpointId/vmid »`** (vmid stable au renommage). Layout par défaut = 3 colonnes de panneaux (w4 h3) + rangée capacité (w4 h4). Page `vmSummary`.

### Partie 2 — Stockage : drill-down datastore en grille personnalisable
- `storage-inventory.tsx` : `DatastorePanels` (2 panneaux côte à côte) **découpé** en `OccupancyChartBody` (graphe, `h-full`) + `CapacityPanelBody` (badge jours/pente) + `VmListBody` (table + « Afficher plus », param `total` pour le compteur shown/total) + **`DatastoreDrilldownGrid`** (3 widgets : `storage-occupancy` w8 h3 / `storage-capacity` w4 h3 / `storage-vms` w12 h5). `VmDrilldown` = `<td colSpan={10}>` contenant la grille.
- Scope **`storageView « endpointId/datastore »`**. Page `storageView`.

### Partie 3 — Capteurs : historique en widget redimensionnable (node-sensors)
- `history-dialog.tsx` : la fenêtre « Historique des valeurs » (modal, 1 graphe) → le graphe est un **widget unique** `sensor-history-chart` (w12 h6, minH 4) **redimensionnable** (drag du coin `se-resize`) + toolbar (bibliothèque + Réinitialiser). Le corps gère les états chargement (Skeleton) / erreur / vide / graphe. `HistoryChart` passe de `h-72` fixe à **`h-full`** (le `ResizeObserver` de `useEChart` gère le resize RGL). Le sélecteur de période (31 j / 1 an) + l'en-tête (identité + dernière mesure) restent **hors grille** (en-tête du modal).
- Scope **`sensorHistory` = `historyTargetKey`** (capteur : `sensorKey` = `node/chip/feature` ; disque SMART : `node/device`). Page `sensorHistory`.

### Fichiers modifiés
- `packages/shared/src/user-config.ts` (+ 3 clés de page, `ScopedPage`, `parseUserConfig`) · `user-config.test.ts` (+ 2 tests) · `i18n/{fr,en}.ts` (`storage.drilldown.vms`)
- `packages/web/src/plugins/vm-view_v4/components/vm-detail.tsx` (Partie 1)
- `packages/web/src/plugins/storage/components/storage-inventory.tsx` (Partie 2)
- `packages/web/src/plugins/node-sensors/components/history-dialog.tsx` (Partie 3)

### Vérifications effectuées
- `pnpm --filter @prox4u/shared build` + restart serveur + typecheck web + `vite build` (bundle `index-DIiwS2Zw.js`) : OK.
- Tests : **shared 305 (+2), server 217**.
- **Playwright Partie 1** (détail VM LXC #103) : 10 widgets rendus, bibliothèque Affichés 10/Bibliothèque 0, retirer « Objets liés » (→ bibliothèque, 9 affichés) + réinsérer (10), **drag** (vm-os x=0→4 sauvegardé), **reset** (10 widgets, entrée config supprimée), **persistance** (`vmSummary["proxmox/103"]` dans `/api/user-config`) + **persistance à la reconnexion** (rechargement → 9 widgets conservés), 0 erreur console.
- **Playwright Partie 2** (drill-down `local-lvm` Proxmox) : grille 3 widgets (Occupation + ligne d'allocation 10 % + projection, Capacity planning « à 90 % dans ~1360 j », VMs hébergées 3 VMs), toolbar, bibliothèque Affichés 3/Bibliothèque 0, retirer « Capacity planning » (→ bibliothèque, 2 affichés) + réinsérer (3), **drag** (storage-occupancy x=0→3 sauvegardé), **reset** (3 widgets, entrée supprimée), **persistance** (`storageView["proxmox/local-lvm"]`) + **persistance à la reconnexion**, 0 erreur console.
- **Playwright Partie 3** (historique disque SMART `proxmox/nvme0n1` + capteur `proxmox/nvme-pci-d200/sensor_1`) : widget graphe rendu (courbe température + `markLine` seuils), toolbar, **redimensionnement** (h=6→9 sauvegardé), **reset** (entrée supprimée), **persistance** (`sensorHistory["proxmox/nvme0n1"]`) + **persistance à la reconnexion** (rechargement → h=9 conservé), 0 erreur console.

### Docs
- `skills/vm-inventory/SKILL.md` (§12 — Résumé en grille personnalisable, frontmatter mis à jour).
- `skills/storage/SKILL.md` (§4 — drill-down en grille personnalisable, frontmatter mis à jour).
- `skills/node-sensors/SKILL.md` (§3.2/§5 — historique en widget redimensionnable, frontmatter mis à jour).

## ✅ Fait — Bibliothèque de graphiques pour le détail NŒUD Proxmox : Résumé nœud en grille + capacity planning niveau nœud (livré, validé Playwright — **commité**)

> **2026-11-19** — « je veux aussi une bibliothèque de graphiques pour un nœud proxmox. Pour faire simple, comme pour une VM, pour la liste des graphiques avec les capacités planning. » → extension du socle `core/widgets` (grille `WidgetGridLayout` + bibliothèque + persistance `/api/user-config`) à l'**onglet Résumé du détail nœud** (`vm-view_v4`), avec un **capacity planning au NIVEAU NŒUD** (nouvel endpoint serveur) — arbitrage utilisateur : niveau nœud (pas cluster) + 4 KPIs + 3 capacity planning.

### Serveur — nouvel endpoint `GET /api/node-capacity?endpoint=&node=` (capacity planning niveau nœud)
- `packages/server/src/modules/dashboard/routes.ts` : `computeNodeCapacity` (calqué sur `computeCapacity` du cluster mais **filtré sur un seul nœud** — pas d'agrégation cross-nœuds) :
  - **InfluxDB** (primaire) : `node_metrics` `WHERE node='…' AND clusterFilter`, `date_bin(1 day)`, `GROUP BY t` → `dailyByNode` **réutilisé tel quel** (filtré sur un nœud = moyenne journalière de ce nœud). **disk = rootfs du nœud** (`disk_pct`) — pas de surcharge `storage_metrics` (concept stockage VM du cluster). `buildForecast` (shared, réutilisé — ≥7 j sinon `insufficientData`).
  - **Repli RRD** : `getRrddata('node')` → `nodeDailyFromRrd` (cpu ×100, mem/memTotal, rootfs/rootfsTotal, moyenne journalière nœud unique). Nœud absent/offline → tout `insufficientData`.
  - **Fonctions pures exportées + testées** : `nodeCapacityFromDaily(days, source)` (construit la `CapacityResponse` — 3 `buildForecast`) + `nodeDailyFromRrd(points, node)`.
  - **Route** : résolution endpoint (404) + **validation du nœud** (`getNodes()` — 404 si inconnu) + param `node` requis (400) + cache `nodeCapacityCache` clé `${ep.id}/${node}` (5 min). Renvoie **`CapacityResponse`** (même forme que le cluster → `CapacityChartBody` réemployé tel quel). Échappement `sqlQuote(nodeName)`.
- Tests : **7 nouveaux** (`routes.test.ts` — `nodeCapacityFromDaily` : 3 prévisions + source, <7 j → insufficientData, vide ; `nodeDailyFromRrd` : conversion cpu/ram/disk, moyenne journalière + tri, null ignorées, capacité nulle) → **server 224** (était 217).

### Shared — nouvelle clé de page `nodeSummary`
- `packages/shared/src/user-config.ts` : `UserConfigPage` + **`nodeSummary`** (scope `endpointId/nomDuNœud`) + champ `pages.nodeSummary` + `parseUserConfig` (clé dans la boucle) + commentaire de scopes (⚠️ renommage de nœud → layout à zéro, même arbitrage que `nodeView`). **Zéro modif serveur** (import `parseUserConfig`).
- Tests : **2 nouveaux** (`user-config.test.ts` — round-trip + isolation vis-à-vis de `nodeView` + parse) → **shared 307** (était 305).

### Web — `node-detail.tsx` : onglet Résumé en grille personnalisable (vm-view_v4)
- `node-detail.tsx` : **tout l'onglet Résumé** (4 `StatCard`) → grille `WidgetGridLayout` avec **7 widgets** : `kpi-cpu` / `kpi-ram` / `kpi-disk` / `kpi-load` (corps = **`KpiBody`** : grand chiffre + sous-texte + `Progress` teinte overcommit — le frame fournit la carte + titre + handle + retirer) + `capacity-cpu` / `capacity-ram` / `capacity-disk` (3 `CapacityChartBody` réemployés de `hypervision_v4`).
- **Nouveau hook `useNodeCapacity(endpointId, nodeName)`** (cache module `nodeCapacityCache` Map, `NODE_CAPACITY_TTL_MS` 5 min) → `fetchNodeCapacity` (`/api/node-capacity?endpoint=&node=`) ajouté dans `apiClient.ts`.
- Scope **`nodeSummary « endpointId/nomDuNœud »`** (⚠️ renommage de nœud → layout à zéro). Layout par défaut = rangée 4 KPIs (w3 h2) + rangée 3 capacity (w4 h4). Page `nodeSummary`.
- `StatCard` (icône + label + carte) supprimée — remplacée par `KpiBody` (le frame de widget fournit la carte + le titre).

### Fichiers modifiés
- `packages/server/src/modules/dashboard/routes.ts` (+ `computeNodeCapacity`, `nodeCapacityFromDaily`, `nodeDailyFromRrd`, route `/api/node-capacity`, `nodeCapacityCache`) · `routes.test.ts` (+ 7 tests)
- `packages/shared/src/user-config.ts` (+ `nodeSummary`) · `user-config.test.ts` (+ 2 tests)
- `packages/web/src/core/api/apiClient.ts` (+ `fetchNodeCapacity`)
- `packages/web/src/plugins/vm-view_v4/components/node-detail.tsx` (Résumé → grille 7 widgets + `useNodeCapacity` + `KpiBody`)

### Vérifications effectuées
- `pnpm --filter @prox4u/shared build` + restart serveur + typecheck serveur/web + `vite build` (bundle `index-Cg8JLtgd.js`) : OK.
- Tests : **shared 307 (+2), server 224 (+7)**.
- **API** (session test-admin) : `/api/node-capacity?endpoint=proxmox&node=proxmox` → `source: influx`, cpu daysTo90=48 pente 1.387, disk (rootfs) 14.9 %, ram daysTo90=null (stable) ; nœud inconnu → **404**, param `node` manquant → **400**, endpoint inconnu → **404**.
- **Playwright** (nœud `proxmox`) : 7 widgets rendus (4 KPIs + 3 capacity avec données réelles : CPU « à 90 % dans ~48 j, pente +1.39 %/j », RAM « tendance stable », Disque rootfs « ~1467 j »), bibliothèque Affichés 7/Bibliothèque 0, retirer « Capacity planning — RAM » (→ bibliothèque, 6 affichés) + réinsérer (7), **drag** (kpi-cpu déplacé, reflow, sauvegardé), **reset** (7 widgets, scope supprimé, `endpointView` préservé), **persistance** (`nodeSummary["proxmox/proxmox"]` dans `/api/user-config`) + **persistance à la reconnexion** (rechargement → layout dragué conservé), 0 erreur console.

### Docs
- `skills/vm-inventory/SKILL.md` (§13 — Résumé nœud en grille + §13.1 endpoint `/api/node-capacity`, frontmatter mis à jour).
- `skills/api/SKILL.md` (ligne `/api/node-capacity` + frontmatter mis à jour).

## ✅ Fait — P3 Module « Audit / best-practices » — Phase 1 : 2ᵉ score de configuration (livré, validé E2E)

> **2026-11-20** — P3 (GitHub issue #6, label `feature`) : un **2ᵉ score** (configuration) en complément du health score (ressources). La plupart des checks ProxMenux sont faisables via l'API PVE avec les données déjà collectées. **Phase 1 livrée** : moteur d'audit + 7 checks API + page « Audit » + score sur vue d'ensemble/détail endpoint + constats cliquables. Phases 2/3 (checks API supplémentaires + checks agent Telegraf) à venir.

### Architecture (décision « Option A »)
- **Moteur pur** `packages/shared/src/audit.ts` : types + 7 checks + `runAudit` + score déterministe `100 − Σ pénalités` (crit −10 / warn −5 / info −1, borné [0,100]) + libellés (≥80 Conforme · 50–79 À améliorer · <50 À revoir). **35 tests** (`audit.test.ts`).
- **Calcul par le poller** : l'audit est calculé à chaque tick dans `pollEndpoint` et posé dans le **snapshot WS** (`DashboardSnapshot.audit`) — la page `/audit`, la colonne overview et le widget endpoint le lisent **en direct, zéro API**. Les ponts (`bridge_without_ports`) viennent de `getNetwork()` mis en **cache 5 min** (`AUDIT_NETWORK_TTL_MS`, `networkCache`, `getAuditBridges`).
- **Route `GET /api/audit`** : sert le snapshot (`snapshot.audit`) — aucune logique de calcul dupliquée, signature `(app, poller)`.

### Checks Phase 1 (7)
| Check | Sévérité | Cible |
|---|---|---|
| `guests.qemu_without_agent` | crit | VM (QEMU en marche, agent inactif) |
| `guests.privileged_containers` | warn | VM (LXC privilégié) |
| `guests.cpu_host_type` | info | VM (QEMU sans `cpu=host`) |
| `network.bridge_without_ports` | warn | nœud (pont sans port physique) |
| `storage.thin_pool_overprovisioning` | warn/crit | stockage (pool thin sur-alloué) |
| `system.memory_overcommit` | warn/crit | nœud (RAM sur-allouée) |
| `system.node_version_mismatch` | info | cluster (versions PVE hétérogènes) |

### Cibles cliquables
- `AuditTarget {kind: vm|node|storage|cluster, endpointId, node?, vmid?, storage?, label}` ; deep-links : VM → `/vms?tree=<ep>/<node>&vm=<vmid>`, nœud → `/e/:ep/n/:node`, stockage → `/storage`, cluster → `/e/:ep`.

### Données étendues
- **Config VM** : `unprivileged` (LXC `c.unprivileged !== 0 && !== '0'`) + `cpuHost` (QEMU `c.cpu === 'host'`) sur `VmConfigInfo`/`PveVmResource`/`VmSummary` (cache config 1 h, `fetchVmConfig` + jointure `getResources`).

### Web
- **Plugin `audit` v1** : `plugins/audit/{index.ts, pages/audit.tsx}` — page `/audit` (menu order 75, icône ShieldCheck) : sélecteur d'endpoint, carte score (grand chiffre + badge + Progress + compteurs + checks passés), constats groupés par sévérité, chaque constat cliquable. Flag `USE_PLUGIN_AUDIT` (features.ts) + enregistrement (plugins.ts).
- **Vue d'ensemble** (hypervision_v4) : **colonne « Audit »** dans le tableau endpoints (score coloré ≥80 ok / 50–79 warn / <50 crit).
- **Détail endpoint** (hypervision_v4) : **widget « Score de configuration »** (jauge ECharts + liste constats) — `components/audit-gauge.tsx` + catalogue `endpoint.tsx` + `ENDPOINT_DEFAULT_LAYOUT` (y19, **pas** dans `DEFAULT_LAYOUT` store/layout → pas de slot vide sur les pages legacy v1/v2/v3).

### Visibilité du module
- `audit` ajouté à `DEFAULT_MODULES` (shared/auth.ts, globallyEnabled) + réconciliation l'ajoute au `data/auth.json` au chargement ; **visibilité = autorisés ∩ sélectionnés** → `audit` ajouté aux `userModules` de test-admin (`u_a06630b1584d`).

### i18n
- `nav.audit` + `audit.*` (title, score, scoreDesc, scoreCol, label.*, findings.*, severity.*, finding.* par check, empty, noData, endpoint, openTarget, checksPassed) fr/en.

### Fichiers
- `packages/shared/src/audit.ts` (+ `audit.test.ts`, 35 tests) · `types.ts` (unprivileged/cpuHost + `audit` dans snapshot) · `index.ts` (exports dont `AuditEndpointResult`/`AuditAllResponse`) · `auth.ts` (`DEFAULT_MODULES` +audit) · `i18n/{fr,en}.ts`
- `packages/server/src/core/prox4u-client.ts` (`fetchVmConfig` unprivileged/cpuHost + jointure) · `core/poller.ts` (`getAuditBridges` + `networkCache` + `runAudit` dans `pollEndpoint` + `audit` dans le snapshot) · `modules/audit/{index.ts,routes.ts}` · `modules/index.ts` (enregistrement) · `modules/auth/store.test.ts` (4 assertions liste modules +audit)
- `packages/web/src/plugins/audit/{index.ts,pages/audit.tsx}` · `core/config/features.ts` (USE_PLUGIN_AUDIT) · `core/plugin/plugins.ts` · `plugins/hypervision_v4/pages/{overview.tsx,endpoint.tsx}` · `plugins/hypervision_v4/components/audit-gauge.tsx`
- `data/auth.json` (module audit catalogue + userModules test-admin)

### Vérifications effectuées
- `pnpm --filter @prox4u/shared build` + typecheck (shared+server+web) + `vite build` : OK.
- **Tests** : **shared 366** (331 + 35 audit), **server 240** (dont 4 assertions auth/store mises à jour) — tous verts.
- **API live** : `/api/audit` → proxmox score **87** (2 warn + 3 info, Conforme), clusterproxmox score **98** (2 info, Conforme) ; scores exacts (87 = 100 − 2×5 − 3×1 ; 98 = 100 − 2×1).
- **Snapshot WS** : `audit` présent dans `/api/dashboard` (les 2 endpoints).
- **Constats réels** (pas de faux positifs) : pont `nfs` sans port (pont NFS volontaire → warn), RAM 120,3/125,6 Go → ratio 1,06 (warn) ; `vmbr0` (avec `nic2`) non flagué.
- **Playwright E2E** : login test-admin → `/audit` rendu (score 87 Conforme + badges + constats) ; clic cible VM « Centreon » → `/vms?tree=proxmox/proxmox&vm=106` (détail VM ouvert) ; colonne « Audit » dans le tableau overview (`hasAudit: true`) ; widget audit dans le détail endpoint (jauge 87 + Conforme + constats).

### Pièges rencontrés (corrigés — ne pas réintroduire)
| Piège | Cause / fix |
|---|---|
| TS2307 « Cannot find module '@proxmox/shared' » | Le package s'appelle **`@prox4u/shared`** (pas `@proxmox/shared`) — 45 usages serveur / 205 web. Écrire le bon specifier. |
| `/audit` → redirection `/profile` | Un module est visible s'il est **autorisé** (globallyEnabled OU groupe) **ET sélectionné** dans les `userModules` de l'user. Nouveau module → ajouter à `DEFAULT_MODULES` (réconciliation au chargement) **+** aux `userModules` de l'user (sinon `ModuleRoute` redirige `/profile`). |
| `AuditEndpointResult`/`AuditAllResponse` absents du dist | Ajouter les types à l'export `index.ts` du shared + **rebuild shared** (consommé via dist tsup). |

### Docs
- `MONITORING-ACTIONS.md` §P3 mis à jour (`[~]`, Phase 1 cochée, phasage documenté).
- Skills à mettre à jour : `general` (module audit + `/api/audit`), `monitoring-proxmenux` (module d'audit livré), `hypervision` (colonne Audit overview + widget endpoint) ; éventuellement un skill `audit` dédié.

### À suivre (Phases 2/3)
- **Phase 2 — checks API supplémentaires** : `autostart`, `stuck_snapshots`, `replication_state`, `bond_members`, `zfs_arc_max`.
- **Phase 3 — checks agent (via Telegraf)** : `disk_errors`, `disk_service_life`, `failed_units`, `pending_reboot`, `security_updates`.

## ✅ Fait — Administration : fiabiliser la création user/groupe + clarifier les droits (livré, validé E2E)

> **2026-11-20** — Analyse de la gestion des droits (rôles/groupes/modules) + de la création
> user/groupe, déclenchée par un échec de création d'utilisateur (« L'opération a échoué, veuillez
> réessayer ») dans *Administration → Utilisateurs*. Diagnostic : le mdp saisi ne respectait pas la
> politique (≥8 + lettre + chiffre) → 400 `weak-*` côté serveur, mais le formulaire n'avait **aucune
> validation client** et le `catch` ne spécialisait que `username-exists` → message **générique**
> illisible. Quatre corrections livrées.

### Fixes
- **A — Erreurs précises + validation client du mdp** (`user-manager.tsx`) : miroir `validatePassword`
  (≥8 + lettre + chiffre) avant l'appel + **mapping `ApiError.code` → i18n précis**
  (`weak-no-digit` → « …doit contenir au moins un chiffre », `invalid-username`,
  `missing-display-name`, `username-exists`) au lieu de `admin.error.generic` ; **aide sous le champ
  mdp** (« ≥ 8 caractères, au moins une lettre et un chiffre »).
- **B — Nouvel user ≠ menu vide** (`store.createUser` + route) : pré-sélection par défaut dans
  `userModules` de **tous les modules activés globalement** (param `moduleIds` optionnel pour
  l'écraser) — sinon `visibleVersionIds = ∅` (autorisés ∩ sélectionnés) → menu vide + toutes les
  routes redirigées vers `/profile` au 1ᵉʳ login.
- **C — Sémantique des groupes** (`group-manager.tsx` + i18n) : **bandeau d'aide** rappelant que les
  groupes **n'ajoutent que, ne restreignent pas** (un module reste visible par tous tant qu'il est
  `globallyEnabled` ; pour le restreindre : désactiver le toggle global dans le Catalogue PUIS
  l'attribuer au groupe). C'était le point d'opacité : le groupe « Auditeurs » n'avait **aucun effet**
  car `groupModules` était vide et tout était globalement activé.
- **D — Éditeur de groupe** (`group-manager.tsx` + `store.saveGroup` + `PUT /api/admin/groups/:id`) :
  affichage des **noms** des modules (pas les ids bruts) + **sauvegarde atomique** (nom + description
  + membres + modules en UNE écriture — le web n'appelle plus 3 endpoints séquentiels, plus d'état
  partiel si un appel échoue).

### Fichiers
- `packages/server/src/modules/auth/store.ts` (`createUser` + `moduleIds`, `saveGroup`) + `store.test.ts` (+5 tests) · `routes.ts` (`moduleIds` dans `POST /api/admin/users`, `PUT /api/admin/groups/:id`)
- `packages/web/src/components/admin/user-manager.tsx` (validation + mapping erreurs + aide) · `group-manager.tsx` (bandeau + noms + save atomique) · `lib/auth-api.ts` (`saveGroup`, `moduleIds`) · `pages/admin/index.tsx` (prop `modules` id+nom)
- `packages/shared/src/i18n/{fr,en}.ts` (`admin.users.password.hint`, `admin.users.error.{invalid-username,missing-display-name}`, `admin.groups.{hint,error.exists}`)

### Vérifications
- Typecheck (shared/server/web) + `vite build` OK. **Tests : shared 366, server 245** (+5) — tous verts.
- **API live** : mdp sans chiffre → `400 weak-no-digit` ; mdp valide → `201` + **13 modules pré-sélectionnés** ; `PUT /api/admin/groups/:id` → `200` (nom+membres+modules persistés) / nom en double → `409 group-name-exists`.
- **Playwright E2E** : login test-admin → création avec mdp sans chiffre → message **précis** « Le mot de passe doit contenir au moins un chiffre » (pas le générique) ; mdp valide → user créé (groupe Auditeurs, badge « Mdp à changer ») ; onglet Groupes → bandeau d'aide + **noms** des modules.

### Docs
- Skill `general` §11 (auth) : pré-sélection modules à la création, endpoint atomique `saveGroup`, UX admin (erreurs précises + sémantique groupes + noms de modules).

## ✅ Fait — Issue #2 : validation de la gestion des utilisateurs + compléments (journal d'audit, import/export) (livré, validé E2E)

> **2026-11-20** — Clôture de la **GitHub issue #2 « Gestion des utilisateurs — validation et compléments »**. Deux parties : (1) **validation** de l'existant (7 checks), (2) **compléments** — périmètre arrêté avec l'utilisateur : **journal d'audit des actions admin** + **import/export users + groupes + gestion des graphiques** (layouts `data/user-configs`).

### Partie 1 — Validation de l'existant (7 checks PASS)
Validés **curl + Playwright** avec les comptes de test `test-admin`/`test-user` (jamais `admin`/`jerome`) :
1. **Cycle complet** : création user (rôle/groupes/modules) → login → visibilité modules → changement mdp → verrouillage/déverrouillage ✓
2. **Rôles** : `admin` (200 sur `/api/admin/*`) vs `user` (403) — refus côté guard ✓
3. **Groupes** : affectation → héritage modules ; retrait → perte d'accès ✓
4. **Catalogue** : activation par version (`<famille>_vN`), `globallyEnabled`, réconciliation au boot ✓
5. **`mustChangePassword`** : forcé à la création, levé au changement, imposé au login ✓
6. **Throttle login** : 429 après 5 échecs + session TTL 12 h + expiration ✓
7. **Auto-modification interdite** : bouton désactivé + refus serveur `self-modification` ✓

### Partie 2A — Journal d'audit des actions admin
Trace chaque action d'administration (création/modif user, groupes, catalogue, reset mdp, import/export).
- **Stockage** : JSONL **append-only** `data/admin-audit.jsonl` (chmod 600, plafond **20 000** entrées injectable, rétention par rotation) — entrée `{t, actor{id,username}, action, target?, details?}` ; **jamais les mots de passe** (seule l'action + métadonnées).
- **12 actions** : `user.create/update/reset-password`, `group.create/update/delete/members/modules`, `module.toggle`, `catalog.sync` (uniquement si `created>0`), `backup.import/export`.
- **Serveur** : `modules/auth/admin-audit.ts` (`AdminAuditStore` — append-only = pas de read-modify-write, erreur d'écriture → warning sans faire échouer l'action) + hook `audit(req, …)` dans `routes.ts` (acteur = `req.authUser`) + `AuthContext.audit` (`runtime.ts`).
- **Lecture** : `GET /api/admin/audit?limit=&offset=&action=&actor=` (rôle admin) — pagination/filtre = fonction pure **`pageAuditEntries`** (shared, 9 tests) : plus récentes d'abord, `offset` depuis la plus récente.
- **Web** : onglet **« Journal »** dans Administration (`components/admin/audit-log.tsx`) — filtres action/acteur, pagination 50/page, export CSV.
- **Shared** : `admin-audit.ts` (types + `ADMIN_AUDIT_ACTIONS` + `pageAuditEntries`).

### Partie 2B — Import/export admin (users + groupes + configs de graphiques)
Export/restore de l'administration (users + groupes + **layouts de grilles par user**).
- **Bundle** `{version:1, exportedAt, auth:AuthFile, userConfigs:{<userId>:UserConfig|null}}` — contient les **hashes argon2id** (fichier sensible) + les layouts `data/user-configs`.
- **`GET /api/admin/export`** (rôle admin) : bundle = `auth.store.data` + `userConfigs` de tous les users (via `ctx.userConfig.load`).
- **`POST /api/admin/import`** (rôle admin) : **400 `bad-bundle`** si invalide ; l'import est une **FUSION par username/nom** (pas un remplacement total) : users matchés par `username` (upsert — l'id local + `createdAt` conservés), groupes par `name` (upsert), modules = `globallyEnabled` du bundle appliqué **aux modules locaux seulement** (le catalogue reste du ressort du code/réconciliation), tables de jointure = **union (bundle remappé ∪ local) dédupliquée** (rien n'est perdu) ; les comptes/groupes **locaux absents du bundle sont conservés**. Configs de graphiques : réécrites en **remappant les clés via `userMap`** (`null` = jamais personnalisé → local non touché).
- **Fonctions pures** (shared, testées) : `parseBackupBundle` (validation/normalisation → null, 5 tests) + `mergeBackupBundle` (9 tests).
- **Serveur** : `store.replaceState(next)` (persistance atomique de l'état fusionné) ; **`AppContext.userConfig`** = `UserConfigStore` créé dans `index.ts` et **partagé** (module userconfig + routes import/export).
- **Web** : onglet **« Sauvegarde »** dans Administration (`components/admin/backup-manager.tsx`) — Exporter (téléchargement du bundle) / Importer (upload → panneau de confirmation → import) + messages de résultat.

### Fichiers
- `packages/shared/src/admin-audit.ts` (+ `admin-audit.test.ts`, 9 tests) · `admin-backup.ts` (+ `admin-backup.test.ts`, 14 tests) · `i18n/{fr,en}.ts` (`admin.tab.audit`, `admin.audit.*`, `admin.tab.backup`, `admin.backup.*`)
- `packages/server/src/modules/auth/admin-audit.ts` (+ `admin-audit.test.ts`, 7 tests) · `store.ts` (`replaceState`) · `routes.ts` (hook `audit` + `GET /api/admin/audit` + `GET /api/admin/export` + `POST /api/admin/import`) · `runtime.ts` (`AuthContext.audit`)
- `packages/server/src/core/poller.ts` (`AppContext.userConfig`) · `core/config.ts` (`auditFile`) · `index.ts` (construction `AdminAuditStore` + `UserConfigStore`) · `modules/userconfig/index.ts` (consomme `ctx.userConfig`)
- `packages/web/src/components/admin/audit-log.tsx` · `backup-manager.tsx` · `pages/admin/index.tsx` (onglets « Journal » + « Sauvegarde ») · `lib/auth-api.ts` (`exportBackup`/`importBackup`)

### Vérifications effectuées
- **Tests** : **shared 389** (dont 9 admin-audit + 14 admin-backup), **server 252** (dont 7 admin-audit) — tous verts. Typecheck (shared/server/web) + `vite build` OK.
- **API E2E (curl)** : export (5 users/3 groupes/14 modules/2 userConfigs/hashes) · import bundle modifié (1 user créé/5 maj/1 groupe créé/3 maj/2 configs restaurées) · 400 `bad-bundle` (bundle invalide) · 403 non-admin · reset→restauration user-config (fichier supprimé puis réécrit, 2710 octets identiques) · journal `backup.export`/`backup.import` tracés.
- **Playwright E2E** : onglet « Journal » (filtres + libellés FR) · onglet « Sauvegarde » — Exporter (« Bundle exporté : 5 utilisateur(s), 3 groupe(s). ») + Importer (upload → confirmation → « Import terminé : … 2 config(s) de graphiques restaurée(s). »).
- **Nettoyage** : artefacts d'import (importtest/GroupeImport/rename test-user) supprimés ; état propre (5 users, 3 groupes, Auditeurs `groupModules` intacts).

### Docs
- Skill `general` §11 : rapport de validation issue #2 (7 checks) + bullet journal d'audit + bullet import/export + note `AppContext.userConfig` partagé.
- GitHub issue #2 : commentaire de clôture + state=closed.

## ✅ Fait — PRA multi-sites niveau 3 : PRA global cross-endpoints (livré, validé E2E)

> **2026-11-20** — Complément du PRA par endpoint (bascule N-1 intra-cluster) : un **PRA global**
> — si un **bâtiment (site)** tombe, les **autres sites de TOUS les clusters** (tous les endpoints)
> peuvent absorber. Détail complet : **skill `hypervision` §11.12** + flux **skill `general` §4.1**.

### Sémantique (validée utilisateur)
- **PRA seulement si nœuds répartis** : « les clusters mono-nœud ou sur le même site, non pas de
  PRA. Seule les clusters avec des nœuds répartis sont dans le PRA » → condition **≥ 2 sites avec
  ≥ 1 nœud présent**, sinon `na`.
- **Stockage ISO** : « le stockage pour le PRA doit être iso d'un site à l'autre » → **prérequis
  documenté** (hint du widget), **pas de flag de config**.

### Implémentation
- **shared** (`pra.ts`) : `computePra` += `multiSite` (≥ 2 sites avec nœuds présents),
  `unmappedNodes[]` (orphelins), `SitePra.nodes[]` (mapping visible). `types.ts` :
  `MultiDashboardSnapshot.globalPra: PraReport | null` (requis), `PraReport.unmappedNodes?`,
  `SitePra.nodes`.
- **server** (`core/poller.ts`) : `computeGlobalPra()` à chaque `tick()` — agrège nœuds/VMs de
  **tous** les endpoints (`lastNodes`/`lastVms`), topologie cross-endpoints, **ids de sites
  préfixés par endpoint** (`clusterproxmox/ProxSite1`, noms de bâtiments intacts) → poussé dans
  `MultiDashboardSnapshot.globalPra` (WS).
- **web** (hypervision_v4) : widget **`pra-global`** (w12 h4) au catalogue + dans
  `overviewDefaultLayout` ; `PraPanelBody` **enrichi** (badge endpoint, ligne nœuds, encart
  orphelins) — réemployé par le PRA par endpoint (détail cluster, inchangé).
- **i18n** : `pra.globalTitle` / `pra.globalHint` / `pra.nodes` / `pra.unmapped` (fr/en).

### Fichiers
- `packages/shared/src/pra.ts` · `pra.test.ts` (+4) · `types.ts` · `i18n/fr.ts` · `i18n/en.ts`
- `packages/server/src/core/poller.ts` · `poller.test.ts` (nouveau, +3) · `ws-hub.test.ts`
- `packages/web/src/plugins/hypervision_v4/pages/overview.tsx` · `components/pra-panel.tsx`

### Vérifications effectuées
- **Tests** : shared **393** + server **255** verts, web typecheck OK.
- **API** `/api/dashboard` → `globalPra` : `globalSeverity: crit`, `unmappedNodes: []`, sites
  `proxmox/site-principal` **700 % crit** (49c/120G, cap 7c/34G), `clusterproxmox/proxsite1`
  **75 % warn**, `clusterproxmox/proxsite2` **66,7 % ok**.
- **UI** (vue d'ensemble v4) : widget `pra-global` — badge « Bascule à risque » + 3 lignes sites
  (700 %/75 %/67 %) + badge endpoint + ligne nœuds + VMs concernées + encart orphelins masqué.
- **PRA par endpoint inchangé** : proxmox (1 site) → `na` ; clusterproxmox (2 sites) → 75 %/67 %
  (capacité libre intra-cluster 17.1G, ≠ global 22.4G).

### Piège rencontré (corrigé — ne pas réintroduire)
- **Widget « invisible » au 1er E2E** : le widget `pra-global` (et `nodes-matrix`/`temp-nodes`)
  n'apparaissait pas → la page rendue était la **v2** (12 widgets), pas la v4. Cause : le module
  `hypervision_v4` est **globalement activé** mais **non sélectionné** par le compte de test dans
  « Mon profil → Modules » → `visibleVersionIds` (autorisées ∩ sélectionnées) l'excluait → la
  route `/` (canonique v4) retombait sur la 1ʳᵉ version visible (v2). **Fix** : sélectionner
  `hypervision_v4` (PUT `/api/auth/preferences`) → la v4 se rend et le widget apparaît. Le widget
  est une fonctionnalité **v4** : visible seulement si l'user a sélectionné `hypervision_v4`.

### Docs
 - Skill `hypervision` §11.12 (widget `pra-global`, sémantique, calcul serveur, E2E) + description.
 - Skill `general` §4.1 (flux PRA global dans le poller).
 - GitHub issue #11 (PRA multi-sites) : **clôturée 2026-11-22** — commentaire « PRA global livré » + commentaire de clôture (code terminé ; `sites.json` = config par déploiement, documentée via `sites.example.json` + guide `DEPLOY.md` §6 — commit `ff598c9`).

## ✅ Fait — Gérer les limites InfluxDB 3 Core (cible 500 VMs 24/7) — P1–P5 (livré, tests verts)

> **2026-11-23** (commit `24ef3bc`) — Plan : `docs/plan-limites-influxdb3.md` (tâches cochées).
> InfluxDB 3 Core = **single-node**, **pas de compaction** (le compactor est Enterprise) → le nombre
> de fichiers Parquet croît linéairement ; `--query-file-limit=10000` (≈ 69 j/table) est le levier.
> Cinq livraisons pour **gérer** (pas subir) les limites à 500 VMs 24/7, **zéro nouvelle dépendance**
> Node (le Parquet vient de l'API InfluxDB, header `Accept`).

### Implémentation
- **P1 — Backpressure d'écriture** (`core/influx.ts`) : file dimensionnée `INFLUX_QUEUE_MAX`
  (défaut **20 000** — tient ~15 ticks de 500 VMs, plus de débordement/abandon sur un pic), batch
  `INFLUX_FLUSH_MAX_LINES` (défaut 1 000), compteurs monotones `enqueued/flushed/dropped/
  failedBatches/lastDropAt/lastErrorAt` + `getStats()`, dead-letter borné `INFLUX_FLUSH_MAX_RETRIES`
  (défaut 3 lots consécutifs en échec → `dropped` au lieu de ré-enfiler indéfiniment).
- **P2 — Requêtes long terme chunkées** (`core/influx.ts` `querySqlChunked(db, buildSql, from, to)`) :
  découpe `[from, to)` en tranches `INFLUX_QUERY_CHUNK_DAYS` (défaut **30 j** = 4 320 fichiers
  < 10 000), concatène (tranches disjointes), tranche « table absente » ignorée. Appliqué à
  `mergedTempBuckets` (consolidated `year` = 365 j) → la vue « 1 an » capteurs/SMART remarche
  au-delà de ~69 j.
- **P4 — Auto-monitoring** : route `GET /api/influxdb` (module `modules/influxdb/` — la UI est dans
  le § module ci-dessous), `getServerInfo()` (version défensive), stats requête (latence + dernier
  error), `fileEstimate` (estimation fichiers vs `INFLUX_QUERY_FILE_LIMIT` → `headroom` ok/warn/crit),
  self-telemetry `influxdb_self` (1 ligne/tick dans `raw`), alertes `influxdb-write-drops` /
  `influxdb-file-headroom` / `influxdb-down` (+ i18n fr/en).
- **P5 — Archivage** (`core/influx-archiver.ts`, pattern consolidateur) : timer
  `INFLUX_ARCHIVE_INTERVAL` (défaut 6 h), export CSV `consolidated` `[lastArchivedTs,
  now - INFLUX_ARCHIVE_AGE]` (défaut 90 j) → `data/influx-archive/<table>-<YYYY-MM-DD>.csv`
  (1 fichier/table/jour), état `data/archive-state.json` (tmp+rename, n'avance que si succès → reprise).
- **Env** (`.env.example` + `DEPLOY.md` §InfluxDB) : `INFLUX_QUEUE_MAX`, `INFLUX_FLUSH_MAX_LINES`,
  `INFLUX_FLUSH_MAX_RETRIES`, `INFLUX_QUERY_CHUNK_DAYS`, `INFLUX_QUERY_FILE_LIMIT`, `INFLUX_ARCHIVE_*`.

### Fichiers
- `packages/server/src/core/influx.ts` (P1/P2/P4) · `influx-archiver.ts` (P5, nouveau) · `config.ts`
  (env) · `poller.ts` (self-telemetry + `influxAlerts`) · `modules/influxdb/routes.ts` (P4, nouveau) ·
  `modules/dashboard/routes.ts` (`/api/health` section `influx`) · `modules/nodesensors/routes.ts`
  (P2 chunké) · `index.ts` (module + archiver) · `i18n/{fr,en}.ts` (alertes)
- Tests : `influx.test.ts` · `influx-archiver.test.ts` · `modules/influxdb/routes.test.ts` ·
  `poller.test.ts`
- `docs/plan-limites-influxdb3.md` (plan, tâches cochées) · `deploiement/DEPLOY.md` (+ `.en.md`) ·
  `.env.example`

### Vérifications effectuées
- **Tests** : P1 (débordement file, dead-letter, compteurs) · P2 (découpage, concat, tranche
  « table absente » ignorée) · P4 (route enabled/désactivé + headroom) · P5 (export CSV 1/table/jour,
  table absente ignorée, erreur → état figé, reprise) — tous verts.
- **P2 validé partiellement** (2026-11-27, GitHub #17) : vue 1 an capteur (656 pts) + SMART (727 pts)
  OK sur 21 j de données (chunking 13 tranches, 0 erreur) ; la concaténation multi-chunks avec données
  > 69 j reste à re-tester quand le parc aura > 69 j (~14/01/2027).

---

## ✅ Fait — Module « InfluxDB 3 Core » : widget vue d'ensemble + page /influxdb + actions (livré, validé E2E navigateur)

> **2026-11-23** — Vision + action sur la base de métriques : **widget « InfluxDB 3 Core »**
> sur la vue d'ensemble v4 (badge live + KPIs + mini-graphe 24 h) + **page `/influxdb`**
> (KPIs, 4 graphiques 24h/7j/30j, bases, archivage, 7 actions). Lecture ouverte à tous ;
> **actions réservées** aux groupes `INFLUX_ACTION_GROUPS` (défaut `Administrateurs,Exploitations`,
> rôle admin passe toujours). RFC : `docs/plan-module-influxdb.md` (tâches cochées).
> Détail : skill `api` (§ /api/influxdb) + skill `hypervision` (§ widget influxdb).

### Implémentation
- **server** : `multi.influx: InfluxStatus | null` dans le snapshot WS (poller `computeInfluxStatus()`
  — compteurs écriture + headroom fichiers + ping 60 s **fire-and-forget**, `null` si désactivé/mock) ;
  `GET /api/influxdb` (canAct + archive) · `GET /api/influxdb/history?range=24h|7d|30d`
  (buckets 5min/15min/1h, cache 5 min) · 7 `POST /api/influxdb/actions/*` (flush, archive
  run/reset, export, database recreate/drop, table drop) + audit `influxdb.action` ;
  guard `groupIds` + 403 `influx-actions-group` ; `INFLUX_ACTION_GROUPS` (env, doc `.env.example`
  + `DEPLOY.md`).
- **web** : plugin `influxdb` (page + 5 composants : kpi-row, history-charts, databases-card,
  archive-card, actions-panel) · widget `influxdb` hypervision_v4 (`influxdb-card.tsx`,
  **dans `overviewDefaultLayout`** — ligne w12 h4 après `pra-global`) · `plugins.ts` +
  `FEATURES.USE_PLUGIN_INFLUXDB` + `ModuleDef influxdb` (DEFAULT_MODULES) · i18n fr/en
  (60 clés `influxdb.*`).
- **Types** : `InfluxHistoryRange/Point/Response` + `InfluxStatus` dans `shared/types.ts`.

### Fichiers
- `packages/server/src/modules/influxdb/` (routes.ts + routes.test.ts) · `core/influx.ts`
  (dropDatabase/dropTable) · `core/influx-archiver.ts` (runNow/resetState/exportTable/getState)
  · `core/poller.ts` (computeInfluxStatus) · `modules/auth/guard.ts` (groupIds) · `index.ts`
- `packages/web/src/plugins/influxdb/` · `plugins/hypervision_v4/components/influxdb-card.tsx`
  · `pages/overview.tsx` (widget + default layout) · `core/api/apiClient.ts` (postInfluxAction)
- `packages/shared/src/types.ts` · `i18n/fr.ts` · `i18n/en.ts` · `docs/plan-module-influxdb.md`

### Vérifications effectuées (E2E navigateur, compte test-admin — 2026-11-23)
- **Tests** : server **305** verts (dont 32 module influxdb), web typecheck + build OK.
- **Widget overview** : badge 🟢 (ping) + KPIs live (file 21, abandonnées 0, headroom OK)
  + mini-graphe 24 h (courbe visible) + clic → `/influxdb`.
- **Page /influxdb** : KPIs (État « En ligne », latence, headroom 4320/10000) + 4 graphiques
  + sélecteur 24h/7j/30j + **tableau 4 bases** (`_internal`/`consolidated`/`proxmox`/`raw`)
  + archivage (borne, fichiers, dossier) + 7 boutons actions (visibles — rôle admin).
- **Actions** : `flush` ✓ · `export CSV` ✓ (1105 lignes `node_metrics` vérifiées sur disque) ·
  `archive/run` ✓ (borne avancée, 0 fichier = aucune donnée > 90 j — correct) · dialogs
  de confirmation destructifs ✓ — toutes loggées `influxdb.action` dans `data/admin-audit.jsonl`.
- **Layout par défaut** : après « Réinitialiser la disposition », le widget apparaît à sa
  position par défaut (après PRA global) — validé screenshot.

### Pièges rencontrés (corrigés — ne pas réintroduire)
- **Serveur tsx sans `--watch`** : le serveur dev (`npm exec tsx src/index.ts`) ne recharge
  PAS le code — après un commit serveur, **redémarrer** sinon le snapshot sert l'ancien code
  (c'est ce qui causait le widget « InfluxDB désactivé » alors qu'`INFLUX_TOKEN` était posé).
- **Module visible = autorisés ∩ préférences** (`ModuleRoute` → `visibleModuleIds`) : un module
  `globallyEnabled` n'est **pas** auto-sélectionné dans les préférences d'un user existant →
  route `/influxdb` redirige vers `/profile` tant qu'on ne coche pas le module dans
  « Mon profil → Modules » (même piège que `hypervision_v4`, § PRA global ci-dessus).
- **Build Vite en cache** : `pnpm --filter @prox4u/web build` a servi un bundle **ancien**
  (hash identique) malgré la modif source → `rm -rf dist node_modules/.vite` avant rebuild.
- **2 bugs corrigés pendant la validation** (commit `94a2cdc`) :
  1. `listDatabases()` : `GET /api/v3/configure/database` exige `?format=json` (400 sinon) et
     renvoie la clé **`iox::database`** (pas `db`/`name`) → `databases: []` affichait « Aucune
     base » alors qu'InfluxDB était en ligne.
  2. `postInfluxAction()` : `Content-Type: application/json` posé même **sans body** → Fastify
     rejetait (`FST_ERR_CTP_EMPTY_JSON_BODY`, 400) sur flush/archive → Content-Type conditionnel
     (pattern `request()` d'`auth-api.ts`).

### Backlog (issues GitHub — voir § Suivi des tâches)
- **Clôturées 2026-11-27** : **#15** Parquet · **#16** Version « — » + Rétention · **#17** tests
  restants (P2 vue 1 an + `influxAlerts()`) · **#19** P3 calculateur de dimensionnement
  (voir § ci-dessous).
- **Ouvertes** : **#14** Enterprise (stratégique) · **#18** sharding multi-endpoints (stratégique).

---

## ✅ Fait — Export CSV ZIP + sauvegarde/restauration de bases InfluxDB (livré, validé E2E)

> **2026-11-25** (commits `5ca76ab`/`24401c7`/`963bcb0` export, `d702af0`/`03125e9` backup/restore) —
> prolonge le module /influxdb : l'export devient un **ZIP téléchargeable** (multi-tables, zéro
> stockage disque) et on ajoute la **sauvegarde/restauration de bases** (ZIP + manifeste).
> Détail : skill `api` (§ /api/influxdb) + notice docs FR/EN + `DEPLOY.md` §Sauvegarde.

### Implémentation
- **Export CSV multi-tables → ZIP** : `POST /api/influxdb/actions/export` (liste de tables dynamique
  — `GET /api/influxdb/tables?db=`) + `GET /api/influxdb/actions/download` (téléchargement direct du
  ZIP, **zéro écriture disque** — streaming en mémoire). 1 CSV/table.
- **Sauvegarde de bases** : `POST /api/influxdb/actions/database/backup` → `backupDatabase()`
  (`influx-archiver.ts`) : **ZIP** (1 CSV/table + `manifest.json` : db, createdAt, tables, rows) dans
  `INFLUX_BACKUP_DIR` (défaut `data/influx-backups/`). `GET /api/influxdb/backups` → `listBackups()`
  (manifestes lus, tri décroissant, non-backup ignoré).
- **Restauration** : `POST /api/influxdb/actions/database/restore` → `restoreBackup(file)` :
  `createDatabase` + `createTable` + réécriture line-protocol (champ absent → `skipped`), basename +
  pattern fixe `backup-[\w.-]+\.zip` (pas de path traversal). **Drop avec sauvegarde** :
  `database/drop` accepte `backup: true` → sauvegarde OBLIGATOIRE (doit réussir) avant le drop.
- **Étape de validation** avant exécution des actions destructives (commit `abe06c1`).
- **i18n** fr/en + **DEPLOY.md** (§Sauvegarde : `data/influx-backups/` + `data/influx-archive/`) +
  `.env.example` (`INFLUX_BACKUP_DIR`).

### Fichiers
- `packages/server/src/core/influx-archiver.ts` (`backupDatabase`/`restoreBackup`/`listBackups`) ·
  `influx-archiver.test.ts` (+5 tests : backup ZIP, listBackups, restore round-trip, champ absent
  skipped, fichier absent) · `modules/influxdb/routes.ts` (routes backup/restore/backups + download)
  · `routes.test.ts` · `config.ts` (`INFLUX_BACKUP_DIR`)
- `packages/web/src/plugins/influxdb/` (export ZIP + backup/restore dans actions-panel) ·
  `core/api/apiClient.ts` · `i18n/{fr,en}.ts`
- `deploiement/DEPLOY.md` (+ `.en.md`) · `.env.example` · `docs/` (notice sauvegarde/restauration FR/EN)

### Vérifications effectuées
- **Tests** : backup ZIP (1 CSV/table + manifeste), listBackups (tri + non-backup ignoré + dossier
  absent → []), restore round-trip (createDatabase + createTable + line-protocol), champ absent →
  skipped, fichier absent → « backup not found » — verts.
- **E2E** : ZIP de test `data/influx-backups/backup-proxmox-2026-11-25-184123.zip` (28 M) créé et
  **conservé** (jamais supprimé).

---

## ✅ Fait — Itération issues InfluxDB GitHub #16 / #17 / #15 / #19 (livrées, clôturées 2026-11-27)

> **2026-11-27** — 4 issues traitées séquentiellement (commits `c09b734` → `d3a1d64` → `97ee4a6` →
> `6dfcc12`), chacune validée en prod puis clôturée sur GitHub avec commentaire précis. 825 tests verts.

### #16 — Affichage honnête de la rétention (commit `c09b734`)
Rétention « — » si inconnue (l'API InfluxDB 3 Core ne l'expose pas sur GET bases) au lieu de
« infinie » trompeuse ; KPI Version « — » si `server-info` indisponible (404). Honnêteté d'affichage.

### #17 — Tests restants (commit `d3a1d64`)
`influxAlerts()` exportée + **10 tests** (`poller.test.ts` : down/drops/file-limit, fenêtres 60 s,
cumul). **P2 vue 1 an validé partiellement** : capteur (656 pts) + SMART (727 pts) OK sur 21 j
(chunking 13 tranches, 0 erreur) ; la concaténation multi-chunks avec données > 69 j reste à
re-tester quand le parc aura > 69 j (~14/01/2027).

### #15 — Export Parquet en option (commit `97ee4a6`)
Parquet **généré par l'API InfluxDB** (header `Accept: application/vnd.apache.parquet`), zéro
dépendance Node. `querySqlRaw`/`querySqlChunkedRaw` (`influx.ts`) + `tableParquet`
(`influx-archiver.ts`) + param `format` sur la route export (400 `bad-format`) + sélecteur
CSV/Parquet web. 1 fichier/tranche de 30 j ; `rows: null` (non compté en Parquet). Gain ×3,2 vs CSV.
+13 tests (378 server).

### #19 — Calculateur de dimensionnement (commit `6dfcc12`)
`computeInfluxSizing` (shared, 12 tests) + CLI `scripts/influx-sizing.mjs` + `GET /api/influxdb/sizing`
(poller `getSizingInput()` + `lastStorages` dans `EndpointState`) + carte « Dimensionnement »
/influxdb + i18n fr/en. Modèle d'écriture = 1 globale + 1/endpoint + 2/nœud + ~3/VM + 1/datastore
par tick ; config requête **indépendante du parc** ; `flushMaxLines = max(1000, roundUp(linesPerTick
×1.5, 100))`, `queueMax = max(20000, roundUp(linesPerTick×10, 1000))` ; tick réel = 5 s. Prod :
8 VMs/1 nœud/4 datastores/2 endpoints/tick 5 s → 33 lignes/tick, 0 warning.

### Piège rencontré (corrigé — ne pas réintroduire)
- **Indentation des listes Markdown dans les notices docs** = **3 espaces** (pas 4) — un edit de
  notice FR a d'abord échoué car l'indentation réelle était 3 espaces.

---

## ✅ Fait — Moteur d'alarmes v2 (hystérésis / suppression / ack) (livré, validé prod, clôturé 2026-11-27)

> **2026-11-27** — GitHub issue **#5** (commit `9daa31c`) : les 3 items restants (le 4ᵉ, « seuils
> Health Score externalisés », l'était déjà — `health.json`, `f3c2aae`). Validé en prod (E2E API)
> puis clôturé sur GitHub avec commentaire précis. 850 tests verts (454 shared + 396 server).

**Contrainte utilisateur (clé)** : « si alarmes ou ok il faut alimenter centreon de trame si ok ou
critique » → les trames NSCA coulent **toujours** aux transitions réelles + heartbeat (Centreon
reflète l'état réel OK/critique). L'anti-flapping est au niveau de la **machine à états**, pas en
coupant les trames.

- **Hystérésis** : `AlarmRule.recoveryThreshold: number | null` (null = seuil de déclenchement,
  rétrocompatible) + `evaluateAlarmHysteresis()` (shared) → `{ trigger, recover, value }` :
  `trigger` = fenêtre entière au-dessus du seuil, `recover` = fenêtre entière repassée du côté
  **sûr** du seuil de récupération → **zone morte** anti-flapping. Validation serveur : pour « > »
  `rec < threshold`, pour « < » `rec > threshold` (sinon 400 `bad-recovery-threshold`).
- **Suppression = durée minimale de firing** : `AlarmRule.suppressSeconds` (0 = off) — une fois en
  alarme, la règle ne récupère qu'après `now − lastAlarmAt ≥ suppressSeconds` (`minFiringElapsed`).
- **Ack = marqueur (ne coupe pas les trames) + auto-résolution** : `acknowledgedAt`/`acknowledgedBy`
  posés par `POST /api/alarms/rules/:id/ack` (username via `req.authUser`), retirés par `/unack` ;
  **la récupération (firing→ok, trame code 0) réinitialise l'ack**. `registerAlarmRoutes` reçoit
  `auth: AuthContext` (index.ts passe `ctx.auth`).
- **Store** : migration v2 dans `init()` (règles existantes → défauts `recoveryThreshold null` /
  `suppressSeconds 0` / ack null + persistance si modifié).
- **Web** : colonne « Alarme » (badge état + badge « ✓ user » si ack, tri par sévérité), cellule
  seuil « · récup X », bouton Ack/Undo2 ; formulaire + champs « Seuil de récupération (hystérésis) »
  et « Durée minimale d'alarme » (minutes) ; i18n fr/en.
- **Tests** : +25 (10 shared `evaluateAlarmHysteresis` dont anti-flapping, 6 engine nouveaux —
  machine à états, 8 routes, 1 store migration). **Total 850** (454 shared + 396 server).
- **Validation prod** (E2E API test-admin) : migration appliquée aux 4 règles existantes, création
  règle hystérésis 90/80 + suppress 300 s, 400 `bad-recovery-threshold`, `/ack`
  (`acknowledgedBy=test-admin`) + `/unack`, engine démarré (tick 15 s, heartbeat + check hôte OK,
  zéro erreur).
- **Validation E2E conditions réelles (Centreon 192.168.1.130, API monitoring)** — sauvegarde avant
  (JSON app + état services Centreon) : **alarme** `ram_pct > 40` (VM 48,6 %) → service **CRITICAL**
  ; **zone morte** (seuil → 55) → **aucune trame**, `lastAlarmAt` invariant, reste CRITICAL ;
  **récupération hystérésis** (récup → 50) → service **OK** « Récupération — … » ; **ack** pendant
  l'alarme → `acknowledgedBy=test-admin` ; **auto-résolution** → ack réinitialisé à la récup ;
  **suppression** `suppressSeconds 120` + condition de récup vraie → toujours en alarme à +65 s,
  récup à +140 s ; **heartbeat OK** à +300 s exact ; **trame de test** `POST /test` visible.
  Nettoyage : 2 règles + 5 services Centreon supprimés (dont 3 orphelins en Pending préexistants :
  `Prox4u-Test`, `Prox4u-Alarm-CPU`, `Prox4u-E2E-Hysteresis`) — il reste les 4 règles/services réels.
- **Écart préexistant (non traité, hors périmètre #5)** : la route DELETE ne retire pas le service
  Centreon (seul `store.deleteRule`) → un service orphelin peut rester sur Centreon après
  suppression d'une règle (comportement antérieur à la v2).

## ✅ Fait — Règles d'alarme capteurs (SMART / température / systemd / ZFS) (livré, validé prod, clôturé 2026-11-27)

> **2026-11-27** — GitHub issue **#4** (commit `e8e8cf8`) : le reste du P0 — règles d'alarme
> capteurs dans le module `centreon-nsca` (5 métriques issues de l'agent Telegraf des nœuds →
> InfluxDB raw). Validé en prod (E2E API, Centreon 192.168.1.130, InfluxDB réel) puis clôturé sur
> GitHub avec commentaire précis. 891 tests verts (475 shared + 416 server).

**Décision de conception (clé)** : les règles capteurs lisent **InfluxDB raw** (agent Telegraf des
nœuds), pas le snapshot du poller → elles fonctionnent **même si l'endpoint PVE est injoignable**.
Le seuil de `sensor_temp_c` est le **seuil effectif** (perso ≤ firmware, onglet « Seuils capteurs »)
— la règle suit l'onglet admin (repli : le seuil de la règle si aucun seuil défini pour le capteur).

- **5 nouvelles métriques** (shared `centreon-nsca.ts`) : `smart_temp_c` / `smart_health` /
  `sensor_temp_c` / `systemd_unit_failed` / `zfs_pool_state` — ajoutées à `NODE_METRICS` +
  `METRIC_SHORT` (SMART-TEMP / SMART-HEALTH / SENSOR-TEMP / SYSTEMD-UNIT / ZFS-POOL).
  `AlarmTarget` étendu : `device?` / `chip?` / `feature?` / `unit?` / `pool?` (toutes les règles
  capteurs visent `kind='node'` + identifiant).
- **Fonctions pures** (shared, testées) : `sensorMetricValue()` (1 = OK / 0 = dégradé /
  null = inconnu — jamais de faux OK : unité inconnue, pool inconnu, SMART healthOk null,
  température SMART 0 °C), `resolveSensorThresholds()` (seuil effectif perso ≤ firmware +
  cohérence hystérésis), `sensorTargetFields()` / `isSensorMetric()` (validation + UI).
- **Source de données** (server) : `nodesensors/data.ts` — `fetchSensorAlarmData(ctx)` (6
  requêtes InfluxDB raw : SMART, capteurs, ZFS ARC, **pools ZFS** (table `zpool`), unités en
  échec, **TOUTES les unités** (sans filtre — distingue « saine » de « inconnue »)), try/catch
  par section. `nodesensors/routes.ts` refactored dessus (page `/api/node-sensors` inchangée).
- **Moteur d'alarmes** : `SensorDataCache` (TTL 60 s — 1 lecture InfluxDB/min partagée par toutes
  les règles capteurs) + injection de `sensorThresholds` (`SensorThresholdStore` partagé via
  `ctx`, créé dans index.ts). Pour les métriques capteurs : valeur depuis InfluxDB, seuil
  effectif, pas de retour anticipé si l'endpoint est injoignable.
- **Pools ZFS** : le plugin zfs de Telegraf ne collecte PAS l'état des pools (ARC + counters I/O
  optionnels uniquement, pas de champ `state`) → nouveau script exec `prox4u-telegraf-zpool.sh`
  (`zpool status -p -H -o name,state` → table `zpool`) dans `deploiement/60-telegraf-nodes.sh`
  (à déployer sur les nœuds).
- **Routes** : validation des cibles capteurs (POST + PATCH — kind=node + identifiant, sinon 400
  `bad-sensor-target` / `fields`), `GET /api/alarms/targets` + section `sensors`
  (smart/sensors/units/pools).
- **Web** : `rule-form.tsx` — sélecteurs capteurs (disque SMART, chip→feature en cascade, unité +
  datalist, pool ZFS), reset au changement métrique/nœud, hint « seuil effectif », label
  `nœud / <identifiant>`, placeholder hôte Centreon = nom du nœud. `nsca-api.ts`
  (`AlarmSensorTargets`, `buildNodeTarget`, `sensorTargetIdentifier`). i18n fr/en.
- **Tests** : +34 (21 shared `sensorMetricValue`/`resolveSensorThresholds`/`sensorTargetFields`,
  7 engine cycles capteurs, 8 routes validation/targets, 5 `data.ts` isolation). **Total 891**
  (475 shared + 416 server).
- **Validation prod** (E2E API test-admin, Centreon 192.168.1.130, InfluxDB réel) :
  **smart_temp_c** cycle complet (nvme0n1 36 °C : seuil 10 → ALARM warn « seuil 10 », seuil 100 →
  RÉCUP « seuil 100 ») ; **sensor_temp_c** **seuil effectif** (amdgpu junction 37 °C : seuil règle
  100, perso 30 → ALARM « seuil effectif 30 », perso 90 → RÉCUP « seuil effectif 90 ») ;
  **systemd_unit_failed** (openipmi.service réellement en échec sur proxmox → ALARM crit, trame
  envoyée, provisioning OK via REST /api/latest) ; **zfs_pool_state** cycle complet (testpool
  DEGRADED → ALARM, ONLINE → RÉCUP — chemin de requête `zpool` validé par écriture manuelle) ;
  **smart_health** (disque healthOk=None → **aucune fausse alarme**). Nettoyage : 5 règles E2E +
  5 services Centreon supprimés (generate + reload poller), config restaurée aux 4 règles
  d'origine ; régression `/api/node-sensors` OK (source influx, 7 SMART / 38 capteurs / 3 ZFS /
  2 unités en échec, 4 seuils perso).
- **Reste** : déployer la nouvelle config Telegraf sur les nœuds (script exec `zpool`,
  `60-telegraf-nodes.sh`) pour l'état réel des pools — en attendant `zfs_pool_state` = « pool
  inconnu » (pas d'échantillon, pas de faux OK).

---

## ✅ Fait — Validation E2E du module « Alarmes & Centreon » sur central réel (clôturé 2026-11-27)

> **2026-11-27** — GitHub issue **#1** (label `validation`) : validation E2E du module
> `centreon-nsca` sur le central Centreon réel (192.168.1.130, Centreon 26.10, poller 1).
> Le périmètre (~80 %) avait déjà été validé par les E2E de #4 (règles capteurs) et #5
> (moteur v2) ; le delta de #1 = **passe UI Playwright** + **check sécurité** + doc/clôture.
> **Pas de CLAPI** (décision user) — le transport REST est le transport validé ; CLAPI reste
> « testé en code seulement » (séquence `clapiProvisionCommands` unitaire).

- **Périmètre validé** (cumul #4/#5/#1, central 192.168.1.130) : NSCA central (192.168.1.130:5668,
  encrypt) + `send_nsca` (binaire + `send_nsca.cfg` auto-généré) · transport **REST v1**
  (`/api/latest/` + `X-AUTH-TOKEN`) : provisioning idempotent (hôte auto-créé si absent, commande
  `check_dummy`, service passif) + `generate`/`reload` poller · poller + hôtes (poller 1) · onglet
  admin « Centreon (NSCA) » · création règle → provisioning · trame réelle visible dans Centreon
  (API monitoring : hôte/service/state/output) · cycle complet alarme→récupération (hystérésis,
  suppression, ack — #5) · trame de test (`POST /test`) · check hôte (`PROCESS_HOST_CHECK_RESULT`)
  · heartbeat OK · tableau des règles (activer/désactiver, Tester, Reprovisionner, supprimer).
- **Passe UI Playwright (#1, 13/13 checks)** — session test-admin, Chromium headless :
  - Login → `/admin` onglet « Centreon (NSCA) » : config affichée, **secrets masqués**
    (2 hints « Fourni via .env »).
  - `/alarms` : tableau des 4 règles réelles.
  - `/alarms/new` : création règle temporaire « UI E2E test » (cible capteur `smart_temp_c`,
    nœud proxmox, disque nvme0n1, > 100, WARNING, hôte proxmox, service auto
    `Prox4u-Alarm-SMART-TEMP-UI_E2E_test`) → **provisioning OK** (récap « Service créé et
    configuré, configuration déployée sur le poller »).
  - Actions tableau sur la règle temporaire : **Tester** (trame envoyée, return code 0 —
    **vérifiée dans Centreon** : hôte proxmox, state OK, output « Prox4u — trame de test
    (check passif NSCA) », last_check frais), **Reprovisionner** (réussi), **Désactiver**
    (active=false via API), **Activer** (active=true), **Supprimer** (règle retirée, dialogue
    confirm).
- **Check sécurité (#1)** : mot de passe NSCA + token REST = **0 occurrence** dans
  `logs/server.log` ; `GET /api/alarms` (session admin) : `clapiPassword` / `restToken` /
  `nsca.password` = `••••••` (masqués), `envSecrets` = booléens (pas de valeurs), aucune valeur
  de secret dans la réponse brute.
- **Nettoyage** : règle « UI E2E test » supprimée (UI) + service Centreon orphelin
  `Prox4u-Alarm-SMART-TEMP-UI_E2E_test` supprimé (REST DELETE + `GET /configuration/
  monitoring-servers/1/generate` + `/reload`) — les 4 règles/services réels intacts
  (CPU_ia-u24 OK, CPU-test WARNING, IP-ia-u24 CRITICAL, RAM_test WARNING).
- **Écart préexistant (non traité en #1) → RÉSOLU en #20** : la route DELETE ne retirait pas le
  service Centreon (seul `store.deleteRule` — cf. #5) → le service orphelin était supprimé
  manuellement via REST. #20 automatise cette suppression avec cohérence Prox4u ↔ Centreon.

---

## ✅ Fait — Suppression cohérente Prox4u ↔ Centreon du service à la suppression d'une règle (clôturé 2026-11-28)

> **2026-11-28** — GitHub issue **#20** (label `enhancement`) : la route `DELETE /api/alarms/rules/:id`
> ne faisait que `store.deleteRule` → le service Centreon restait **orphelin** (nettoyage manuel).
> Fix : supprimer le service Centreon **AVANT** la règle, avec **cohérence maximale** (décision user :
> « supprimer la règle de prox4u et centreon quand Centreon est de nouveau opérationnel ») — la règle
> n'est retirée de Prox4u qu'après succès (`deleted`) ou `not-found` ; si le central est injoignable,
> la règle passe en **« suppression en attente »** et est réessayée **automatiquement**.

- **Suppression du service** (`deleteCenteronService` dans `provision.ts`, selon le transport) :
  - **REST** : `GET /configuration/services?filter[name]=<svc>` (match exact) → absent = `not-found`
    (idempotent, pas de generate/reload) ; présent → `DELETE /configuration/services/{id}` +
    `generate` + `reload` du poller = `deleted` ; exception (réseau/HTTP) = `error`.
  - **CLAPI** : `clapiDeleteCommands` (shared) = `SERVICE -a del` + `POLLERGENERATE` + `CFGMOVE` ;
    échec de la ligne `del` avec message « absent » (heuristic) → `not-found`, sinon `error`.
- **Cohérence** : `deleted`/`not-found` → `store.deleteRule` (réponse `{ ok:true, centreon }`) ;
  `error` → la règle **reste**, marquée `pendingDeletion` (+ `pendingDeletionError`/`pendingDeletionAt`)
  → réponse `{ ok:false, pending:true, centreon:'pending' }` (HTTP 200).
- **Réessai automatique** : `engine.ts` → `retryPendingDeletions(cfg)` dans `tick()` **avant**
  `if (!cfg.enabled) return;` (marche module désactivé) ; **throttle 60 s/règle** (`PENDING_RETRY_MS`) ;
  succès → `deleteRule` + log `SUPPRESSION FINALISÉE` ; échec → erreur + timestamp mis à jour.
  **Réessai manuel** = re-cliquer Supprimer (même route, non throttlé). Auto-réparateur : si le service
  a disparu entre-temps, le prochain essai renvoie `not-found` et la règle est retirée.
- **UI** : badge orange « Suppression en attente » (colonne Alarme, tooltip = dernière erreur) +
  flash dans `doDelete` (`alarm.delete.ok` / `.notFound` / `.pending`). i18n `alarm.confirm.delete`
  mis à jour (« Le service Centreon associé sera supprimé »).
- **Hôte Centreon NON supprimé** (partagé par plusieurs règles) — seul le service part.
- **Migration store #20** : `init()` complète `pendingDeletion false` / `pendingDeletionError null` /
  `pendingDeletionAt null` sur les règles existantes.
- **Découverte API (piège)** : `GET /configuration/services` **ignore** `?name=`/`?host_id=`/
  `?service_description=`/`?search=` — **seul `?filter[name]=` (match exact) filtre**. `provision.ts`
  corrigé (provision + delete) + test de régression (plusieurs services → supprime le bon).
- **Tests** : shared +2 (`clapiDeleteCommands`) · provision +9 (REST deleted/not-found/réseau/token/
  **plusieurs services → le bon** + CLAPI séquence/not-found/erreur/hôte) · store +2 (migration #20 +
  `markPendingDeletion`) · routes 1→4 (DELETE cohérent : deleted/not-found/error→pending/404) ·
  engine +5 (`retryPendingDeletions` : deleted/not-found/throttle/error/pas d'attente).
  **Total 912 tests verts** (477 shared + 435 server) + typecheck (seules erreurs préexistantes
  `nodesensors/data.test.ts`, hors périmètre).
- **Validation E2E central réel (192.168.1.130)** : 3 cas validés — **nominal** (règle créée +
  provisionnée → DELETE → `deleted` → règle + service retirés, 4 services réels intacts) · **idempotent**
  (service supprimé manuellement → DELETE → `not-found` → règle retirée) · **pending** (restUrl → port
  mort → DELETE → `pending` + règle conservée → restUrl restaurée → **~80 s** l'engine réessaie →
  `SUPPRESSION FINALISÉE` → règle + service auto-supprimés). **Passe UI Playwright 5/5** (flash +
  badge « Suppression en attente » + tooltip). Nettoyage : 0 service `E2E20*`, 4 règles/services réels
  intacts, config restaurée.

---

## ✅ Fait — Gestion des orphelins d'hôtes Centreon (clôturé 2026-11-28)

> **2026-11-28** — GitHub issue **#21** (label `enhancement`) : après #20 (le service partait), un
> hôte Centreon **auto-créé par Prox4u** (provisioning REST, hôte absent + IP fournie) restait
> **orphelin** quand la dernière règle qui le ciblait était supprimée (ex. `proxmox`, `ProxSite1`).
> Fix : **cohérence Prox4u ↔ Centreon sur l'hôte** — Prox4u ne supprime un hôte que s'il l'a **créé
> lui-même** (`managedHosts`) **ET** qu'aucune règle ne le cible **ET** qu'il n'a plus **0 service**
> (contrainte user : « uniquement orphelin sur prox4u, car l'administrateur centreon a pu mettre une
> sonde sur centreon sans passer par prox4u »).

- **`managedHosts`** (store, `data/centreon-nsca.json`) : `{ host, pollerId }[]` — hôtes **auto-créés
  par Prox4u** (rempli quand `provisionService` renvoie `hostCreated:true`, REST uniquement — CLAPI
  présume l'hôte existant). `addManagedHost` (idempotent, poller d'origine conservé) /
  `removeManagedHost` / `isManagedHost` / `listManagedHosts`. Migration `init()` : absent → `[]`.
  ⚠ Un hôte créé **à la main** par l'admin n'y figure jamais → **jamais supprimé**.
- **`deleteCenteronHost`** (`provision.ts`) → `deleted`/`not-found`/`error` : REST
  (`GET /configuration/hosts?filter[name]=` → `DELETE /configuration/hosts/{id}` + generate/reload) ;
  CLAPI (`HOST -a del` + `POLLERGENERATE` + `CFGMOVE`, heuristic not-found).
- **`countHostServices`** (`provision.ts`) : l'API ne filtre PAS par hôte (`filter[host_id]` → 500)
  → liste les services (pagination, limite 10/page, `meta.total`) + compte côté client ceux dont
  `hosts[]` contient l'hôte. Hôte absent → 0 ; CLAPI/central down → `null` (conservatif).
- **`tryDeleteOrphanHost`** (`orphan.ts`, nouveau) : les **3 garde-fous cumulés** + suppression —
  partagé par la route DELETE, le réessai engine et le balayage.
- **Flux combiné** : après service supprimé → garde-fous → suppression hôte ; échec hôte → même
  `pendingDeletion` existant (réessai idempotent). Réponse `{ ok, centreon, hostDeleted }`.
- **Balayage périodique** : `engine.ts` → `sweepOrphanHosts` dans `tick()` **avant**
  `if (!cfg.enabled) return;` (tourne module désactivé) ; config `orphanSweepMinutes` (défaut **30**,
  **0 = off**, settable via `PUT /api/alarms/config`, pas exposé UI) ; throttle mémoire
  (`lastOrphanSweep`, court au 1ᵉʳ tick post-startup) ; rattrape les orphelins laissés par un échec.
- **UI/i18n** : `DeleteOutcome.hostDeleted` + flash `alarm.delete.okHost` (« Règle supprimée —
  service et hôte Centreon supprimés (orphelin). ») ; `alarm.confirm.delete` mentionne l'hôte.
- **Découvertes API (pièges)** : `filter[host_id]`/`filter[hosts]`/`filter[host]` → **500** « paramètre
  non autorisé » ; services portent `hosts[]` (`host_id` = null) ; `meta.total` + limite 10/page fixe
  (`page_size` ignoré) ; pas de sous-ressource `/hosts/{id}/services` (404) ; `?name=` ignoré aussi
  pour les hosts (seul `filter[name]` filtre) → `findHostId` corrigé.
- **Tests** : shared +4 (`clapiDeleteHostCommand(s)` + `defaultCenteronConfig`) · provision +16
  (`hostCreated` + `deleteCenteronHost` REST/CLAPI + `countHostServices`) · store +5 (`managedHosts`
  + migration #21 + `orphanSweepMinutes`) · routes +7 (POST `hostCreated`→tracké, DELETE orphelin/
  partagé/sonde admin/pending/non-géré) · engine +9 (réessai combiné + balayage : orphelin/ciblé/
  service restant/désactivé/off/throttle/central down). **Total 954 tests verts** (481 shared + 473
  server) + typecheck (seules erreurs préexistantes `nodesensors/data.test.ts`, hors périmètre).
- **Migration one-shot** : orphelins existants (`proxmox`, `ProxSite1`) ajoutés à `managedHosts` →
  supprimés par le balayage au 1ᵉʳ tick post-restart (2 logs `ORPHAN HOST SUPPRIMÉ`) → `managedHosts=[]`.
- **Validation E2E central réel (192.168.1.130)** : **25/25 checks** — (a) dernière règle → hôte
  supprimé · (b) hôte partagé 1ʳᵉ conserve/2ᵉ supprime · (c) hôte admin non-managed conservé ·
  (d) central down → pending → réessai (~70 s) · (e) balayage `orphanSweepMinutes=1` → orphelin
  supprimé (~45 s) → restauré 30. **Passe UI Playwright 6/6** (confirm mentionne l'orphelin + flash
  « service et hôte supprimés » + hôte absent de Centreon). Nettoyage : 0 hôte `e2e-*`, `ia-u24-01`
  + 3 services intacts, `managedHosts=[]`, config restaurée.

---

## ✅ Fait — Sharding multi-InfluxDB par endpoint — Phase 0 « dormant » (GitHub #18, livré 2026-11-28, tests verts + E2E)

Répartit les métriques sur plusieurs instances InfluxDB quand un seul nœud ne suffit plus
(volume d'écriture, headroom fichiers, performance requêtes). **Phase 0 = code dormant** :
le routeur retombe sur l'instance **globale** tant qu'aucun shard n'est configuré →
**zéro changement de comportement** (prouvé par tests + E2E). L'activation (Phase 1) est
une étape de **déploiement** (instances par endpoint + reconfig Telegraf par nœud).

### `packages/server` — cœur du feature
- **`core/influx-shards.ts`** (NOUVEAU) : `InfluxShardConfig` + `InfluxShardRouter`
  (`forEndpoint`/`all`/`allWithIds`/`hasShards`/`reload`/`stop`, dédup par URL, hot-reload)
  + `InfluxShardStore` (`data/influx-shards.json`, chmod 600, écriture atomique tmp+rename)
  + helpers de routage `shardFor` / `shardClients` / `shardClientsWithIds` /
  `fanOutQuery` / `fanOutQueryChunked` / `dbOf`.
- **`core/influx.ts`** : getter `url` (sert le dédup du routeur).
- **`core/poller.ts`** : `AppContext.influxShards?` + `influxShardStore?` ; `writeInflux`
  routé par `shardFor(ctx, clusterId)` (les métriques API PVE de l'endpoint vont dans son
  shard ; self-telemetry `influxdb_self` reste globale).
- **`index.ts`** : wiring store + router + `ctx` + `ensureInfluxDatabases` par shard +
  `influxShards.stop()` au shutdown.
- **Lectures → `fanOutQuery`** (global + shards, merge, tolérance partiel) : nodesensors
  (`data.ts`, `routes.ts`, `system-routes.ts`), vmview (`routes.ts`, `vm-diskio.ts`,
  `vm-net.ts`), dashboard (`routes.ts`), supervision (`routes.ts`), influxdb (`routes.ts`).
  Solution universelle : correcte (chaque shard = 1 endpoint) **et** complète (les données
  legacy pré-sharding restent dans le global, donc incluses).
- **Consolidator** : `consolidateRange` boucle `shardClients` (chaque instance consolide
  ses propres données, idempotent). **Archiver** : `archiveRange` boucle
  `shardClientsWithIds` ; le global écrit à la racine de `archiveDir`, chaque shard dans
  `/<endpointId>/` (évite les collisions `${table}-${day}.csv`) ; `getState()` récursif.
- **Module `/influxdb`** : `GET /api/influxdb` + champ `shards: InfluxShardHealth[]`
  (ping/version/bases/write/headroom par shard) ; `GET /api/influxdb/tables?shard=`
  (réponse inchangée, rétrocompatible). Actions (flush/archive/export/bases) + `/api/health`
  + history restent **globales** en Phase 0.
- **API admin** : `influxdb/shard-routes.ts` — `GET/POST /api/admin/influx-shards`
  (upsert par endpointId), `DELETE` (tout), `DELETE /:endpointId`, `POST /:endpointId/test`
  (ping, 404 si shard non sauvé). Validation : endpointId connu (404 `unknown-endpoint`),
  url http(s) (400 `bad-url`), slash final normalisé.

### `packages/web` — UI admin
- **`plugins/influxdb/lib/influx-shards-api.ts`** (NOUVEAU) : client API.
- **`components/admin/influx-shards.tsx`** (NOUVEAU) : onglet « Shards InfluxDB » — liste
  des shards + actions (tester/edit/retirer), formulaire d'ajout/édition (endpoint dropdown,
  URL, token, bases, CA), « Tout retirer ». Message dormant si liste vide.
- **`pages/admin/index.tsx`** : onglet + icône Database.
- **i18n** `shared/i18n/{fr,en}.ts` : `admin.tab.influxShards` + `influxShards.*`.

### Vérifications effectuées
- `pnpm typecheck` (server 0 erreur nouvelle, web 0) + `pnpm test` (server **506** = 473 +
  33 nouveaux : `influx-shards.test.ts` 24 + `shard-routes.test.ts` 9 ; shared 481) + `pnpm build` ✓
- **E2E smoke** : `GET /api/influxdb` → `shards: []` (dormant) · CRUD `/api/admin/influx-shards`
  (upsert → shard visible avec santé, ping OK, slash normalisé · 404 endpoint inconnu ·
  400 url invalide · delete → re-dormant + fichier persisté) ✓
- **UI Playwright** : onglet « Shards InfluxDB » rendu, titre + message dormant + bouton
  ajouter, **zéro erreur JS** ✓

### Limitations connues (Phase 1)
- `fanOutQuery` masque le fallback « No field named » par client (ex. `vm_metrics.disk_bytes`)
  — sans impact en dormant (1 client) ; à affiner à l'activation.
- Données legacy pré-sharding dans le global : à l'activation, l'historique d'un endpoint
  shardé est complet (global + shard) tant que le global conserve ses données.

---

## ✅ Fait — P5 : expiration certificats TLS + drift horloge NTP (GitHub #7, clôturée 2026-11-28)

### Périmètre (issue #7, label `feature`)
- **Certificats** : expiration TLS de chaque endpoint/nœud Proxmox API — lue depuis le client
  (certificat présenté, indépendant de l'émetteur : auto-signé PVE, CA interne, Let's Encrypt).
- **Drift NTP** : écart horloge nœud vs serveur — header `Date` des réponses API du nœud
  (précision 1 s → correction +500 ms « milieu de seconde »).

### Implémentation
- **`packages/server/src/core/endpoint-probe.ts`** (NOUVEAU) : `probeTlsCert(url)`
  (`tls.connect` `rejectUnauthorized:false` + `getPeerCertificate` → `daysLeft`/`validTo`/
  sujet/émetteur/`selfSigned`) + `probeNtpDrift(url, authHeader, agent)` (GET léger
  `/cluster/status`, header `Date`, `driftMs = Date.parse(date) + 500 − Date.now()`).
  Les deux sondes **dégradées** : tout échec → `null` (pas de faux positif).
- **`prox4u-client.ts`** : `probeNtpDrift(nodeIp)` (agent + token du client, sonde sur l'IP du
  nœud — pas le failover) · **`data-source.ts`** : `probeNtpDrift?` optionnel (absent des mocks).
- **`poller.ts`** : `getAuditCerts` (sonde par nœud + URL primaire si host ≠ IP nœud, cache
  **30 min** `certCache`) + `getAuditNtpDrift` (par nœud, cache **5 min** `ntpCache`) →
  `AuditInput.certificates`/`ntpDrift` dans `runAudit`.
- **`shared/audit.ts`** : 2 checks — `security.certificate_expiry` (expiré → crit ·
  `< critDays` 7 j → crit · `< warnDays` 30 j → warn ; cible nœud ou cluster) +
  `system.time_synchronisation` (`|drift| ≥ critMs` 5000 → crit · `≥ warnMs` 1000 → warn ;
  cible nœud) + `AuditCert`/`AuditNtpDrift` + `AuditConfig` (+défauts) + `CHECKS`/`CHECKS_META`
  (**19 checks**, `phase: 4` = sondes client P5) · `index.ts` (exports) · i18n fr/en.
- **`config.ts`** : schéma zod des 2 checks (refine `critDays < warnDays`, `critMs > warnMs`).
- **`audit.json` + `audit.example.json`** : 2 entrées (hot-reload).

### Vérifications effectuées
- `pnpm typecheck` : server 0 erreur nouvelle (préexistantes : nodesensors/data.test.ts +
  influx-shards/shard-routes.test.ts) · web 0 · shared 0.
- `pnpm test` : shared **492** (dont 83 `audit.test.ts` = 72 + 11 nouveaux) · server **515**
  (dont 9 `endpoint-probe.test.ts` : serveur TLS local openssl 20 j + serveur HTTP header Date
  contrôlé) ✓
- **E2E cluster réel** : drift horloge nœud PVE ≈ 2,5 s → **warning `time_synchronisation`
  attendu** ; cert PVE (validité 2028) → `certificate_expiry` silencieux.

### Pièges (ne pas réintroduire)
- **Header `Date` précision 1 s** : sans la correction +500 ms, un nœud parfaitement
  synchronisé donnerait un biais systématique ∈ [−1 s, 0] → faux positifs. D'où `warnMs ≥ 1000`.
- **URL primaire = IP d'un nœud** → doublon de certificat : `getAuditCerts` n'ajoute l'URL
  primaire que si son host n'est pas une IP de nœud.
- **`res.body?.cancel()`** : optionnel chaining — si `body` est null, la chaîne entière
  court-circuite (pas de `.catch` sur `undefined`).

---

## ✅ Fait — Acknowledged : écarts connus/acceptés sur l'audit (livré 2026-11-28)

### Périmètre (décision utilisateur)
- Un constat d'audit peut être un **écart volontaire/accepté** (ex. pont NFS sans port
  physique) : un bouton **« Ack »** le retire de la liste des constats **et du score**
  (recalculé par le poller), sans le faire disparaître — section **« Acknowledged »**
  repliable en haut de la carte constats, avec bouton **« Rétablir »** pour le revoir.
- **Décisions** : portée **globale** (partagée, affecte le score commun — pas d'ack par user)
  + action **admin** (guard `/api/admin/*` ; les non-admins voient la section en lecture seule).
  Pas d'expiration (v1) — retrait manuel.

### Implémentation
- **`shared/audit.ts`** : `auditAckKey(finding)` — clé stable `check|kind|endpointId|node|vmid|storage`
  (SANS le message — params variables — SANS le libellé — un renommage ne casse pas l'ack ;
  l'ack suit le check+cible même si la sévérité change) · types `AuditAck`/`AuditAckFinding` ·
  `AuditInput.acknowledged?` · `AuditScore.acknowledged` (additif, rétro-compat) · `runAudit`
  split actifs/ackés : `findings`/`counts`/`score`/`checksPassed` sur les **actifs seuls**
  (un check dont tous les constats sont ackés compte comme passé), clés orphelines ignorées.
- **`server/modules/audit/acks.ts`** (NOUVEAU) : `AuditAckStore` (pattern `SensorThresholdStore`)
  — `data/audit-acks.json` (gitignoré, chmod 600, écriture atomique, fail-fast si corrompu),
  `init/list/has/ack/unack/clear`. Clés orphelines conservées (constat réapparu = re-acké).
- **`server/modules/audit/routes.ts`** : `GET/POST/DELETE /api/admin/audit-acks` (guard admin) —
  POST 404 si la clé ne correspond à aucun constat ACTIF courant · DELETE 404 si non acké ·
  `ackedBy` = `req.authUser.username` (**`guard.ts`** : `authUser` +`username`).
- **`server/core/poller.ts`** : `AppContext.auditAcks?` + `ctx.auditAcks?.list()` → `runAudit`
  à chaque tick · **`index.ts`** : création du store + `ctx.auditAcks`.
- **`web/plugins/audit/`** : `lib/audit-api.ts` (NOUVEAU — `ackAuditFinding`/`unackAuditFinding`)
  + `pages/audit.tsx` — bouton « Ack » par constat (admins), bouton « Acknowledged (N) » en
  tête de carte (section repliable : badge sévérité + message + « par X · date » + « Rétablir »),
  **badge « N ack »** sur le score, **UI optimiste** (`ackedLocal`/`unackedLocal`, rollback si
  l'API échoue, Sets vidés à chaque snapshot WS — réconciliation ≤ 5 s).
- **i18n** fr/en : `audit.ack.*` (9 clés) · **docs** : skill `audit` §7.2 + notice `/docs/audit`.

### Vérifications effectuées
- `pnpm test` : shared **499** (dont 90 `audit.test.ts` = 83 + 7 acknowledged) · server **524**
  (dont 9 `acks.test.ts` : store init/persist/ack idempotent/unack/clear/fail-fast) ✓
- Builds shared/server/web OK · bundle web contient `audit-acks` ✓
- E2E UI : à valider avec l'admin (ack d'un constat → disparaît + score remonte + badge « N ack »
  → section Acknowledged → Rétablir → reparaît).

---

## ✅ Fait — Déploiement git-only : fichiers source ignorés par .gitignore + kit autonome (livré 2026-12-03)

### Périmètre
- **Objectif** : déployer avec **UNIQUEMENT le dépôt git** (pas de tarball). Un test de
  déploiement a révélé des fichiers manquants : 3 fichiers source du web **jamais commités**.
- **Cause racine** : la règle `data/` de `.gitignore` (sans slash initial) matche tout dossier
  nommé `data` à tout niveau → `packages/web/src/core/data/` (3 fichiers, **88 importeurs** :
  `useEndpoint`/`useMulti`/`useOvercommitConfig`, store dashboard, flux WS) était ignoré
  silencieusement → build web en échec sur un clone vierge (TS2307 ×88) → pas d'UI.

### Implémentation
- **`.gitignore`** : `data/` → `/data/` (ancré racine) + commit des 3 fichiers
  (`dashboard.ts`, `use-endpoint.ts`, `use-snapshot-stream.ts`) + suppression du résidu vide
  `packages/data/`.
- **`deploiement/25-build.sh`** (NOUVEAU) : build complet sur cible (`pnpm install
  --frozen-lockfile` + `pnpm -r build` shared → server → web + vérif des 2 dists) — le
  maillon manquant du flux git (le tarball pré-buildait, le flux git non).
- **`up.sh`** : l'app démarre en **dist** (`node packages/server/dist/index.js`) au lieu de
  tsx (dev) — cohérent avec systemd ; `server.sh` reste le mode dev.
- **`30-env-setup.sh`** : `mkdir -p data` (absent dans un clone vierge → le `chown data/` du
  §5 échouait).
- **units systemd + `install-service.sh`** : templating `__APP_USER__`/`__APP_DIR__`/
  `__NODE_BIN__` (plus de valeurs labo codées en dur : `opencode`,
  `/home/opencode/projet/prox4u`, `/usr/local/bin/node`) — args `[user] [dossier-install]`,
  node auto-détecté (PATH, `/usr/local/bin`, `/usr/bin`).
- **`10-proxmox-token.sh`** : `--write-clusters <fichier>` (upsert de l'endpoint dans
  `clusters.json`, chmod 600, via python3 ; env `CLUSTER_ID`/`CLUSTER_NAME`/`CLUSTER_URL`).
- **`scripts/verify-fresh-clone.sh`** (NOUVEAU) : validation automatisée — clone vierge →
  garde-fou gitignore (aucun fichier source sous `packages/*/src/` ignoré) → build → 30/40/50
  → app MOCK (port 18080, sans InfluxDB) → `/api/health` + login `admin`/`proX4u` + UI servie
  + `/api/endpoints` → arrêt.
- **Docs** : DEPLOY.md/en — §3 « Obtenir le code » (git clone voie principale, tarball en
  alternative), §4 build sur cible, §7 up.sh dist, §8 install-service user+dir, §9 mise à
  jour git, **§12 annexe matrice des fichiers** (git / généré / secret) ; skills `operations`
  + `general`.
- **Divers** : `package.json` `engines.node >= 20` · suppression de l'orphelin
  `deploiement/jerome@192.168.1.201` (copie byte-identique de `60-telegraf-nodes.sh`).

### Vérifications effectuées
- `scripts/verify-fresh-clone.sh` **100 % vert** en labo (2026-12-03) : clone vierge →
  build → 30/40/50 → `/api/health` 200 → login `admin`/`proX4u` (seed 1er démarrage) →
  UI servie → `/api/endpoints` (mock) ✓
- Check syntaxe (`bash -n`) de tous les scripts modifiés ✓
- Voie InfluxDB/Docker : validée au déploiement réel (DEPLOY.md §7) — hors périmètre de la
  validation automatisée.

---

## ✅ Fait — 10-proxmox-token.sh : reprise des modifications production (GitHub #24, livré 2026-12-03)

### Périmètre
- **Objectif** : le script `deploiement/10-proxmox-token.sh` a été **modifié en production**
  (lappsrsp1) lors du déploiement réel — la version git a divergé. Reprise des
  améliorations production dans le repo (source de vérité = git).
- **Décisions (utilisateur)** : base = **version production** (testée en conditions
  réelles) + **`--write-clusters` conservé** (ré-intégré) ; **pas de E2E sur le PVE labo**
  (pas de modification du compte Proxmox en dev) ; **pas de migration** — les PVE déjà
  déployés gardent `manager@pve` (la décision 2026-10-25 « non renommé `manager@pve` » est
  **supplantée pour les nouveaux déploiements** ; `clusters.json` référence le compte par
  endpoint, les deux coexistent sans conflit).

### Implémentation
- **Rôles** : `PVEAuditor` (rôle **prédéfini PVE**, 100 % lecture seule, PVE 8/9) +
  `Prox4uAgent` (`VM.GuestAgent.Audit` — le seul privilège que PVEAuditor n'inclut pas sur
  **PVE 8** ; redondant mais inoffensif sur **PVE 9** où PVEAuditor l'inclut déjà) —
  remplace le rôle custom `ManagerReader`. Les deux rôles sont accordés **en une seule
  commande** `acl modify` (piège du remplacement).
- **Défauts** : user `prox4u@pve` + token `prox4u` (au lieu de `manager@pve`/`manager`).
- **`PVE_TOKEN_VALUE`** : re-valider un token **existant sans rotation** (la valeur n'est
  pas re-consultable).
- **`PVE_URL` / `PVE_ENDPOINT_ID` / `PVE_ENDPOINT_NAME`** : identité d'endpoint
  surchargeable (remplace `CLUSTER_ID`/`CLUSTER_NAME`/`CLUSTER_URL`).
- **Parsing JSON** (`--output-format json` + grep/sed) : `has_role`/`has_user`/`has_token`
  + création du token — robuste aux rendus texte de `pveum` (qui varient selon la version
  PVE).
- **Auto-test renforcé** : flag `TEST_OK`, split QEMU/LXC, **validation
  `VM.GuestAgent.Audit`** (`agent/get-fsinfo` sur une QEMU en cours d'exécution : 200 = OK,
  500/595/596 = droit OK mais agent absent/muet, 403 = droit manquant).
- **Bloc `clusters.json` prêt à coller** : auto-détection (id = nom du cluster PVE slug via
  `pvesh /cluster/status`, name = `Datacenter (<id>)`, URL = IP hôte via `ip -4 route get`),
  placeholders `CHOISIR_CLUSTER_PROD` (default) et `COLLER_ICI_LA_VALEUR_DU_TOKEN`.
- **`--write-clusters <fichier>`** (ré-intégré) : écriture directe (upsert par id
  d'endpoint, chmod 600, python3), **uniquement si la valeur du token est connue** — jamais
  de placeholder écrit.
- **Docs** : DEPLOY.md/en §2 (rôles, compte, auto-test, variables, bloc prêt à coller,
  piège `acl modify`), §9 (rotation `prox4u@pve prox4u`), §12 (matrice) ; skills
  `operations` (4 lignes), `general`, `vm-inventory` ; notices in-app `vm-view.md` FR/EN ;
  `README.en.md`.

### Vérifications effectuées
- `bash -n` + `--dry-run` (labo, sans `pveum`) : commandes + ligne `--write-clusters`
  affichées correctement ✓
- Pas de E2E sur le PVE labo (décision utilisateur — pas de modification du compte Proxmox
  en dev) ; l'auto-test du script est la validation réelle au déploiement.

---

## ✅ Fait — Reprise des améliorations production : préflights toolchain + DEPLOY.md §Dépannage (GitHub #25, livré 2026-12-03)

### Périmètre
- **Objectif** : la mise à jour de la prod (lappsrsp1) vers `71cb03b` (#24) a révélé que la
  session prod du 2026-11-30 avait ajouté **4 améliorations locales absentes de git** (13
  fichiers modifiés localement, dont 10 = les changements #24 refaits en prod). Reprise dans
  le repo.
- **Contexte sync prod** : la prod était un clone git arrêté à `7410124` (#22), tournant sur
  un dist antérieur (les 3 fichiers `core/data/` n'existaient pas dans sa source). Sync =
  backup des 13 fichiers modifiés → reset → pull `71cb03b` → rétablissement des 3 fichiers à
  valeurs prod (`clusters.example.json` = `VM-REC-46`/`10.79.6.21`/`prox4u@pve`, `server.sh`,
  `20-package-release.sh`) → `25-build.sh` OK.

### Implémentation
- **`up.sh`** : préflight toolchain Node (`node` + `npx` introuvable → erreur claire au lieu
  de stacktrace obscur).
- **`server.sh`** : préflight `npx` dans `start()` (mode dev tsx).
- **`deploiement/20-package-release.sh`** : préflight `pnpm --version` (corepack trop ancien
  = « Cannot find module …/bin/pnpm.cjs »).
- **`deploiement/DEPLOY.md` + `DEPLOY.en.md`** : section « ### Dépannage « pnpm / corepack » »
  en fin de §9 (cause : apt `node-corepack` 0.24.0 attend `bin/pnpm.cjs` alors que pnpm 12.x
  livre `bin/pnpm.mjs` ; correctif : `npm install -g corepack@latest` + `apt remove
  node-corepack`, ou pnpm standalone via get.pnpm.io).
- Préflights `server.sh` + `20-package-release.sh` repris **à l'identique** → les mods locales
  prod égalent la nouvelle master → le `git pull` suivant en prod est propre.

### Vérifications effectuées
- `bash -n` des 3 scripts modifiés ✓
- Prod : pull `71cb03b` + `25-build.sh` OK (shared → server → web) ✓

---

## ✅ Fait — 60-telegraf-nodes.sh : kit autonome (.deb telegraf local) + robustesse nœuds sans internet (GitHub #26, livré 2026-12-03)

### Périmètre
- **Objectif** : le déploiement prod (lappsrsp1 / cluster VM-REC-46) a révélé 2 défauts du
  script 60 sur un nœud PVE avec accès internet **lent** (`lprox46r03`) : (1) hang silencieux
  sur le téléchargement de la clé GPG InfluxData (curl sans timeout), (2) défaut `INFLUX_URL`
  = valeur **labo** (192.168.1.180) si la variable n'est pas passée → le script visait le
  labo depuis la prod. Le kit devient **autonome** pour les nœuds sans internet.

### Implémentation
- **`deploiement/packages/telegraf_1.40.4-1_amd64.deb`** (85 Mo) commité : aucun `Depends`
  (binaire Go autonome) → `dpkg -i` suffit, pas de dépôt InfluxData, pas d'internet.
- **`deploiement/60-telegraf-nodes.sh`** :
  - détection du .deb local (`TELEGRAF_DEB`, à côté du script, ou `packages/` à côté) →
    `dpkg -i` ; le dépôt InfluxData n'est qu'un **repli** (pas de .deb local) ;
  - **fail-fast** : sonde `curl --max-time 5 $INFLUX_URL/health` avec le token juste après
    l'en-tête, avant apt/config/service (2xx OK / 401-403 « token rejeté » / sinon `die`
    « injoignable — route / INFLUX_LAN_BIND / INFLUX_URL ») ;
  - `--max-time 60` sur les 2 curls de la clé GPG (plus de hang silencieux).
- **`deploiement/30-env-setup.sh`** : pose le défaut `INFLUX_URL` de 60 depuis
  `INFLUX_LAN_BIND` (l'IP joignable des nœuds PVE) — idempotent, ne touche la ligne que si
  elle est encore au défaut labo (customisation manuelle conservée) ; correction `CUR_BIND`
  non mis à jour dans la branche auto-détection.
- **`DEPLOY.md` / `DEPLOY.en.md` §10** : .deb embarqué (copier à côté du script sur le nœud),
  fail-fast, tableau des variables (`INFLUX_URL` posé par 30, `TELEGRAF_DEB`).

### Vérifications effectuées
- `bash -n` des 2 scripts ✓
- dry-run labo : fail-fast 200 + .deb local détecté + `dpkg -i` planifié ✓
- dry-run InfluxDB injoignable (192.0.2.1) : `die` avec message clair ✓
- 30-env-setup.sh labo : sed labo→labo = zéro diff git ✓ ; simulation prod (172.16.79.116) :
  ligne patchée + idempotent (2e run = conservé) ✓

---

## ✅ Fait — InfluxDB prod : écritures 400 (tag antislash) + logging du flush (GitHub #27 + #28, livré 2026-12-03)

### Contexte
Le déploiement prod (lappsrsp1 / cluster VM-REC-46) a révélé que les **écritures InfluxDB de
l'app échouaient à chaque flush** (`flushed:0`, `failedBatches` croissant, ~449 k lignes
abandonnées) alors que TLS / token / endpoint étaient validés par tests directs (Node
one-liner OK, curl write 204, lectures OK).

### Diagnostic
- **#27** : le `catch` du flush avalait l'erreur (`catch {` sans variable) → le journal ne
  montrait que « N ligne(s) conservée(s) en file », jamais le motif. Fix : `catch (err)` +
  `errMsg` ajouté aux deux `logDrop` (throttlés 60 s) → l'erreur réelle devient visible.
- Le logging a révélé la **cause racine** (#28) : `InfluxDB write_lp raw → HTTP 400: …
  "Measurements, tag keys and values, and field keys may not end with a backslash"` (ligne
  `vm_fs`). **InfluxDB 3 Core** rejette un composant line-protocol qui se termine par un
  antislash, même correctement échappé. Coupable : un tag `mountpoint`/`dev` d'une VM Windows
  se terminant par `\` (ex. `C:\`) → tout le lot rejeté (400) → ré-enfilé → échec permanent.

### Fix
- **#28** : `escapeTag()` (point unique des clés/valeurs de tags + clés de champs) **retire
  les antislashs de fin** avant échappement (`C:\` → `C:`) ; un antislash au milieu reste
  échappé. Test unitaire ajouté (42/42 `influx.test.ts` au vert).

### Validation prod
Après déploiement (`2405f3d`) : file d'écriture vidée (0 ligne en attente), 0 ligne abandonnée
(15261 enfilées toutes flushées), état En ligne, latence 25 ms. Chaîne complète opérationnelle :
nœuds PVE → Telegraf → InfluxDB → app.

### Suivi (non bloquant) → traité dans #29
Lecture SMART : `query_sql raw → HTTP 500: No field named reallocated_sectors_count` — le
schéma de la table `smart_device` prod diffère de l'attendu (plugin smart en « résumé de
santé » : capacity, device, enabled, exit_status, health_ok, host, model, node, node_source,
power, serial_no, temp_c — sans les attributs détaillés). **Traité dans #29** : helper
`querySmartDevice` (try full → retry base sur « No field named ») dans les requêtes audit +
nodesensors → l'app fonctionne avec le schéma prod (`healthOk === false` suffit pour le CRIT).
Pas besoin de redéployer Telegraf (il tourne et écrit déjà les données SMART).

---

## ✅ Fait — InfluxDB prod : lectures robustes au schéma Telegraf « résumé » (GitHub #29 + #30, livrées 2026-12-03)

### Contexte
Le logging du flush (#27) a mis en évidence un second écart prod : les lectures SMART
échouaient (`query_sql raw → HTTP 500: No field named reallocated_sectors_count`) — la table
`smart_device` prod est écrite par Telegraf en « résumé de santé » (capacity, device, enabled,
exit_status, health_ok, host, model, node, node_source, power, serial_no, temp_c), sans les
attributs détaillés attendus par l'app.

### Fix
- **#29** : helper try full → retry base sur « No field named » appliqué aux requêtes SMART
  (audit `disks.disk_errors` + page capteurs). `healthOk === false` suffit pour le CRIT → pas
  de redéploiement Telegraf.
- **#30** : même pattern sur la table `sensors` (prod : pas de `fan_input`/`in_input` — le
  matériel n'a que coretemp + pch_lewisburg + power_meter). Helper renommé
  `querySchemaTolerant` (généralisé), appliqué à la requête sensors.
- **Audit schéma complet prod** : seules `smart_device` + `sensors` étaient décalées ;
  cpu/disk/diskio/mem/net/zfs/systemd_units OK (le consolidateur gère déjà « No field named »
  silencieusement).

### Validation prod
Déployé (`c22d102`) : lectures SMART + capteurs OK (températures visibles en UI), plus de
warnings `No field named` dans le journal.

---

## ✅ Fait — Topologie physique dans clusters.json (nœuds + site/bâtiment/salle) + PRA dérivée (GitHub #31, livré 2026-12-03)

### Demande
`10-proxmox-token.sh` devait émettre le format `clusters.json` complet : liste des nœuds du
cluster + variables `site` / `batiment` / `salle` par nœud. **PRA analysée si les
sites/bâtiments diffèrent ; même endroit → pas de PRA.**

### Implémentation
- **shared** : types `TopologyNode { name, site, batiment, salle }` + `EndpointTopology` ;
  `sitesFromTopology(topology)` (pra.ts) — dérive les `Site[]` PRA par groupement
  **(site, batiment)** : le bâtiment est l'unité réaliste d'incident (incendie, coupure) ;
  les salles partagent le risque (informationnel). Id slug stable (collision → suffixe).
  Tous les nœuds dans le même bâtiment → 1 site → `computePra` renvoie `na`.
- **server** : `clusters.json` → `topology` optionnel par endpoint (zod, fail-fast) ;
  `buildEndpoints` dérive les sites PRA de la topology (privilégiée), **repli `sites.json`
  (legacy)** si absente ; warning si ni l'un ni l'autre.
- **`10-proxmox-token.sh`** : nœuds auto-détectés (API PVE `/cluster/nodes`) + saisie
  localisation (raccourci « même endroit pour tous », valeur précédente par défaut par nœud,
  env `PVE_SITE`/`PVE_BATIMENT`/`PVE_SALLE` non interactif) ; bloc `clusters.json` émis avec
  `topology` (génération python3) ; `--write-clusters` upserte la topology (inconnue →
  existante conservée). Fix robustesse : `grep | wc -l || true` (cluster sans LXC/QEMU →
  pipefail ne fait plus échouer le script).
- **Docs** : `clusters.example.json` (exemple topology), DEPLOY.md/en §6 (topology recommandée
  + sites.json repli legacy), README FR/EN, skills operations + shared.

### Vérifications
- Tests : shared 506 (pra.test.ts +7 : groupement, collision slug, bâtiment vide, intégration
  computePra) + server 533 (config.test.ts +5 : parsing topology) ; typecheck : 0 erreur
  nouvelle (11 préexistantes dans des test files, non bloquantes pour le build tsup).
- Script testé avec pveum/curl simulés : mode env, interactif même-endroit, interactif par
  nœud (héritage valeur précédente), dry-run, upsert (topology conservée/remplacée), JSON
  généré validé par le schéma zod + dérivation PRA vérifiée (même bâtiment → 1 site → na).
- Fix drive-by : `f2` non lue dans audit.test.ts (typecheck shared).

---

## ✅ Fait — Failover cold-start : URL API par nœud dans topology (GitHub #33, livré 2026-12-03)

### Demande
« Si un nœud est HS que l'application bascule sur un nœud valide. » Le failover API entre
nœuds existait déjà (découverte runtime des IP via `/cluster/status`, promotion sticky,
badge « API via ») — **mais** les URL alternatives n'étaient connues qu'après un premier
poll réussi. Si le nœud primaire était HS **au démarrage** de l'app, l'endpoint restait
« down » jusqu'à son retour (cold-start). Format validé : `url` ajoutée **à la suite du
`name`** dans `topology.nodes[]`, alimentée par le script (nom + url).

### Implémentation
- **shared** : `TopologyNode.url?` (optionnel, juste après `name`) — URL API du nœud
  (`https://<ip>:<port>`).
- **server** : `config.ts` zod `url: z.string().url().optional()` ; `prox4u-client.ts` :
  helper `topologyNodeUrls(topology)` (exporté, filtre les url vides) + le **constructeur
  initialise la liste de failover** `[ep.url, ...topologyNodeUrls(ep.topology)]`
  (dédoublonné, primaire en tête) → bascule possible **dès le boot** sans poll réussi ;
  `getNodes()` **fusionne** `topologyNodeUrls` dans le rebuild (les URL topologie
  survivent à la redécouverte runtime — nœud dont l'IP n'est pas exposée, URL hostname…).
- **`10-proxmox-token.sh`** : émet `url` par nœud — IP lue dans la réponse
  `/cluster/resources` de l'auto-test via **python3** (robuste à l'ordre des clés, pas de
  grep fragile ; `e.get("node") or e.get("name")`), port de `PVE_URL` (défaut 8006) ;
  champ `url` juste après `name` dans le JSON (absent si IP inconnue).
- **Docs** : `clusters.example.json` (url par nœud), DEPLOY.md/en §6 (ligne `url` + règle
  failover), README FR/EN, skills operations + shared.

### Vérifications
- Tests : server **540** (config.test.ts +3 url : conservée / absente → undefined /
  invalide → rejetée ; prox4u-client.test.ts +4 : `topologyNodeUrls` ×2 + init
  constructeur cold-start ×2) + shared 506 (inchangé) ; typecheck 0 erreur nouvelle
  (11 préexistantes dans des test files, non bloquantes) ; build complet OK.
- Script testé (pveum/curl simulés) : topology émise avec les bonnes URLs par nœud
  (lprox46qrmr1→172.18.248.87, lprox46r03→10.79.6.20, lprox46r04→10.79.6.21=primaire),
  ordre des champs name→url→site→batiment→salle ; **bout-en-bout** : schéma zod OK +
  liste de failover initiale `[primaire, 172.18.248.87, 10.79.6.20]` vérifiée via dist.

---

## ✅ Fait — Durcissement sécurité : gestion des règles d'alarme par groupes (livré 2026-12-05)

### Implémentation
- **Guard** (`auth/guard.ts`) : les écritures de règles d'alarme (`POST`/`PATCH`/`DELETE
  /api/alarms/rules*`, `test`, `provision` — effets externes Centreon/NSCA) exigent le rôle
  admin **ou** un membre des groupes `ALARM_ACTION_GROUPS` (nouvelle variable d'env **dédiée
  au module**, défaut « Administrateurs, Exploitations », indépendante d'`INFLUX_ACTION_GROUPS`) ;
  sinon **403 `alarm-actions-group`**. La lecture et les ack/unack restent ouverts à toute
  session du module ; `PUT /api/alarms/config` (secrets) reste admin seul.
- **API** : `GET /api/alarms` renvoie `canManage` (calcul serveur — pattern `canAct` InfluxDB).
- **Web** : actions d'écriture masquées si `!canManage` (page règles : nouvelle règle, toggle,
  test/reprovision/édition/suppression ; create/edit : encart `alarm.manageOnly`, i18n fr/en).
- **Tests** : +7 (guard.test.ts → 20, routes.test.ts → 37) — **547/547 verts**.

### Vérifications
- `pnpm test` 547/547 · typecheck web OK · build complet · prod : `pnpm build` +
  `systemctl restart prox4u` · curl test-user (403 écritures / ack OK) + test-admin (200).

---

## ✅ Fait — Topologie réseau : ponts Open vSwitch reconnus par `getNetwork()` (bug parsing OVS, livré 2026-12-10)

### Problème
Sur un nœud configuré en **Open vSwitch**, `vmbr0` n'était pas reconnu comme pont : le parsing de
`GET /nodes/{n}/network` ne connaissait que les types Linux `bridge`/`bond` — `OVSBridge`/`OVSBond`/
`OVSPort`/`OVSIntPort` tombaient tous en **NIC** → absent de `topo.nodes[].bridges` → graphe de
topologie, inventaire réseau, inférence de switch et détail « Pont » cassés sur ces nœuds (symptôme
prod : la colonne « Nœuds » de `vmbr0` n'affichait que le nœud de quorum à pont Linux).

### Implémentation (`packages/server/src/core/prox4u-client.ts`)
- **Fonction pure `parseNodeNetwork(raw)`** (exportée, testable sans mock HTTP), appelée par
  `getNetwork()` : `OVSBridge` → pont (ports = `ovs_ports`, **repli** `bridge_ports`) ; `OVSBond` →
  bond (esclaves = `ovs_bonds`, **repli** `bond_slaves`) ; `OVSPort`/`OVSIntPort` → ports de la
  structure OVS (pas des NIC) ; types inconnus → NIC (comportement historique préservé).
- **2ᵉ passe IP** : un `OVSBridge` n'a pas d'IP propre (elle vit sur un `OVSIntPort` enfant) → le
  pont sans IP hérite de l'IP/sous-réseau du premier port OVS rattaché (membre de ses `ovs_ports`
  ou pointant vers lui via `ovs_bridge`) ; un pont avec IP propre conserve la sienne.
- **Filet de sécurité** : port OVS **avec IP** rattaché à aucun pont → NIC (pas de perte d'IP dans
  l'inventaire) ; port OVS sans IP ni rattachement → ignoré (artefact de structure).
- `RawNetIf` exporté + champs `ovs_ports`/`ovs_bonds`/`ovs_bridge` ; les deux variantes de noms de
  champs sont gérées **défensivement** (clés OVS non sondées en prod — pas d'accès API depuis le dev).

### Tests & vérifications
- **+10 tests** (`prox4u-client.test.ts` — fixture OVS type prod + non-régression Linux + replis +
  filet orphelin) → **557/557 verts côté serveur**.
- `pnpm --filter @prox4u/shared build` + `pnpm --filter @prox4u/server build` : OK.
- Docs synchronisées : skill `network` **§12.4** · notice `/docs/network` FR + EN.
- Handoff complet : `.opencode/plan/rapport-ovs-handoff.md` (diagnostic prod + sonde de confirmation
  des clés OVS à lancer depuis l'hôte prox4u quand l'accès le permettra).

---

## ✅ Fait — Topologie réseau : colonne « Nœuds » = nœuds à VMs + liens « Ouvrir dans Vue VM » (livré 2026-12-10)

> Portage en version **communautaire** des améliorations d'inventaire réseau du fork de prod
> (handoff §6) — pour converger les deux versions.

### Implémentation
- **`packages/shared/src/network-inventory.ts`** : `NetworkRow` gagne `vmNodes` (nœuds hébergeant
  **réellement des VMs** du segment — ≠ `nodes` = nœuds du pont, divergence en cas OVS) et
  `onAllNodes` (vmNodes couvre tous les nœuds à VMs de la topologie, > 1 → l'UI affiche le **nom du
  cluster** au lieu de la liste). Recherche unifiée étendue à `vmNodes`.
- **`packages/web/.../network-inventory.tsx`** : colonne « Nœuds » = `vmNodes` (ou nom du cluster si
  `onAllNodes`) ; sous-tableau du déroulé : nom de VM **cliquable** → `/vms?tree=<endpointId>/<nœud>&vm=<vmid>`
  (stopPropagation : le clic ne déplie plus la ligne).
- **`packages/web/.../topology.tsx`** : panneau d'incident (`ImpactPanel`→`VmList`, `endpointId` passé
  par la page) et détails **VM/iface** du `DetailPanel` → lien **« Ouvrir dans Vue VM »**
  (`topo.inv.vmLink`), même deep-link que le panneau d'audit.
- **i18n fr/en** : `topo.inv.col.server` = « Cluster/Serveur » / « Cluster/Server » ; nouvelle clé
  `topo.inv.vmLink` = « Ouvrir dans Vue VM » / « Open in VM view ».

### Tests & vérifications
- **+5 tests shared** (`network-inventory.test.ts` : vmNodes ≠ nodes cas OVS, onAllNodes vrai/faux,
  nœud seul, recherche par vmNodes) → **511/511 shared** · **557/557 server** (inchangé).
- `pnpm --filter @prox4u/shared build` + `@prox4u/web build` (tsc --noEmit inclus) + `@prox4u/server build` : OK.

---

## ✅ Fait — vm-view : deep-link `?vm=` restreint au `tree` (collision de vmids inter-endpoints — livré 2026-12-10)

> Découvert en **vérifiant sur l'application** (instance `prox4u.service` 192.168.1.180:8080,
> Playwright) le portage inventaire réseau §6 : `/vms?tree=clusterproxmox/ProxSite1&vm=100`
> ouvrait la VM **#100 de l'AUTRE endpoint** (deux vmid 100 dans les clusters du lab).

### Cause racine & correctif
- `selectedRow` des pages vm-view (v1→v4) résolvait `vm` **globalement par vmid seul** (1ᵉr endpoint
  correspondante) — `tree` ne servait qu'à la surbrillance de l'arbre.
- **Correctif (4 pages, code identique)** : passes de résolution `<ep>/<nœud>` strict → `<ep>` seul →
  **global uniquement si `tree` absent** ('dc' = comportement historique) ; `tree` explicite + VM
  introuvable → pas de détail (jamais ouvrir la VM d'un autre endpoint). Bénéfice : deep-links de la
  topologie réseau (sous-tableau, panneau d'incident, détails VM/iface) et du panneau d'audit.

### Vérification sur l'application (Playwright, compte `test-admin` — skill `general` §11)
- `?tree=clusterproxmox/ProxSite1&vm=100` → **debian13** (`#100 · ClusterProxmox — 2 nœuds / ProxSite1`) ✓
- Régression `?vm=100` seul → résolution globale (1ʳᵉ correspondance, historique) ✓ · clic feuille VM
  dans l'arbre → VM correcte + params `tree`/`node`/`vm` ✓
- Inventaire réseau : en-tête « Cluster/Serveur » ✓ · colonne « Nœuds » = `vmNodes` (endpoint mono-nœud)
  / nom du cluster (`onAllNodes`, 2 nœuds) ✓ · liens VM sous-tableau + `DetailPanel` + panneau d'incident
  → `/vms?tree=…&vm=…` avec title « Ouvrir dans Vue VM » ✓ · **zéro erreur console** ✓
- Builds web (tsc --noEmit inclus) + shared + server OK · service `prox4u` redémarré sur les nouveaux
  `dist` (healthcheck OK). Règle « toujours vérifier sur l'application » ajoutée à la skill `general` §9.

---

## ✅ Fait — topbar : suppression du segment « N serveurs Proxmox · N/N nœuds » (livré 2026-12-10)

> Demande utilisateur : ce compteur global prête à confusion entre **clusters** et **nœuds
> hors cluster** (un endpoint mono-nœud hors cluster affichait « 1 nœud » comme un cluster).

- **Changement (web seul)** : suppression du bloc du segment + consts `nodesOnline`/`nodesTotal`
  devenus morts (`packages/web/src/components/layout/topbar.tsx`). Badge santé, badge mock, thème,
  langue, profil intacts. Clé i18n `topbar.endpoints` supprimée (FR+EN) ; `topbar.nodes` **conservée**
  (réutilisée par les 4 vues d'ensemble hypervision : en-têtes de tableau + sous-titres).
- **Vérification sur l'application** (Playwright, `test-admin`, 192.168.1.180:8080) : topbar sans
  segment sur `/`, `/vms`, vue d'ensemble v2 ; badge « Dégradé · 75 » présent ; « 1/1 nœuds · 6/8 VMs »
  toujours affiché dans les cartes hypervision ; 0 erreur console liée au changement (seuls 2× 401
  pré-login sur `/api/auth/me` + `/api/auth/catalog-sync`, préexistants).
- Builds shared+web OK · tests 557/557 ✓ · service `prox4u` redémarré sur les nouveaux `dist`.

---

## ✅ Fait — recherche globale dans la topbar (centre, préfiltre multi-sélection — livré 2026-12-10)

> Demande utilisateur : champ de recherche général au centre du header + liste déroulante de
> préfiltre multi-sélection ; rien de coché = recherche sur tout.

### Ce qui a été livré
- **Shared** : nouveau module pur `global-search.ts` — `normalizeSearch` (NFD sans diacritiques),
  `buildSearchIndex` (index depuis les snapshots WS : VMs, nœuds, clusters, stockages + ponts via
  topologies passées en paramètre) et `searchGlobal` (sous-chaîne normalisée, tri pertinence
  titre-préfixé > titre-contenant > contexte, caps 6/catégorie · 25 total). +13 tests unitaires.
- **Web** : composant `components/layout/global-search.tsx` monté au centre de la topbar
  (header passé en grille `1fr · minmax(240px,560px) · 1fr` → centrage mathématique vrai).
  Dropdown groupé par catégorie (icônes + compteurs + badge statut + contexte), popover préfiltre
  multi-sélection (5 catégories : VMs/LXC, Nœuds, Clusters, Stockages, Réseau) avec chips
  retirablees et « Aucun filtre = recherche sur tout », **Ctrl+K / ⌘K**, ↑/↓/Entrée/Échap.
  Ponts réseau : fetch paresseux `/api/network-topology` au premier focus (repli silencieux).
- **Deep-links existants** : VM → `/vms?tree=<ep>/<nœud>&vm=` · nœud → `/e/<ep>/n/<n>` ·
  cluster → `/e/<ep>` · stockage → `/storage?q=` · réseau → `/topology?q=`.
- **i18n** : clés `search.*` FR+EN (placeholder, filtre, hint, noResults, 5 libellés catégories).

### Vérification sur l'application (Playwright, `test-admin`, 192.168.1.180:8080)
- Champ centré au milieu du header (mesuré) ✓ · « debian » → groupe VMs (2 endpoints) ✓ ·
  « vmbr0 » → groupe Réseau (fetch topo paresseux) ✓ · « prox » + préfiltre Nœuds → 3 nœuds seuls ✓ ·
  chips ajout/retrait ✓ · « 100 » → **collision vmid gérée** (debian13 #100 ProxSite1 vs ia-u24-01 #100 proxmox,
  clic → détail `#100 · ClusterProxmox — 2 nœuds / ProxSite1` correct) ✓ · clic nœud → `/e/clusterproxmox/n/ProxSite1` ✓ ·
  Ctrl+K ✓ · **0 erreur console** ✓.
- Tests : shared 524 (511 + 13 nouveaux) ✓ · server 557 ✓ · typecheck shared/web 0 erreur
  (11 erreurs préexistantes dans les tests serveur, vérifiées via stash, hors périmètre).

---

## ✅ Fait — recherche globale : delta item exact + RBAC préfiltre + a11y (livré 2026-12-10)

> Suite de la recherche globale (voir entrée précédente). Bug constaté par l'utilisateur :
> « si je retire un module, le préfiltre donne encore ce module ».

### Ce qui a été livré
- **RBAC préfiltre (le bug)** : catégories dérivées de `visibleModuleIds` via `parsePluginVersion`
  (mapping catégorie → famille : vm→vm-view, node/cluster→hypervision, storage→storage, network→network).
  Catégorie masquée du préfiltre **et** des résultats tant que le module est retiré (sinon deep-link
  vers « ModuleDisabled ») ; chip dont la catégorie devient invisible retirée automatiquement.
- **Item exact partout** : builders purs partagés `vmLink`/`nodeLink`/`clusterLink`/`storageLink`/
  `networkLink` dans `global-search.ts` (point de vérité unique index + tests).
  - **Stockage** : nouvelle ancre `?sel=<endpointId>/<datastore>` (= clé de ligne) — la page déplie,
    **surligne** (ring primaire) et **scroll** la datastore en vue (`storage.tsx` + `storage-inventory.tsx`,
    LUN ou VG enfant). Remplace le `?q=` (filtrage simple) pour les liens de recherche.
  - **Réseau** : pont → `/topology?view=<ep>&net=<pont>:n` (segment natif via `encodeNetSel` ;
    la vue endpoint est requise par le param `net` — un vmid/pont homonyme inter-endpoints est ciblé exact).
- **A11y** : `role=combobox` + `aria-expanded`/`aria-controls`/`aria-activedescendant` sur le champ,
  `role=listbox`/`group`/`option` + `aria-selected` sur le dropdown.
- **Hors périmètre (acté)** : debounce (index client-side, filtering instantané) et
  `docs/content/search.md` (modèle doc = par module, à trancher séparément).
- Tests shared : +1 (builders) → 14 au total sur global-search.

### Vérification sur l'application (Playwright, `test-admin`, 192.168.1.180:8080)
- **Scénario du bug** : retirer le module Réseaux (Profil → Modules) → « Réseau » disparaît du
  préfiltre, « vmbr0 » → « Aucun résultat » ; restauration → préfiltre + résultats revenus ✓
- Deep-link storage exact `/storage?sel=proxmox%2Frapide` → ligne trouvée, **surlignée**, scrollée ✓ ;
  clic résultat « rapide » depuis la recherche → même URL, même highlight ✓
- Clic résultat réseau → `/topology?view=proxmox&net=vmbr0%3An`, graphe restreint au segment ✓
- Roles ARIA présents dans le DOM (combobox/listbox/option) ✓ · **0 erreur console** ✓
- Tests shared 525 + server 557 ✓ · typecheck shared/web 0 erreur.

---

## ✅ Fait — inventaire réseau : infobulles Type et Impact (livré 2026-12-10)

> Demande utilisateur : au survol du type de réseau (« Interne Proxmox » / « Externe ») et de
> « X perdues · Y dégradées », donner une explication.

- **3 clés i18n FR+EN** (`topo.inv.kind.management.tip`, `topo.inv.kind.external.tip`,
  `topo.inv.impact.tip`) — textes validés par l'utilisateur ; sémantique alignée sur le code
  shared (`internalNetworkSegments` : pont sans ports = interne ; `segmentImpact` : perdues =
  toutes les interfaces sur le segment, dégradées = une interface perdue sur plusieurs).
- **Câblage** (`network-inventory.tsx`) : attribut `title` natif (bulle navigateur, convention
  du projet — aucun composant tooltip) sur le badge Type (l.236) et le badge Impact (l.260).
- **Hors périmètre acté** : badges État (Nominal/Dégradé/…).
- **Vérifié sur l'app** (Playwright, `/topology`) : attributs `title` lus sur les badges en
  **FR puis EN** (bascule langue) — 2 tips Type + 1 tip Impact présents et corrects, 0 erreur
  console. Tests shared 525 + server 557 ✓, builds shared/web ✓.

---

## ✅ Fait — état des nœuds : maintenance (clé bleue) + HA + tri A→Z (livré 2026-12-10)

> Demande utilisateur : sur la vue d'ensemble et partout où un nœud est affiché, montrer son
> état — icône « clé à molette bleue » comme dans Proxmox si le nœud est en maintenance ; et
> garder le même ordre alphabétique pour les nœuds/clusters. Élargi en cours de route (choix
> utilisateur « 1-2 ») à l'état HA par nœud (CRM + LRM).

- **Source** : `GET /cluster/ha/status/manager_status` (défensif, `{}` si HA absent/API absente —
  jamais bloquant). Parsing pur `extractNodeHaStates` (shared, 10 tests) : `node_status`
  (membre HA + état CRM `online|offline|fence|unknown|maintenance`), `lrm_status` (état LRM),
  `node_request.maintenance` (PVE ≥ 9.2, patch fix #6144). `isNodeInMaintenance` = CRM OU LRM OU
  demande CRM. **L'état `maintenance` existe déjà en PVE 9.1.x (CRM)** — pas besoin de 9.2.
- **Shared** : `NodeHaState` + `NodeHealth.ha` ; exports + tests ; i18n FR/EN
  (`nodes.maintenance`, `nodes.maintenance.tip`, `nodes.ha`, `nodes.ha.tip`).
- **Server** : `DataSource.getHaStates?()` (optionnel, mock inclus) ; `PveClient.getHaStates()`
  ; poller : 4ᵉ appel du `Promise.all` du tick + `ha` posé sur chaque `NodeHealth` ;
  `MockSource` : démo HA (scénario critical = un nœud en maintenance par endpoint).
- **Web (hypervision v4/v2/v3)** : composant partagé `node-state-badges` — `Wrench` lucide
  **bleu** (`text-primary`) + infobulle native si maintenance, badge « HA » + infobulle
  (état CRM + LRM) si géré par le HA manager — câblé sur l'arbre sidebar, la matrice
  « Nœuds — tous les clusters » et la table « Santé des nœuds ».
- **Tri A→Z garanti** (clusters puis nœuds, `localeCompare`) : arbre sidebar v2/v3/v4, table
  Santé des nœuds v2/v4, carte Système ; la matrice l'avait déjà.
- **Vérifié** : tests shared 535 (+10) & server 557 ✓ ; builds shared/server/web ✓ ; app réelle
  (Playwright) : badge HA sidebar+matrice+table (tooltip « état CRM : online, LRM : active »),
  0 erreur console ; instance démo `MOCK=1 MOCK_SCENARIO=critical PORT=8091` (fermée après) :
  clé à molette bleue rendue et visible (rgb 130,141,248) sur pve1/pve7 dans sidebar + matrice,
  3 arbres triés pve1→pve8. Lab PVE 9.1.1 : pas de maintenance réelle → clé absente (normal) ;
  visible en prod dès qu'un nœud y passe en maintenance.

---

## ✅ Fait — badge « HA désactivé » quand la pile HA n'a aucun membre (livré 2026-12-10)

> Demande utilisateur : le badge « HA » apparaissait sur le nœud du endpoint 1-nœud mais rien
> sur ClusterProxmox (« le cluster est pourtant OK »). Diagnostic API : ClusterProxmox répond
> (`manager_status` OK, quorum corosync OK) mais `node_status: {}` sur DEUX nœuds +
> `/cluster/ha/status/current` → `fencing: standby` + `/cluster/ha/resources: []` — le HA
> manager est joignable mais la pile HA n'est **pas armée / aucun nœud membre**. Le cluster
> lui-même est sain (quorum corosync) ; seul le HA est en standby.

- **Shared** : `NodeHaState.off` (API HA joignable mais zéro membre — distinct de `null` =
  API injoignable) ; `HaProbeResult { reachable, clusterHa, states }` + `extractHaProbe` +
  `resolveNodeHa` + `HA_PROBE_UNAVAILABLE` (fonctions pures, 7 tests : forme réelle
  ClusterProxmox → `clusterHa: false`, etc.) ; i18n FR/EN `nodes.haOff` + `nodes.haOff.tip`.
- **Server** : `getHaStates()` retourne `HaProbeResult` (client réel + mock) ; poller :
  `ha: resolveNodeHa(n.node, haProbe)` — les nœuds d'un cluster sans membre HA reçoivent
  l'état `off` au lieu de `null`.
- **Web** : `NodeHaBadge` 3ᵉ cas — état `off` → badge **neutre gris** « HA désactivé » +
  infobulle « HA manager joignable mais aucun nœud membre de la pile HA — HA désactivé ou
  non armé sur ce cluster. » (badge « HA » des membres inchangé).
- **Vérifié** : tests shared 542 (+7) & server 557 ✓ ; builds ✓ ; app réelle (Playwright) :
  6 badges = « HA désactivé » (ProxSite1/ProxSite2) + « HA » (proxmox) sur sidebar/matrice,
  tooltips exacts, 0 erreur console (hors 401 pré-login habituels).
- **Enquête ProxSite1 (point rouge)** : cause réelle = **rootfs 94 % plein (6/7 Go)** →
  sévérité crit ; ProxSite2 = 81 % → warn. Aucun bug de code — consommation disque réelle
  (nettoyage/agrandissement rootfs côté hôte).

---

## ✅ Fait — catalogue admin regroupé par famille avec accordéon versions (livré 2026-12-10)

> Demande utilisateur : « dans la vue catalogue, il faudrait regrouper les modules et avoir
> un menu déroulant pour les versions pour ne pas être noyé » — la liste plate (une carte par
> version, v1…v4 empilées par famille) noyait l'admin.

- **Web** : `module-catalog.tsx` refactoré — regroupement par famille via
  `groupPluginFamilies` (shared), familles triées **A→Z**, versions en ordre croissant.
  Famille multi-versions = **accordéon repliable** (ChevronDown/Right, `aria-expanded`,
  **replié par défaut**, en-tête : nom + « N version(s) » + id famille) ; famille
  mono-version = carte simple sans chevron. Lignes de versions **inchangées** (nom +
  badge vN, description + semver, id, toggle « pour tout le monde » **par version** —
  la logique d'indépendance v1/v2/… est préservée). `useState` local pour l'état
  déplié (pas de persistance).
- **i18n** : `admin.catalog.versionsCount` FR/EN (« {{n}} version(s) »).
- **Zéro changement serveur/shared/API** — le catalogue reste une entrée par version côté
  serveur ; noms/descriptions des modules inchangés (seed `DEFAULT_MODULES`, FR-only,
  comportement préexistant).
- **Vérifié** : tests shared 542 & server 557 ✓ ; builds ✓ ; app réelle (Playwright,
  test-admin) : 2 accordéons (Général/hypervision + Vue VM/vm-view, 4 versions chacun)
  repliés par défaut, dépliage → 4 lignes v1→v4 + 4 toggles indépendants, cartes simples
  mono-version, 0 erreur console.

---

## ✅ Fait — « Mon profil → Modules » regroupé par famille (accordéon), idem catalogue (livré 2026-12-10)

> Demande utilisateur : « idem dans [Mon profil → Modules] » — même liste plate
> (une case par version, v1…v4 empilées) à regrouper.

- **Web** : `module-selector.tsx` refactoré avec le MÊME pattern que le catalogue admin :
  regroupement par famille via `groupPluginFamilies` (familles A→Z, versions croissantes),
  famille multi-versions = **accordéon repliable replié par défaut** (en-tête : nom +
  « N version(s) » + id famille), famille mono-version = carte simple. Cases à cocher
  **par version inchangées** (bascule serveur `toggleModule` par id exact). Réutilisation
  de la clé i18n `admin.catalog.versionsCount` (déjà FR/EN).
- **Vérifié** : build web ✓ ; app réelle (Playwright, test-admin, /profile → Modules) :
  2 accordéons (Général 4 versions, Vue VM 3 versions) repliés par défaut, dépliage →
  cases v1→v4 cohérentes avec le serveur (v2/v3/v4 cochées, v1 non), 0 erreur console.

---

## ✅ Fait — décalage 40 px des versions dépliées dans les accordéons (livré 2026-12-10)

> Demande utilisateur : « pour être plus lisible décalage de 40 px vers la droite pour
> tous les éléments en liste déroulante » — les lignes de versions indentées sous
> l'en-tête de leur famille.

- **Web** : prop `indented` sur les `VersionRow` des deux composants (catalogue admin
  `module-catalog.tsx` + profil `module-selector.tsx`) — lignes des corps d'accordéon :
  `pl-10` (40 px) au lieu de `px-4` ; en-têtes de famille et cartes mono-version
  inchangés (16 px).
- **Vérifié** : build web ✓ ; app réelle (Playwright) : `padding-left` mesuré = **40 px**
  sur les lignes dépliées (catalogue + profil) vs 16 px en-têtes/mono-version,
  0 erreur console.

---

## ✅ Fait — jauges lisibles (« /100 », légende, ⓘ) + flèches cartes endpoint cliquables (livré 2026-12-10)

> Demande utilisateur (captures) : « la flèche en bas n'est pas fonctionnelle, ce type de
> graphique on ne sait pas qu'il est sur 100, de plus il faudrait un ⓘ pour expliquer le
> graphique via infobulle » → option A validée : correctif partout (4 vues + 5 jauges).

- **Flèches** (vue d'ensemble v1/v2/v3/v4) : la flèche `→` des cartes endpoint était un
  ornement décoratif (seul le titre était un lien). Le **corps entier** (score + « n/x
  nœuds · y/z VMs » + flèche) est désormais un `<Link>` vers `/e/:id`, flèche avec
  `group-hover` (décalage + coloration primaire) — affordance assumée.
- **Jauges** (santé ×4 : v1/v2/v3/v4 · configuration ×1 : v4, réutilisée page endpoint) :
  - valeur centrale en **rich text ECharts empilé** : score en grand + « / 100 » en petit
    gris dessous (échelle explicite sans lire les graduations ; empilement vertical choisi
    après vérif visuelle — la version horizontale heurtait l'étiquette d'axe « 100 ») ;
  - **légende des zones** sous la jauge : ≥ 80 / 50–79 / < 50 avec pastilles de couleur
    (libellés i18n existants `health.*` / `audit.label.*`) ;
  - icône **ⓘ** (lucide, infobulle native `title` via span) en haut à droite : explication
    du score (100 − pénalités, seuils, liste ci-dessous).
- **i18n** : `health.gauge.info.tip` + `audit.gauge.info.tip` FR/EN.
- **Vérifié** : tests 542 + 557 ✓ ; builds ✓ ; app réelle (Playwright) : clic zone flèche →
  navigation `/e/proxmox` ✓, icônes ⓘ + légendes ×2 sur la page endpoint (santé + config),
  capture visuelle « 100 / 100 » empilé propre (page endpoint v2), 0 erreur console.

---

## ✅ Fait — barre de défilement de la liste des constats/pénalités : scroll seulement si nécessaire (livré 2026-12-10)

> Demande utilisateur (capture) : « pourquoi la barre vertical après redimensionnement ?
> peut-on la supprimer ? » — la liste des constats était plafonnée à `max-h-28` (112 px)
> avec `overflow-y-auto` : après agrandissement du widget, la barre restait alors qu'il y
> avait de la place vide.

- **Web** (5 jauges : santé v1/v2/v3/v4 + configuration v4) : liste passée de
  `max-h-28 shrink-0 overflow-y-auto` à `mt-2 min-h-[56px] flex-1 space-y-1 overflow-y-auto` :
  la liste remplit l'espace restant sous la jauge + légende ; la barre de défilement
  n'apparaît **que si le contenu dépasse réellement** la hauteur du widget. Jauge :
  `min-h-[150px]` → `min-h-[110px]` pour laisser une place lisible à la liste dans les
  cartes courtes (300 px : jauge 110 + liste 57 ≈ 3 constats au lieu de 17 px auparavant).
- **Vérifié** : build ✓ ; app réelle (Playwright, mesure DOM) : carte haute simulée →
  `scrollHeight == clientHeight` → **plus de barre** ; carte 300 px → liste 57 px scrollable
  (légitime, 6 constats) ; 0 erreur console.

---

## ✅ Fait — la jauge grandit avec le redimensionnement du widget (livré 2026-12-10)

> Demande utilisateur (capture) : « pas visible et n'augmente pas avec le redimensionnement »
> — la jauge restait figée à ~110 px en haut d'une carte agrandie, la liste absorbant tout
> l'espace restant.

- **Cause** : le wrapper `relative` du div du canvas était un block — le `flex-1` du canvas
  y était inopérant, sa hauteur restait figée à son minimum ; seul `ul flex-1` grandissait.
- **Correctif** (5 jauges : santé v1/v2/v3/v4 + configuration v4) : wrapper →
  `relative flex min-h-[110px] flex-1` (il grandit avec le widget), div du canvas →
  `w-full flex-1 min-h-0` (remplit le wrapper). Le `ResizeObserver` de `useEChart`
  redessine le canvas dès qu'il grandit. Jauge et liste partagent désormais l'espace
  excédentaire (split 50/50).
- **Vérifié** : build ✓ ; app réelle (mesures DOM) : carte haute simulée → wrapper jauge
  110 → **190 px** (elle grandit) + liste 190 ; carte 300 px → jauge 110 + liste 91 sans
  scroll (2 pénalités) ; 0 erreur console.

---

## ✅ Fait — cartes endpoint de la vue d'ensemble : « / 100 » + ⓘ explicatif (livré 2026-12-10)

> Demande utilisateur : « où sont les /100 et les explications ? » — les jauges les avaient,
> pas les cartes endpoint (score en brut « 100 » / « 75 »).

- **Web** (4 vues : overview v1/v2/v3/v4) : le grand score des cartes endpoint est suivi
  d'un « **/ 100** » petit/gris ; icône **ⓘ** en haut à droite du corps de carte (frère du
  `<Link>` — cliquer l'ⓘ ne navigue pas), infobulle native via nouvelle clé
  `endpoint.score.info.tip` FR/EN (« Score de santé sur 100 : 100 − pénalités… Seuils :
  ≥ 80 / 50–79 / < 50. Cliquez la carte pour le détail du endpoint. »).
- **Vérifié** : build ✓ ; app réelle (Playwright) : « 100 / 100 » + « 75 / 100 » sur les
  2 cartes, 2 icônes ⓘ avec infobulle, clic ⓘ → pathname inchangé (`/`), clic carte →
  navigation intacte (lot précédent), 0 erreur console.

---

## ✅ Fait — cartes endpoint : liste des problèmes quand le score < 100 (livré 2026-12-10)

> Demande utilisateur : « si inférieur à 100, il faut la liste des problèmes ».

- **Web** (4 vues : overview v1/v2/v3/v4) : sous le score de chaque carte endpoint, la
  **liste des pénalités** du Health Score (`snap.health.penalties` — raison + « −points »
  en rouge) s'affiche quand il y en a (score < 100) ; score 100 → rien (pas de bruit).
  Liste `flex-1 min-h-0 overflow-y-auto` (scroll seulement si elle dépasse la carte),
  raisons tronquées avec **infobulle native** (texte complet au survol). Score rendu
  `whitespace-nowrap` (« 100 / 100 » ne se casse plus sur les cartes étroites).
- **Vérifié** : build ✓ ; app réelle (Playwright) : carte 100 → aucune liste ; carte 75 →
  « Stockage à 98 % (> 90 %) −15 » + « Bascule N-1 possible… −10 » ; clic carte →
  navigation intacte ; capture visuelle ; 0 erreur console.

---

## ✅ Fait — échelles de temps unifiées sur tous les graphiques (livré 2026-12-10)

> Demande utilisateur : « changer l'échelle de temps … et toujours avec l'exportation
> des DATA suivant le choix du temps, sur tous les graphiques ». « 1mn » supprimé
> (buckets raw plus grossiers que 1 minute) ; « tous » = historique complet de la rétention.

- **Échelles unifiées** `MetricsTimeframe = '5m' | 'hour' | 'day' | 'week' | 'month' | 'year' | 'all'`
  (shared) — libellés FR `5m/1h/1j/1sem/1 mois/1 an/tous`, EN `5m/1h/1d/1w/1mo/1y/all`
  (`metrics.tf.*`, parité FR/EN). `InfluxHistoryRange` = alias de `MetricsTimeframe`
  (les anciens tokens `24h/7d/30d` remplacés, défaut `day`).
- **Serveur** : `/api/metrics`, `/api/vm-metrics`, `/api/vm-diskio`, `/api/node-diskio`,
  `/api/node-net` acceptent les 7 tokens (`TF_SQL` / `VM_METRICS_TF` / `HOST_DISKIO_TF`
  étendues — `all` = fenêtre SQL 3650 j, buckets journaliers) ; repli RRD `rrdTimeframe()`
  (5m→hour, all→year) ; `/api/influxdb/history?range=` parse tous les tokens.
- **Web** : composant partagé `RangeSelector` + `TIME_RANGES`
  (`core/widgets/range-selector.tsx`) branché partout — panneaux métriques v1-v4,
  page nœud v4, monitors VM/nœud v2-v4, **resource-charts v1-v4 autrefois figés à
  7 j (défaut `week` + sélecteur)**, historique InfluxDB (select 24h/7j/30j →
  RangeSelector), carte InfluxDB overview (`day`). Axe X adapté à l'échelle
  (HH:MM ≤ 1 j, JJ/MM sinon, MM/AA pour 1 an/tous). **Export CSV suit la sélection**
  (points chargés = fenêtre choisie, `tf` dans le nom de fichier).
- **Vérifié** : tests 542 shared + 557 server ✓ ; typecheck web propre, serveur = 11
  erreurs préexistantes hors périmètre ; app réelle (Playwright) : sélecteur 7 options
  sur page nœud / endpoint (7 graphiques) / Monitor VM / page InfluxDB ; `timeframe=all`
  → 200 + données ; `vm-metrics?timeframe=day` + `influxdb/history?range=week` émis au
  clic ; 0 erreur console. Captures `.playwright-mcp/node-range.png` + `endpoint-range.png`.

---

## ✅ Fait — sélecteur d'échelles superposé dans chaque graphique (livré 2026-12-10)

> Demande utilisateur : « je voulais cette fonctionnalité **sur le graphique** et non en
> général » — le sélecteur doit être **dans le tracé**, pas dans une barre d'outils.
> Choix validé : **une pastille par graphique** (même état synchronisé par vue).

- **`RangeSelector` → variante overlay** : pastille compacte semi-transparente
  (`bg-background/80` + backdrop-blur + ombre) ancrée `absolute top-1 right-1.5` dans le
  conteneur `relative` du graphe ; `flex-wrap` + `max-w` → se replie sur 2-3 lignes dans
  les petites cartes sans débordement.
- **Déplacé dans le tracé** (barres d'outils épurées — restent : bouton export CSV,
  bibliothèque, reset) : panneaux métriques v1-v4 (CardContent `relative` + pastille),
  resource-charts v1-v4, monitors VM/nœud v2 (`chartCard` + prop `onTf` transitée par les
  sections fs/disques/réseau), monitors v3/v4 + page nœud v4 (wrapper
  `relative h-full` + pastille autour de chaque body temporel : StaticChartBody,
  PerDevice/FsUsage/PerIface/NodeDiskio/NodeNetIface/HostTemps/SmartTemps/ZfsArc/
  Load/Swap — les corps non temporels (KPI, détails hôte, capacités, tables, santé
  SMART) n'en reçoivent pas), historique InfluxDB (props `tf`/`onTf` de MiniChart,
  une pastille par mini-graphe, sélecteur retiré de l'en-tête de carte).
- **Vérifié** : typecheck web ✓ ; 542 + 557 tests ✓ ; app réelle (Playwright) :
  endpoint 7 pastilles (1 ligne sur graphiques larges, 2-3 lignes sur cartes étroites),
  page nœud 23 pastilles, Monitor VM 7 pastilles, /influxdb 4 pastilles ; clic → requête
  `timeframe=day` émis + sélection surlignée ; barres d'outils sans sélecteur ;
  0 erreur console. Captures `.playwright-mcp/overlay-*.png`.

---

## ✅ Fait — échelle de temps INDÉPENDANTE par graphique (livré 2026-12-10)

> Demande utilisateur : chaque graphique a **sa propre échelle** (5m/1h/1j/1sem/1 mois/
> 1 an/tous) — changer l'échelle d'un graphique ne touche plus les autres.
> Choix validé : **NON persistante** (reprend du défaut `day`/`hour` à chaque chargement).

- **Motif `tfMap`** (parent de chaque monitor/page) : `useState<Record<string, tf>>`
  clé = id du widget ; `tfOf(id)`/`setTfOf(id, r)`, défaut `'day'` ;
  `tfsKey` = union des échelles distinctes **+ `'day'` toujours présente** (la source
  « day » sert de catalogue : ids dynamiques `netif-*`/`diskio-*`/`fs-*`, états
  dégradés, montage de la grille). **Un fetch par échelle DISTINCTE par source**
  (les serveurs cachent 5 min par clé) — les anciennes données restent affichées.
- **Hook générique `useTfFetch<T>`** (vm-view_v4 `node-monitor.tsx`, exporté) :
  `{ byTf, loading, done }` — `useNodeDiskio`/`useNodeNet`/`useNodeTemps`/
  `useSmartTemps`/`useZfsArc`/`useNodeHostHistory` refactorés en `(node, tfsKey)` ;
  réemployés par la page nœud v4. Monitor VM v4/v3 : `useVmMonitorData(tfsKey)` →
  `Record<string, VmTfData>` (+`EMPTY_TF`) ; v2 : `byTf` local + `pveKey` (4 graphes
  PVE uniquement — les cartes I/O disques & réseau fetchent chacune de leur côté).
- **Catalogues par widget** : chaque def lit `byTf[tfOf(id)]` (options ECharts,
  pastille `RangeSelector value={tfOf(id)}`, export CSV du widget **à SA échelle**,
  boucle `netif-*` par id) ; **export CSV général de la toolbar supprimé** partout
  (chaque graphique a son export dans le slot extra).
- **Fichiers** : monitors VM v2/v3/v4, monitors nœud v2/v3/v4, page nœud v4
  (hypervision), `/influxdb` history-charts (`rangeMap` + `useInfluxHistoryByRange`,
  4 MiniChart indépendants). Vue VM v2 nœud : cartes `NodeDiskioCard`/`NodeNetCard`
  avec échelle propre via **`RangeSelectorInline`** (variante inline additive de
  `range-selector.tsx`, sans ancrage absolu — pour les sections sans zone de tracé
  `relative`). Hypervision v1-v4 : déjà indépendantes (état local par panneau).
- **Bug découvert + corrigé (`useEChart`)** : au changement d'échelle vers une scale
  non encore fetchée, le corps passait par le squelette (div du graphe démonté) ; à
  retour de données, l'effet `[option]` ré-utilisait l'instance ECharts **liée au div
  détaché** → graphique vide. Correctif : ré-init si `chartRef.current.getDom() !==
  ref.current` (dispose de l'ancienne).
- **Vérifié** : tsc web propre ; 542 + 557 tests ✓ ; app réelle (Playwright, compte
  test-admin) : page nœud v4 — CPU→1sem seul (les 22 autres widgets restent à 1j),
  requêtes `timeframe=day|week|month|hour` parallèles par source, diskio→1 mois→1h
  rendu intact (2 canvas) ; Monitor VM v4 — CPU→1 mois indépendant, canvas OK ;
  /influxdb — graphe 1→1sem, les 3 autres à 1j, `range=day|week` ; 0 erreur console.

## ✅ Fait — Intégrité cryptographique du journal d'audit admin (issue #35, livré 2026-12-11)

> Piste **F1** du backlog « reprise PegaProx » (Lot 1 quick wins) — réimplémentation
> **clean-room** (aucun code PegaProx copié). `data/admin-audit.jsonl` était un JSONL en clair
> sans protection : modification/suppression sans trace. Désormais signé quand `AUDIT_HMAC_KEY`
> est configurée. Issue **GitHub #35** (recréée depuis Gitea #15 — espaces de numérotation
> séparés). Commit `d50ad71`.

- **Signature par ligne** : `sig` = **HMAC-SHA256** de la ligne **canonique** (`canonicalAuditLine`,
  shared — sérialisation déterministe `t/actor/action/target?/details?/seq`, **`prev`/`sig` exclues**)
  → détecte la **modification** d'un champ ; comparaisons en **temps constant** (`timingSafeEqual`).
- **Chaînage** : `prev` = SHA-256 de la ligne canonique précédente, **`GENESIS`** en tête de chaîne →
  détecte une **suppression** (chaîne rompue). La tête conservée après rotation (20 000 entrées) est
  re-marquée `GENESIS` (`prev` non couvert par `sig`, chainé sur le hash canonique → chaîne non cassée).
- **Ancre signée** `data/admin-audit.anchor.json` (`lastSeq`/`lastChainHash`/`count` + HMAC, best-effort)
  → détecte la **troncature tête/file** (non couverte par le chaînage seul) ; sa signature vérifie **son
  propre payload** (altération → `tampered`, désynchronisation → `mismatch`/troncature).
- **Fail-open** : clé absente → comportement legacy **strictement inchangé** (entrées « legacy » non
  signées, append best-effort, warning au boot) ; entrées existantes non rétro-signables → statut « legacy ».
- **Serveur** : `AdminAuditStore` (signature à l'append, chaînage, patch GENESIS à la rotation, ancre,
  `verify()` classant chaque ligne : valid / legacy / tampered `signature` / tampered `chain` / corrupt).
  Config `AUDIT_HMAC_KEY` (+ warning clé < 16 car.) ; route `GET /api/admin/audit/verify` (garde admin).
- **Web** : bouton « Vérifier l'intégrité » + `VerifyPanel` (Administration → Journal) — statut
  ok/warn/crit, compteurs (entrées, signatures valides, non signées, corrompues), lignes altérées,
  état de l'ancre (i18n fr/en).
- **Déploiement** : `.env.example` + `30-env-setup.sh` (génère la clé `openssl rand -hex 32` si vide,
  jamais écrasée) + DEPLOY.md.
- **Tests** : 4 shared (`canonicalAuditLine`) + 15 serveur (roundtrip, altération de champ, `prev`/`seq`
  modifiés, suppression milieu/tête/queue, insertion, ancre altérée/absente, rotation GENESIS, ligne
  corrompue, clé retirée) — 560 + 607 ✓. **E2E** instance réelle (compte `test-admin`) : 47 legacy →
  entrée signée `seq=1 prev=GENESIS`, altération live détectée (signature + ancre mismatch), restaurée →
  ok ; UI validée (Playwright).

## ✅ Fait — Drag-to-zoom ECharts : dataZoom inside + slider (issue #36, livré 2026-12-11)

> Piste **G1** du backlog « reprise PegaProx » (Lot 1 quick wins). Les ~25 graphiques
> temporels étaient en lecture fixe ; ECharts gère le zoom nativement via `dataZoom`,
> non activé jusqu'ici. Commit `0b718df`.

- **Hook partagé `use-echart.ts`** (point d'ajout unique, ~40 usages) : injection d'un
  `dataZoom` — `inside` (molette = zoom, glisser = pan) **+ `slider`** (barre visible en
  bas = vue d'ensemble « toute la période + fenêtre ») — sur tout graphique possédant un
  `xAxis`. Les **jauges** (health/audit, sans `xAxis`) et les options portant déjà un
  `dataZoom` sont laissées telles quelles.
- **Préservation du zoom à travers `notMerge`** : le hook fait `setOption(option, true)`
  qui réinitialisait la fenêtre à chaque rafraîchissement live (5 s) ; on relit donc
  `getOption().dataZoom[0].{start,end}` avant de la ré-injecter → le zoom de l'utilisateur
  survit aux mises à jour.
- **Place du slider** : `grid.bottom` relevé à ~38 px (heuristic) pour que la bar ne
  chevauche pas les labels de l'axe x.
- **Slider discret thème-aware** (clair/sombre via `useTheme`), `showDetail: false`
  (l'axe x catégoriel rendrait la valeur brute illisible).
- **Vérifié** : typecheck + build web ✓ ; E2E Playwright (overview v4, compte `test-admin`) —
  slider rendu sur CPU/RAM/Disk en thème **sombre et clair**, aucun chevauchement, 4 canvas
  sains, jauges exclues. Le zoom molette/drag interactif est le comportement natif ECharts
  (les événements synthétiques du harnais ne le déclenchent pas).

### Correctif post-livraison — clignotement des graphiques (commit `5d87c91`, 2026-12-11)

Signalé juste après la livraison de G1 : les graphiques **clignotaient** sur les
rafraîchissements live. Cause : les snapshots live (WS ~5 s) reconstruisent l'`option`
à chaque tick, et le hook faisait `setOption(option, true)` (**notMerge**) → destruction
+ recreation complètes à chaque refresh, **y compris le slider dataZoom** ajouté par G1 →
clignotement. (Le rebuild notMerge existait déjà avant G1 mais restait quasi invisible ;
le slider a rendu le défaut visible.)

Correction dans le hook partagé `use-echart.ts` :
- **fusion** (`setOption(option, false)`) quand la **structure** (types et nombre de
  séries, types d'axes — signature calculée par `structureSignature()`) est inchangée :
  ECharts met à jour en place, **le slider est préservé** (pas de recreation → plus de
  clignotement) et la fenêtre de zoom survit ;
- **notMerge** uniquement au premier rendu et quand la structure change (ex. nombre de
  séries) — la fusion seule laisserait des **séries fantômes** (vérifié : ECharts 6 ne
  retire pas une série en fusion). `markLine`/`markArea`, UX (position + suppression),
  sont correctement gérés par la fusion (validé en headless sur ECharts 6.1).

Vérifié : typecheck + build ✓ ; E2E Playwright — rendu CPU/RAM/Disk avec slider +
markLine `alloc`, aucune régression, aucune erreur ECharts en console ; sémantique
merge validée par tests headless ECharts 6.1 (préservation `dataZoom`, markLine,
compte de séries). *Note : le clignotement dépend des données live fluctuantes, absentes
de l'environnement de test — à confirmer par l'utilisateur en production.*

---

## ✅ Fait — Sélecteur d'échelle de temps déplacé dans l'en-tête des widgets (issue #37, livré 2026-12-11)

> La pastille **overlay** du sélecteur d'échelle (`RangeSelector`, `absolute top-1 right-1.5`)
> masquait la légende ECharts de tous les graphiques (signalé par l'utilisateur, capture du
> widget « I/O disques (nœud) »). Le sélecteur (`RangeSelectorInline`) passe dans
> **l'en-tête du widget**, à la hauteur du bouton export (slot `extra` de `WidgetFrame`),
> pour toutes les versions courantes.

### Portée (commit `b3b67bf`)

- **hypervision_v4** : page nœud (11 widgets), vue d'ensemble + détail endpoint
  (`res-cpu/ram/storage` — état d'échelle remonté par métrique au niveau page, prop
  `timeframe` contrôlée sur `ResourceChartBody` ; l'overlay ne subsiste que pour la carte
  autonome), panneau « Cluster metrics » (sélecteur dans la rangée d'en-tête interne, à
  côté de l'export) ;
- **vm-view_v4** : monitor nœud (11 widgets) et monitor VM (7 widgets + boucles
  disque/fs/réseau par élément) ;
- **influxdb** : MiniCharts d'historique (sélecteur dans le `CardHeader`) ;
- **versions legacy intactes** (hypervision v1–v3, vm-view v2–v3 — rollback `?v=…`) :
  overlay d'origine conservé.

### Garde-fous

- `dragConfig.cancel` (`button, a, input, select, textarea`) exclut déjà les boutons →
  cliquer une échelle ne déclenche pas le drag de la carte (vérifié E2E) ;
- conteneur `extra` de `WidgetFrame` shrinkable + wrappable (`min-w-0 flex-wrap`) et
  `RangeSelectorInline` borné à `min-w-[150px]` : sur carte étroite (w:4, viewport réduit)
  le sélecteur se replie en **2 rangées** au lieu d'une colonne verticale ou d'un
  débordement (vérifié 720 px et 1440 px) ;
- `whitespace-nowrap` sur la valeur courante (overview/endpoint) — plus de « 12 % » coupé.

Vérifié : typecheck + build ✓ ; E2E Playwright (1440 px + 720 px) — page nœud, vue
d'ensemble, détail endpoint, monitor VM, monitor nœud, page InfluxDB : échelle dans
l'en-tête, légende non masquée, clic d'échelle fonctionnel, slider de zoom préservé.

---

## ✅ Fait — Correctif clignotement des graphiques (issue #38, livré 2026-12-11)

> Signalé par l'utilisateur : « l'arrière-plan clignote toutes les 2-3 s » sur la page
> nœud — la zone de tracé se teignait vers le fond de la carte puis revenait. Deux causes
> cumulées, toutes deux corrigées (commit `f54fad3`).

### Causes & correctifs

1. **Re-fetch à chaque render** : `useTfFetch` (hook partagé `vm-view_v4/components/node-monitor.tsx`)
   avait `fetcher` dans les deps de son effet ; les pages nœud passes un **fetcher en arrow
   inline** (identité neuve à chaque render — pushes WS ~5 s) → l'effet se relançait →
   `setLoading(true)` à chaque render. Correctif : `fetcher` gardé dans une ref → deps
   `[node, tfsKey, tick]` (montage, changement de nœud/échelles, tick 60 s).
2. **Assombrissement visible** : les corps de graphiques appliquaient `opacity-50` au div
   du tracé pendant le re-fetch alors que des données étaient déjà affichées (contrairement à
   l'intention du hook : « les anciennes données restent affichées pendant un re-fetch ») → la
   zone de tracé se teignait vers le fond = clignotement perçu. Correctif : retrait de
   l'assombrissement sur le chemin re-fetch (versions courantes : vm-view_v4 node-monitor ×8,
   vm-monitor ×5, node-diskio-card ×2, hypervision_v4 metrics-panel ×1) ; squelette conservé
   pour le chargement initial / échelle inconnue ; versions legacy (`?v=…`) intactes.

### Vérification (capteur d'opacité DOM, page nœud)

- idle 30 s : **0 bascule** (avant : ~4/20 s) ; toggle thème : **0** ;
- échelle inconnue (1 an) : squelette puis tracé ; retour échelle connue : timeline 100 ms =
  canvas continu, sans assombrissement ; slider dataZoom et clics d'échelle intacts.

---

## ✅ Fait — VMS-V6 : occupation disque réelle des VM QEMU (plan `.opencode/plan/plan/06a`, livré 2026-12-17)

> Correctif urgent hors séquence (`00-MASTER-plan-action.md` §9) : la colonne « Disque » du
> tableau VMs affichait « 0 o » pour toutes les VM QEMU et l'alarme « % disque VM » était
> muette. Cause : `vmSummaries` recopiait `disk` de `/cluster/resources`, qui vaut **toujours
> 0 pour QEMU** (seuls les LXC ont une valeur réelle). Branche `fix/vms-v6-disk-qemu`.

### Correctifs

1. **Serveur** (`core/poller.ts`) : nouvelle fonction exportée **`vmDiskUsage(v, source)`**,
   source unique partagée entre le snapshot (`vmSummaries`) et InfluxDB (`writeInflux`) — les
   deux vues ne divergent plus. LXC inchangé (`disk`/`maxdisk` PVE, `diskSource: 'pve'`) ;
   QEMU en marche + cache agent → somme `usedBytes` (+ `fsTotalBytes` = somme `totalBytes`,
   `diskSource: 'agent'`) ; QEMU sans agent / cache froid / arrêtée → **`null`** (jamais 0),
   `diskSource: 'none'`. Lecture seule du cache agent (`cachedFsUsage`) — aucun fetch nouveau.
2. **Types** (`shared/src/types.ts`) : `VmSummary` gagne deux champs **optionnels** (D6, ajouts
   seulement) : `fsTotalBytes?` et `diskSource?: 'agent' | 'pve' | 'none'`.
3. **Alarmes** : `centreonnsca/metrics.ts` (`vmDiskPct`) redevient fonctionnel sans modification
   (`null` → pas d'alarme au lieu d'un 0 % silencieux). Dénominateur affiné au R4b/ALM-B1b
   (Phase 2, hors périmètre).
4. **Front v4** (correctif minimal, pas de v5) : `vm-table.tsx` info-bulle sur la source
   (agent invité / requis) ; `vm-detail.tsx` dénominateur = `fsTotalBytes ?? maxdiskBytes`
   (barre cohérente avec l'usage agent) + même info-bulle. i18n FR/EN
   (`vm.disk.tooltipAgent`, `vm.disk.tooltipNone`). v1–v3 non touchées (affichent « — »).
5. **Tri** : rien à faire — `sortVmRows` gérait déjà `null` en fin de liste.
6. **Doc** : « Limites connues » + FAQ mises à jour (FR/EN) — occupation disque QEMU = agent
   invité obligatoire.

### Vérification

- 5 nouveaux tests unitaires `vmDiskUsage` (QEMU+agent, cache froid, arrêtée, LXC, LXC 0 sans
  allocation) — **846 tests serveur + 858 shared verts**, build web OK.
- E2E à faire sur le cluster réel : VM avec agent → valeur réelle, VM sans agent → « — ».

### V6bis (même journée, après E2E cluster réel)

- **LXC arrêtée / en pause → « — »** au lieu de « 0 o » : PVE ne mesure le rootfs qu'en marche
  (renvoie 0 sinon). `vmDiskUsage` : LXC → `used` seulement si `status='running'`.
- **Info-bulle explicite** pour ce cas : `vm.disk.tooltipStoppedLxc` (« LXC arrêtée ou en pause
  — occupation disque inconnue »), FR/EN, tableau + Résumé v4.
- Test unitaire ajouté (LXC arrêtée) ; docs FR/EN mises à jour.

### Compatibilité Kubernetes

Rien de nouveau (K5/K6) : le cache agent est dans le worker et la valeur voyage dans le
snapshot — aucun `fs` direct, aucune tâche de fond, aucune nouvelle route.

---

## ✅ Fait — S1 : coutures serveur K1/K2/K5/K6 (socle Phase 1, livré 2026-12-17)

> Premier chantier de la Phase 1 (socle transverse — `.opencode/plan/plan/01a-socle-s1-detail.md`).
> **Aucun changement visible** : du code déplacé derrière des interfaces, en préparation de la
> migration Kubernetes (Lots 1–3). 4 commits sur `master` : `bbc6abd`, `7ba28a6`, `2b20cba`, `740e744`.

### S1.1 (K6) — `bbc6abd` : interface `CollectedData`

- `core/collected-data.ts` : interface de lecture des données vivantes du poller
  (`getMulti`, `getEndpointBackups`, `getEndpointTasks`, `getEndpointReplications`,
  `getPbsServers`, `getSizingInput`).
- `Poller implements CollectedData` ; **12 fichiers de routes** passent au type
  `CollectedData` (plus aucun `poller.getXxx()` direct dans les routes — critère MASTER §5).
- L'engine d'alarmes garde l'accès direct au poller (K7 — worker seul).

### S1.2 (K5) — `7ba28a6` : bus d'événements en mémoire

- `core/bus.ts` : interface `EventBus` + `MemoryBus` (erreurs d'abonnés isolées,
  désabonnement sûr pendant la diffusion).
- `AppContext.bus` ; `WsHub.onBus` relaie `modules-changed` vers les clients WS.
- Pilote : `PATCH /api/admin/modules/:id` publie `modules-changed` (la SPA ignore
  encore le type — reboot à implémenter plus tard ; no-op sans risque).

### S1.3 (K2) — `2b20cba` : `startWorkerServices(ctx)`

- `core/worker-services.ts` : point unique de démarrage des services de fond
  (bases InfluxDB + poller + consolidateur + archiver), **sauté si `role='edge'`**.
- `AppContext.role` (`'all'` défaut — pas de variable d'env `ROLE` maintenant, juste la
  couture) ; garde-fou `engine.start()` du moteur d'alarmes hors rôle `edge`.

### S1.4 (K1) — `740e744` : store de documents

- `core/doc-store.ts` : interface `DocumentStore` (`getDoc/putDoc/deleteDoc/listKeys`) +
  `JsonDocStore` (fichier `<clé>.json`, écriture atomique tmp→rename chmod 600, clés
  sanitizées) + `statMtime` (détail d'implémentation hors interface, pour les caches mtime).
- **2 pilotes migrés** (API publique inchangée, plus de `fs` direct) :
  `ChargebackConfigStore`, `WhatIfCriticalityStore`. Les ~10 autres stores migrent au fil
  de l'eau — le Lot 2 k8s changera l'implémentation (SQLite `node:sqlite`) derrière l'interface.

### Vérification

- **863 tests serveur verts** (+16 : 5 bus + 4 worker-services + 7 doc-store) ; 858 shared ;
  typecheck serveur **identique à la baseline** (30 erreurs préexistantes dans des tests) ;
  builds shared/server/web OK ; smoke test réel OK (health + mode réel + InfluxDB actif).
- Compatibilité Kubernetes : S1 **est** la préparation k8s — K1→Lot 2, K2→Lot 1,
  K5→Lot 3, K6→Lot 3.

---

## ✅ Fait — S2 : store de tâches + artefacts K3/K4/K10 (socle Phase 1, livré 2026-12-17)

> Deuxième chantier de la Phase 1 (`.opencode/plan/plan/01b-socle-s2-detail.md`).
> **Socle pur — zéro changement visible** : aucune route de production migrée
> (ce sera le job d'INF-A/I2 en Phase 3, avec compat). 5 commits sur `master` :
> `a833bd3`, `3b13bf8`, `a380939`, `3cd244f`, `d26be57`.

### S2.1 (K3+K10) — `a833bd3` : store de tâches

- `core/task-store.ts` : `TaskStore`/`JsonTaskStore` au-dessus de `DocumentStore`
  (K1 — `data/tasks/`, un document par tâche, écritures atomiques).
- `SystemTask {id, kind, status queued|running|succeeded|failed|cancelled, progress,
  params, result, error, actor, timestamps}` ; **verrou « une seule tâche active à
  la fois » DANS le store** (`TaskBusyError` — exigence INF-A) ; transitions de
  statut contrôlées.
- **K10** : `markInterruptedOnBoot()` — tâche active retrouvée au boot → `failed`
  « interrompue par un redémarrage » ; `prune()` (200 tâches / 7 j) retourne les
  IDs pour cascade d'artefacts.

### S2.2 (K3+K2+K5) — `3b13bf8` : exécuteur de tâches

- `core/task-runner.ts` : `register(kind, handler)` + `submit()` fire-and-forget,
  `report(progress)` → store + **bus** (canal `task-update`), `cancel(id)` via
  AbortController, hook `onTaskEvent` (audit futur INF-A — pas de dépendance
  core→auth).
- **K2** : `start()` appelé uniquement par `startWorkerServices` — rôle `edge` →
  runner non démarré → `submit` lève (testé).

### S2.3 (K4) — `a380939` : store d'artefacts

- `core/artifact-store.ts` : `LocalArtifactStore` — `data/artifacts/<id>.<ext>`
  (atomique, chmod 600) + méta sidecar via `JsonDocStore` ; `prune(7 j)` +
  `deleteByTaskIds()` (cascade K3→K4).

### S2.4 — `3cd244f` : module `jobs` (routes LECTURE)

- `GET /api/jobs` (+ filtres), `GET /api/jobs/:id`, `GET /api/jobs/:id/artifact`
  (Content-Disposition), `GET /api/artifacts` — guard session global, **aucun
  POST** (la soumission viendra avec INF-A). `/api/tasks` reste le taskcenter PVE.

### S2.5 — `d26be57` : câblage

- `index.ts` : stores + runner sur `AppContext` ; boot = `markInterruptedOnBoot()`
  puis `prune()` + cascade artefacts ; runner dans `startWorkerServices`.
- `WsHub.onBus` : relais `task-update` → frame WS (no-op front, consommateur
  prévu : page « Tâches système »).

### Vérification

- **894 tests serveur verts** (+31 : 8 task-store + 9 task-runner + 6 artifact-store
  + 7 routes jobs + 1 ws-hub) ; typecheck identique à la baseline ; builds OK ;
  smoke test réel OK (`/api/jobs` et `/api/artifacts` montés et gardés — 401 sans
  session, comme attendu).
- 2 bugs attrapés par les tests avant livraison : quota `prune` qui supprimait
  les tâches les plus récentes ; `dataFile` qui recalculait l'extension via
  `safeExt` (attend un nom de fichier).
- Débloque : **INF-A/I2** (premier consommateur), exports volumineux Inventaire,
  simulation Backup, rapports What-if.

---

## ✅ Fait — S3 : briques `shared` vm-ref / node-ref / placement (socle Phase 1, livré 2026-12-17)

> Troisième chantier de la Phase 1 (`.opencode/plan/plan/01c-socle-s3-detail.md`).
> **Bibliothèques pures — zéro consommateur migré, zéro changement de
> comportement.** 4 commits sur `master` : `850b6d6`, `0d4d6b3`, `9016821`, `0989402`.

### S3.1 (D5) — `850b6d6` : `vm-ref.ts`

- `vmKey(ep, vmid)` → `"endpoint/vmid"` (format canonique, aligné sur les clés
  de criticité What-if) ; `parseVmRef` STRICT (null, jamais throw — refuse le
  vmid seul : c'est le bug V1) ; `vmLink(ref)` = seul générateur de liens VM.

### S3.2 (§3) — `0d4d6b3` : `node-ref.ts`

- `NodeRef {cluster, node}`, `nodeKey`/`parseNodeRef`, `matchNodeRef(host,
  known[])` — résolution hôte Telegraf ↔ nœud **par cluster**, correspondance
  exacte uniquement, ambigu/inconnu → `null` (jamais de devinette).

### S3.3 (D3) — `9016821` : `placement.ts` (extraction PRA)

- `nodeAllocations` + `freeCapacityElsewhere` extraites de `computePra`, qui
  les **consomme** (plus de duplication). Nom `placement.ts` et non
  `capacity.ts` (déjà pris par le forecast GitHub #43 — écart documenté).
- **PRA prouvé inchangé** : les 18 tests `pra.test.ts` existants passent sans
  modification + 9 nouveaux tests placement (plancher 0, exclusions, champs
  absents).

### S3.4 — `0989402` : exports + collision résolue

- Exports `index.ts` shared ; **collision détectée au build** : global-search
  exportait déjà `vmLink` (ancien format tree-scoped) → renommé `searchVmLink`
  (href inchangés — la bascule est le job de VMS-A).

### Vérification

- **879 tests shared verts** (+21 : 5 vm-ref + 7 node-ref + 9 placement),
  **894 serveur verts**, builds shared/server/web OK.
- Débloque : VMS-A/B1 (liens VM + correctif V1), WIF-C/E (placement), OVW-C,
  INF-B4 (node-ref), ALM-B2 (`vmKey`).

---

## ✅ Fait — S4 : limiteurs PVE + InfluxDB D7 (socle Phase 1, livré 2026-12-17)

> Quatrième chantier de la Phase 1 (`.opencode/plan/plan/01d-socle-s4-detail.md`).
> **Zéro changement visible** : primitives testées posées sur `ctx` + 1 pilote.
> 4 commits sur `master` : `19db961`, `b4114ed`, `00cd99c`, `1f684c6`.

### S4.1 — `19db961` : `core/gate.ts` (PrioritySemaphore)

- `run(priority, fn)` — files FIFO par priorité, **priorité stricte** au
  relâchement (interactif devant fond — D7), slot toujours libéré
  (try/finally), compteurs observables. Famine du fond non garantie
  (documenté — age-limit seulement si mesure).

### S4.2 — `b4114ed` : `core/pve-limiter.ts` (`ctx.pveLimiter`)

- Une `PrioritySemaphore` **par endpointId** (concurrence globale défaut 16,
  constante exportée) — `run(epId, fn)` + `map(epId, items, fn, concurrency)`
  (batch borné par appel ⊕ budget global partagé). D7 : les modules cessent
  d'empiler leurs `mapLimit` locaux sur la même API PVE.

### S4.3 — `00cd99c` : `core/influx-gate.ts` (`ctx.influxQueryGate`)

- Concurrence max défaut 6, `interactive(fn)` (routes) vs `background(fn)`
  (fond) au-dessus de `PrioritySemaphore`. Les tâches lourdes restent hors
  gate (file K3). Branchement runtime de `InfluxClient.querySql` = INF-B.

### S4.4 — `1f684c6` : pilote supervision

- Chaque `getRrddata` du fan-out historique datastore passe par
  `ctx.pveLimiter.run(ep.id, …)` (fallback direct si absent). Le bornage local
  (5 par vague) est conservé : 5 ≤ 16 → zéro changement visible.

### Vérification

- **912 tests serveur verts** (+18 : 7 gate + 7 pve-limiter + 4 influx-gate) ;
  typecheck identique à la baseline ; builds server/web OK ; smoke test réel OK.
- Débloque : INV, DRF, WIF, ALM-F/G, VMS graphiques, INF-B (brancheront leurs
  mapLimit/query sur ces limiteurs).

---

## ✅ Fait — S5 : composants UI + téléchargement + neutralisation CSV (socle Phase 1, livré 2026-12-17)

> Cinquième chantier de la Phase 1 (`.opencode/plan/plan/01e-socle-s5-detail.md`).
> **Pièces réutilisables livrées (non appliquées) + tous les exports CSV
> existants neutralisés.** 5 commits sur `master` : `d5a05b0`, `dd44a5c`, `d9fef3c`,
> `27bd5e6`, + docs.

### S5.1 — `d5a05b0` : `web/src/lib/download.ts`

- `downloadBlob`/`downloadText` — lien attaché au DOM + `revokeObjectURL`
  **différé** (corrige le bug E1 : téléchargement vide Firefox/Safari) ;
  `datedFilename` (E9 — nom daté).

### S5.2 — `dd44a5c` : `components/ui/sortable-head.tsx`

- `<th aria-sort>` triable accessible (clavier Tab→Entrée) + helper pur
  `toggleSort`. **Sans migration** — l'application aux tables = BKP-D.

### S5.3 — `d9fef3c` : `components/ui/collapsible-section.tsx`

- Props BKP-E (`title`, `count?`, `defaultOpen?`, `badge?`), `aria-expanded`,
  chevron animé, `COLLAPSE_THRESHOLD = 20`. **Sans application** — BKP-E.

### S5.4 — `27bd5e6` : neutralisation CSV appliquée à TOUS les exports existants

- `csvCell` (shared) étendue OWASP : formules `= + - @` **+ `\t`/`\r`**, CR au
  milieu = quoting ; tests shared.
- `invToCsv` → `csvCell` (quoting uniquement si nécessaire — diff de format
  assumé, contenu identique) ; les 5 sites front (network, storage,
  monitor-charts, audit-log, backups) passent à `csvCell` — duplicates supprimés.
- Costs déjà neutralisé (`buildCsv`) — rien à faire.

### S5.5 — pilote Inventaire

- `proxmox-inventory.tsx` → `downloadText` + `datedFilename` (corrige E1+E9
  sur cette page). Les 7 autres sites de téléchargement migrent via les pistes.

### Vérification des risques (demandée par l'utilisateur)

- **D6 (serveur = ajouts seulement)** : aucun changement de route côté serveur ;
  le seul impact serveur = `csvCell` étendue (costs : seules des cellules
  contenant `\r` changent — quasi inexistant en données coûts) ; 912 tests
  serveur verts.
- **Diff de format `invToCsv`** (quoting) : assumé et testé ; INV-A refondra le
  CSV FR/EN de toute façon ; signalé dans la doc.
- **Non-régression CSV front** : `csvCell` quoting ≥ l'ancien `esc` (règles
  supplémentaires `;` et `\r`) — aucun parseur Excel/Sheets cassé ; builds web OK.
- **Composants sans consommateur** : zéro risque runtime (tree-shake si non
  importés) ; validation manuelle à leur branchement (BKP-D/E).
- 881 shared + 912 serveur verts ; typecheck web OK ; builds shared/server/web OK ;
  smoke test réel OK.

---

## ✅ Fait — INV-A lot 1 : exports Inventaire Proxmox exploitables (livré 2026-12-17)

> Plan : `.opencode/plan/plan/04a-exports-inventaire-detail.md` (validé « les deux » :
> lot 1 hotfix + lot 2 refonte, avant S9). Déclencheur : export CSV réel (174 VMs)
> jugé « pas bon ». 4 commits sur `master`, tous poussés.

- **1.1 E2 (`d3b8442`)** — nombres Excel FR : `numCell` (virgule décimale `94,6`,
  cellule **vide** si null — plus de `N/A` dans CPU %, RAM, uptime) dans `invToCsv` ;
  colonnes texte inchangées.
- **1.2 E4 (`1c0efb3`)** — colonne **« Agent »** (`actif`/`inactif`/`N/A`, ordre du
  tableau) + « Host » → **nom** d'endpoint via `InvExportOpts.endpointNames` (page web :
  `useMemo` depuis `data.endpoints`).
- **1.3 E10 (`1c452d7`)** — `fmtUptime` exporté (`12 j 07 h 20 m`) : colonne texte
  « Uptime » en plus de « Uptime (s) » (secondes conservées pour calculs) + ligne TXT.
- **1.4 E12 (`8de5bf3`)** — **hostname QEMU réel via l'agent invité** : `getHostName`
  (`GET …/agent/get-host-name`, clé PVE `host-name`, validé live 2026-12-17 : VM 100 →
  `VMIA`), cache 5 min + timeout 8 s, 4ᵉ champ du `getAgentBundle`
  (rétro-compatible — poller déstructure `{ fs }`) ; `hostname: agent ?? config ?? null`
  (QEMU = hostname réel OS, LXC = repli config) → colonne enfin renseignée sur le
  parc QEMU (avant : 174/174 N/A, cause structurelle `c.hostname` inexistant en QEMU).
- **Validation** : 885 shared + 913 serveur verts (+4 tests) ; typecheck serveur =
  baseline (30 erreurs préexistantes, aucune nouvelle) ; builds shared/server/web OK ;
  app relancée (pid 215137, mode réel) ; vérif live client compilé : 5/6 QEMU tournants
  avec hostname (VM 108 = agent muet → null, repli config attendu).
- **Diff de format CSV assumé** (décimales virgule + colonnes Agent/Uptime) : documenté
  ici + notice module FR/EN ; rechargement d'onglet requis avant re-export (fichiers
  collés = format pré-S5.4).
- **Lot 2** (refonte `INV_COLUMNS`, CSV FR/EN i18n, TXT, JSON envelopé, portée
  d'export) : détaillé au démarrage, après validation utilisateur de l'export lot 1.

---

## ✅ Fait — INV-A lot 2 : refonte des exports Inventaire Proxmox (livré 2026-12-17)

> Plan : `.opencode/plan/plan/04b-exports-inventaire-refonte.md` (validé « go »).
> Sous-lots 2.1–2.6, 6 commits sur `master`, tous poussés. D8 respecté : **shared + web
> uniquement, zéro changement serveur**.

- **2.1 E4 définitif (`beda1be`)** — `INV_COLUMNS` (shared) : **source unique** des 24
  colonnes (ordre figé, libellés inline fr/en + `labelKey` écran) ; `invToCsv` la consomme
  (en-tête « Agent » → « Agent PVE ») ; la **table web la consomme** (21 colonnes écran
  inchangées, les 3 export-seules noyau/arch/uptime-texte sautées via `RENDERED_KEYS`).
- **2.2 E7+E2 (`4558c73`)** — **CSV localisé fr/en** : `InvLocale` ; `fr` = `;` + virgule
  décimale (défaut, rétro lot 1), `en` = `,` + point ; valeurs localisées
  (`actif/inactif` ↔ `active/inactive`, `oui/non` ↔ `yes/no`) ; en-têtes = `t()` web
  (repli libellés inline) ; `InvExportOpts += locale/labels`.
- **2.3 E5+E6 (`833e4e7`)** — **TXT refondu** : ordre reçu respecté (plus de retri
  nœud/vmid) ; colonnes VMID/Nœud/Type/État/Agent/CPU %/RAM/Nom à largeurs **calculées**
  (max 48, troncature `…`) ; tête « Généré le … · n/m VM(s) · Filtres : … »
  (`invFilterSummary`, nouvelle fonction pure) ; E6 : disque à taille inconnue → `N/A`
  (jamais `0/0Mo`) ; bloc détail conservé ; `InvExportOpts += generatedAt/filters/scope`.
- **2.4 E8 (`9d5a2b1`)** — **JSON envelopé auditable** :
  `{ generatedAt?, locale, filters, sort?, count, endpoints:[{id,name}], rows }` ;
  clés par ligne **conservées** (compat : `os/cpu/ram` imbriqués, `uptime_s`…) +
  `agentActive` + `endpointName` ; `InvExportOpts += sort`.
- **2.5 E10 (`7f809c2`)** — **portée d'export** : sélecteur « Vue filtrée » (défaut) /
  « Tout l'inventaire » (tri écran, filtres ignorés, fichier `-complet`) ; i18n
  `pxinv.export.scope.*` + hint mis à jour.
- **2.6 validation + docs** — **bug découvert par l'E2E et corrigé (`4998c34`)** :
  `invToFormat` n'était pas propagé à `invToJson` → enveloppe exportée sans
  `generatedAt`/`sort`, `filters: null` ; fix + test de non-régression.
- **Validation de bout en bout** (règle « toujours vérifier sur l'app qui tourne ») :
  895 shared + 913 serveur verts (+6 tests vs lot 1) ; typecheck serveur = baseline ;
  builds shared/web OK ; app relancée ; **Playwright + exports réels** : table
  inchangée (21 col, filtre Type=qemu → 8 lignes) ; CSV EN (`,` + point + `active`/`no`,
  24 col) ; TXT (tête `Généré le … · 11/11 VM(s)`, largeurs, bloc détail) ; JSON
  (enveloppe complète `generatedAt/locale/filters/sort/count/endpoints/rows`) ;
  portée : all + filtre → 11 lignes `-complet`, view → 8 lignes.
- **Docs** : STATUS.md (cette section) + notices module FR/EN (section export refaite :
  portée + locales + TXT/JSON refondus ; limite « export de la vue filtrée uniquement »
  remplacée par « TXT en français uniquement » ; FAQ mise à jour).
- **Suite** : S9 (ordre MASTER) — INV-B (chantier B du plan 04) ensuite.

---

## ✅ Fait — S9 : liens VM au format canonique D5 (`vmLink()`, livré 2026-12-17)

> Plan : `.opencode/plan/plan/01f-socle-s9-detail.md` (validé « go »). Socle transverse
> S9 du 00-MASTER §5 — règle **D5** (identité des VM / format des liens). 2 commits code +
> docs, tous poussés. **100 % web — aucun changement shared ni serveur** (`vm-ref.ts`
> livré en S3 est consommé tel quel).

- **9.1 (`ce095b9`)** — **v4 accepte le format canonique** `?vm=<endpointId>/<vmid>` :
  résolution EXACTE via `parseVmRef` (fini le `Number("proxmox/100")` → `NaN` → échec
  silencieux) ; plus d'ambiguïté inter-endpoints (le bug V1). Malformé → pas de détail,
  pas de crash. **Legacy `?vm=<vmid>` (+ scope `tree`) inchangé** (compat bookmarks +
  clics internes arborescence/tableau).
- **9.2 (`da58f3b`)** — **`vmLink()` = seul générateur** : les 4 sites émettant l'ancien
  format `/vms?tree=<ep>/<nœud>&vm=<vmid>` migrés — topologie (liste VM segment +
  composant `VmLink`, prop `node` retirée), inventaire réseau (lien par ligne), audit
  (constat `kind=vm` + garde-fou `vmid`). Diff assumé : les liens perdent le scope `tree`
  (tableau non pré-filtré sur le nœud) ; le détail s'ouvre sur la bonne VM. Recherche
  globale (`searchVmLink`) : bascule = job VMS-A (documenté S3).
- **Validation E2E** (règle « toujours vérifier sur l'app qui tourne ») : 895 shared +
  913 serveur verts ; Playwright — URL directe `?vm=proxmox/100` → détail ia-u24-01 ;
  legacy `?tree=proxmox/proxmox&vm=100` → inchangé ; `?vm=proxmox/999`, `?vm=proxmox/abc`,
  `?vm=a/b/c` → pas de détail, pas de crash ; **audit** : constat « BackupServeur » →
  `/vms?vm=proxmox/108` → détail #108 ; fermeture → paramètre `vm` retiré ; **topologie** :
  panneau nœud ia-u24-01 → « Ouvrir dans Vue VM » émet `/vms?vm=proxmox/100` → détail
  correct ; **inventaire réseau** : hrefs canoniques émis.
- **Docs** : aucune notice à changer (le format littéral n'y est pas documenté — vérifié) ;
  01f marqué livré + pointeur 00-MASTER.
- **Suite** : INV-B (chantier B du plan 04), puis S6–S8/S10 selon l'ordre MASTER.

---

## ✅ Fait — INV-B : filtres cohérents et données à jour (livré 2026-12-17)

> Plan : `.opencode/plan/plan/04c-inventaire-filtres-rafraichir.md` (validé « go +
> ajustement » = anti-abus 30 s + exclusion null + ordre B1→B5). Chantier **B** du plan 04.
> 4 commits code + docs, tous poussés. **D6 respecté** : côté serveur, ajouts seulement
> (champs optionnels `computedAt`/`stale`/`error`, `generatedAt` conservé).

- **B1 (`ab357eb`, F1)** — options de filtre sur l'**inventaire complet** : la table reçoit
  `optionVms` (= `allVms`) pour les listes nœud/type/état ; les lignes affichées restent
  filtrées. Avant : options dérivées des rows → listes qui se vidaient après sélection.
- **B2 (`814b55a`, F2+F3+F4)** — serveur `proxinventory` :
  - `?refresh=1` → recompute **synchrone** (single-flight unifié `inflight` partagé
    background + forcé), **throttle anti-abus 30 s** par endpoint ;
  - `computedAt` (âge **réel** — plus de `generatedAt` trompeur), `stale` (cache > TTL),
    `error` (dernière erreur) — champs optionnels D6 ;
  - **cold start parallèle** (`Promise.all` au lieu de `for…await`, ordre conservé) ;
  - endpoint en échec → **entrée `error` visible** (au lieu de disparaître) ; refresh forcé
    en échec avec cache → valeur stale servie + `error` (SWR préservé).
  - Tests serveur **916 verts (+3)** : refresh+throttle, dégradation avec/sans cache,
    parallélisme ; test « endpoint down » mis à jour (entrée error).
- **B3 (`229a9d0`)** — UI : bouton **Rafraîchir** = `?refresh=1` (recompute forcé) ;
  **« Données du {{at}} »** = plus ANCIEN `computedAt` (repli `generatedAt` compat) ;
  **bandeau** par endpoint en erreur (+ « Dernière valeur connue servie ») — le `stale`
  seul (recompute SWR en cours) n'affiche pas de bandeau (état transitoire normal,
  pas de scintillement tous les 5 min) ; i18n `pxinv.dataFrom`/`endpointError`/
  `endpointErrorStale` fr+en.
- **B4 (`e6f4fde`, F5+F6)** — `filterInvRows` : helper `bounded` — **borne posée + valeur
  null → ligne exclue** (« inconnu ne satisfait pas la borne », au lieu du `?? 0` qui
  faisait passer une VM sans data à un « max » à tort) ; sans borne : null neutre.
  **Diff de comportement assumé** (validé utilisateur). Filtres **RAM/disque saisis en Go**
  (conversion ×1024 à la frontière UI — `InvFilter` reste en Mo), libellé « Go » ; CPU en %.
  896 shared verts (+1).
- **Validation E2E** : 896 shared + 916 serveur verts ; typecheck serveur = baseline ;
  builds OK ; app relancée ; Playwright — F1 : Type=qemu → sélecteur propose toujours
  lxc+qemu ; F2/F3 : « data as of 17/12/2026 14:59:49 » affiché, `?refresh=1` →
  `computedAt` avance, 2ᵉ refresh immédiat → throttle (inchangés) ; F5 : RAM min = 4 (Go)
  → 2 VMs ≥ 4 Go (en Mo : les 11 seraient passées).
- **Complément de validation « tout vu de mes yeux »** (2026-12-17) : clic **réel** sur le
  bouton Rafraîchir → fetch capturé = `/api/proxmox-inventory?refresh=1` ; filtre **disque**
  en Go : min = 1 → 8 lignes (3 VMs sans data disque exclues — F6 vue à l'écran), min = 100
  → 4 VMs ≥ 100 Go ; **bandeau d'erreur vérifié sur un vrai endpoint injoignable**
  (endpoint fantôme `192.168.254.99` ajouté temporairement à clusters.json, puis
  configuration restaurée à l'identique) : « Endpoint Endpoint-Panne-Test in error:
  fetch failed », les 11 VMs saines toujours affichées, bandeau absent après restauration.
- **Docs** : notice module FR/EN (filtres Go + sémantique bornes, Rafraîchir forcé +
  anti-abus 30 s, « Données du … », bandeau endpoint) + FAQ fraîcheur mise à jour.
- **Suite** : S6–S8/S10 selon l'ordre MASTER ; INV-C ensuite (plan 04).

---

## ✅ Fait — INV-C : URL partageable, perf, accessibilité (livré 2026-12-17)

> Plan : `.opencode/plan/plan/04d-inventaire-url-perf-a11y.md` (validé « go »).
> Chantier **C** du plan 04. 3 commits code + docs, tous poussés. Un seul ajout
> **shared rétro-compatible** (`invSearchHay` + paramètre optionnel `index` —
> `filterInvRows` sans index : comportement et tests inchangés).

- **C1 (`c950f87`)** — **deep-link URL** (pattern storage) : `q`, `sort=<key>:<dir>`,
  `node/type/status/agent`, bornes `cpuMin/cpuMax/ramMin/ramMax/diskMin/diskMax`
  (**en Mo — contrat interne** ; saisie Go = conversion d'affichage).
  `replace: true`, défaut = paramètre supprimé ; **valeurs malformées ignorées**
  (tri inconnu → vmid asc, borne non numérique/négative → null) — jamais de crash.
  `fmt`/`scope` restent locaux.
- **C2 (`33c4f89`)** — **perf** : shared `invSearchHay(v)` (chaîne de recherche extraite)
  + `filterInvRows(vms, f, index?)` — hachage VM→hay **optionnel** (898 shared +2 :
  champs couverts, index = résultat identique) ; page : `useDeferredValue` sur le filtre,
  index mémoïsé sur `allVms` (une reconstruction par chargement au lieu d'une par
  frappe), **pagination [100, 250, Tout]** défaut 250 + Précédent/page X/Y/Suivant
  (affichée seulement si `rows > pageSize` ; découpe d'**affichage** seulement —
  l'export suit la vue filtrée complète — diff assumé). i18n `pxinv.pageSize`/
  `page.all`/`pageOf`/`pagePrev`/`pageNext` fr+en.
- **C3 (`9c39b6f`)** — **accessibilité** : `SortableHead` (socle S5, premier
  consommateur) += prop `children` (additive — le filtre par colonne sous le
  libellé) + bouton `flex w-full` (clic sur tout l'en-tête) ; en-têtes triables de la
  table migrés → **`aria-sort`** + **tri au clavier** (Tab+Entrée) ; `aria-label` de
  chaque filtre (`pxinv.filter.ariaAll/ariaMin/ariaMax` fr+en) ; compteur
  « X / Y VM affichées » en `role="status" aria-live="polite"`.
- **Validation E2E (tout vu de mes yeux)** : 898 shared + 916 serveur verts, typecheck
  serveur = baseline, builds OK ; Playwright — C1 : saisie+filtre+tri →
  `?q=ia&sort=vmid%3Adesc&type=qemu&cpuMin=10`, navigation directe sur l'URL →
  vue restaurée (1 ligne), URL malformée `?sort=inexistant&cpuMin=abc&diskMax=-5`
  → défaut 11 lignes sans crash ; C2 : select pagination défaut 250 (options
  100/250/Tout ; 11 VMs labo → pas de Prev/Next, seuil non déclenché comme prévu) ;
  C3 : 13 en-têtes `aria-sort` (VMID ascending au repos), clic → descending + URL,
  2ᵉ clic → param supprimé, **Entrée sur « Name »** → `?sort=name:asc`, aria-label
  sur selects/inputs, compteur polite, libellés d'en-têtes inchangés.
- **Docs** : notice module FR/EN (URL partageable, pagination), STATUS.md, plans.
- **Suite** : INV-F3 (conformité) puis S6–S8/S10 selon l'ordre MASTER.

---

## ✅ Fait — INV-F3 : contrôles de conformité du parc (livré 2026-12-17)

> Plan : `.opencode/plan/plan/04e-inventaire-conformite.md` (validé « go »).
> Fonctionnalité **F3** du plan 04 (« meilleur rapport valeur/effort »). 3 commits
> code + docs, tous poussés. **D6 non concerné** : 100 % shared pur + web.

- **F3.1 (`8a8e687`)** — moteur shared pur :
  - `os-eol.ts` : table **versionnée et documentée** (Ubuntu LTS + intermédiaires,
    Debian 10-13 par numéro/codename, CentOS/Rocky/Alma, Windows Server 2012-2022)
    + `osEolInfo(osPretty, now)` → `eol` / `soon` (< 6 mois) / `ok` / `unknown`.
    Maintenance assumée : revue annuelle, sources canoniques en en-tête. **OS hors
    table = `unknown` → aucun finding** (jamais de faux positif).
  - `invCompliance(vms, { now? })` → `Map<InvVm, InvFinding[]>` — **7 codes** :
    `os-eol` (crit) / `os-eol-soon` (warn) / `agent-down` (crit, QEMU running +
    QGA KO) / `ip-dup` + `mac-dup` (warn, **O(n)** par Map, intra + inter-endpoints,
    évaluées contre les AUTRES machines) / `unowned` (warn, sans tag ni note) /
    `disk-full` (warn, > 90 %). **Templates exclus** ; `basis` `known` (agent) /
    `assumed` (config PVE) ; `invWorstSeverity`. 914 shared verts (+16).
- **F3.2 (`5060f2d`)** — UI : toggle **« Problèmes (n) »** (deep-link `issues=1`,
  cohérent INV-C C1) — filtrage avant tri ; **badges** dans la cellule Nom (pire
  sévérité + compte, détail en infobulle avec « déduit » si `assumed`) ; PAS de
  colonne dédiée (choix de colonnes = F1) ; i18n `pxinv.problems` + `finding.*` fr/en.
- **F3.3 (`7bac670`)** — exports auditables : `InvExportCtx.compliance?` (calculée
  sur le **parc complet** par l'appelant — les doublures restent évaluées si
  l'export porte un sous-ensemble) ; `INV_COLUMNS` += colonne `compliance` **en FIN**
  (25ᵉ — rétro-compat, hors table) ; CSV codes joints `; ` (propre = vide), JSON
  `rows[i].findings` toujours présent, TXT ligne « Conformité : ⚠ … ». 915 shared (+1).
- **Validation E2E (tout vu de mes yeux, données réelles)** : « Problems (10) » sur
  11 VMs ; badges avec **doublure IP réelle** (« Duplicate IP — AMD-IA ») + disk-full
  (« / 93% ») + unowned ; clic → `?issues=1` (10 lignes) ; rechargement direct →
  filtre restauré ; **exports réels capturés** : CSV `…Template,Problems` + cellule
  `unowned` ; JSON 10/11 findings typés + `[]` sur la propre ; TXT 10 lignes
  « Conformité : ⚠ disk-full (/ 93%), ip-dup (…) ».
- **Docs** : notice module FR/EN (7 codes + sévérités, filtre partageable, exports,
  maintenance EOL), STATUS.md, plans.
- **Suite** : chantier Inventaire terminé (INV-A/B/C + F3). Reste F1/F4/F7 (plan 04)
  et S6–S8/S10 (socle).

---

## ✅ Fait — INV-F1 : choix des colonnes + vues nommées (livré 2026-12-17)

> Plan : `.opencode/plan/plan/04f-inventaire-colonnes-vues.md` (validé « go »).
> Fonctionnalité **F1** du plan 04. 2 commits code + docs, tous poussés.
> **D6 non concerné** : shared pur (1 option d'export) + web.

- **F1.1 (`7d8697d`)** — choix des colonnes :
  - shared : `InvExportOpts.columns?` — `invToCsv` filtre `INV_COLUMNS` (ordre
    conservé), **conformité TOUJOURS en FIN** (audit) ; TXT/JSON figés (diff assumé) ;
  - table : prop `columns?` + export `INV_SCREEN_COLUMNS` (21 colonnes écran) ;
  - page : bouton **« Colonnes »** → panneau à cases (Tout / Rien = Nom seul),
    `localStorage prox4u.inv.columns` validé au chargement (clés inconnues ignorées,
    **« Nom » jamais masquable**) ; l'export CSV suit le choix ;
  - **bug révélé par les tests** : pas de valeur persistée → défaut TOUTES les
    colonnes (au lieu de 0).
- **F1.2 (`f049677`)** — vues nommées : `InvSavedView { name, params, columns }`
  (`localStorage prox4u.inv.views`, max 20, nom unique insensible casse/trim,
  remplacer si existant) ; UI **« Vues (n) »** : appliquer (clic) / supprimer (✕) /
  enregistrer l'état courant ; **appliquer = params URL (replace) + colonnes
  validées** → la vue redevient partageable par construction (deep-link C1) ;
  stockage corrompu → entrées ignorées sans crash (discipline C1). V2 documentée :
  vues côté serveur via `UserConfigStore` existant.
- **Validation E2E (tout vu de mes yeux, données réelles)** : 21 → 18 colonnes
  (Hostname/VMID/Tags décochés), rechargement → persisté ; **export CSV réel** =
  sous-ensemble choisi + « Problems » en FIN ; vue « Vue QEMU test » (q=?type=qemu)
  appliquée depuis un état nu → URL + filtre + 8 lignes restaurées ; suppression →
  `[]` ; `localStorage` corrompu (JSON + `["inconnue", 42, "name"]`) → pas de crash,
  clés valides seules conservées.
- **Régression** : 916 shared + 916 serveur verts, typecheck serveur = baseline.
- **Docs** : notice module FR/EN (colonnes, vues, export CSV), STATUS.md, plans.
- **Suite** : reste F4 (sous-totaux) / F7 (liens inter-modules) (plan 04) et
  S6–S8/S10 (socle) ; F2/F5/F6 en V2.

---

## ✅ Fait — INV-F4 : regroupement avec sous-totaux (livré 2026-12-17)

> Plan : `.opencode/plan/plan/04g-inventaire-groupement.md` (validé « go »).
> Fonctionnalité **F4** du plan 04. 3 commits code + docs, tous poussés.
> **D6 non concerné** : shared pur + web uniquement.

- **F4.1 (`45e6b3b`)** — moteur shared `groupInvRows` :
  - `InvGroupBy = 'endpoint' | 'node' | 'os' | 'tag'` ; `InvGroup { key, label,
    rows, totals }` ; totaux null-safe (count/running/ramAllocMb/cpuCores/diskMb/
    templates via `invTotalDiskMb`) ;
  - ordre d'entrée conservé dans un groupe, groupes triés par libellé (fr),
    **« sans tag » en dernier** ; clé nœud `host|node` (homonymes séparés) +
    préfixe endpoint **seulement si ≥ 2 endpoints** ; multi-tags = présent dans
    CHAQUE groupe (duplication assumée — lecture « parc par tag »).
- **F4.2 (`bb3f084`)** — écran :
  - sélecteur **« Groupement »** (plat/endpoint/nœud/OS/tag) + **deep-link
    `group=`** tolérant (inconnu → plat, discipline C1) ;
  - table : prop `display?` (`InvDisplayRow`) — **en-têtes `<tr>` repliables**
    (bouton `aria-expanded` + chevron, état en session), badge count + sous-totaux
    compacts, **ligne « Sous-total »** (totaux du groupe COMPLET — discipline parc
    complet dès INV-F3) ; mode plat inchangé ;
  - **la pagination porte sur les lignes DISPLAY** en mode groupé (compteur
    « N machines » inchangé) ; vues F1.2 capturent `group=` automatiquement.
- **F4.3 (`49abe78`)** — exports (`InvExportOpts.group?`, groupes recalculés via
  `groupInvRows` dans chaque fonction) :
  - **TXT** : « Groupé par : … » en tête, récap PLAT inchangé, blocs détail par
    groupe (`== libellé (n) ==` + ligne `Sous-total`) ;
  - **CSV** : colonne **« Groupement » EN PREMIÈRE** — jamais filtrable par
    `opts.columns` (principe d'audit comme la conformité en FIN) ; multi-tags
    joints `|` ; lignes plates (pas de sous-totaux intercalaires — Excel) ;
  - **JSON** : écho `groupBy` seul (rows plats).
- **Bug révélé par les tests** : le repli d'un groupe ne masquait que le
  sous-total — les lignes VM portent désormais la clé de groupe (`gkey`).
- **Validation E2E (tout vu de mes yeux, données réelles)** : endpoint → 2 groupes
  + sous-totaux exacts ; nœud → libellés préfixés (multi-endpoints) ; tag →
  « Untagged » en dernier ; repli 15→12→15 lignes ; `group=inexistant` → plat ;
  **exports réels** : CSV « Group » en première colonne, TXT « Groupé par : tag »
  + bloc + Sous-total ; vue « Vue OS test » (q=?group=os) appliquée → groupage
  restauré.
- **Régression** : 923 shared (+7) + 916 serveur verts, typecheck serveur = baseline.
- **Note** : `CollapsibleSection` (S5) reste **sans consommateur** — écarté ici
  (un repli dans un `<table>` plaide pour un `<tr>` d'en-tête, pas une section).
- **Suite** : reste **F7** (liens inter-modules) (plan 04) et S6–S8/S10 (socle) ;
  F2/F5/F6 en V2.

---

## ✅ Fait — INV-F7 : liens inter-modules + colonne « Dernier backup » (livré 2026-12-17)

> Plan : `.opencode/plan/plan/04h-inventaire-liens-intermodules.md` (validé « go »).
> Fonctionnalité **F7** du plan 04. 3 commits code + docs, tous poussés.
> **D6 non concerné** : routes existantes (`/api/backups`, cache poller 15 min) —
> zéro changement serveur.

- **F7.1 (`3a06c62`)** — colonne écran **« Liens »** (en FIN, **hors `INV_COLUMNS`**
  → exports strictement inchangés) : 3 icônes par ligne — **Vue VM** via `vmLink`
  (SEUL générateur canonique, S9), **topologie** `/topology?view=<endpoint>&q=<IP
  sans masque CIDR>`, **backups** `/backups?ep=<endpoint>&q=<vmid>` ; colSpan
  ajusté (groupes / sous-total / ligne vide).
- **F7.2 (`dd3a4d6`)** — **deep-link page /backups** : `ep` + `q` dérivés de l'URL
  (source unique, pattern C1 `replace:true`) ; `ep` absent/inconnu → défaut premier
  endpoint **disponible** écrit dans l'URL ; champ recherche + sélecteur écrivent
  l'URL. Zéro changement API.
- **F7.3 (`ba133c0`)** — colonne écran **« Dernier backup »** :
  - `fetchBackups()` en **parallèle** au chargement (échec silencieux → « — »,
    jamais bloquant ; le Rafraîchir de l'inventaire ne force PAS les backups —
    documenté) ; map `host/vmid` (vmid unique **par endpoint**)；
  - âge lisible (min/h/j — clés i18n `backups.age.*` réutilisées), teinte warn
    **≥ 48 h** (même seuil que la carte « oldest » du module backups), **« Jamais »**
    (warn) si jamais backupé, **templates « — »** (exclusion RPO alignée)；
    title = date + taille (`lastBackupSize` en **octets** → conversion explicite)；
  - `INV_EXTRA_COLUMNS` (`lastBackup`, `links`) : cochables dans le panneau
    « Colonnes » (même `localStorage`), validation/vues/Tout étendus à
    `INV_ALL_KEYS` (23) ; **migration** : sélection persistée contenant les 21
    colonnes (défaut pré-F7) reçoit les extras — sélection partielle explicite
    ne les ajoute pas.
- **Validation E2E (tout vu de mes yeux, données réelles)** : hrefs vérifiés +
  **clic réel** Vue VM → `/vms?vm=proxmox/100` ; `/backups?ep=proxmox&q=100` →
  endpoint + recherche pré-remplis, table filtrée sur ia-u24-01 ; `ep=inconnu` →
  défaut ; 23 colonnes écran (« Never » warn + « 5 d ») ; panneau 23 cases,
  décocher → 22 ; **CSV réel identique avant/après F7** (Group en tête via F4.3,
  Problems en FIN, aucun extra) ; colSpan groupe = 23.
- **Régression** : 923 shared + 916 serveur verts, typecheck serveur = baseline.
- **Docs** : notice module FR/EN (liens inter-modules), STATUS.md, plans.
- **Suite** : chantier Inventaire **terminé** (INV-A/B/C/F3/F1/F4/F7 — F2/F5/F6
  en V2). Reste le socle : **S6, S7, S8, S10**.

---

## ✅ Fait — Socle S7/S8/S10 : fenêtres de maintenance, timeline bornée, contrat cibles (livré 2026-12-17)

> Plan : `.opencode/plan/plan/14-socle-s7-s8-s10-detail.md` (validé « go »).
> Reste du socle Phase 1 (**S6** = plan 15 à rédiger). 6 commits code + docs, tous poussés.
> **D6 respecté** : serveur en ajouts seulement (nouvelles routes, champ optionnel
> `daily`) ; pages v1 inchangées.

- **S10.1 (`81ecea6`)** — contrat `target.kind` (conception + types, **engine inchangé**) :
  `shared/alarm-target.ts` — `AlarmTargetKindV2` (vm/node/cluster **live** + pbs/influx/group
  **planned** contractuels), table `TARGET_KIND_SPECS` (propriétaire des données K5/K6,
  branche `hostCheckState`, identité D5, exemple, statut), `isKnownTargetKind` strict,
  `assertTargetKindHandled` — garde ALM-A : sorte planned/inconnue → **UNKNOWN explicite**,
  jamais la branche quorum par défaut (D2). `TargetKind` existant INTACT.
- **S7.1 (`f811e05`)** — shared `maintenance.ts` : `MaintenanceWindow` (schéma D4 : scope
  cluster/node/vm/tag/rule, `endpointId` TOUJOURS requis D5, start/end, motif obligatoire,
  ticket, auteur, effets figés alarms/drift/statusPage), `parseMaintenanceWindow` STRICTE
  (cohérence scope/champs, null sur malformé — jamais de throw) ; prédiscats purs
  `activeWindows` (début inclus/fin exclue), `windowCoversTarget`, `isAlarmMuted`,
  `driftStateFor` — **livrés testés mais NON BRANCHÉS** (consommateurs : ALM-C, DRF-E2,
  page de statut — pattern `CollapsibleSection` S5).
- **S7.2 (`604b1da`)** — serveur : `MaintenanceWindowStore` (**K1** `JsonDocStore`, document
  unique `maintenance-windows`, purge 30 j à la liste, lecture défensive) + routes
  `GET /api/maintenance` (toutes sessions) + `POST/PUT/DELETE /api/admin/maintenance`
  (guard admin auto, audit HMAC `maintenance.create/update/delete`, `author` = user
  connecté, 400/404/204). **Pas d'UI** (plan 14 — l'UI viendra avec ALM-C/DRF-E2).
- **S8.1 (`ee76da3`)** — timeline : plafonds **par catégorie** `{ alarm: 30 000, node: 5 000 }`
  (`DEFAULT_TIMELINE_LIMITS` exporté, injectable ; un NOMBRE au constructeur = rétrocompat
  appliqué à chaque catégorie) — une tempête d'alarmes ne chasse plus les flips nœuds ;
  `list()`/`compact()` tranchent par catégorie puis tri ASC global ; kind inattendu → cap alarme.
- **S8.2 (`31e3971`)** — compteurs journaliers (**D8** : agrégats à l'écriture) :
  `TimelineCountersStore` (K1, un document par jour `timeline-YYYY-MM-DD` =
  `{alarmFire, alarmClear, nodeUp, nodeDown}`), incrément **à l'append** (point unique,
  après append réussi, fire-and-forget), par journée de l'événement (backfill → bonne clé),
  purge 30 j à l'ouverture (clé inattendue jamais touchée) ; shared `TimelineDailyCounters`
  + `TimelineResponse.daily?` (**D6 add-only** — v1 les ignore ; champ ABSENT si non branché).
- **S8.3 (`4f7a95f`)** — `timelineGroupBursts` pur (**non branché**, sémantique future ALM-F
  « 12 VMs en alarme ») : alarmes consécutives de même identité (ruleId+metric+endpointId)
  dont la portée ≤ `windowMs` (défaut 60 s) → UN groupe `{count, grouped: true}` (from/t au
  plus ancien, to/value au plus récent ; vmid/label retirés) ; ordre d'entrée préservé ;
  `TimelineEvent.count?/grouped?` optionnels.
- **Validation E2E (tout vu de mes yeux, données réelles)** :
  - maintenance : POST → 201 (uuid serveur, `author: test-admin`, effets figés, ticket) →
    GET la fenêtre → PUT décalage `end` → 200 motif conservé → POST malformé → 400
    `bad-maintenance-window` → DELETE → 204 → GET vide ; audit HMAC
    `maintenance.create/update/delete` tracé (visible aussi dans /timeline) ;
    **sans session → 401 · non-admin → 403 `admin-required` · user → lecture 200** ;
    `data/maintenance-windows.json` écrit.
  - timeline : `GET /api/timeline` → champ `daily` présent (`{0,0,0,0}` — documents de
    compteurs créés au premier flip/transition réel) ; clés v1 intactes ; page /timeline
    visuellement inchangée (20 événements).
- **Régression** : 945 shared + 943 serveur verts, typecheck serveur = baseline (30),
  build web OK.
- **Docs** : STATUS.md + plans 00-MASTER/14 (livré). Pas de notice module (pas d'UI ; la
  notice timeline est utilisateur et ne décrit pas les champs API).
- **Suite** : rédiger et faire valider le plan **15** (S6 `hypervision_v5` + OVW-A/OVW-G).

---

## ✅ Fait — Socle S6 : `hypervision_v5` (OVW-A bugs + OVW-G réglages par carte + catalogue unique) (livré 2026-12-17)

> Plan : `.opencode/plan/plan/15-socle-s6-hypervision-v5-detail.md` (validé « go »).
> **Phase 1 du plan 00-MASTER TERMINÉE** (S1→S10 tous livrés). 6 commits code + docs, tous poussés.
> **D6 respecté** : zéro changement serveur (schéma 2 = migration tolérante, ajouts seulement) ;
> v4/v3/v2 gelées en rollback, dispositions v4 retrouvées telles quelles en v5 (mêmes clés
> user-config `overview`/`endpointView`/`nodePage`).

- **S6.0 (`b2b2317`)** — squelette : copie intégrale `hypervision_v4` → `hypervision_v5`
  (manifest `hypervision_v5`/0.5.0, registry après v4 → v5 canonique). E2E : rendu v5
  strictement identique à v4 (20 headings) ; sélection du module requise dans Mon profil
  (comportement établi pour toute nouvelle version — v5 coché pour test-admin par UI réelle).
- **S6.1 (`11e0f87`)** — **OVW-A** (bugs vue d'ensemble, v5 only) :
  - A1 `riskCell()` (useTranslation appelé par ligne) → composant `<RiskCell r={…}/>` —
    « Rendered more/fewer hooks » corrigé (console 0 erreur/0 warning en E2E) ;
  - A2 agrégation extraite en fonction **pure shared** `aggregateKpis()`
    (`overview-kpis.ts`, 6 tests) → `{ kpis, staleEndpoints }` + `<StaleBanner/>`
    (« N cluster(s) en erreur — données du HH:MM ») ; comportement d'agrégat inchangé
    (snapshots datés TOUJOURS agrégés — exclusion = option V2 opt-in) ;
  - A3 matrice nœuds groupée par `ep.id` (et non `ep.name` — deux clusters homonymes
    ne fusionnent plus).
- **S6.2 (`c43dd7d`)** — shared user-config **schéma 2** : `PageConfig.settings?`
  (réglages par carte, bornes 32 clés/widget + strings ≤ 128 car., `parseWidgetSettings`
  tolérant par clé) ; `WidgetDef.family?`/`defaultInLibrary?` ; `USER_CONFIG_SCHEMA_VERSION = 2`
  avec **migration tolérante 1→2** (`parseUserConfig` accepte 1 et 2, écrit toujours 2 —
  dispositions existantes jamais perdues) ; `mergePageConfig` conserve les settings des ids
  survivants (G.1) + place les defs `defaultInLibrary` en bibliothèque ; `removeWidget`/
  `addWidget` propagent les settings. E2E : fichier schéma 1 → GET sert 2 → PUT réel
  (étoile favori) → fichier migré en 2 avec `endpointView.proxmox` préservé.
- **S6.3 (`75ff6df`)** — framework web : `useWidgetSetting(page, widgetId, key, défaut)`
  (lit/écrit `PageConfig.settings` via le store, PUT débridé 800 ms) ; v5 overview :
  sélecteur cluster + timeframe **par graphique** (clés `endpoint`/`timeframe` de
  res-cpu/ram/storage — indépendants et persistés, useState supprimés) ; bibliothèque
  **groupée par famille** (Ressources/KPIs/Nœuds/PRA/Sécurité/Modules/Endpoints/Autres,
  visuel uniquement — v4/vm-view/storage en liste plate) ; `ep-<id>` au-delà de 6 clusters
  → `defaultInLibrary` (G.3) ; mergePageConfig : cas « settings-seule » (premier réglage
  avant personnalisation → layout par défaut, jamais de pile verticale). E2E : réglage →
  fichier settings → reload + **relogin réel** → conservés ; retirer → ré-ajouter → settings
  appliqués (G.1) ; Reset → défauts ; v4 plate.
- **S6.4 (`089ae34`)** — **catalogue unique** : `core/widgets/catalog.ts`
  (`OVERVIEW_WIDGET_SPECS` 18 specs id/titres i18n/familles/tailles +
  `overviewDynamicSpecs(eps)` + `overviewSpecs(eps)` — module pur) consommé par v5
  (rendus/closures restent dans la page) ; **vitest ajouté au web** (7 tests garde de
  non-régression : ids/ordre/tailles/familles = catalogue extrait avant l'extraction).
  v4 inchangée (catalogue en ligne gelé).
- **Validation E2E (tout vu de mes yeux, données réelles)** : v4/v5 identiques (20
  headings) · réglages res-cpu/ram persistés à travers reload + relogin réel ·
  retirer/ré-ajouter avec settings · bibliothèque v5 groupée (7 familles) / v4 plate ·
  Reset · migration schéma 1→2 sur disque · console 0 erreur/0 warning.
- **Régression** : 969 shared (+24) + 943 serveur + **7 web (+7, premier test du package)**
  verts, typecheck serveur = baseline (30), build web OK.
- **Docs** : STATUS.md + plans 00-MASTER/15 (livré) + skill `hypervision` (§12 v5) +
  notice module FR/EN (paragraphe v5).
- **Suite** : **Phase 2** (ALM-A ← S10, chantier alarmes).

---

## ✅ Fait — ALM-A : fiabilité des envois NSCA — R1 renvoi différé + R2 envoi groupé + R3 runtime store (livré 2026-12-17)

> **Phase 2 du 00-MASTER §6, plan 16 (validé « go »)** — chantier alarmes `centreon-nsca` :
> plus aucune alarme perdue sur échec d'envoi, redémarrage ou panne du central.
> **ALM-B (R4/R4b/R5) = plan 17 ultérieur.** Commits : A1.1 `2d14363` · A1.2 `7981d6d` ·
> A1.3 `cb61500` · A1.4 (docs + E2E) `ALM-A.4`.

- **A1.1 (R1) — renvoi différé + heartbeat d'état** : `AlarmRule.pendingResend?`
  (shared, add-only D6) — une trame NSCA en échec est **renvoyée telle quelle** au
  tick échu (backoff 15 s → 30 s → 1 min → 5 min max) jusqu'au succès, sans nouvel
  événement (ni timeline, ni webhook, ni transition). `CentreonConfig.stateHeartbeatSeconds?`
  (défaut normalisé = `okHeartbeatSeconds`, 0 = off) — une règle **firing** renvoie
  périodiquement sa dernière trame d'alarme (le central reste juste après son propre
  redémarrage ou une trame perdue). `stateLastSend` en mémoire → au redémarrage
  Prox4u **chaque alarme re-annonce sa trame** (critère de sortie). Garde S10.1
  branchée (`assertTargetKindHandled` : sorte `planned` → aucune évaluation / UNKNOWN
  explicite côté hôte). +9 tests.
- **A1.2 (R2) — tick deux phases + envoi parallèle borné + disjoncteur** : le tick émet les
  trames dans une **outbox** (phase a, évaluation pure, zéro I/O NSCA) puis
  `flushOutbox` (phase b) : **UNE trame par invocation `send_nsca`**, parallélisme borné
  (`NSCA_FLUSH_CONCURRENCY=8`, trames ET destinations). Timeout codé en dur 20 s/trame →
  `nsca.timeoutSeconds` (défaut **10 s**, borné 1–120). **Disjoncteur par destination** :
  3 envois en échec consécutifs → suspendue 60 s (aucun processus send_nsca, les trames
  passent en renvoi différé R1), 1 succès → compteur remis à zéro. Heartbeats et check
  hôte passent par le même canal. Log « TICK LENT » (>10 s) en garde-fou. +5 tests.
  ⚠ **Correctif E2E 2026-12-17** : le multi-trames stdin (lots de 200) est **refusé par
  nsca-ng-client 1.6** (Debian, client du serveur Prox4u) face au central du labo — la
  trame 1ʳᵉ avalait les suivantes (output corrompu + trames perdues, séparateur ETB testé
  sans effet) → **repli documenté du plan 16 : lot de 1** (parallélisme borné à la place
  du regroupement). Validé après correctif : 3 trames d'un même passage reçues propres
  côté central.
- **A1.3 (R3) — séparation définition / état** : l'état d'exécution (`currentState`,
  `lastAlarmAt`, `lastOkSendAt`, `lastOutput`, `lastSendState/Message`,
  `pendingResend`) vit dans **`data/alarm-runtime.json`** (chmod 600), écrit par le
  **moteur seul** (K7) — **UNE écriture asynchrone par passage** (marqueur sale +
  `flushRuntime` sérialisé, fin de tick + `stop()`), les définitions
  (`centreon-nsca.json`) ne sont réécrites que par les actions utilisateur. API
  publique inchangée (`listRules`/`ruleById`/`updateRule` → `AlarmRule` **fusionnés**).
  **Migration tolérante** : état inline historique extrait au boot, définitions
  allégées, purge des ids disparus. +6 tests.
- **A1.4 — E2E réel (Centreon de labo 26.10, `192.168.1.130`)** : migration R3
  exécutée au boot réel (3 états extraits, définitions allégées) · **redémarrage avec
  alarme en cours** → au 1ᵉʳ tick les 2 services en alarme re-annoncent leur trame
  (IP code 2, RAM code 1), **confirmé côté central** via l'API monitoring
  (`/monitoring/services` : state 2/1 **hard**, outputs propres, `/monitoring/hosts` : UP) ·
  **L'E2E A ATTRAPÉ UN VRAI BUG** : le multi-trames stdin était silencieusement corrompu
  par nsca-ng-client 1.6 (trame 1 avalait les suivantes) — diagnostic par sondes
  manuelles `send_nsca` (ETB testé), correctif **lot de 1 + parallélisme borné**, puis
  re-validation : 3 trames d'un même passage reçues propres côté central ·
  UI `/alarms` affiche les bons états (OK / CRITICAL / WARNING) après relogin ·
  aucun « TICK LENT », zéro erreur dans les logs.
- **Régression** : 969 shared + 963 serveur (+11 sur le lot) + 7 web verts,
  typecheck serveur = baseline (30), build web OK.

---

## ✅ Fait — ALM-B : état Inconnu + identité des cibles — R4 « pas de donnée » + R4b « % disque VM » + R5 VM remplacée (livré 2026-12-18)

> **Phase 2 du 00-MASTER §6, plan 17 (validé « go »)** — chantier alarmes `centreon-nsca` :
> l'absence de donnée n'est **jamais silencieuse** (trame code 3 avec sa raison) et
> l'identité des cibles VM est traçable (numéro réattribué détecté).
> Commits : B1.1 `3f53cb7` · B1.2 `ff82d9f` · B1.3 `c015883` · B1.4 `4637cfd` · B1.5 `d0b0606`.

- **B1.1 (R4) — état Inconnu « pas de donnée »** : `AlarmRule.noDataSeconds?`
  (défaut **600 s**, 0 = off, borné 0 ou 60–86 400 par `clampNoDataSeconds`) +
  `noDataState?: 'unknown' | 'keep' | 'crit'` (défaut `unknown` = trame code 3 ;
  `keep` = état figé, comportement historique ; `crit` = code 2). Au-delà du délai
  sans échantillon → transition **avec sa raison justifiée** (`NoDataReason` :
  `target-missing` / `endpoint-down` / `source-silent` / `metric-unavailable` /
  `target-replaced`), trame NSCA + timeline + webhook fan-out (value null).
  **Retour de donnée = réévaluation normale** : alarme immédiate si encore en
  violation, sinon récupération code 0 « état pas de donnée levé » (sans
  suppressSeconds — ce n'est pas une alarme). Runtime : `lastSampleAt` +
  `lastUnknownReason` (backfill tolérant R3). Heartbeat d'état extrait
  (`maybeStateHeartbeat`) → **l'état Inconnu est re-annoncé** comme une alarme.
  Règle désactivée → période purgée (pas de bascule au réveil). Le `return` nu
  « pas d'échantillon » de l'engine a disparu. +15 tests.
- **B1.2 (R4b) — « % disque VM » fiable** : `vmDiskPct` sur
  **`fsTotalBytes ?? maxdiskBytes`** (QEMU via agent invité V6 → total vu par
  l'agent ; LXC inchangé) — avant : toujours `maxdiskBytes` → % faux/à 0 sur
  QEMU (constat 2026-12-15). `diskBytes == null` → pas d'échantillon → R4.
  Nouveau `metrics.test.ts` (6 tests : 45/50 Go agent → 90 %, sans agent → null,
  LXC inchangé, repli défensif).
- **B1.3 (R5) — identité des cibles** : `AlarmRule.targetFingerprint?` = **nom de
  la VM** mémorisé à la création (route : nom du snapshot, repli label) ou au
  1ᵉʳ tick pour les règles héritées (migration tolérante, sans alerte). VM
  remplacée (vmid réattribué, nom ≠ empreinte) → **Inconnu IMMÉDIAT**
  `target-replaced` (pas de noDataSeconds) + bouton **« Rattacher »**
  (`POST /api/alarms/rules/:id/reattach` : empreinte + libellé recalculés depuis
  le snapshot → récupération code 0 au tick suivant). +9 tests (engine + routes).
- **B1.4 — UI** : form (`noDataMinutes` + sélecteur « Sans donnée » + **encart
  NOC** sur `disk_pct` VM : VM QEMU sans agent → « pas de donnée » attendue,
  prévenez le NOC) ; liste : badges « no data » (tooltip : raison + « depuis »)
  et « target replaced » (+ bouton Rattacher) ; validation serveur bornée
  (POST/PATCH) ; i18n FR/EN (champs, badges, **raisons traduites**).
- **B1.5 — E2E réel (Centreon de labo 26.10, `192.168.1.130`)** : migrations R4/R5
  au boot réel (3 règles → 600 s/unknown, empreintes null → mémorisées) ·
  **R4** : règle test vmid 99999 (`noDataSeconds=60`) → **code 3 reçu par le
  central** (`PAS DE DONNÉE — … cible absente du snapshot … (60 s, seuil 60 s)`,
  state 3 hard) · **R5** : empreinte falsifiée via PATCH → **code 3 immédiat**
  (`CIBLE REMPLACÉE — … attendu « vm-ancienne-supprimee », trouvé « ia-u24-01 »`)
  → badge + bouton Rattacher dans l'UI → **clic réel** → récupération code 0
  (`état « pas de donnée » levé`) → Centreon state 0 · form validé visuellement
  (2 champs + encart NOC sur Disk space) · nettoyage UI (suppression des 2 règles
  E2E : service + hôte orphelin supprimés côté Centreon) · 3 règles labo intactes.
- **Régression** : 974 shared + 991 serveur (+28 sur le plan) + web verts,
  typecheck serveur = baseline (30), build web OK. **Prévenir le NOC** : nouveaux
  codes 3 + règles disque potentiellement bruyantes (V6 a changé la source).

---

## ✅ Fait — Plan 18 : Inventaire Proxmox — corrections UI + conformité (livré 2026-12-18)

> **Phase 2 du 00-MASTER §6, plan 18 (validé « go »)** — chantier inventaire après
> inspection autonome de l'app qui tourne (constats : panneaux « Vues »/« Colonnes »
> rognés sous la sidebar en fenêtre étroite, faux positif « Duplicate IP » docker0,
> « noyau »/unités codés en dur, tableau 23 colonnes illisible, KPIs ignorants des
> filtres). Retour utilisateur : « repositionner le menu comme la case rouge… pour
> tous les menus, surtout Vues ».
> Commits : 18.1 `361f45d` · 18.2 `6f8032e` · 18.3 `24be316` · 18.4 `a95ab1b` · 18.5 `1a6cc6c`.

- **18.1 — panneaux ancrés** : nouveau composant `AnchoredPanel`
  (`components/ui/anchored-panel.tsx`) = **portal `document.body` + `position: fixed`**
  (les `div.absolute` du flux étaient rognés par `<main overflow-y-auto>` et glissaient
  sous la sidebar) : ouverture **sous le bouton vers la droite**, clamp viewport
  [8, vw−w−8], flip au-dessus si manque la place, fermeture Échap + clic extérieur
  (backdrop transparent), repositionnement scroll(capture)/resize, `role="dialog"`.
  Logique de position extraite en fonction pure `computePanelPosition` (8 tests).
  `Button` → `forwardRef` (ancre mesurable, add-only). Intégré : inventaire
  (« Vues » w=288, « Colonnes » w=240), multi-select topologie, filtre node-sensors.
- **18.2 — doublures IP/MAC sans interfaces virtuelles** : `invCompliance` exclut
  `docker0`, `br-*`, `veth*`, `virbr*`, `lxcbr*`, `tun*` (exclusion par **nom**
  d'interface, pas par sous-réseau) via `isVirtualIface` + `effectiveIps` (repli
  `v.ips` si donnée agent partielle). Fin du faux positif 172.17.0.1 partagé par
  toute VM Docker. Badge ia-u24-01 = 1 (disk-full seul) validé sur l'app réelle.
- **18.3 — i18n** : `fmtSize(mb, locale?)` **add-only** (défaut fr = inchangé ;
  préfixe « en » → MB/GB/TB, binaire 1024 conservé) ; clés `pxinv.kernel`
  (« noyau »/« kernel ») + `pxinv.unit.gb` (« Go »/« GB ») — le « noyau » codé en
  dur de la cellule OS et le suffixe « Go » du filtre plage traduits ; appels
  inventaire passent `i18n.language`. Validé EN ↔ FR sur l'app réelle.
- **18.4 — lisibilité** : cellule OS `whitespace-nowrap` + min-w 180 px (fin du
  repli un mot par ligne, lignes 139–307 px → max 117 px restant = contenu
  multi-valeurs légitime) ; Notes `max-w-[260px] truncate` + title ; **défaut
  nouveau visiteur = 15 colonnes** (vs 23) via `INV_DEFAULT_COLUMNS` + résolution
  pure `resolveInvColumns` (testée sans DOM) — choix persistés conservés, « Tout
  cocher » inchangé, export CSV suit le choix (assumé, INV-F1).
- **18.5 — KPIs filtrés + Uptime lisible** : KPIs = `invSummary(rows)` (vue
  filtrée : Running/Stopped/RAM/cœurs/Agent suivent recherche + filtres +
  Problems) ; « Total » (parc entier) et « Shown » (vue) restent les ancres ;
  colonne « Uptime » lisible (`uptimeText`, rendu table + défaut 16 colonnes),
  « Uptime (s) » brut reste via « Colonnes » ; migration INV-F7.3 **gelée** sur
  les 21 clés écran historiques (`LEGACY_SCREEN_KEYS`) pour ne pas casser les
  défauts complets persistés à l'ajout d'`uptimeText`.
- **Validation « tout vu de mes yeux »** (Playwright, app réelle) : 641×519 (cas
  utilisateur) + 1920×1080 — panneaux entièrement visibles sous le bouton
  (Vues/Colonnes/topologie/node-sensors), Échap + clic extérieur ferment, 0 erreur
  console ; badge ia-u24-01 = 1 ; EN « kernel »/« GB » ↔ FR « noyau »/« Go » ;
  16 colonnes dont Uptime ; KPIs filtrés (Problems → Total 11 / Shown 10 /
  Agent 5/10). **Régression** : 980 shared + 991 serveur + 23 web verts,
  typecheck serveur = baseline (30), web tsc 0, builds OK.

---

## ✅ Fait — Plan 19 : Vue VM V1–V5 — identité, résumé vivant, état URL, courbes par endpoint (livré 2026-12-18)

> **Phase 3 du 00-MASTER §7 (piste P1), plan 19 (validé « go »)** — correctifs VMS-A
> dans `vm-view_v4` (canonique) ; `vm-view_v5` réservé au chantier B (Phase 4,
> restructuration multi-clusters) — déviation notée dans le MASTER. Source : plan 06
> « Chantier A » (V1–V6, V6 livré plan 06a). Labo : 2 clusters avec vmid 100 DANS
> LES DEUX (ia-u24-01 @proxmox, debian13 @clusterproxmox) → cas V1/V2 naturel.
> Commits : 19.1 `e9f15ae` · 19.2 `77a6182` · 19.3 `04afc7f` · 19.4 `48b527a`.

- **19.1 — identité complète `(endpointId, vmid)`** : URL canonique `?vm=<ep>/<vmid>`
  aux TROIS émissions (clic tableau, feuille de l'arbre, ligne du détail nœud) ;
  `vm-table` filtre/trie sur les lignes `{ vm, endpointId }` (clé `${ep}/${vmid}`,
  plus de Map par vmid qui écrasait les doublons inter-clusters) ; lien legacy
  `?vm=<vmid>` ambigu → **choix explicite** (bandeau listant les clusters,
  `findVmMatches` shared) au lieu d'ouvrir le premier. Shared : `matchVm`, `cmpVm`,
  `filterVmRowsWithEp`, `sortVmRowsWithEp`, `findVmMatches` (+5 tests). Validé :
  les deux vmid 100 s'ouvrent chacun chez eux ; tableau → détail → retour.
- **19.2 — résumé vivant** : le détail VM reçoit le `VmSummary` LIVE du snapshot WS
  (prop `liveVm`, push 5 s) pour TOUTES les valeurs dynamiques (état, CPU, RAM,
  disque, uptime, IPs) ; `fetchVmDetail` = statique uniquement (config 1 h,
  snapshots, interfaces agent) rechargé au montage + bouton « Actualiser » +
  5 min + changement d'état/nœud ; échec de refresh en arrière-plan GARDE les
  données ; pied « temps réel : HH:MM:SS » ≠ « configuration lue à HH:MM ».
  Validé AMD-IA (vmid 103, occupée) : CPU 12,0 % → 3,7 % sans rouvrir,
  uptime +1 min, Actualiser → config 11:06 → 11:07, 0 erreur console.
- **19.3 — état de navigation en URL** : tri PARTAGÉ `?sort=<key>&dir=` entre le
  tableau principal et le tableau du détail nœud (défaut name/asc = params retirés) ;
  onglets VM `?tab` (5 jeux de valeurs) / nœud `?ntab` (3 jeux distincts — déviation
  assumée, commentée) ; dernière VM ouverte mémorisée (`lastVm`, comparaison par
  valeur) → au retour du détail la ligne est surlignée (`tr.bg-accent`) et
  `scrollIntoView` (TableRow → `forwardRef`, add-only). Validé : tri vmid desc
  persisté au rechargement, onglet Monitor actif après reload, `ntab=vms` + tri
  partagé conservés.
- **19.4 — courbes hôte par endpoint** : **étape 0 — tags Telegraf vérifiés LIVE**
  (les tables `diskio`/`system`/`net` portent `host`/`node`/`node_source`,
  AUCUN tag cluster/endpoint → homonymes indissociables sans shard). Paramètre
  `endpoint` OPTIONNEL sur les 6 routes hôte (`node-diskio`, `node-net`,
  `node-temps`, `smart-temps`, `zfs-arc`, `node-system-history`) : shard InfluxDB
  de l'endpoint configuré → requête bornée à ce shard (ambiguïté levée) ; sinon nom
  de nœud dans ≥2 snapshots → `ambiguous: true` + `ambiguousEndpoints` (shared
  `NodeScopeInfo`, add-only) avec données best-effort — jamais de courbe fausse en
  silence ; cache préfixé par endpoint ; `node-net` : source PVE de l'endpoint
  demandé prioritaire. Web : 6 fetchers `&endpoint=`, `useTfFetch` avec `scopeKey`,
  NodeMonitor émet l'endpoint + **bandeau d'ambiguïté** (`node.monitor.ambiguous`).
  6 tests serveur (ambigu / endpoint-sans-shard / nœud unique / cache 3 clés + hit /
  shard borné / node-system-history). Validé live : `&endpoint=proxmox` émis ×6,
  24 graphiques, `ambiguous` absent (noms uniques au labo), 0 erreur console.
- **Régression** : 985 shared + 997 serveur + 23 web verts, typecheck serveur =
  baseline (30), web tsc 0, builds OK ; serveur rebuildé + redémarré (19.4).

---

## ✅ Fait — Plan 20 : InfluxDB chantier A — flux disque + file de tâches (INF-A) (livré 2026-12-18)

Constat d'origine (plan 07 §A) : sauvegarde / restauration / export entièrement
EN MÉMOIRE + `zipSync` synchrone qui GÈLE la boucle d'événements, actions longues
dans une seule requête HTTP, `listBackups` qui décompresse tout chaque ZIP.

**Lots et commits** (`master`) :

- **20.1 `49e49d6`** — sauvegarde en flux + **manifeste compagnon** (`.json` à côté
  du ZIP — lister sans décompresser) + `listBackups` paresseux (I3) ;
- **20.2 `04e7157`** — restauration en flux (parseur CSV incrémental, signal
  d'annulation) + téléchargements en flux ;
- **20.3 `7350065`** — export en flux (fichier temporaire + stream + suppression à
  l'envoi) + en-tête CSV schéma ; tranches SQL export **7 j** (pics santé < 100 ms) ;
- **20.4 `0a8b7e7` + doc `60d4174`** — tâches InfluxDB sur le **socle K3** (4 kinds
  `influxdb.backup|restore|export|archive.run`, validation dans le handler,
  progression par table, annulation coopérative) ; routes add-only
  `POST/GET /api/influxdb/tasks` (+ cancel) ; **compat legacy D6** : les actions
  `/actions/*` passent par une tâche (`submitAndWait`) mais gardent EXACTEMENT
  leur JSON/binaire/en-têtes ; audit `influxdb.task` ; artefact export K4
  (`putFile` sans heap) ; K10 « interrompue par un redémarrage » validé ;
- **20.5 `0fc43f3` + docs** — carte web **« Tâches système »** sur /influxdb
  (10 dernières tâches, statuts, progression, durées, téléchargements, Annuler,
  refresh 5 s/30 s + signal busy Actions→carte) + **test de parité i18n FR/EN**
  (2 082 clés ×2, filet automatique) ; notices InfluxDB FR/EN à jour.

**Décisions tracées** :

- backup : tranches SQL **30 j gardées** (pic `/api/health` 85–117 ms pendant un
  backup — JSON.parse d'une tranche 30 j ; passer en 7 j = ×4 requêtes, backup
  ~2× plus lent → écart ACCEPTÉ, commentaire `EXPORT_CHUNK_DAYS`) ;
- TTL artefact « 1 h » (plan 07) → **prune socle** (200 tâches / 7 j + cascade K4) ;
- **K10 ne nettoie pas les `.part`** des kills (les writers le font sur échec
  normal) — écart mineur documenté (notices), suivi éventuel.

**Bug socle S2 corrigé en passant** (`e791c58`) : un patch de progression sur une
tâche déjà terminée passait → **doublon d'audit** à l'annulation en course avec
un report. Le store refuse désormais TOUS les patches sur statut terminal
(invariant « terminal est définitif », plan 01b §S2.1) + 2 tests de régression
(store + course runner).

**Régression** : sauvegardes v1 du labo (28–29 Mo) toujours listables ET
restaurables ; JSON legacy inchangé (tests compat 20.4) ; server 1047/1047,
shared 988/988, web 23/23, typecheck 30/0. Live « tout vu de mes yeux » :
backup/export/annulation depuis l'UI, carte en « En cours » 4/10 puis « Annulée »,
banner 409 honnête, audit ×1 entrée, K10, artefact sha256 == source, bascule
FR/EN (formats Intl : virgule décimale, dates locales).

## ✅ Fait — Hotfix v5 : sélecteur cluster de l'overview + configs user par version (livré 2026-12-18)

**Signalé par l'utilisateur** : (1) le sélecteur de cluster a disparu de la vue
d'ensemble v5 ; (2) crainte que les changements v5 « aient fuité » vers les
versions antérieures (interdites — gelées).

**Diagnostic** (git + source + live) :
- Pas de fuite de code : v1–v4 intactes (vérifié live). En revanche **toutes les
  versions partagent la même clé user-config** (`overview`/`endpointView`/
  `nodePage`) — un réglage v5 s'appliquait partout (option (a) du plan 02 G.4).
- Le sélecteur d'en-tête v5 avait été supprimé par S6.3 (`75ff6df`) au profit
  des sélecteurs **par graphique** — conséquence d'implémentation non anticipée :
  avec les 3 graphiques res retirés de la grille, plus AUCUN sélecteur visible.
- Les 3 graphiques res (CPU/RAM/Disque) étaient passés en **bibliothèque** dans
  la config admin — retrait manuel pendant les tests v5 du 17/12 au soir
  (aucune raison documentée dans les plans ; `defaultInLibrary` ne visait que
  les cartes `ep-<id>` ; aucun backup user-config n'existait).

**Corrections** :
- **A. Données** : config admin (`data/user-configs/`, cache serveur mémoire →
  édition pendant l'arrêt du serveur, relance systemd auto) — les 3 graphiques
  ré-insérés en tête de grille (positions par défaut x 0/4/8, w4 h3, reste
  décalé de 3 rangées), bibliothèque vidée. Backup avant édition dans
  /tmp/opencode. Validé avec le parseur serveur (`parseUserConfig`).
- **B. Sélecteur d'en-tête v5 rétabli** (parité v4) : pilote les 3 graphiques
  res **à la fois** (écrit le réglage `endpoint` des 3 cartes) ; si les 3
  divergent (réglage fin par carte conservé, S6.3) → option « Personnalisé par
  graphique » désactivée, ré-sync au choix d'une valeur. Valeur **dérivée** des
  3 settings (pas de persistance supplémentaire) ; pensé pour ne pas entrer en
  conflit avec le futur filtre global C1 (plan 02).
- **C. Configs user par version** (plan 02 G.4 « option b », décision
  2026-12-18) : nouvelles clés **`overviewV5` / `endpointViewV5` /
  `nodePageV5`** (add-only, schéma 2 inchangé) lues/écrites UNIQUEMENT par v5 ;
  v2/v3/v4 continuent de lire `overview`/`endpointView`/`nodePage` (gelées).
  Seed **une fois** au premier accès v5 via `useLegacyConfigSeed` (copie
  défensive de la clé legacy, marqueur `localStorage` par page/scope → un
  « Réinitialiser la disposition » v5 ne re-seed PAS, garde-fous : écrit
  seulement si clé propre absente + legacy présente, attend `status='ready'`).
- **Bug trouvé par l'E2E et corrigé** : `useWidgetSetting.set` construisait sa
  base depuis le `stored` **capturé** — des écritures consécutives dans le même
  tick (le sélecteur d'en-tête écrit les 3 cartes d'un coup) **s'écrasaient
  mutuellement** (seule la dernière survivait ; bug latent de S6.3 invisible
  jusqu'ici car les sélecteurs par carte n'écrivaient jamais 2 fois dans le
  même tick). Le setter lit désormais l'état COURANT du store
  (`useUserConfig.getState()`, `set` zustand synchrone) → les écritures
  cumulent.

**Vérifié E2E (test-admin, Playwright)** : sélecteur d'en-tête présent +
synchronise les 3 graphiques ; divergence → « Personnalisé par graphique » ;
persistance relogin ; côté serveur SEULE `overviewV5` écrite (legacy intacte) ;
seed overview + endpointView (scope par scope) ; reset → défauts sans re-seed ;
v4 lit toujours la clé legacy et son en-tête est intact. Config test-admin
remise à zéro après les tests.

**Régression** : shared 990/990 (+2 tests clés v5 round-trip/isolation,
+2 tests parse), web 23/23, server 1047/1047 ; typecheck web/server sans
erreur nouvelle (30 erreurs préexistantes dans des fichiers de tests serveur,
identiques sur arbre propre) ; builds shared/web/serveur OK ; serveur redémarré
(nouveau dist shared chargé), health OK.

**Complément UX sidebar — arbre Proxmox visible sans clic** (2026-12-18, même
jour ; commit `736d53e`) : signalé par l'utilisateur — la liste clusters/nœuds
sous « Vue d'ensemble » était repliée par défaut ET le chevron ▶ était
**illisible** dans la colonne étroite (w-60), d'où « il n'y a plus de menu ».
Corrigé : (1) `navTreeExpanded` **déplié par défaut** + migration (états
persistés antérieurs sans marqueur `navTreeExpandedV2` forcés dépliés UNE
fois, puis le choix « replier » est respecté) ; (2) **clic sur toute la ligne**
« Vue d'ensemble » : bascule déplié/replié si déjà sur la page, navigue +
déplie depuis une autre page (chevron conservé comme indicateur + cible
dédiée) ; (3) colonne **w-60 → w-68** (272 px) + chevron `shrink-0`, icône
18 px, infobulle ; (4) **barre de défilement fine** (6 px, `.nav-scroll`) +
`scrollbar-gutter: stable` (plus de rognure ni de décalage). E2E Playwright :
déplié sans clic, migration ancien état, clic-ligne bascule, navigation +
déploiement depuis /storage, chevron seul — tous ✓.

## ✅ Fait — Plan 32 : Phase 4 — restructurations / pages v2 (en cours depuis 2026-12-23)

> Orchestration : `32-phase4-orchestration.md` (vagues 1→4,GO utilisateur ; orientation
> Kubernetes K1–K10 + code simple). Les sections Chantier 31 / 30 / Plan 29 ci-dessous
> = historique des phases précédentes.

- **Vague 1 — STO-C accessibilité stockage (2026-12-23)** : lignes dépliables de
  l'inventaire (`RowCells`) activables au **clavier** (`role="button"`, `tabIndex=0`,
  `aria-expanded`, Entrée/Espace, focus ring — même pattern que l'inventaire réseau
  TOP-C) ; barres de capacité (`CapacityBar` inventaire + carte volumes
  `storage-volumes`) → `role="progressbar"` + `aria-valuenow/min/max` + libellé
  « Capacité : N % » (clé i18n `storage.capacityAria` FR==EN ; capacité inconnue →
  libellé seul, pas de `valuenow`) ; **aucun changement visuel**, zéro changement
  serveur/logique (i18n +1 clé). Recette : shared build + 1121/1121, web typecheck 0,
  web 27/27, build web OK.
- **Vague 1 — BKP-E listes repliables backups (2026-12-23)** : table **jobs PVE** +
  **6 tables PBS** (datastores, guests, sauvegardes disponibles, tâches 30 j, jobs,
  tâches récentes) → `CollapsibleSection` (composant S5, premiers consommateurs
  applicatifs) : compteur en en-tête, **repliées par défaut au-delà de 20 lignes**
  (`COLLAPSE_THRESHOLD` — les jobs PVE restent ouverts, liste courte opérationnelle) ;
  troncature silencieuse des snapshots à 100 → vrai bouton **« Afficher les N
  sauvegardes masquées »** (état local par serveur PBS — v1 sans persistance, plan
  03 §E.6) ; i18n `backups.collapse.expand/collapse` + `pbs.snaps.showAll` (remplace
  `pbs.snaps.truncated`, FR==EN) ; zéro changement serveur. Recette : shared build +
  1121/1121, web typecheck 0, web 27/27, build web OK.
- **Vague 1 — TOP-E perf réseau + listes repliables (2026-12-23)** : la recherche
  reconstruisait **l'inventaire complet à chaque frappe** (`buildNetworkInventory`
  dans `searchGraphFilter`) → inventaire désormais **mémoïsé par topologie** +
  requête **différée** (`useDeferredValue`) — saisie fluide sur gros parc (~200
  VLAN) ; panneau Détails : table des interfaces VM **repliée par défaut au-delà
  de 10 interfaces** (bouton compteur `aria-expanded`, state réinitialisé par VM
  via `key`) — en dessous, affichage inchangé ; NEUF composant `IfaceTable`
  (extraction, logique IP identique : agent → config → mode déclaré) ; zéro clé
  i18n (réutilisation `topo.detail.ifaces`), zéro changement serveur/shared.
  Écarts plan 09 §E assumés : « segments d'un pont très chargé » et « inventaire :
  section repliable » sans objet dans l'UI actuelle (segments = nœuds React Flow,
  pas des listes ; inventaire = 1 ligne par segment avec drill-down propre, piloté
  par la recherche) ; item optionnel 3 (rendu paresseux du graphe) écarté.
  Recette : web typecheck 0, web 27/27, build web OK (contrôle docs inclus).
- **Vague 1 — BKP-B perf section PBS (2026-12-23)** : corps de chaque serveur
  extrait en **`PbsServerBlock`** (1 composant par serveur — les hooks sont
  impossibles dans le callback `map`) : agrégats **indépendants de la recherche
  mémoïsés par données serveur** (`guestRows`, snapshots **triés une seule fois**
  — auparavant re-flatMap + re-tri de TOUS les snapshots à chaque frappe,
  `backupCounts`, `taskSummary`), filtrage dépendant de la recherche séparé
  (`useMemo([base, q])`, copie avant tri — plus de mutation d'un tableau mémoïsé) ;
  `nowSec` figé par version de données (âges recalculés au refresh, pas à chaque
  rendu) ; recherche **différée** (`useDeferredValue` dans `backups.tsx` — la
  table PVE garde la recherche immédiate, filtrage léger) ; « tout afficher »
  des snapshots simplifié en booléen par bloc (BKP-E). Zéro changement visuel,
  zéro i18n/serveur/shared. Recette : web typecheck 0, web 27/27, build web OK.
- **Vague 2 — DRF-B page drift_v2 (2026-12-23)** : nouvelle page **`drift_v2`**
  (plugin `drift_v2` — v1 intacte en rollback `?v=drift`, loader : v2 canonique)
  au-dessus du moteur DRF-A inchangé — **zéro changement serveur** (`firstSeenAt`
  et `diffTotal` déjà fournis par la fusion D6-lite du poller). Apports : état
  dans **l'URL** (`?ep/cat/q/sev/view`, valeurs validées — vue partageable),
  **recherche** chemin/valeurs, **gravité** `driftSeverity` (règles par défaut :
  sécurité = crit, descriptifs = low, reste = medium — badge + tri + filtre
  `?sev=`, surcharge `drift.json` + métrique d'alarme au DRF-C), tri accessible
  (`SortableHead`), **pagination** 50/100/250, **vue par objet** `driftObjectOf`
  (sections repliables + liens VM/datastore à côté du titre — un `<a>` ne peut
  pas vivre dans le `<button>` du titre), **détail avant/après côte à côte**
  (JSON mis en forme), exports **CSV/JSON de la vue filtrée** (`buildCsv` +
  `lib/download`), confirmation de baseline **en ligne** (nom + décompte — plus
  de `window.confirm`), âge relatif baseline/snapshot/première apparition,
  lignes cliquables clavier (pattern STO-C). Fonctions pures shared
  `driftSeverity`/`driftObjectOf` + 11 tests ; i18n +30 clés FR==EN ; docs
  FR/EN. Recette : shared build + 1132/1132, web typecheck 0, web 27/27,
  build web OK.
- **Vague 2 — WIF-B whatif_v2 + multi-clusters (2026-12-23)** : chantier le plus
  lourd de la vague 2 (W8 serveur + W9 page). **Shared** : criticité par cluster
  — clés `vms` `endpoint/vmid` + joker `*/vmid` + legacy `vmid` nu (ACCEPTÉ en
  lecture, **migré à l'écriture** via `migrateWhatIfVmsKeys`), `clusterTagWeights`
  (surcharges de tags par cluster), `poolWeights` (poids par pool PVE) — ordre de
  résolution documenté et testé ; `whatIfWhySteps` (règles du moteur dans
  l'ordre → « pourquoi ce résultat », 12 étapes) ; `WhatIfVm.pool`,
  `WhatIfInput.endpointId`, `endpointId` tamponné sur outcomes/résultats (D6).
  **Serveur** : lectures de configs VM bornées `mapLimit(AGENT_CONCURRENCY)`
  (D7 — le cache client 1 h fait le reste) ; `?endpoint=all` (fusion des
  classements + colonne cluster) ; `?refresh=1` (cache topologie invalidé) ;
  `?vlan=` au CLASSEMENT réseau (W9.5) ; `collectedAt` (date de collecte) ;
  PUT admin : clés `endpoint/vmid`/joker/legacy validées + **fusion au niveau
  des clés** (un PUT partiel n'efface plus les champs non envoyés) ; shape
  fichier étendue. **Web** : plugin `whatif_v2` (v1 en rollback) — état URL
  `?ep/scenario/element/vlan`, bug `loading` v1 corrigé, tableau outcomes
  TRIABLE (`SortableHead`, `scope=col`) + filtres outcome + recherche + liens
  VM (`vmLink`) + « pourquoi ce résultat » au survol, édition criticité depuis
  la page (admin — clic facteur, PUT shape complète), classement filtre type +
  VLAN + tri + top 10 « voir tout », vue tous clusters (clic → ouvre le
  cluster), scénarios `aria-pressed`, date de collecte affichée ; onglet admin :
  section « Poids par pool » + clés VM au nouveau format. i18n +40 clés FR==EN ;
  docs FR/EN. Recette : shared build + 1143/1143, server typecheck 0 +
  1183/1183, web typecheck 0, web 27/27, build web OK.
- **Vague 2 — VMS-B vm-view_v5 (2026-12-23)** : copie INTÉGRALE de la v4
  (~5 300 l — convention famille : v2/v3/v4 sont des copies autonomes) +
  correctifs B1–B5 de la spé (plan 06), **v4 100 % intacte** (gel strict,
  rollback `?v=vm-view_v4`). **Shared/serveur** — écart pool/hostname REFUSÉ
  par l'utilisateur → recherche COMPLÈTE : `VmSummary` += `pool`/`hostname`
  (les jonctions client existaient déjà — config cache 1 h — 2 lignes dans le
  map poller + mock hostname = nom de la VM) ; `vm-view.ts` : `parseVmSearch`
  (syntaxe `tag:`/`node:`/`ip:`/`status:` + texte libre), `matchVm` étendu
  (nom, vmid EXACT, nœud, IP, tags, hostname, pool, statut), `VmViewFilter.cluster`
  + `filterVmRowsWithEp`, `groupVmRowsWithEp` (none/cluster/node + sous-totaux),
  `vmTreeFingerprint` (une passe — l'arbre n'est reconstruit que si la structure
  change ; les pushs WS 5 s ne redessinent que les valeurs), `buildVmTreeByPool`
  / `buildVmTreeByTag` (ids de feuilles `<ep>/<nœud>/<vmid>` inchangés ; branches
  `pool:<ep>/<id>` / `tag:<tag>` ; multi-tags = une fois par tag ; comptages racine
  = VMs uniques), `poolTagBranchVms` (renvoie `{vm, endpointId}` — tags globaux),
  `vmTreeMatches` (keep/expand) ; `user-config` : clé racine `vmTree.expanded`
  (dédoublonné, plafond 500, parse TOLÉRANT — forme invalide ignorée, jamais de
  400) + `setVmTreeExpanded` (set complet — le seed par défaut se persiste au
  repli d'une branche ouverte). **Web v5** : B1 — colonne Cluster (si ≥ 2
  endpoints), filtres `?cluster=` / `?nodef=` (identité COMPLÈTE `ep/nœud` —
  `?node=` reste réservé au détail nœud plein écran), regroupement `?group=`
  (en-têtes repliables + sous-totaux) ; B2 — pagination 50/100/250/tout +
  compteur, feuilles VM plafonnées à 100 par branche + « Afficher les N VMs
  suivantes », empreinte + arbre en ref, index Map `endpoint/vmid`, `React.memo`
  sur les lignes + callbacks stabilisés ; B3 — recherche étendue + champ de
  recherche propre à l'arbre (sticky — filtre les branches, déplie les
  correspondances) ; B4 — branches ouvertes mémorisées par compte (action store
  `setTreeExpanded`, sauvegarde débridée), `?tgroup=cluster|pool|tag`, a11y
  complète (role=tree/treeitem/group, aria-expanded/selected/level, roving
  tabindex, ↑ ↓ ← → Début/Fin), indicateurs nœuds depuis les snapshots WS
  (hors ligne = point rouge, maintenance = clé ambre `isNodeInMaintenance`,
  risque élevé = point ambre) — zéro collecte additionnelle ; B5 — hook
  `useVisibilityInterval` appliqué aux 8 sites de polling de v5 (monitors,
  cartes, détail VM) : suspendu onglet caché + rechargement immédiat au retour.
  i18n +25 clés FR==EN ; docs FR/EN. Recette : shared build + 1178/1178
  (+35 tests), server typecheck 0 + 1183/1183, web typecheck 0, web 27/27,
  build web OK. NOTE DE DÉPLOIEMENT : premier essai v5 = branches de l'arbre
  qui se replient ~1 s après clic — process serveur périmé (antérieur à la clé
  `vmTree`) qui l'écartait de la réponse PUT /api/user-config ; corrigé par
  rebuild complet + redémarrage (le web sert `dist` à chaud, PAS le serveur).
- **Vague 2 — ALM-D centreon-nsca_v2 (2026-12-24)** : DERNIER chantier de la
  vague 2 (spé plan 05 §D) — tableau des règles **v2** (copie INTÉGRALE des
  3 pages + rule-form + lib — convention famille : v1 intacte en rollback
  `?v=centreon-nsca`, loader : v2 canonique, version 2.0.0, même flag + id de
  menu). **Shared** (D6 add-only) : `AlarmRuntimeState` += `lastValue` /
  `stateChangedAt` / `lastSendAt` (+ `ALARM_RUNTIME_KEYS`, backfill tolérant
  au chargement — dont approximation honnête `stateChangedAt` ≈ `lastAlarmAt`
  pour les règles DÉJÀ en alarme avant la migration), types du canal WS `AlarmLiveRule` / `AlarmsLivePayload`,
  fonction pure `metricUnit` (unité d'affichage par métrique — %, °C, s, ms,
  h, B/s réseau en octets/s PVE, '' statuts/comptages). **Serveur** (K5) :
  NEUF canal bus `alarms` — l'engine (11ᵉ argument ctor optionnel `bus`,
  mocks inchangés) écrit `lastValue` à l'échantillonnage (uniquement si la
  valeur change), `stateChangedAt` aux 3 transitions (pas de donnée / alarme
  / récupération), `lastSendAt` aux 7 sites d'envoi (renvoi différé ×2,
  transitions ×3, heartbeats ×2), collecte la sourdine R7b par règle et PUBIE
  l'overlay vivant en fin de tick (après flushOutbox) ; hub WS relaie
  (`{ type: 'alarms' }`). Routes : `GET /api/alarms` += `endpoints` (noms de
  clusters — K6 CollectedData, repli id) + `maintenanceRuleIds`
  (`isAlarmMuted` + tags VM résolus depuis le snapshot — cohérent avec
  l'engine) ; NEUF `GET /api/alarms/rules/:id/history` (100 dernières
  transitions kind=alarm sur 7 j, 404 si règle absente, [] sans store).
  **Web** : plugin `centreon-nsca_v2` — colonnes riches MASQUABLES
  (localStorage `prox4u.alarms.columns`, résolution pure `resolveAlarmColumns`
  + 7 tests, pattern INV-F1.1 ; « Nom » jamais masquable), valeur actuelle +
  unité live, depuis quand, dernier envoi (OK/échec + message), dernière
  alarme, poller NOM, cluster NOM, cible avec LIEN (`vmLink` — seul
  générateur D5 — / page nœud), filtres TOUT-EN-URL validés (cluster, état
  d'alarme dont acquitté/maintenance/envoi en échec, type de cible, métrique,
  provisioning, actif, recherche), `SortableHead` (aria-sort, nulls toujours
  en dernier), pagination 50/100/250, **direct WS** (NEUF store
  `core/data/alarms-live` + branche `alarms` dans `use-snapshot-stream`,
  badge « Direct ») + repli polling 30 s SUSPENDU onglet caché
  (`useVisibilityInterval` copié depuis vm-view_v5), actions GROUPÉES
  (activer/désactiver, acquitter, reprovisionner, tester, supprimer,
  **maintenance** — dialogue durée 1/4/24 h/personnalisée + motif OBLIGatoire
  → fenêtres S7 `scope=rule` via POST /api/admin/maintenance, admin seul)
  avec résumé du résultat PAR RÈGLE, R8 (confirmation EN LIGNE — plus de
  `window.confirm`, annonce service Centreon + hôte orphelin), panneau détail
  (définition + état vivant + dernière trame + renvoi différé + dernières
  transitions ; **graphique de la valeur REPORTÉ au chantier G1** — écart
  assumé et documenté notice+i18n), exports CSV/JSON de la vue filtrée,
  a11y (role=switch, aria-checked, aria-sort). Décisions utilisateur actées :
  copie INTÉGRALE des formulaires (ALM-E les modifiera sur cette copie),
  graphique reporté à G1, maintenance groupée INCLUSE dès ALM-D. i18n +68
  clés FR==EN (apostrophes typographiques) ; docs FR/EN. Recette : shared
  build + 1186/1186 (+8), server typecheck 0 + 1199/1199 (+16), web typecheck
  0 + 34/34 (+7), build web OK, rebuild complet + redémarrage serveur,
  vérif live labo (2 endpoints réels, 3 règles) : badge « Direct » (canal WS
  `alarms` reçu), colonnes/filtres/pagination, barre groupée + dialogue
  maintenance (submit désactivé sans motif), R8, panneau détail, rollback
  `?v=centreon-nsca` = v1, filtre `?alarm=crit` = 1/3.
- **Vague 3 — STO-B refactor hiérarchie stockage (2026-12-24)** : premier chantier de la
  vague 3 (spec plan 08 §B). La relation LUN parent → VG enfants était calculée DEUX fois :
  `buildStorageVolumes` côté poller (inversion `duplicateOf`) et inline dans
  `storage-inventory.tsx` côté client (`groups` + `groupMatches`). Extraction dans `shared` :
  NEUF `groupStorageHierarchy(rows)` (générique `T extends StorageRow` — groupes LUN→VG depuis
  les lignes plates, enfants triés par nom, rattachement intra-endpoint si `endpointId` présent
  — endpoints homonymes —, VG orphelin abandonné d'aucun groupe = comportement historique) +
  NEUF `groupMatches(groupe, query, typeSel)` (visibilité si le LUN OU un VG correspond —
  recherche sur tous les membres du groupe) ; règle d'appariement UNIQUE documentée dans
  l'en-tête de `storage-inventory.ts` (inversion `duplicateOf` → `parentStorage`, même règle que
  `buildStorageVolumes` — renvoi croisé ajouté dans `storage-volumes.ts`) ;
  `storage-inventory.tsx` CONSOMME les helpers (interface locale `StorageGroup` + fonction
  locale `groupMatches` supprimées, props typées `StorageHierarchyGroup<StorageRowAll>`).
  Refactor SANS changement fonctionnel — aucun i18n, aucune notice touchée. Tests : shared
  +12 (`groupStorageHierarchy` : LUN avec N VG triés, datastore autonome, VG orphelin,
  endpoints homonymes, pureté ; `groupMatches` : match LUN/VG/VM, query blanche, filtre de
  type LUN ou VG, combinés). Recette : shared build + 1198/1198, server typecheck 0 +
  1199/1199, web typecheck 0 + 34/34, build web OK, vérif live labo : parité table ↔ panneau
  volumes sur l'endpoint iSCSI réel (`baie-iscsi` → `Lun-iscsi` « · sous baie-iscsi » dans
  les DEUX scopes « Tous » et endpoint seul).
- **Vague 3 — BKP-F rétention : plateau vs ETA (2026-12-24)** : deuxième chantier de la
  vague 3 (spec plan 03 §F). La prévision de saturation projetait une droite à l'infini
  alors que le prune plafonne la volumétrie (« plein dans 40 j » qui n'arrivera jamais).
  NEUF module shared `retention.ts` (PUR, testé — socle du futur simulateur SIM Phase 5) :
  `PrunePolicy` + `parsePrunePolicy` (tolérant, `keep-last/hourly/daily/weekly/monthly/
  yearly`, tokens inconnus ignorés), `simulatePrune` (réimplémente l'algo de prune
  PVE/Borg — buckets calendaires UTC, sélection « un par fenêtre distincte », RECOUVREMENT
  par union, instants futurs ignorés), `retainedCount` (régime stable sur série synthétique
  800 j ancrée 2024-01-01 — déterministe), `steadyStateFootprintBytes`, `hasPrunePolicy`.
  `capacity.ts` : `CapacityForecast` += `cappedByRetention` / `steadyStatePct` (add-only D6)
  + 4ᵉ argument optionnel `plateauPct` à `buildForecast` — plateau < 90 % → saturation
  IMPOSSIBLE : `daysTo90` null, projection aplatie au plateau, `reliable: true` (l'énoncé
  « plafonné » vient de la politique mesurée, pas de la régression — garde-fous R²/pente
  conservés pour la COURBE : tendance non fiable → projection vide, jamais d'ETA inventée) ;
  plateau ≥ 90 % → ETA linéaire conservée (saturation réelle). `buildDatastoreForecast`
  += option `DatastoreForecastPolicy` (politique fusionnée + taille marginale + cadence
  défaut 1/jour documentée) → calcule le plateau (% capacité). Serveur : supervision
  `retentionInputsFor` (policy MAX par bucket des jobs couvrants activés + marginale =
  moyenne des derniers fichiers de backup par préfixe volid `datastore:`) branché dans
  `influxDatastoreHistory` + `rrdDatastoreHistory` (backups via poller — cache 15 min).
  PBS (dédup → modèle par politique peu fiable) : détection d'APLISSEMENT régime-aware —
  NEUF `pbsForecastRegime` (queue 7 pas de l'historique PBS, pente normalisée %/jour via
  `historyDeltaSec`, |pente| < 0,05 → « steady », < 3 pas → « unknown » jamais de faux
  verdict) + `PbsSummary.fullInRegime` (add-only) → KPI PBS « Saturation estimée » affiche
  « stable — plateau détecté » au lieu d'une date qui reflétait la phase de remplissage.
  UI : widget `storage-capacity` du drill-down → badge « stable — plafonné par la rétention
  (~N %) » + ligne « empreinte stable ». i18n +3 clés FR==EN. Docs FR/EN (storage +
  backups). Tests : shared +46 (retention 25, capacity plateau 6, datastore policy 5,
  pbs régime+summary 10), serveur +5 (retentionInputsFor) + 1 fixture pbs mise à jour.
  Recette : shared build + 1244/1244, server typecheck 0 + 1204/1204, web typecheck 0 +
  34/34, build web OK, rebuild complet + redémarrage serveur, vérif live labo.
- **Vague 3 — TOP-D topologie : tri inventaire + export d'impact + classement SPOF (2026-12-24)** :
  troisième chantier de la vague 3 (spec plan 09 §D). Tri de l'inventaire réseaux : les colonnes
  Réseau / Type / VMs / Trafic / État / Impact (+ Cluster/Serveur en vue « Tous ») passent par
  `SortableHead` (socle S5 — `aria-sort`, tri clavier, colonne alignée à droite via
  `[&_button]:justify-end`) ; tri LOCAL mémoïsé (`compareInvRows` — déterminisme par clé réseau en
  second critère, rang de sévérité pour État) ; l'export CSV suit la vue triée. Export de l'analyse
  d'impact : `ImpactResult` += `impactedDetails` / `degradedDetails` (ADD-ONLY D6 — `ImpactVmDetail`
  = VM + `lostIfaces`, interfaces au statut « down » ; vides pour une dégradation de bond sans
  interface perdue) alimentés par `impactAnalysis` + `segmentImpact` ; bouton « Exporter l'impact »
  du panneau incident → CSV (`csvCell` shared + BOM, effet/vmid/vm/nœud/état/interfaces perdues).
  Classement SPOF : NEUF `networkSpofRanking(topo)` pur shared — itère `impactAnalysis` sur TOUS les
  éléments (switches, nœuds, ponts, NICs — les membres de bond passent par l'itération NIC, un pont
  multi-ports dégrade au lieu de couper — et VLANs), rayon de souffle = VMs EN MARCHE perdues, tri
  décroissant (runningImpacted → runningDegraded → impacted → degraded → libellé) ; encart « Points
  de défaillance uniques » top 5 (filtré runningImpacted > 0) sous le schéma — clic = deep-link
  incident (même encodage `sw:`/`vlan:`/`br:`/`nic:`/`nd:` que le sélecteur, TOP-B) + cross-link
  What-if / SPOF (élément PONT pré-sélectionné, lien affiché seulement si le module est visible —
  `visibleModuleIds`/`parsePluginVersion`). i18n +6 clés FR==EN. Docs FR/EN network. Tests :
  shared +11 (impactAnalysis détails 5, networkSpofRanking 5, segmentImpact lostIfaces 1).
  Recette : shared build + 1255/1255, server typecheck 0 + 1204/1204, web typecheck 0 + 34/34,
  build web OK, rebuild complet + redémarrage, vérif live labo : 7 en-têtes triables `aria-sort`
  (vue endpoint) + inversion OK, encart SPOF réel (« Nœud proxmox — 7 VM en marche perdue(s) »,
  NIC bond 2 perdue · 5 dégradées), clic SPOF → incident `nic:proxmox:nic2` + panneau, CSV exporté
  capturé (4 impactées + 5 dégradées, interfaces perdues), lien whatif `?ep=proxmox&
  scenario=network_failure&element=vmbr0`.
- **Vague 3 — DRF-C dérive : exclusions `drift.json` + acceptation à l'unité tracée (2026-12-24)** :
  quatrième chantier de la vague 3 (spec plan 11 §C — ordre C2 → C3 → C1). **C2 — exclusions** :
  `drift.json` gagne `exclusions` (motifs de chemins, hot-reload K1 mtime — `DriftConfigStore.
  getExclusions()`, borné 200, trim/dédoublonné) ; cœur pur shared `driftPathTokens`/`driftPathExcluded`/
  `driftFilterExcluded` — grammaire des chemins de dérive (`.` hors crochets, `[ident]` = UN segment —
  points internes préservés : CIDR firewall, chemins ACL), `*` = UN segment strict, `[*]` = joker
  d'identifiant, motifs malformés ignorés ; appliquées À L'ÉCRITURE (driftTick + takeDriftSnapshot —
  les écarts exclus ne sont jamais journalisés) ET EN LECTURE (`getEndpointDrift` — effet immédiat
  hot-reload à l'UI + à la métrique d'alarme `config_drift` ; `diffTotal` = total post-exclusion quand
  le filtre retire, borne honnête documentée). **C1 — acceptation à l'unité** : pur shared
  `driftApplyToBaseline(baseline, current, paths)` (clone profond — jamais de mutation ; navigation
  MÊME grammaire que le diff : objets par clé, listes à id par identifiant, `firewall.rules` par
  contenu normalisé D4 — `firewallRuleEntries` extrait et partagé) ; valeurs TYPÉES depuis le
  dernier snapshot reviewé par l'admin (PAS de collecte fraîche — fonctionne endpoint down au clic) ;
  élément absent de l'actuel = supprimé de la référence ; chaîne introuvable / catégorie seule =
  skipped avec raison. Route `POST /api/admin/config-drift/accept` (admin — paths bornés 500
  dédoublonnés/trimés, commentaire 500, audit HMAC détails) + journal « accepté » NEUF
  `DriftAcceptJournal` (K1 `data/drift-accepts/events.json`, rétention bornée 200, append
  best-effort) ; GET /api/config-drift += `exclusions` (chip UI). **UI drift_v2** : cases à cocher
  PAR ÉCART (admin, deux vues Liste/Objet, stopPropagation), toolbar « Accepter la sélection (N) » +
  « Effacer », confirmation R8-like avec commentaire optionnel, chip « N exclusion(s) active(s) —
  drift.json » (title = motifs). **FIX BUG PRÉEXISTANT** (réduction du bruit, dans le périmètre) :
  `driftNormalize` sautait les clés à valeur `undefined` (sémantique JSON — la persistance les perdait
  déjà) → élimine les diffs FANTÔMES régénérés à chaque tick (`after: "undefined"` — 38 sur 65 au
  labo : `vm.*.arch/hostname/tags/unprivileged/cpuHost/description`, `storage[*].nodes`). **C3 =
  VÉRIF SEULE** (badge/filtre gravité déjà livrés DRF-B ; métrique `config_drift_critical` = Phase 6,
  HORS périmètre). i18n +12 clés FR==EN (2456=2456 vérifié). Docs FR/EN drift (sections 3/4, table
  config, limites, FAQ). Tests : shared +19 (exclusions 7, applyToBaseline 11, normalize undefined 1),
  serveur +12 (poller 6, routes 6). Recette : shared build + 1274/1274, server typecheck 0 +
  1216/1216, web typecheck 0 + 34/34, build web OK, rebuild complet + redémarrage, vérif live labo :
  exclusions hot-reload (65 → 44 diffs, chip UI, 9 `vm.*.disks` exclus à la relecture), snapshot forcé
  → fantômes purgés (65 → 27, 0 restant), acceptation réelle de 2 écarts (`vm.103.cpuAlloc` changed +
  `vm.104.description` added — applied×2, journal 27 → 25, référence évolutive : cpuAlloc=20 TYPÉ,
  re-snapshot sans re-diff, événement tracé auteur+commentaire), UI : 25 cases + « Accepter la
  sélection (2) » + panneau confirmation avec commentaire.
- **Vague 3 — INF-B-1 InfluxDB auto-monitoring : carte consolidation + fraîcheur des données (2026-12-24)** :
  premier sous-chantier d'INF-B (scindé en 3 à demande utilisateur : INF-B-1 = B1+B4, INF-B-2 = B3+B2,
  INF-B-3 = B5+B6 ; ordre imposé B1→B4→B3→B2→B5→B6). **B1 — consolidation** : `InfluxConsolidator.
  getState()` expose l'état (cycle courant, dernière erreur, échecs consécutifs, âge par instance),
  champ `consolidation` add-only dans GET /api/influxdb ; carte `consolidation-card.tsx` (badge actif/
  inactif/N échecs consécutifs, retard de consolidation — sain ≈ fenêtre 5-10 min, ambre > 30 min,
  dernier cycle durée+lignes, état par instance globale + shards configurés). **B4 — fraîcheur** : cœur
  pur shared `influx-freshness.ts` (`buildFreshnessModel` — 10 sources de niveau NŒUD uniquement
  (tables avec tag `node` ; `storage_metrics`/`datastore_metrics` exclues — niveau cluster), fenêtre
  24 h, seuil « en retard » = 3 × l'intervalle attendu (15 s poller / 30 s Telegraf), états
  ok/late/silent/never + `na`) ; route `GET /api/influxdb/freshness` (cache serveur 1 min, fan-out sur
  les shards, nœuds attendus + `runningVmCountByNode` depuis le snapshot WS) ; carte
  `freshness-card.tsx` (tableau cluster × nœud × source avec âge + seuil, filtres par état + compteurs,
  nœuds liés vers leur page nœud) ; widget overview `influx-freshness` ADD-ONLY en fin de catalogue
  (`influx-freshness-body.tsx` — KPIs d'état + nœuds en problème, liens node-ref). **Raffinement UX
  demandé par l'utilisateur** : 5ᵉ état `na` « Sans objet » (gris) neutralisant les silences ATTENDUS —
  B1 : `vm_metrics` muet + 0 VM EN MARCHE sur le nœud → `na` (une VM arrêtée ne produit aucune métrique
  runtime ; comptage `status === 'running'`, tout nœud du snapshot initialisé à 0) ; B2 : `sensors`
  muet + le nœud écrit ≥1 autre source Telegraf → `na` (heuristique labelisée — VM sans capteurs de
  température) ; C : tons `silent` rouge→ambre et `never` gris→rouge ; `na` jamais dérivé de `never`.
  L'infobulle native (icône `help` + title) est REPLACÉE par un bouton « Infos » visible ouvrant la
  modale du design system : explication des 5 états et des 10 sources (clés i18n `info*`/`stateDesc.*`/
  `sourceDesc.*`). i18n +76 clés FR==EN (2532=2532 vérifié). Docs FR/EN influxdb (§3 + FAQ : 5 états,
  tons, bouton Infos, B1/B2) bundlées au build web. Tests : shared +18 (influx-freshness 18 dont 6
  B1/B2), serveur +10 (consolidateur 3 + routes 7 : B1×2, B4×5). Recette : shared build + 1292/1292,
  server typecheck 0 + 1226/1226, web typecheck 0 + 34/34, build web OK, rebuild dist + vérif live
  labo : fraîcheur `{ok:26, late:0, silent:0, never:0, na:4}` — ProxSite1/ProxSite2 sensors+vm_metrics
  → « Sans objet » (VMs stoppées, pas de capteurs sur VM), 0 « Muet » rouge ; consolidation active
  (lagSec ~387, 0 échec) ; Playwright : bouton « Infos » + modale (5 états + 10 sources + note),
  fermeture Échap, tableau 30 lignes dont 4 « Sans objet ». **Note déploiement labo (actée)** : le vrai
  serveur = service systemd SYSTEM `prox4u` (dist, `Restart=always`, `RestartSec=5`) — `./server.sh`
  (tsx DEV) entre en EADDRINUSE contre lui et son « démarré (pid X) » est menteur (wait_healthy voit
  le service répondre) ; déployer = rebuild dist + tuer le process dist (systemd relance avec le
  nouveau dist), vérifier via `ss -tlnp | grep :8080` + `systemctl is-active prox4u` (PAS server.sh
  status) ; logs = journalctl, pas logs/server.log.
- **Vague 3 — INF-B-2 InfluxDB auto-monitoring : santé d'historique juste (trous `null`) + pertes fenêtrées (2026-12-24)** :
  deuxième sous-chantier d'INF-B (B3 → B2). **B3 — historique plus juste** : `fillHistoryGaps`
  comble désormais les buckets manquants à `null` (et non 0 — une panne ne doit plus ressembler
  à « file vide ») ; type shared `InfluxHistoryPoint` : valeurs → `number | null` + champ
  `failedBatches` add-only ; SQL += `max(failed_batches_total)` ; helper `numOrNull` (remplace
  `num` — null/NaN → null = donnée inconnue). Front (influxdb_v2) : `connectNulls: false` +
  **zones grisées markArea** (`gapRanges` — intervalles de nulls, gris `gaugeTrack`) + 5ᵉ graphe
  **« Lots en échec (cumul) »** (rouge) + `writeRate` null-aware (trou ou reset du compteur →
  débit inconnu `null`, jamais un faux 0) + tooltip `—` sur null. Plugins GELÉS adaptés au
  minimum (typecheck strict) : v1 `history-charts` (garde null, comportement inchangé), v4/v5
  `influxdb-card` (nulls traversent → trous automatiques, ECharts). **B2 — compteurs fenêtrés** :
  module pur shared `influx-losses.ts` (`computeWindowLoss` — somme des hausses de cumulés
  `influxdb_self`, buckets null sautés, **remises à zéro détectées** = baisse de compteur →
  contribut 0 + `resets` une fois par échantillon — les 3 compteurs repartent au même restart ;
  limites documentées : pertes antérieures au dernier restart inaccessibles, résolution =
  bucket) ; route `GET /api/influxdb/losses` (cache 5 min, 3 fenêtres figées 24 h/7 j/30 j =
  buckets 5 min/15 min/1 h réutilisant HISTORY_TF, `sinceStartup` depuis `getStats()` — mémoire,
  libellé explicite, source empty/disabled honnête) ; carte `losses-card.tsx` (compteurs depuis
  démarrage + tableau des fenêtres + badge resets + note partielle). i18n +18 clés FR==EN
  (2550=2550 vérifié). Docs FR/EN influxdb (§2 : 5 graphiques + trous/zones grisées ; §2bis
  pertes fenêtrées) bundlées. Tests : shared +9 (influx-losses 9), serveur +7 (losses 6,
  history colonne absente 1). Recette : shared build + 1301/1301, server typecheck 0 +
  1233/1233, web typecheck 0 + 34/34, build web OK, rebuild dist + redémarrage service systemd,
  vérif live labo : losses `source:influx` — 24 h `{dropped:0, failedBatches:0, flushed:292891,
  resets:13, samples:162}` (13 restarts du jour détectés), 7 j dropped 64 120 / lots échoués
  2 183 / resets 38, sinceStartup frais (222 flushed) ; history day 289 points dont **127 à
  null** (pannes du jour — avant : fausses plates à 0) + champ failedBatches mappé ; Playwright :
  carte pertes (3 fenêtres + note resets), 5 graphiques dont « Lots en échec (cumul) », 5 canvas.
- **Vague 3 — INF-B-3 InfluxDB auto-monitoring : explorateur des bases (B5) + ressources serveur /metrics (B6) (2026-12-24)** :
  troisième et dernier sous-chantier d'INF-B (B5 → B6). **B5 — explorateur** : types shared
  add-only (`InfluxExploreTable/Response`, `InfluxExplorePreviewResponse`) ; routes
  `GET /api/influxdb/explore?db=` (tables + schéma `tableSchema` + stats bornées
  `count/min/max` PAR table, cache serveur 15 min par base, échecs isolés par table →
  null/[] honnêtes, jamais de faux 0 ni de 500) et `GET /api/influxdb/explore/preview?db=&table=`
  (50 DERNIÈRES lignes, `ORDER BY time DESC LIMIT 50`, chaînes tronquées 200 caractères,
  `truncated` = limite atteinte, 400 noms invalides / 502 erreur SQL / 503 désactivé) ;
  **gate D7 branché** : helper `gateQuery` (`ctx.influxQueryGate.interactive` — concurrence
  bornée, priorité interactif > fond ; optionnel → appel direct dans les mocks) sur listTables/
  tableSchema/stats/preview (l'encapsulation runtime de `querySql` = follow-up documenté) ;
  carte `explore-card.tsx` (chips de bases, table schéma+stats, modale Aperçu 50 lignes,
  bouton refresh). **B6 — ressources** : `InfluxClient.getMetrics()` (GET /metrics Bearer,
  texte brut, null si injoignable) ; module pur shared `influx-resources.ts`
  (`parseInfluxResources` — exposition Prometheus tolérante : pool DataFusion limit/reserved,
  cache Parquet taille+fichiers+accès (miss + miss_while_fetching additionnés), écritures
  serveurs ; histogrammes grpc/http ignorés ; absent = null jamais faux 0 — +
  `buildInfluxResources` : available false si /metrics null, hit rate = hits/(hits+misses)) ;
  route `GET /api/influxdb/resources` (cache 60 s, cas indisponible caché aussi) ; carte
  `resources-card.tsx` (unités binaires B→TiB, hit rate %, note « pas de CPU processus —
  InfluxDB 3 Core ne l'expose pas », vérifié labo). i18n +27 clés FR==EN (2577=2577 vérifié).
  Docs FR/EN influxdb (§4bis explorateur + ressources) bundlées. Tests : shared +8
  (influx-resources 8), serveur +13 (explore 6, preview 3, resources 4). Recette : shared
  build + 1309/1309, server typecheck 0 + 1246/1246 (1 flake archiver au 1ᵉr passage,
  re-passe vert sans changement), web typecheck 0 + 34/34, build web OK, rebuild dist +
  redémarrage service systemd, vérif live labo : resources `available:true` (pool 3.05 GiB,
  cache Parquet 52.8 MiB, hit rate 0.2249, 3.99 M lignes écrites, 0 rejetée) ; explore raw =
  27 tables (schémas réels, stats fraîches — cpu 2.46 M lignes, dernière à la seconde) ;
  preview dm_names 50 lignes truncated + 400 table invalide ; Playwright : cartes ressources +
  explorateur (27 boutons Aperçu), modale « Aperçu — cpu (50 dernières lignes) » 50×15 + note
  troncature, fermeture Échap.

- **Vague 4 — TOP-A topologie : modélisation des bonds (2026-12-24)** :
  chantier le plus structurant de la vague 4 (spec 09 §A — plan détaillé
  `34-topa-bonds-detail.md` validé, décisions D1–D4). **Problème** : `parseNodeNetwork`
  collectait déjà les bonds (Linux `bond` + OVS `OVSBond`, `active` normalisé) et
  `NodeNetwork` les portait — mais `computeTopology` les jetait (`TopologyNode` sans
  `bonds`) : l'analyse d'impact jugeait « dégradé vs coupé » sur `ports.length > 1`,
  confondant NICs directes et bonds → impact NIC potentiellement **faux** sur toute infra
  à bonds. **Shared** : `TopologyNode` += `bonds: NodeBond[]` (requis D4 — lecture
  défensive `?? []` côté web), `NetworkFailure` += `{ kind: 'bond'; node; bond }`, helper
  `slaveCountsActive` (« inconnu ≠ DOWN » : `active` null/absent compte actif), sémantique
  bonds dans `impactAnalysis` : perte d'une NIC esclave → esclaves actifs restants > 0 →
  **dégradé** (LACP tient), 0 → bond mort → **coupé** sauf autre port ; panne du **bond** →
  **coupé** sauf port redondant → dégradé ; NIC directe / bond inconnu → heuristique
  actuelle inchangée (additif : fixtures sans bonds vertes) ; `networkSpofRanking` +=
  entrées bond (D2 — rayon nul bond inutilisé, donnée honnête). **Serveur** : propagation
  1 ligne dans `computeTopology` (`bonds: n.bonds`) + bonds démo mock site 0 (`bond0` ←
  nic0+nic1, port `vmbr0` = `bond0` ; autres sites en NIC directe — D3, les deux motifs
  démontrables). **Web (G-B, D1)** : rangée bond du layout entre nœud et ponts (garde
  `hasBonds` = bond port d'un pont du nœud → sans bond, rendu **strictement identique**),
  `BondNode` (icône câble, pastille UP/DOWN/inconnu, chips NICs esclaves avec état),
  arêtes bond→pont (libellé = esclaves), légende « Bond (LACP) » conditionnelle, groupe
  d'incident **Bond** + deep-link `bond:<nœud>:<bond>`, panneau détail bond (nom, nœud,
  état, esclaves avec état, ponts utilisés, VMs, impact), ligne « Bonds » au panneau nœud,
  filtres (NIC esclave matche le pont via le bond) + couche active au filtre + estompage
  PRA des bonds. i18n +9 clés FR==EN (2586=2586 vérifié). Docs FR/EN (section « Bonds dans
  la topologie » + sémantique d'impact + 3 limites connues) bundlées. Tests : shared +11
  (impact bonds 8 + SPOF 3), serveur +1 (propagation). Recette : shared build + 1320/1320,
  server typecheck 0 + 1247/1247, web typecheck 0 + 34/34, build web OK, rebuild dist +
  redémarrage service systemd, vérif live labo : `bonds: []` propagé sur les 3 nœuds (champ
  absent avant), `/topology` rendu identique (0 bond → garde) ; couche graphe vérifiée sur
  2ᵉ instance `MOCK=1 PORT=8081` (Playwright) : nœud bond + chips `nic0`/`nic1` + étiquettes
  `bond0` (switch→pont) et `nic0+nic1` (bond→pont), légende, groupe Bond (3 options),
  deep-link URL, incident bond → « 3 VMs impactées · 2 dégradées » (anneaux crit/warn),
  incident NIC esclave → « 0 impactées · 5 dégradées » (LACP), panneau bond (UP, esclaves
  avec état, vmbr0, 5 VMs, impact), SPOF : bond 6ᵉ (hors top 5 à juste titre) ; instance
  8081 arrêtée. Débloque WIF-E3 + métrique 6.5 (futurs).

- **Vague 5 — TOP-F topologie : réseaux internes ≠ switchs inférés + état NICs + arêtes nœud→ponts (2026-12-25)** :
  suite de la vague 4 (plan `35-topf-reseaux-internes-nic-detail.md`, règles utilisateur 2026-12-25).
  **D1 (shared)** : un réseau qui ne repose sur AUCUNE carte réseau nulle part est un réseau
  **interne** — exclusion de `switches` dans `buildTopology` (règle « au moins un nœud avec
  ports > 0 » ; cas mixte conservé) → `nfs` n'a plus de boîte « Switch (inféré) » ; ponts internes
  visibles via zone localnetwork + bouclier + `internalNetworkSegments`. Tests : interne → 0
  switch (+ `internalNetworkSegments` non vide), cas mixte → switch conservé (1321/1321, +1 net).
  **D2** : sous-titre switch dédoublonné (« Switch (inféré) » seul ; switch déclaré network.json →
  nouvelle clé `topo.switch.declared`). **D3** : état UP/DOWN/inconnu des NICs — chips nom +
  pastille (vert/rouge/gris, « inconnu ≠ DOWN ») dans la boîte nœud (remplace le compteur « · N
  NICs »), états au panneau détail nœud (« nic2 (UP) »), entrée légende `topo.legend.nicState`.
  **D4** : pont interne → sous-titre « Interne Proxmox » (réemploi `topo.inv.kind.management`) au
  lieu de « sans IP ». **D5** : `nfs` quitte le sélecteur d'incident et le SPOF en tant que
  « switch » (rayon 0 de toute façon ; panne toujours simulable via le pont `br:`) — documenté.
  **D6 (obligatoire)** : arêtes **nœud → ponts** (règle utilisateur : « la source réseau est un
  nœud Proxmox, donc un nœud Proxmox ne doit pas être dans le vide ») — indigo primaire plein +
  flèche, non animée (structurel ≠ trafic) ; boucle séparée du layout (les ponts internes sans
  switch sont aussi rattachés). Docs FR/EN (hiérarchie + règle interne/externe + état NICs +
  limites) ; i18n +2 clés (2588=2588). Recette : shared 1321/1321, server typecheck 0 +
  1247/1247, web typecheck 0 + 34/34, build web OK, rebuild dist + redémarrage systemd ; vérif
  live labo (Playwright) : vue proxmox — plus de switch nfs, arêtes `e-nd-proxmox-vmbr0` +
  `e-nd-proxmox-nfs`, chips nic2 vert UP + 4 gris Inconnu (2 lignes), sous-titre simple, groupe
  Switch sans nfs, panneau nœud avec états ; vue clusterproxmox — 2 arêtes nd (ProxSite1/2
  connectés), chips vertes ; mock 8081 — 2 switchs (nfs exclu), 3 bonds TOP-A intacts, 9 arêtes
  nd ; captures « de mes yeux » (boîte nœud chips + arête indigo). Mock arrêté.

- **Vague 5 — TOP-G topologie : lien nœud ↔ switch (révision TOP-F D6, 2026-12-25)** :
  retour utilisateur sur le schéma live (captures annotées : croix sur les courbes nœud→ponts,
  flèches nœuds→switch ; « le noeud proxmox qui propose l'interface réseau.... ») : le lien
  visible est **nœud ↔ switch** (le nœud porte la NIC, elle se branche sur le switch), pas
  nœud→pont (les courbes contornaient la boîte switch). **Livré** : arêtes `e-ndsw-<nœud>-<sw>`
  par couple (nœud, switch) couvert par un pont du nœud — indigo primaire plein + flèche,
  non animée (structurel ≠ trafic), sans libellé (NICs déjà dans les chips du nœud + libellé
  switch→pont) ; arêtes nœud→pont **restreintes aux ponts internes** (décision utilisateur :
  « garder nœud→pont pour nfs seul » — nfs ne toucherait rien après TOP-F D1) ; handles
  explicites (`NodeServer` sources `st` haute / `sb` basse ; `SwitchNode` source `sb` + cible
  `tb` basse) pour que l'arête montante évite la boucle bézier des handles par défaut (switch
  AU-DESSUS du nœud). Docs FR/EN §1 point 3. Chantier web seul (shared/server intacts).
  Recette : web typecheck 0 + 34/34 + build OK, rebuild dist + redémarrage systemd ; vérif live
  (Playwright) : vue proxmox — arête `e-ndsw-proxmox-sw-vmbr0-…` (flèche montante verticale
  entre la boîte nœud et le switch, capture « de mes yeux ») + `e-nd-proxmox-nfs` conservée,
  plus d'arête nœud→vmbr0 ; vue clusterproxmox — les 2 arêtes `e-ndsw-` convergent vers le
  switch ; mock 8081 sanity demo-a : 6 arêtes `e-ndsw-` (pve1-6), 3 `e-nd-` (nfs interne),
  3 bonds TOP-A intacts ; mock arrêté.

- **Vague 5 — TOP-I topologie : chaîne physique verticale switch↔nœud↔pont↔VM (2026-12-25)** :
  proposition 1 validée par l'utilisateur après trois allers/retours de routing (TOP-F D6 →
  TOP-G → TOP-H intermédiaire NON commité,subsumé par TOP-I). Modèle définitif : chaque
  arête vit dans un **couloir vide** entre deux rangées (layout inchangé) — arête 1 switch→
  nœud (`e-sw-nd-`, bas switch → haut nœud, libellé = NICs du nœud sur CE switch : ports
  directs + esclaves de bond), arêtes 2/4 nœud→bond / nœud→pont (`e-nd-bond-` / `e-nd-`,
  bas nœud, libellé arête 4 = ports du pont — couvre ponts à NICs directes ET ponts internes
  sans switch comme `nfs`), arête 3 bond→pont (`e-bond-`, libellé = esclaves) ; style
  indigo primaire plein + flèche NON animé (structurel ≠ trafic, constantes STRUCT/ARROW/
  LABEL_*) ; arêtes 5-7 (pont→segment, segment→vm, pont→vm) inchangées. Supprimés :
  switch→pont (libellé NICs remonté en arête 1), nœud→switch bas-bas, cas spécial pont
  interne. Handles : `NodeServer` cible `tt` (haut) + source `sb` (bas) ; `SwitchNode`
  source `sb` seule. Cas limites documentés (plan 38) : couloir large (S-courbes plates
  dans le couloir, inhérentes à la largeur du couloir), pont mixte [bond, NIC directe],
  switchs empilés, bond inutilisé hors graphe. Docs FR/EN §1 point 3 + section bonds.
  Recette : web typecheck 0 + 34/34 + build OK (shared/server intacts), rebuild dist +
  redémarrage systemd ; vérif live labo (Playwright) : vue proxmox — `e-sw-nd-…` vertical
  libellé `nic2` + `e-nd-proxmox-vmbr0` libellé `nic2` + `e-nd-proxmox-nfs` sans libellé,
  plus d'`e-ndsw-` ; vue clusterproxmox — 2 × `e-sw-nd-` (S-courbes courtes dans le
  couloir) ; mock 8081 demo-a : pve1-3 libellés esclaves `nic0+nic1` (arêtes 1+3) +
  nœud→bond + nfs interne, pve4-6 libellés `nic0` (arêtes 1+4) ; captures « de mes yeux »
  (chaîne + couloir) ; mock arrêté.

- **Vague 5 — TOP-J topologie : rangée « switch interne Proxmox » + couple externe/interne (2026-12-25)** :
  demande utilisateur (« en dessous de rangée 2 il faut ajouter switch interne proxmox.
  cela est plus logique » + « sans oublier rangée 1 switch externe ») ; proposition 1
  validée (switch interne **par nœud**, rangée dédiée sous les nœuds), proposition 2
  (hub unique) écartée (ment sur la topologie réelle — bridges `nfs` non interconnectés).
  **Livré** : rangée 1 = switch externe (sous-titre « Switch externe (inféré) », clé
  `topo.switch.external`) ; **nouvelle rangée iswitch** entre bond et ponts : un pont sans
  NIC (TOP-F D1) devient une boîte de switch virtuel (bord indigo + bouclier + nom +
  « Switch interne Proxmox », clé `topo.iswitch`), une par nœud hébergeant le réseau
  interne, arête `e-nd-isw-` (indigo plein + flèche, non animée, sans libellé) ; rangée
  ponts = externes uniquement, arêtes 5-7 re-ciblées (`isw:` source pour internes) ;
  segments/VMs internes pendent sous le switch interne ; zone localnetwork alignée sur la
  rangée iswitch ; colonne iswitch ancrée à droite du couloir (largeur min `300 + 2×iswRowW`)
  + arête iswitch ancrée sur le **flanc droit** du nœud (handle `sr`) — le cas mock pve1-3
  (bond + interne) montrait une perforation de la boîte bond, corrigée structurellement
  (0/41 échantillons dans la boîte, labo + mock) ; régression sans interne NI bond =
  constantes Y/largeurs identiques à TOP-I ; données shared/serveur intactes (incident,
  SPOF, inventaire ; `data.kind='bridge'` → panneau détail réutilisé ; `computeActiveUpper`
  id `isw:`). Légende FR/EN alignée ; docs §1 points 3-4 + section réseaux internes.
  Recette : shared build, web typecheck 0 + 34/34 + build OK, i18n 2590=2590 ; rebuild
  dist + redémarrage systemd ; vérif live : vue proxmox — boîte `isw:proxmox:nfs` à droite
  de la rangée nœud en tête de zone, arête `e-nd-isw-proxmox-nfs` posée sur la prise
  haute, plus de `br:proxmox:nfs`, sous-titre « Switch externe (inféré) », 0 perforation ;
  vue clusterproxmox inchangée (aucun interne) ; mock 8081 demo-a — 3 isw (pve1-3), bond
  centré + iswitch à droite, arêtes 1-4 + `e-nd-isw-`, 0 perforation ; captures « de mes
  yeux » ; mock arrêté.

- **Vague 5 — TOP-K topologie : arêtes nœud→pont/bond ancrées sur le chip NIC du port (2026-12-25)** :
  annotations utilisateur (cercles rouges : chip `nic2` ↔ libellé d'arête `nic2` ↔ `nic2` du
  sous-titre pont ; croix/flèche « NFS » sur l'arête interne — provenait du build d'avant
  `e69c5a6`, navigateur sur bundle ancient) + « si NIC2 se branché sur nic2 » : règle
  validée = **correspondance par nom** (le pont prend sa NIC par son port → l'arête naît du
  chip du port). **Livré** : un `<Handle source id="nic:<nom>">` invisible par chip NIC de
  la boîte nœud (chip en `relative`, handle `Position.Bottom` dedans — le trait naît sous LE
  chip, wrap inclus) ; arête 4 nœud→pont = chip du premier port présent parmi les chips du
  nœud (repli `sb` si donnée incohérente) ; arête 2 nœud→bond = chip du premier esclave NIC
  (repli `sb`) ; arêtes 1, 4' (flanc droit), 3, 5-7 inchangées. Mécanique : les handles
  React Flow sont résolus par `id` dans le DOM du nœud (pas besoin d'être enfants directs de
  la racine). Docs FR/EN §1 point 3. Vérif Playwright au pixel : proxmox +0/+1 px sous le
  chip nic2 ; cluster +0/+2 px sous nic0 ; mock bond pve1 +0/+1 px sous l'esclave nic0,
  pve4 +0/+1 px sous nic0, iswitch pve1 au flanc (-1/0) px ; captures. Mock arrêté.

- **Vague 5 — TOP-L topologie : sélecteur d'incident « Switch interne Proxmox » (2026-12-25)** :
  après validation TOP-K par l'utilisateur (« ok, je valide » + consigne « tu ne supprime
  rien » — libellés d'arêtes/sous-titres/chips conservés), cohérence de bout en bout des
  réseaux internes : les ponts internes (aucun switch inféré) quittent le groupe « Pont »
  du sélecteur d'incident pour un groupe propre **« Switch interne Proxmox »** (clé i18n
  `topo.iswitch` réutilisée) — **même encodage de panne `br:<nœud>:<pont>`** → incidentMap,
  `impactAnalysis` et deep-links `?incident=` inchangés, seul le regroupement change.
  Option « chip virtuel » d'ancrage de l'arête nfs écartée (l'ancrage flanc droit TOP-J
  validé reste) ; VLAN sur nfs : aucun dans les données labo/mock (fixture `tag: null`) —
  pris en charge par le layout (segments pendent sous la boîte iswitch), non
  démonstrationnable en l'état. Docs FR/EN section analyse d'incident. Vérif live :
  optgroups labo proxmox (Switch / Pont / **Switch interne Proxmox** : proxmox · nfs / NIC /
  Nœud) + simulation `br:proxmox:nfs` → deep-link actif + « 0 VMs impactées · 5 dégradées ».
  Recette : web typecheck 0 + 34/34 + build OK, rebuild dist + relance systemd, mock arrêté.

- **Phase 5 — SIM MVP simulateur de rétention backup PBS (2026-12-25)** :
  chantier 1 de l'ordre du plan 42 (« go » après close vague 5). Section repliable
  **« Simulateur de rétention (PBS) »** sur /backups (après la section PBS, seulement si un
  serveur PBS supervisé existe) — LECTURE SEULE : sélecteur datastore (serveur × datastore),
  6 buckets keep-* + presets (« Typique 7/4/4/6/2 », « 7 derniers », « Tout garder (hors
  modèle) »), KPIs (utilisé/capacité, snapshots conservés, cadence, retenus maintenant →
  régime stable, empreinte stable), badge verdict (« Plafonné par la rétention — jamais de
  saturation » / « Saturation réelle » + ETA linéaire / « Verdict inconnu ») et courbe
  ECharts 90 j (empreinte projetée vs capacité vs plateau). **Shared add-only** :
  `simulateRetentionFootprint` (retention.ts — historique réel étendu d'un pas de cadence,
  `simulatePrune` par pas, plateau via `retainedCount`/`steadyStateFootprintBytes`, verdict
  capacitaire + ETA) + 7 tests (capped, saturates+ETA, capacité null, politique vide,
  historique vide, empreinte = retenus × marginale, cadence estimée) ; exports index.
  **Honnêteté cadence** : inférence par médiane SEULEMENT avec ≥ 4 snapshots, sinon repli
  1/jour EXPLICITE (`cadenceEstimated` + mention UI « (estimée — peu de snapshots) ») — le
  cas labo (3 snapshots) donnait « 75,92 snapshots/jour » absurde avant ce garde-fou.
  Taille marginale = utilisée / nb snapshots (dédup PBS ignorée — borne conservatrice).
  Données : `PbsResponse` existant (cache 15 min), zéro appel serveur neuf ; politique
  actuelle des jobs non mappée stockage PVE → datastore PBS (V2 documenté). Corrigé au
  passage : fixtures `bonds: []` dans network-inventory.test.ts (erreurs tsc préexistantes
  de l'époque TOP-A). Docs FR/EN notice backups (§3 simulateur + limites). Recette :
  shared 1328/1328, server typecheck 0 + 1247/1247, web typecheck 0 + 34/34, i18n 2612=2612,
  build web OK, rebuild dist + relance systemd ; vérif live labo « de mes yeux » (PBS réel :
  datastore 300 Go, 3 snapshots — verdict capped, cadence estimée 1.00/j, courbe + plateau)
  ; captures.

- **Phase 5 — WIF-C : résilience RTO/RPO par VM + recommandations (2026-12-26)** :
  chantier 2 de l'ordre du plan 42 (plan 45, décisions D1-D5 figées 2026-12-26 :
  scénarios dans /whatif, table outcomes réutilisée, liens croisés bidirectionnels,
  RTO/RPO par VM + agrégat site, 3 commits sérialisés). NE section repliable
  **« Résilience RTO/RPO »** sur /whatif (whatif_v2) : bandeau AGRÉGAT PAR SITE
  (VMs, RPO fini max, VMs sans RPO finie, à risque, comptages RTO) + table PAR VM
  triable (RPO + source, catégorie RTO, drapeaux). **Shared add-only** : NEUF
  `resilience.ts` — `buildResilienceRows` (joint backup/HA/réplication/sites : RPO =
  min(âge réplication ok, âge backup), sentinelle ∞ si aucune protection ; RTO =
  CATEGORIE de mécanisme relocate/restart/restore/unknown — pas de minutes inventées ;
  drapeaux no-backup/no-ha/no-replication/single-nic/stale-backup ; templates exclus ;
  single-nic uniquement si la collecte whatif voit la VM — pas de faux positif) +
  `resilienceSiteSummary` + 18 tests. Serveur : NE route `GET /api/whatif/resilience?endpoint=`
  (joint `getEndpointBackups` cache 15 min + collecte whatif cache 5 min + réplications +
  sites — ZÉRO nouvel appel PVE) + 3 tests routes. Web : `resilience-section.tsx`
  (CollapsibleSection + SortableHead + Badge, signal de refresh pour `refreshAll`),
  apiClient `fetchWhatIfResilience`, i18n `whatif.resilience.*` FR==EN (2640). Docs FR/EN
  notice whatif (§5 + limite « réplication » actualisée). Recette : shared 1346/1346,
  server typecheck 0 + 1250/1250, web typecheck 0 + 34/34, i18n 2640=2640, build web OK,
  rebuild dist server+web + relance systemd ; vérif live labo « de mes yeux » (endpoint
  proxmox : 9 VMs — 7 sans RPO finie, RPO max 13,6 j (stale), 2 avec HA ; clusterproxmox :
  2 sites SITE_A/SITE_B) ; captures. Piège : dist serveur OUBLIÉ au premier redéploiement
  (route 404) → rebuild `@prox4u/server` systématique avant relance.

- **Phase 5 — WIF-E1 : scénario panne de nœud + verdict PRA (2026-12-26)** :
  commit 2 du plan 45. Scénario `node_failure` dans /whatif (whatif_v2) : toutes les VMs du
  nœud en panne, outcome selon la protection avec les codes de raison EXISTANTS
  (réplication fraîche → bascule ; HA + disques partagés → bascule ; HA + disques locaux
  seuls → down ; groupe HA restreint → down ; sans HA → down ; config illisible → unknown).
  **Shared add-only** : union `WhatIfScenario`/`WhatIfElement.kind` étendues (+ parsing
  `node:`), branche moteur dédiée (sémantique « élément local » du storage, sans filtre
  disques) ; NE fonction pure `nodeFailureAbsorption` (placement.ts — sémantique D3 :
  demande du nœud vs capacité libre AILLEURS, plancher 0/nœud, seuils `health.json`
  praWarn/praCrit → absorbé/partiel/non/na, sentinel 999) + 14 tests (7 moteur + 7
  absorption). Serveur : `WhatIfTopology` += `nodes`/`vmAllocs` (snap), `candidates()`
  node_failure, champ `absorption` dans la réponse sim (add-only). Web : 3ᵉ bouton
  scénario, **bandeau verdict PRA** (badge + demande/libre ailleurs), colonne Nœud = lien
  croisé page nœud (D3), i18n FR==EN (2650). **Bug attrapé en live** : la dérivation
  `scenario` de la page ne reconnaissait que `network_failure` (node_failure tombait en
  storage_failure → éléments/URL incohérents) — corrigée. Docs FR/EN (§1 + limites).
  Recette : shared 1360/1360, server typecheck 0 + 1252/1252, web typecheck 0 + 34/34,
  i18n 2650=2650, builds OK, dist server+web rebuildées + systemd relancé ; vérif live
  labo « de mes yeux » (clusterproxmox : verdict « Absorbé — 66,7 % », outcome debian-test
  basculée ha-shared-moved ; proxmox mono-nœud : verdict `na`) ; captures.

- **Phase 5 — WIF-E3 : panne réseau physique + liens croisés topologie (2026-12-26)** :
  commit 3 (final) du plan 45. Scénario `physical_network` dans /whatif (whatif_v2) :
  toutes les VMs dont la connectivité PHYSIQUE est touchée (switchs externes inférés,
  switchs internes Proxmox, bonds LACP, NICs). **Réutilisation du modèle partagé** :
  le moteur réemploie `impactAnalysis` (TOP-A→L — bonds LACP, switchs internes, VLANs)
  avec les outcomes EXISTANTS `net-down`/`net-degraded` (affirmation `calculated`) ;
  criticité jointe depuis la collecte whatif par vmid, synthèse minimale sinon.
  **Shared add-only** : NE fonction pures `networkFailureKey`/`parseNetworkFailureKey`
  (contrat d'ENCODAGE partagé avec le sélecteur d'incident /topology — `sw:`/`br:`/
  `bond:`/`nic:`, round-trip testé) ; élément kind `network` + champ `failure` résolu ;
  `whatIfElementId` retourne la clé BRUTE pour kind `network` (pas de préfixe —
  deep-links identiques des deux côtés, D3) ; `rankWhatIfSpof` porte la défaillance.
  Serveur : `computeTopology` (supervision) EXPORTÉE (caches PVE chauds — aucun appel
  neuf), collect whatif += `physical`, candidates groupés (sw/iswitch/bond/nic +
  label), route sim élément physique + **400 `element-invalide`** (jamais de simulation
  muette), rankOne passe `physical`. Web : 4ᵉ bouton scénario, sélecteur `<optgroup>`
  par famille, lien « Voir dans la topologie » (`?view=&incident=`), classement +=
  réseau ; côté /topology : bouton **« Ouvrir dans what-if »** (hors du label, a11y)
  + SpofPanel redirigé vers `physical_network` avec `networkFailureKey(first.failure)`.
  **Bug rattrapé par tsc** : dérivation `scenario` de la page ne reconnaissait pas
  `physical_network` (même piège que WIF-E1 — corrigée). Docs FR/EN (§1 + limites).
  Recette : shared 1368/1368, server typecheck 0 + 1255/1255, web typecheck 0 + 34/34,
  i18n 2658=2658, builds OK, dist server+web rebuildées + systemd relancé ; vérif live
  labo « de mes yeux » (clusterproxmox : 1 switch inféré + 4 NICs, sw → 2 VMs down,
  élément xyz → 400, liens croisés dans les DEUX sens présents) ; captures.

- **Phase 5 — WIF-D : panne PBS = perte de protection (2026-12-26)** :
  plan 46 (décisions D1-D4 figées : `pbs_failure` legacy CONSERVÉ dormant + NOUVEAU scénario
  `backup_failure`, candidates par datastore groupées par serveur, table outcomes + kind
  `protection-lost` + bandeau verdict, nouvelle catégorie RTO `none`). Scénario dans /whatif
  (whatif_v2) : simule la panne d'un datastore PBS → perte de protection par VM (RPO/RTO
  après panne — la VM tourne, c'est sa capacité de reprise qui chute) : aucune autre source →
  RPO ∞ + `none` ; réplication fraîche restante → RPO = son âge ; autre backup (plus vieux)
  restant → RPO dégradé. **Règle d'impact par ÂGES** (le volid PVE porte l'ID du stockage PVE,
  pas le nom du datastore PBS) : affectée ssi D détient un backup + dernière backup PVE pas
  nettement plus fraîche (tolérance 1 h) + aucun autre datastore PBS AUSSI FRAÎS.
  **Shared add-only** : union scénario/kind/raison étendues (3 codes), `WhatIfRtoAfter`
  (`none`), `WhatIfBackupInput`/`BackupFailureSummary`, `WhatIfInput.backup`, champ
  `outcome.backup` + `result.protection`, poids SPOF `protection-lost: 0.6`, encodage
  `backup:<serveur>/<datastore>` (+ `rankWhatIfSpof` porte `server` — bug attrapé par le
  test SPOF), WHY_STEPS += 3 ; +10 tests shared. Serveur : `backupInputFor` (PBS cache
  15 min ⊕ backups ⊕ réplications avec âges — ZÉRO appel neuf), élément `backup:` + 400
  `element-invalide`, candidates groupées par serveur, rankOne porte backup ; +5 tests
  routes. Web : 5ᵉ bouton scénario, **dérivation scenario += backup_failure** (piège
  récurrent ×3 — rattrapé par tsc), sélecteur optgroups généralisés (familles connues puis
  groupes inconnus = noms serveur), KIND_ORDER/CLASS += protection-lost, **bandeau verdict**
  (affectées / sans reprise possible / repli réplication / backup plus vieux / RPO max),
  classement += backup, i18n FR==EN (2675). Docs FR/EN (§1 + 3 limites : jointure vmid
  globale, dernière backup ailleurs, jobs PBS natifs). Recette : shared 1378/1378, server
  typecheck 0 + 1260/1260, web typecheck 0 + 34/34, i18n 2675=2675, builds OK, dist
  server+web rebuildées + systemd relancé ; vérif live labo « de mes yeux » (endpoint
  proxmox : datastore réel Backup-FS-300go → 2 VMs protection-lost no-source — 105 HA →
  restart, 106 sans HA → none ; élément xyz → 400) ; capture.

- **Phase 5 — ALM-E commit ① : règles DEUX NIVEAUX WARNING/CRIT + perfdata NSCA (2026-12-26)** :
  plan 47 (décisions D1-D5 figées : D1 champ `warnThreshold?` OPTIONNEL sur `AlarmRule` —
  add-only, MÊME opérateur, `threshold` devient le palier CRIT, 400 si incohérent ou op
  `=`/`!=` ; D2 `recoveryThreshold` = sortie du palier CRIT, entrées ok→warn/ok→crit sous
  `confirmSeconds` (hystérésis PAR palier), escalade warn→crit IMMÉDIATE, dé-escalade
  crit→warn puis warn→ok ; D3 perfdata Nagios BRUTE `|'metric'=value;warn;crit;;` ajoutée
  APRÈS l'output échappé — trames SERVICE uniquement : alarme + récupération + heartbeats,
  GATE labo sur le Centreon réel ; D4 champ « Seuil WARNING » dans le formulaire + colonne
  « warn→crit » (commit ②) ; D5 2 commits). Shared : `warnThreshold?`, `twoTierSeverity()`
  (deux paliers, repli mono-CRIT défensif pour `=`/`!=`), `nscaPerfdata()` (`;` BRUTS, valeur
  arrondie au centième, limites absentes = champ vide), `buildNscaFrame` += paramètre perfdata
  (suffixe brut après échappement de l'output) ; +10 tests shared (103/103 centreon-nsca).
  Moteur : machine d'états deux niveaux **ISOLÉE** (chaîne legacy INTACTE — `return` après ses
  heartbeats ; no-data partagé avant la branche ; retour d'un état « pas de donnée » normalisé
  st='ok' + condition `target !== currentState || wasNoData`) : entrée crit/warn avec
  `confirmSeconds`, escalade immédiate, dé-escalade via `recoveryThreshold`, durée minimale de
  firing conservée (anti-boucle) ; perfdata sur TOUTES les trames service (alarme,
  récupération, heartbeat OK périodique, heartbeat d'état — `maybeStateHeartbeat` += paramètre) ;
  `fanout` += sévérité DYNAMIQUE (`'warn'|'crit'|'unknown'` — récupérations → undefined) ;
  +7 tests moteur (102/102). Routes : `warnThresholdError()` locale (valide uniquement `>`/`<`,
  ordre strict warn<crit / warn>crit), validation create (champs manquants) + patch (valeurs
  EFFECTIVES op/threshold/warn, null = dégagement, code `bad-warn-threshold`) ; +4 tests routes
  (53/53). Recette : shared 1388/1388, server typecheck 0 + 1271/1271, web typecheck 0 +
  34/34, builds shared OK ; hygiène MASTER faite (rayure INV-F3/F1/F4/F7 Phase 5 périmé,
  WIF-C/D/E livrés tracés, ALM-E engagé). Commit ② (web rule-form/rules + i18n + docs FR/EN +
  gates + déploiement + vérif live labo avec gate perfdata Centreon réel) à faire.

- **Phase 5 — ALM-E commit ② : règles DEUX NIVEAUX côté web + perfdata validées Centreon réel (2026-12-26)** :
  plan 47, commit ② (web + i18n + docs). Web : `rule-form.tsx` — champ **« Seuil WARNING »**
  (optionnel ; vide = mono-niveau ; **désactivé pour `=`/`!=`** ; hint « Palier CRIT » dynamique
  sous le seuil quand renseigné ; init depuis `initial.warnThreshold`) + parsing create/edit
  (null = mono-niveau / dégagement) ; `rules.tsx` — colonne **« warn→crit »** NEUVE (badge
  `50 → 65` + tooltip, `—` mono-niveau ; masquable G1, **hors défauts** ; triable nulls en
  dernier ; export CSV += colonne ; panneau détail += ligne « warn→crit »). i18n FR==EN
  (**2681=2681**, 6 clés nouvelles). Docs FR/EN : section dédiée « Règles deux niveaux »
  (table des transitions + perfdata), encart formulaire, colonne v2, bullet perfdata dans
  « Ce qui se passe en fond », ligne récap config. **GATE D3 VALIDÉ sur le Centreon réel** :
  `GET /api/latest/monitoring/hosts/27/services/48/metrics` → metric `ram_pct`,
  `current_value` 60.3, `warning_high_threshold` 62, `critical_high_threshold` 65 — la
  perfdata BRUTE est parsée par Centreon (valeurs + deux seuils dans le store performance) →
  **aucun repli échappé nécessaire**. Vérif live labo « de mes yeux » (Playwright) : champ +
  disabled + hints ; création règle deux niveaux (AMD-IA #103, `ram_pct`, crit 65 / warn 50 /
  récup 45) → provisioning réel (REST /api/latest) → **entrée WARN (code 1)** à 60.3 % →
  badge `50 → 65` + panneau détail → **escalade CRIT immédiate (code 2)** (crit 58) →
  **dé-escalade WARN (code 1)** (crit 65 + récup 62) → **WARN→OK (code 0)** (warn 62) —
  toutes trames « acceptées » ; règles mono-niveau inchangées (`—`) ; **nettoyage** :
  suppression règle → « service et hôte Centreon supprimés (orphelin) » (Centreon : service
  + hôte amd-ia = total 0). Piège : token `.env` **entouré de guillemets** (dotenv les strip,
  un cut naïf non → 401 API Centreon pendant le sondage). Recette : shared 1388/1388,
  server tsc 0 + 1271/1271, web tsc 0 + 34/34 + build OK, i18n 2681=2681, dist server+web
  rebuildées + systemd relancé ; captures `.playwright-mcp/alm-e-*.png`.

- **Phase 5 — TOP-F2 : symétrie de migration à chaud (2026-12-26)** :
  plan 48, commit ①. Shared : NE fonction pure `migrationNetworkGaps(topo)` + type
  `MigrationGap` (add-only) — par segment (pont+VLAN), les nœuds cibles d'une migration à
  chaud (autres nœuds à VMs du même endpoint) où le pont N'EXISTE PAS ; net VM référençant un
  bond compté présent si le nœud porte le bond ; endpoint mono-nœud → liste vide ; tri
  déterministe ; +6 tests (1399/1399). Web : badge **« asymétrie »** (ton warn, infobulle =
  nœuds manquants + VMs) sur les lignes d'inventaire concernées + encart **« Symétrie de
  migration à chaud »** sur /topology (liste des gaps ou « Aucune asymétrie ») — calculés
  CÔTÉ CLIENT via `/api/network-topology` : **aucune modif serveur** (donc pas de relance
  systemd). i18n FR==EN (2688=2688, 7 clés `topo.migration.*`). Docs FR/EN : section dédiée +
  limites (autorisations VLAN non collectées ; VMs arrêtées comptées ; informatif — pas
  d'alarme). Recette : shared 1399/1399, server tsc 0 + 1271/1271, web tsc 0 + 34/34 + build
  OK ; vérif live labo « de mes yeux » (Playwright : vue ClusterProxmox → encart « Aucune
  asymétrie » — vmbr0 présent sur ProxSite1+ProxSite2, badge absent en conséquence) ; capture
  `topo-f2-migration-ok.png`.

- **Phase 5 — TOP-F3 : santé & redondance (2026-12-26)** :
  plan 48, commit ② (la part shared `networkRedundancyGaps` + types + 5 tests avait été
  commitée avec ① — add-only, câblée ici). Shared (rappel) : bonds < 2 esclaves **actifs**
  (« inconnu ≠ DOWN »), VMs mono-NIC, éléments DOWN confirmés (`active === false`). Web :
  `topology-flow.tsx` — pastille d'état UP/DOWN/inconnu sur les **ponts** (bordure rouge si
  DOWN ; les bonds l'avaient déjà via TOP-A) + marqueur « sans redondance » sur les nœuds
  bond ; `network-inventory.tsx` — badge « mono-NIC » sur les puces VM dépliées ;
  `topology.tsx` — encart **« Santé & redondance »** (DOWN + bonds sans redondance + VMs
  mono-NIC, liens VM ; ✓ si sain) + marqueur dans le détail du nœud (bond < 2 esclaves
  actifs). i18n FR==EN (2698=2698, 10 clés `topo.health.*`). Docs FR/EN : section dédiée +
  limites (affichage seul — pas d'alarme ; champ `active` souvent absent ; mono-NIC = config).
  Recette : shared 1399/1399, server tsc 0 + 1271/1271, web tsc 0 + 34/34 + build OK ;
  vérif live labo « de mes yeux » (Playwright : vue ClusterProxmox → encart « Santé &
  redondance » badge 2 = mono-NIC debian13 #100 + debian-test #2101 ; badge « mono-NIC » sur
  la puce VM dépliée vmbr0 ; ponts/bonds du labo sains → pas de DOWN, conforme) ; captures
  `topo-f2-migration-ok.png` + `topo-f3-health.png`.

- **Phase 5 — OVW-D commit ① : carte « Résilience » (2026-12-26)** :
  plan 49, commit ①. Shared : NE fonction pure `nodeLossCapacityCheck(nodes)` + type
  `NodeLossCapacityCheck` (add-only dans `resilience.ts`) — verdict N+1 capacitaire par
  cluster (perte du plus gros nœud EN LIGNE : vCPU/RAM alloués vs capacité libre des autres
  nœuds en ligne, plancher 0 par nœud, capacité null → `na`, verdict binaire ok/crit) ; +8
  tests (1407/1407). Web : NOUVEAU widget `resilience` (catalogue unique — famille « pra »,
  `defaultInLibrary` D1, défaut 12×5, test catalogue 27→28) + composant
  `resilience-card.tsx` : une ligne par cluster du périmètre = verdict N+1 (snapshot WS,
  ZÉRO API) + top SPOF scénario `node_failure` (`/api/whatif/spof`, cache serveur 5 min) +
  résumé RTO/RPO par site (`/api/whatif/resilience`, cache 15 min — modèle WIF-C ;
  `fmtRpo`/`RTO_TONE` exportés add-only de `resilience-section.tsx`) + lien What-if ;
  échecs silencieux par cluster (« — », jamais de chiffre inventé). i18n FR==EN (2713=2713,
  15 clés `overview.resilience.*`). Docs FR/EN : section 12 « Carte Résilience » + limites
  (allocation pas usage live ; SPOF = node_failure ; RTO = catégorie). Recette : shared
  1407/1407, server tsc 0 + 1271/1271, web tsc 0 + 34/34 + build OK ; vérif live labo « de
  mes yeux » (Playwright : carte ajoutée depuis la bibliothèque famille PRA → Proxmox
  « données insuffisantes » (mono-nœud) + SPOF proxmox 9 VM + RPO max 13.9 j ; ClusterProxmox
  « ✓ survit à la perte de ProxSite2 » + SPOF ProxSite1 + sites SITE_A/SITE_B) ; capture
  `ovw-d-resilience-card.png`. Carte LAISSÉE ajoutée au layout test-admin (vérifiable
  immédiatement ; retrait = bouton × de la carte).

- **Phase 5 — OVW-D commit ② : perf parc volumineux (2026-12-26)** :
  plan 49, commit ② (items 1+3 spec 02 §D ; items 2+4 reportés « perf V2 »). SERVEUR
  (add-only) : `/api/overcommit-risk` += paramètre OPTIONNEL `endpoints=a,b,c` → un seul
  appel pour tout le parc (`{ results: { endpointId, risk }[] }`, ids inconnus → `risk: null`,
  doublons dédupliqués) ; mode legacy `endpoint=` INCHANGÉ octet pour octet ; +3 tests
  (1274/1274). WEB : `fetchOvercommitRisks(ids)` avec REPLI par endpoint (garde shape legacy
  avant redémarrage du service — jamais de risque vide) + store `loadRisks(ids)` add-only ;
  COORDINATEUR 5 min unique sur / (risque groupé + backups/PBS + signal de refresh carte
  Résilience + matrice) remplaçant les minuteurs séparés, ticks SAUTÉS onglet caché
  (`document.hidden`) ; `useBackupsOverview` refactoré (intervalle interne supprimé, `reload`
  exposé) ; `NodeMatrixBody` + `ResilienceCard` pilotés par `refreshSignal`. PERF :
  `buildNodeMatrixModel` pré-indexe les VMs par nœud (Map — O(nœuds×VMs) → O(nœuds+VMs),
  comportement identique) ; matrice : tendances indexées par `endpoint\u0000nœud` au lieu de
  `rows.find` par ligne. Recette : shared 1407/1407, server tsc 0 + 1274/1274, web tsc 0 +
  34/34 + build OK ; dist serveur rebuildé — REDÉMARRAGE `prox4u.service` demandé à
  l'utilisateur (sudo) pour activer la route groupée ; avant redémarrage le repli web
  garantit le comportement inchangé. **Redémarrage exécuté 18:50:35** ; vérif live
  post-restart : route groupée `?endpoints=proxmox,clusterproxmox` → 200 `{ results }`
  (2 endpoints, 2 ms, caches serveur) + legacy `?endpoint=` inchangé (objet risque
  direct, 404 id inconnu) + erreurs console = 401 pré-login (attendu, pas de
  régression). Session navigateur invalidée par le redémarrage (relogin test-admin).

- **Phase 5 — VMS-C2 commit ① : widgets Résumé VM (2026-12-27)** :
  plan 51, commit ① (spéc 06 §C2 — « afficher les données déjà collectées »). SHARED
  (add-only) : `VmDisk` += `volume?` + `options?` (jamais de tableau vide — champ absent
  si aucune option). SERVEUR : `disksOf` parse le volume (partie après « storage: », formats
  `storage:vol` et `pool/vol`) + les options connues (`cache=`, `discard=`… hors `size=`) ;
  +5 tests (1279/1279). WEB `vm-view_v5` : 3 NOUVEAUX widgets Résumé en **bibliothèque**
  (`defaultInLibrary`, D2 add-only strict — layout existant inchangé) : `vm-tags-notes`
  (tags PVE en pastilles + description en Markdown **sanitisé** marked+DOMPurify réemployé
  de la lib docs — jamais de HTML brut), `vm-disks` (tous les volumes non-ISO : volume,
  datastore lié `/storage?sel=`, taille, options) et `vm-identity` (nom d'hôte, arch,
  ostype, autostart, cpu=host / LXC privilégié) ; corrections : `vm-hardware` affiche
  « N disques · taille totale » (clé `vm.sum.diskCount`) au lieu du seul premier stockage,
  `vm-related` liste **tous** les datastores des disques. i18n FR==EN 2729=2729 (+16 clés
  `vm.sum.*`, apostrophes typographiques). Docs FR/EN notice vm-view : bullet widgets
  Résumé + limite (format disque non collecté — absent de la config PVE). Recette : shared
  1407/1407, server tsc 0 + 1279/1279, web tsc 0 + 34/34 + build OK ; vérif live labo
  Playwright « de mes yeux » (v5 exposée à test-admin, « Bibliothèque (3) », widgets ajoutés
  à la grille, VM debian13 #100 : Disques → « Lun-iscsi » lien `/storage?sel=Lun-iscsi`,
  Matériel VM → « 1 disque(s) · 20.0 Go au total », Objets liés → « Lun-iscsi », Identité →
  ostype l26 / autostart non / cpu=host non) ; capture `vms-c2-widgets-vm100.png`. NOTE :
  code serveur changé (`disksOf`) → dist à rebuild + **relance `prox4u.service` en fin de
  séance** ; avant relance dégradation gracieuse (volume absent → libellé `#N`, options
  absentes — attendu). Reportés (D7) : C3 onglet Configuration, C4 onglet Snapshots, D4
  sélection/Comparer (→ VMS-E4), colonne HA, format disque.

- **Phase 5 — VMS-D commit ② : tableau VM enrichi, vues et export (2026-12-27)** :
  plan 51, commit ② (spéc 06 §D1-D3 — « colonnes au choix », « vues enregistrées »,
  « export »). SHARED (add-only) : `vm-view.ts` — `VmSortKey` += 8 clés (IP, tags, pool,
  OS, uptime, plus vieux snapshot, PSI pire, cœurs — nulls/vides TOUJOURS en fin de liste),
  `psiWorstOf` (max des `some`), `sortVmRowsByBackup` + `VmTableSortKey` (`lastBackup` —
  donnée hors snapshot), catalogue `VM_TABLE_COLUMNS` (19 colonnes, source unique écran /
  sélecteur / export) + `vmTableDefaultColumns`, 5 presets (`VM_PRESET_VIEWS` — agent invité
  arrêté, sans backup, backup > 48 h, vieux snapshots seuil 7 j — défaut audit, LXC
  privilégiés) + `applyVmPreset` (presets backup sur états CONNUS seulement — un PBS down
  ne produit pas de faux « sans backup » ; templates exclus), exports `vmExportToCsv`
  (BOM Excel, `;` fr / `,` en, `csvCell`) + `vmExportToJson` (métadonnées date/périmètre/
  filtres) ; `user-config.ts` — clé racine TOLÉRANTE `vmTable` (colonnes + vues max 20,
  bornes + dédoublonnage, `setVmTableColumns`/`setVmTableViews`, schéma NON bumpé) ;
  +33 tests (1440/1440). WEB : NOUVEAU `vm-columns.tsx` (texte WYSIWYG écran+export —
  source unique — + rendu riche badges/tags/IP/disque) ; `vm-table.tsx` — sélecteur de
  colonnes (AnchoredPanel : masquer, réordonner ↑/↓, rétablir les défauts — persisté
  user-config), tri `aria-sort` partout via `SortableHead`, 9 nouvelles colonnes,
  « Dernier backup » via `/api/backups` (5 min, minuteur SUSPENDU onglet caché B5, échec
  silencieux « — », « jamais » si connu sans backup), vues (select presets + « Mes vues »,
  enregistrer = filtres+colonnes+tri+preset, nom existant écrasé, supprimer en 2 temps),
  export CSV/JSON de la LISTE FILTRÉE (toutes pages, noms datés `lib/download`) ;
  `pages/vm-view.tsx` — `?view=` résolu UNE FOIS au montage (attend la user-config),
  filtre/tri manuel invalide la vue, `VM_SORT_KEYS` étendues ; store user-config + 2
  actions ; `node-detail` types `VmTableSortKey`. i18n FR==EN 2765=2765 (+36 clés
  `vm.col.*`/`vm.columns.*`/`vm.views.*`/`vm.export.*`). Docs FR/EN : section 5 dédiée +
  limites (HA reportée, preset « arrêtées depuis longtemps » reporté, seuils figés).
  Recette : shared tsc 0 + 1440/1440, server tsc 0 + 1279/1279, web tsc 0 + 34/34 + build
  OK ; vérif live labo Playwright « de mes yeux » : 19 colonnes affichées (défaut D1),
  18 `aria-sort`, tri « Dernier backup » (`?sort=lastBackup&dir=desc`, dates réelles
  Centreon/ProxSite2, « jamais » en fin), preset « Agent invité arrêté » (URL
  `?view=agent-down`, 1 VM « BackupServeur » inactif), filtre manuel → vue invalidée,
  vue « Vue test VMS-D » enregistrée (optgroup « Mes vues »), sélecteur de colonnes
  (19→18 en masquant Pool, reset 19), exports CSV/JSON téléchargés et CONTENU VÉRIFIÉ
  (BOM + `;` + valeurs WYSIWYG ; JSON : exportedAt/scope/filters/columns/rows) ; captures
  `vms-d-tableau-enrichi.png` + `vms-2026-12-27-1606.csv`/`.json`. NOTE : shared changé → dist serveur rebuildée + **`prox4u.service` REDÉMARRÉ**
  (utilisateur, cette séance). **Vérif post-relance** (Playwright « de mes yeux », relogin
  test-admin) : widget Disques debian13 #100 → « vm-100-disk-0 · Lun-iscsi · 20.0 Go ·
  backup=0, iothread=1 » (commit ① volume/options ✅) ; vue « Vue test VMS-D » enregistrée
  → rechargement COMPLET → résolue (`?view=` → `status=running` appliqué, « Mes vues »
  depuis le serveur) puis supprimée (confirmation 2 temps, `?view=` retiré, groupe vide
  disparaît) ; sélection de colonnes persistée (Pool masqué → reload → toujours masqué →
  reset 19) ; 0 erreur console. Avant relance (l'ancien `parseUserConfig` serveur jetait la
  racine `vmTable`) : dégradation gracieuse — vue inconnue au montage → paramètre `?view=`
  retiré, colonnes non persistées. Reportés (D7) : colonne HA, preset « arrêtées depuis
  longtemps », C3/C4/D4 (→ VMS-E4) — « VMS-C2-V2 ». **Plan 51 LIVRÉ.**

### Plan 52 (DRF-D/E) — dérive multi-clusters, cohérence inter-clusters, historique — commit ① DRF-D1+D2 (2026-12-27)

- **DRF-D1** — résumé `GET /api/config-drift` ENRICHI **add-only** par endpoint :
  `severityCounts` (crit/medium/low via `driftSeverity`, sur le journal borné 500),
  `diffTotal` (total réel), `partial`, `baselineAgeSec`, `lastEventAt` (max
  firstSeen/lastSeen) — champs legacy `diffCount`/`hasBaseline`/`baselineAt`/
  `lastSnapshotAt` INCHANGÉS. 2 tests serveur (fixture `e-rich` : `{crit:1,medium:0,low:1}`,
  `lastEventAt` = max lastSeen, partial transmis) → configdrift **19/19**.
- **DRF-D2** — page `/drift` : tableau **« Tous les clusters »** en tête (tri
  `SortableHead` aria-sort, nulls toujours en fin, clic ligne → `?ep=`) — compteurs
  gravité, total, âge de référence (`formatUptime`), dernier instantané, badge
  partiel, dernier événement ; pied : hint + motifs d'exclusion globaux
  (`drift.exclude.active` réutilisé). NOUVELLE carte overview **`drift-summary`**
  (« Dérive de configuration », famille **`drift`**, `defaultInLibrary` — grille par
  défaut inchangée, bibliothèque) : fetch 5 min **suspendu onglet caché**, échec
  silencieux, clic ligne → `/drift?ep=`. Catalogue 29 specs statiques / 31 avec
  ep-<id> (tests mis à jour). i18n FR==EN **2782=2782** (+17 clés). Docs FR/EN
  drift.md : section 6 + limites.
- **Dégradation avant relance serveur** (résumé legacy) : compteurs gravité +
  âge référence + dernier événement → « — » (jamais de faux zéro / faux « Pas de
  référence » — bug attrapé en vérif live et corrigé : `hasBaseline` vrai mais
  `baselineAgeSec` absent → « — »). Fix dans la page ET la carte.
- Gates : shared build + **1440** tests · server tsc + **1281** tests · web tsc +
  **34** tests + build · i18n 2782=2782. Vérif live Playwright « de mes yeux » :
  `/drift` tableau 2 clusters (14/25 écarts, tri Total, clic → `?ep=proxmox`) ;
  overview bibliothèque famille « Dérive » → carte ajoutée (2 lignes, « — »
  dégradation conforme) → clic carte → `/drift?ep=proxmox` ; captures
  `plan52-d1-drift-tous-clusters.png` + `plan52-d2-overview-carte-drift.png`.
  Relance `prox4u.service` + rebuild dist serveur en FIN de séance (compteurs
  gravité réels alors).

### Plan 52 (DRF-D/E) — dérive multi-clusters, cohérence inter-clusters, historique — commit ② DRF-D3 (2026-12-27)

- **DRF-D3/D4/D5** — cohérence **inter-clusters** (spec 11 §D-3) :
  - **Shared** : `DRIFT_COMPARE_CATEGORIES` (liste blanche D4 — dc/firewall/
    backup/acl/storage ; vm/network/ha JAMAIS comparés), `DRIFT_COMPARE_DEFAULT_IGNORE`
    (regex IP/CIDR + MAC — identifiants d'infrastructure), `driftCompareClusters`
    (réutilise `driftDiffSnapshots` TEL QUEL — zéro régression ; ignore cumulés,
    regex invalide ignoré best-effort, plafond 50) + **10 tests** (conforme,
    N écarts/catégorie, vm jamais comparé même demandé, ignore IP/nœuds,
    partial, catégorie absente → removed) → shared **1450**.
  - **Serveur** : store templates `data/config-drift/templates/<nom>.json`
    (nom borné `[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}`, chmod 600, écriture atomique,
    corrompu → ignoré) + routes `GET /api/config-drift/templates` (métadonnées
    seules — le snapshot ne sort JAMAIS de l'API), `POST/DELETE /api/admin/
    config-drift/templates[/:name]` (audit HMAC), `GET /api/config-drift/
    compare?model=<epId|tpl:<nom>>&other=<epId>` (calculée côté SERVEUR,
    liste blanche IMPOSÉE, `ignore` répété/cumulé au défaut, 400/404/422)
    + 12 tests (5 store + 7 routes) → server **1293**.
  - **Web** : onglets `?tab=` de la page /drift (**Écarts** défaut inchangé /
    **Cohérence**) — NOUVEAU `coherence-tab.tsx` : matrice catégorie × cluster
    (Conforme / N écarts ton=pire gravité / « — » partial ou erreur, clic →
    détail des diffs), sélecteur modèle (clusters OU `tpl:<nom>` — URL
    `?model=` partageable), création/suppression modèle (admin), section
    Avancée `ignore` (regex, appliquée sur Entrée/Bouton), fetch parallèle
    par colonne (échec silencieux PAR cellule). Cohabitation `?tab=`×`?ep=`
    vérifiée (patch() préserve les params). i18n FR==EN **2809=2809**
    (+27 clés). Docs FR/EN : section 7 + limites.
- Gates : shared build + **1450** · server tsc + **1293** · web tsc + **34** +
  build · i18n 2809=2809. Vérif live Playwright : onglets + matrice 5 catégories
  × ClusterProxmox rendus, cellules « — » (dégradation AVANT relance — routes
  compare/templates absentes du dist tournant → console.warn seule, aucune
  erreur non catchée) ; capture `plan52-d3-coherence-onglet.png`. Comparaisons
  réelles + modèles post-relance (fin de séance).

### Plan 52 (DRF-D/E) — dérive multi-clusters, cohérence inter-clusters, historique — commit ③ DRF-E1 (2026-12-27)

- **DRF-E1/D6/D7/D8** — historique, attribution, timeline :
  - **Shared** : type `DriftEvent` (appeared/resolved/accepted — path/category/
    op/before/after/auteur/commentaire), `attributeDriftTask(diff, tasks)` +
    `TASK_TYPES_BY_CATEGORY` (table COMMENTÉE — vm qm*/storage pvesm_scan/dc
    pvesh ; firewall/acl/backup/ha/network = pas de tâche PVE → pas
    d'attribution) + `driftUpidUser` (UPID → user, dernier champ) + tolérance
    ±5 min bornée + **9 tests** (attribution vm/id-mismatch, fenêtre bornes,
    catégorie sans table, plus proche candidat, endtime null, storage/dc,
    upid malformé) ; `timeline.ts` : `TimelineKind`/`TimelineStoredEvent`
    += `'drift'` + champs `driftPath`/`driftEvent` (ADD-ONLY) → shared **1459**.
  - **Serveur** : NOUVEAU `core/drift-event-journal.ts` (jsonl/endpoint
    `events-<ep>.jsonl`, append best-effort JAMAIS de throw, rétention 1000,
    lecture tolérante corrompu, filtres type/période/chemin/limit, tri DESC)
    + 5 tests ; poller : `emitDriftEvents` (delta prev vs current — clé
    `driftMergeDiffs` path+after — appelé par driftTick ET takeDriftSnapshot,
    PAS d'événement à la baseline auto) + **timeline CRITS SEULS (D8)**
    (vmid/node pour filtres) + acceptDriftPaths **double écriture**
    `accepted` (DriftAcceptJournal INCHANGÉ — compat rollback) + 4 tests
    poller ; route `GET /api/config-drift/events?endpoint=&type=&from=&to=&q=&limit=`
    (bornée, session) + 2 tests ; timeline routes : `VALID_KINDS` += drift +
    mapping stockés + 1 test → server **1305**.
  - **Web** : NOUVEL onglet **« Historique »** (`?tab=history`,
    `history-tab.tsx`) — journal filtrable (cluster/type/période 24 h-7 j-30 j-tout/
    chemin sur Entrée), lignes type badge + écart (glyph+path+avant→après) +
    détail (accepted : « par {{user}} » + commentaire ; appeared : attribution
    **« Probablement : root@pam, qmconfig, 27/12 14:32 »** via `attributeDriftTask`
    client + tâches fetchées par cluster concerné — fenêtre choisie selon l'âge
    (plafond API 500), échec silencieux) ; mention « corrélation, pas preuve »
    pied + tooltip. Page timeline : chip **« Dérive »** (icône FileDiff, ton
    crit/ok selon appeared/resolved, résumé i18n). i18n FR==EN **2832=2832**
    (+26 clés). Docs FR/EN : sections 7+8 (la section 7 EN MANQUAIT au commit ②
    — ajoutée ici) + limites.
- Gates : shared build + **1459** · server tsc + **1305** · web tsc + **34** +
  build · i18n 2832=2832. Vérif live Playwright : 3 onglets (Écarts/Cohérence/
  Historique), filtres + état vide « Aucun événement sur la période » (dégradation
  AVANT relance — route events absente du dist tournant → catch silencieux),
  chip « Dérive » visible sur /timeline ; captures `plan52-e1-historique-onglet.png`
  + `plan52-e1-timeline-chip-drift.png`. Journal réel + attribution post-relance
  (fin de séance : premier tick poller + acceptation admin).

### Plan 52 (DRF-D/E) — dérive multi-clusters, cohérence inter-clusters, historique — commit ④ DRF-E2 (2026-12-27)

- **DRF-E2/D10** — fenêtres de maintenance « planifié » (réutilisation du
  store S7 `data/maintenance-windows.json` — déviation D10 documentée, pas de
  `drift.json windows` dédié) :
  - **Shared** : `DriftDiff.planned?` (add-only, doc D10) + `markPlannedDiffs
    (diffs, windows, nowMs, endpointId?)` — sélection STRICTE (fenêtre ACTIVE à
    nowMs, `scope:'cluster'`, effet `drift:'planned'` strict — défense en
    profondeur, endpointId optionnel add-only) ; `firstSeenAt ∈ [start, end)`
    → marque posée ; sinon marque RETIRÉE (fenêtre expirée → écart redevient
    compté) ; diffs sans `firstSeenAt` (legacy) jamais marqués ; aucune
    mutation inutile (référence conservée) + **7 tests** (dans fenêtre, bornes
    début inclus/fin exclue, effet strict, scopes vm/rule/node/tag, endpoint
    différent, fenêtre inactive, expiration → retrait, legacy, référence) →
    shared **1466**.
  - **Poller** : marquage après `driftMergeDiffs` dans driftTick ET
    takeDriftSnapshot (`ctx.maintenance.list()` + endpointId) + **4 tests**
    (dans fenêtre → planned:true persisté, endpoint e2 → jamais marqué, SANS
    maintenance → non-régression, fenêtre expirée entre ticks → marque
    retirée). `driftMergeDiffs` ne propage PAS la marque (recalculée à chaque
    tick — pas de marque périmée).
  - **Engine** : métrique `config_drift` = `diffs.filter(d => d.planned !==
    true).length` (changement planifié = pas d'alarme) + **2 tests**
    (exclusion planned, non-régression décompte complet) → server **1311**.
  - **Web** : apiClient `fetchMaintenance`/`postMaintenanceWindow` ; NOUVEAU
    composant `planned-windows.tsx` — panneau « Fenêtres planifiées » (liste
    des fenêtres du cluster : actives/à venir/expirées avec badge, motif,
    ticket, auteur ; formulaire admin scope='cluster' IMPOSÉ, datetime-local
    → epoch ms, motif obligatoire, ticket optionnel) + badge **« planifié »**
    sur les lignes d'écart (DiffRow) + filtre **« Planifiés » (`?planned=1`)**
    (bouton avec compteur, affiché s'il y en a). i18n FR==EN **2857=2857**
    (+25 clés). Docs FR/EN : section 9 + limites.
- Gates : shared build + **1466** · server tsc + **1311** · web tsc + **34** +
  build · i18n 2857=2857. Vérif live Playwright : panneau « Fenêtres
  planifiées » rendu (route /api/maintenance existante depuis S7 — liste vide
  réelle), création admin fonctionnelle (badge « 1 active », motif, ticket,
  auteur test-admin) ; badge/filtre planned attendus APRÈS relance (marquage
  poller = nouveau code) ; capture `plan52-e2-fenetres-planifiees.png`.
  Rebuild dist serveur + **`prox4u.service` REDÉMARRÉ** (utilisateur, 20:02:07).
  **Vérif post-relance** (Playwright « de mes yeux », relogin test-admin) : santé
  `{"status":"ok"}` ; les 4 nouvelles routes (`config-drift/templates`,
  `config-drift/events`, `config-drift/compare`, `maintenance`) répondent **401**
  (existantes, session requise — plus de 404 du vieux dist) ; **compteurs gravité
  RÉELS** dans « Tous les clusters » (ClusterProxmox 14/6/0 = 20, Proxmox 15/25/1 =
  41, âge référence + dernier événement — plus de « — ») ; **matrice Cohérence** avec
  cellules réelles (datacenter/firewall/backup **Conforme**, ACL **~5**, Stockages
  **~4**, clic cellule → détail diffs avant/après) ; **fenêtre planifiée persistée**
  (`data/maintenance-windows.json`, badge « 1 active », motif + ticket CHG-TEST-52 +
  auteur) ; onglet Historique = état vide gracieux (aucun tick dérive avec transition
  depuis relance — mécanique couverte par 12 tests) ; chip « Dérive » timeline présent.
  **Polish attrapé en live** : le panneau « Fenêtres planifiées » affichait « Aucune
  fenêtre » pendant le fetch initial (faux état) → état vide seulement après chargement
  (commit `a1c01a1`). Journal `events-*.jsonl` + badge « planifié » sur écart : couverts
  par tests (7 shared + 4 poller + 2 engine) **et vérifiés EN PROD le 27/12 22:18** —
  acceptation `vm.105.description` (test-admin, commentaire dédié) → événement
  `accepted` complet dans `GET /api/config-drift/events` + fichier
  `data/config-drift/events-proxmox.jsonl` (mode 600, JSONL valide) + onglet
  **Historique** de /drift ; écarts proxmox 41 → 40. Les scans 12:45 et
  18:45/18:46 avaient tourné avec l'ANCIEN dist (journal commité 18:40, relance
  19:21) — d'où l'absence de fichier ; prochain tick organique ~00:45 (delta vide
  attendu → pas d'écriture, comportement CORRECT : seuls `appeared`/`resolved`/
  `accepted` écrivent). **Plan 52 clos avec preuve live.** Reportés : **« DRF-D/E-V2 »** (comparer deux dates quelconques,
  acceptation auto fin de fenêtre, catégories D-3 vm/network/ha, champ `ticket` dédié).
  **Plan 52 LIVRÉ.**

## ✅ Fait — 2026-12-29 : plan 73 livré (admin « Serveurs surveillés » — CRUD clusters.json + reload à chaud) — PLAN 73 CLOS

- **Contexte** : question utilisateur « page admin pour compléter .env / nœuds Proxmox /
  serveur de backup » → clarification (ce sont `clusters.json` + `pbs`, pas `.env`) +
  comparatif existant (onglets admin ×16, zod `clustersSchema`, audit HMAC). Décisions
  utilisateur : ①+② ensemble, **tokens write-only**, ③ (.env) REPORTÉ. Plan 73.
- **Server `e2988e6`** : module `endpointsadmin` — 8 routes admin (GET sans secrets
  `stripSecrets`/hasToken · POST endpoints+pbs `tokenValue` vide=conservé · DELETE garde
  ≥1 endpoint + refs PBS nettoyées + default reclé · probe/probe-topology/probe-pbs sondes
  lecture seule · **reload à chaud**) ; mutations pures (`epUpsert`/`epRemove`/`pbsUpsert`/
  `pbsRemove`/`splitComment` règles DEPLOY §6/`assertCaFileSafe` anti-traversée) ; schémas zod
  entrée (secrets optionnels) ; écriture atomique backup `.bak` + chmod 600 + validation
  `clustersSchema` AVANT écriture ; `Poller.reloadEndpoints` (**état conservé par id**,
  pbsClients invalidé) ; `buildRuntimes`/`loadSites` extraits de index.ts (boot inchangé) +
  `clustersDocToConfigs` extrait de config.ts. **DÉVIATION documentée** : pas de shared pur
  (zod server-only, mutations sans consommateur web).
- **Web `4376b93`** : onglet « Serveurs surveillés » (`ServersAdmin`) — listes + badges
  hasToken, formulaire endpoint avec topologie éditable + **Sonder PVE** (fusion : valeurs
  ≠ A_CHANGER conservées), Tester, PBS serves/shares, suppression en 2 temps, bandeau dirty
  + **« Appliquer (sans redémarrage) »** → reload ; adminApi ×8 ; i18n 42 clés FR/EN.
- **Bugs attrapés par les gates/live** : `getPveJson` résout le payload **déjà déballé**
  (`doGet`→`json.data`) ; build PVE 9.2.2 labo → **501** sur `/cluster/version` ET
  `/cluster/nodes` → sonde sur `/version` + `/nodes` ; DELETE du dernier endpoint = 422
  (invariant min(1)) ; `probe` sur URL injoignable → `ok:false` (null ≠ échec).
- **Gates** : shared build + **1623** · server tsc 0 + **17** module + **1488** régression ·
  web tsc 0 + **35/35** + build · i18n FR==EN. **Live** : GET sans secrets · probe-topology
  clusterproxmox 2 nœuds · probe réel version 9.2.2/2 nœuds · probe-pbs KO ok:false ·
  CRUD jetable `e2e-ui` (POST→GET filtré→reload added→DELETE→reload removed) · clusters.json
  final intact (2 endpoints + PBS) · audits `endpoints.delete`/`endpoints.reload` tracés.
- **Docs** : DEPLOY.md/EN §6 mention croisée UI · STATUS + MASTER.
- **Reporté** : ③ éditeur `.env` (lot séparé — redondant kit, risqué) ; lot 72 C (`42-tls-pki.sh`)
  toujours en attente de ses déclencheurs.
- **Itérations d'affichage (retours utilisateur en direct, 4 commits)** : `38a79e0` colonnes
  Utilisateur/tokenId/caFile + tooltip topologie + PBS Serves/Parts → `02dc515` topologie en
  **sous-ligne par nœud** (pas de tooltip), colonne tokenId **supprimée** (demande), URLs
  wrappées (pas de scroll horizontal) → `2f8285a` **une sous-ligne PAR nœud** + onglet renommé
  « Serveurs surveillés » → **« Serveurs Proxmox »** (FR/EN) → `4224e6f` sous-lignes **alignées
  sous la colonne Nom** (cellule vide en Id). DOM live vérifié à chaque étape (Playwright).
- **Session 29/12 CLOSE** : plans 71, 72 (A0+A+B+D), 73 livrés ; reste ouvert = lot 72 C
  (déclencheurs : serveur cible + cert PKI client), ③ éditeur .env, C12 migration prod,
  D-3/W4/persistance firstSeen (reports plan 71).

## ✅ Fait — 2026-12-29 : plan 72 livré A0+A+B+D (outillage déploiement greenfield) — lot C en attente

- **Contexte** : question utilisateur « quels outils pour faciliter config/déploiement ? » +
  comparatif argued PegaProx (`deploy.sh` all-in-one, checks tôt, update archives) / ProxMenux
  (installeur offline-first, lanceur `menu` unique). Contrainte greenfield actée : « il n'y a
  rien chez le client sauf Proxmox et Centreon ». Décisions TLS : domaine interne `prox4u.m6`
  (ACME public exclu) · PKI client · délivrance MANUELLE (A2) · PEM/CRT souples · clé+CSR
  générés côté serveur · Caddy. Flux « ajouter un cluster / un nœud » intégrés (demande
  utilisateur). Plan : `/home/opencode/.opencode/plan/plan/72-outillage-deploiement-detail.md`.
- **A0 `edf4e3e`** : `03-docker-install.sh` — install docker+compose idempotent (skip si
  présent, apt/dnf/yum, repli hors-ligne affiché, enable --now, usermod groupe, --user/--dry-run).
  Gate : bash -n + labo skip-propre exit 0 (docker 29.9.0).
- **A `4e1bbfb`** : `00-doctor.sh` — préflight READ-ONLY 5 sections (S1 système · S2 config
  .env/clusters.json/stores JSON/chmod · S3 InfluxDB+PVE `/cluster/resources`+PBS 2 séparateurs+
  service · S4 expiry cert J-30 app+PKI+SAN · S5 topologie vs API + nœuds sans Telegraf
  `query_sql` JSON) — codes 0/1/2, `--json`, `--quiet`. Gate : labo **23 ok / 2 warn vrais
  positifs** (endpoint `proxmox` sans topologie) exit 1 · 26 résultats JSON · **chmod labo 600
  sur 3 fichiers signalés** (admin-token.json 666, clés tls 644 — service = owner, sans risque).
  Bugs corrigés en course : sonde PVE `/cluster/resources` (pas `/version` qui ne liste pas les
  nœuds) · PBS séparateur `:` d'abord échec → `=` puis `:` (comme pbs-client.ts) · parsing
  query_sql = tableau JSON (pas CSV).
- **B `95c7810`** : `22-wizard.sh` — 5 flux orchestrant l'existant (install greenfield complet ·
  cluster : upsert clusters.json python backup+600 + 11 --write + option PBS + restart/health ·
  nodes : 11 --write + commande Telegraf exacte root-par-nœud + doctor · tls : DNS getent +
  clé/CSR openssl SAN + dépôt fullchain expiry/SAN + reload Caddy si lot C · centreon : guide 70
  + probe API X-AUTH-TOKEN) — menu texte, `--dry-run`, `--yes`, relançable, add-only.
  Gates : bash -n + **5/5 dry-runs exit 0** + **E2E cluster endpoint jetable** (`e2e-jetable` :
  upsert ✓, échec 11 propre sur URL injoignable ✓, restore clusters.json ✓, health 200 ✓,
  labo nettoyé).
- **D** : DEPLOY.md §0 (préflight/bootstrap/wizard, tableau des 5 flux, TLS PKI client) +
  ligne §1 docker + matrice §12 · DEPLOY.en.md §0 miroir · STATUS + MASTER.
- **Commit unique restant** : `docs(deploy plan 72 D)`.
- **Lot C EN ATTENTE** (déclencheurs tracés) : `42-tls-pki.sh` (Caddy + PEM manuel + csr/renew)
  — serveur cible choisi + cert PKI client reçu + DNS interne résolvable.
- **Pièges outillés au passage** : `docker compose up -d influxdb` était manuel (compose up
  chaîné par le wizard + attente healthy) ; `50-influxdb-init.sh` = token seulement.

## ✅ Fait — 2026-12-29 : plan 71 livré (DRF-V2 E1+E2(b) + OVW récence) — PLAN 71 CLOS

- **Contexte** : les reports « V2 » à déclencheurs de l'inventaire utilisateur — périmètre
  argué + sondages lecture seule (snapshots drift 3–57 Ko/endpoint → pas de compression ;
  `ticket` existe déjà → moot ; **0 job de réplication** sur les 2 endpoints réels → W4
  RE-REPORTé). Décisions utilisateur : E2 = **(b) acceptation STRICTE auto** ; D-3 et W4
  restent reportés ; OVW récence inclus.
- **E1 — historique borné + comparer deux dates** : `DriftState.snapshots` add-only
  **N=30** (`DRIFT_MAX_SNAPSHOTS`, le plus récent en dernier) écrit aux **3 points**
  (tick périodique, baseline manuelle, « Vérifier maintenant ») ; `driftDiffSnapshots`
  (existant) réutilisé snapshot↔snapshot ; routes `GET /api/config-drift/snapshots`
  (métadonnées `takenAt` seules) + `GET /history-diff?from=&to=` (diff serveur +
  exclusions `drift.json`, 400/422) ; section **« Comparer deux dates »** sur /drift
  (2 sélecteurs + Comparer + table diffs) ; **bug évité au passage** :
  `acceptDriftPaths` préservait l'historique (sinon chaque acceptation l'effaçait).
- **E2(b) — acceptation stricte auto en fin de fenêtre** : au tick (AVANT le gate
  d'intervalle), fenêtres `planned` terminées depuis le dernier scan → écarts
  `planned` + `firstSeenAt ∈ [start,end)` + toujours présents → `acceptDriftPaths`
  (acteur système) + **audit dédié `config-drift.auto-accept`** ; garde-fous stricts
  (sans effet planned → rien ; hors fenêtre → humain ; résolu → rien) ; idempotence
  Set<windowId> ; **pas de rétroactif au boot** (borne = instantation).
- **OVW récence** : cycle de vie poller `alertFirstSeen` (Map par endpoint, purge à
  la disparition, **reset au restart documenté**) + `Alert.firstSeenAt?` add-only +
  tri récence DESC dans `buildAlertGroups` (absents en dernier, déterminisme id
  conservé, sévérité prime).
- **Tests** : shared 2 (récence) · store 1 (borne N=30 + legacy) · routes 2
  (snapshots/history-diff) · poller 5 (acceptation+audit+historique, idempotence,
  sans effet planned, hors fenêtre, pas de rétroactif).
- **Gates** : shared build + **1623** · server tsc 0 + **1471** · web tsc 0 + **35/35**
  + build · i18n FR==EN. Commits `a9891cb` (shared) + `412bdc9` (server) + `22e0f68`
  (web) + docs — poussés origin puis github.
- **Live vérifié** : 2 snapshots manuels proxmox (baseline INTACTE — 77 écarts
  préservés) · `/snapshots` 2 points · `/history-diff` 200 (0 écart — même état) +
  400 takenAt inconnu · **`firstSeenAt` présent sur l'alerte WS** (`pra-warn-site-b-
  datacenter`) · E2(b) en lecture seule (pas de fenêtre terminée → no-op, journal
  propre — l'E2E avec réécriture de baseline est reporté à la prod/démo, comme planifié).
- **Docs** : notices drift FR/EN (§10 + limites mises à jour — « reporté » → livré) +
  hypervision FR/EN (item 5 récence + limite reset).
- **Reportés RE-confirmés** : D-3 (besoin ops inter-clusters vm/network/ha) · W4
  (premier job de réplication — 0 vérifié le 29/12) · persistance firstSeen (si le
  reset gêne) · E2E acceptation auto avec réécriture réelle (prod/démo).

## ✅ Fait — 2026-12-29 : lot « B5 + B6 + C » (fan-out Instances, rename wall, résidus) — LOT CLOS

- **C7+C8 (ménage)** : suppression du `.part` orphelin `backup-proxmox-2026-12-29-173005.zip.part`
  (11,9 Mo, tâche proxmox échouée antérieure) + reliques `logs/server.log`/`server.pid`
  (24/12 — le labo tourne sous systemd, logs dans journald). Rien à committer (gitignorés).
- **C9 (test flaky `.part`)** : **déjà corrigé** — `0f6725b` (attendre `close` du stream
  avant `unlinkSync`, 2 chemins d'erreur) ; validé **10/10 runs × 75 tests** sans flake.
  Clos sans changement (la note « fix en suivi séparé » du plan 53 était périmée).
- **B6 (rename `wall_v1` → `wall`)** : id plugin aligné sur la convention v1 = id famille.
  Surgery data (backups `data/auth.json.bak-b6-20261229` + `user-configs.bak-b6-20261229`) :
  entrée catalogue `wall_v1` retirée (31→30), 5 userModules `wall_v1` supprimés (`wall`
  déjà porté par les 5 users — 112→107), clé menu user-config `wall_v1:wall` → `wall:wall`.
  `reconcileModules` ne recrée PAS `wall_v1` (hors `DEFAULT_MODULES` — seule la famille
  `wall` est re-créée). Commit `cf64a50`. **Live** : `/me` wall visible / wall_v1 absent,
  catalogue 1 entrée, `/wall` 200 + bundle, sidebar « Le mur » (vérif Playwright).
- **B5 (fan-out Instances — charge/santé + capacité)** : `GET /api/admin/influx-shards/status`
  étendu **add-only** — `stats` par instance (`getStats` in-memory : file, enqueued/flushed/
  dropped/failedBatches — exposées même instance injoignable) + `hostDisk` (rootfs via table
  Telegraf `disk`, fan-out global+shards, dernier point/nœud 15 min, mapping
  `hostLabel` → URL exact/premier label insensible à la casse, **0 ou >1 match → « — »**
  jamais un chiffre faux). Nouveau champ config shard **`hostLabel`** optionnel (validation
  trim ≤ 64, priorité sur l'URL). Carte Instances v3 += 2 colonnes (File d'écriture +
  Disque hôte, `formatBytes` + %) ; formulaire admin shard += champ Hôte. 6 tests fakes
  (stats KO inclus, match exact/label/ambigu/hostLabel/query en échec). Commit `4cc636e`.
  **Live** : stats réelles (queueDepth 0, enqueued/flushed 34), hostDisk « — » (URL
  `localhost:8181` non mappée — honnête ; SQL disque validé à la main sur l'InfluxDB labo :
  3 nœuds ProxSite1/ProxSite2/proxmox retournés). **UI vérifiée Playwright** : onglet
  Instances, en-têtes `INSTANCE | ÉTAT | BASES | FILE D'ÉCRITURE | DISQUE HÔTE`, ligne
  Globale « 0 lignes en attente » + « — ».
- **C11 (click-through form alarme)** : Playwright — login → `/alarms/new` → formulaire
  auto-rempli (poller `poller`, hôte Centreon `ia-u24-01` auto-suggéré, service
  `Prox4u-Alarm-CPU-ZZ-TEST-RECETTE-C11` auto-généré) → « Créer et provisionner » →
  page succès « Service créé et configuré, configuration déployée sur le poller »
  (**provisionnement Centreon réel REST /api/latest**) → DELETE 200 (`centreon: deleted`)
  → retour à 13 règles. Clos.
- **Observation annexe (pas un bug)** : le profil `test-admin` n'avait PAS `influxdb_v3`
  dans ses versions visibles (`visibleVersionIds` = `influxdb_v2` seul — conception :
  autorisées ∩ sélection profil, `?v=` ignoré si la version n'est pas sélectionnée).
  `influxdb_v3` accordé via `PUT /api/auth/preferences` (canal officiel, 200) pour la
  vérif UI — le compte `admin` portait déjà v3.
- **Gates** : shared build + **1621** · server tsc 0 + **1463** (1457 + 6 B5) · web tsc 0 +
  **35/35** + build · i18n **3266=3266** (diff 0). Commits `cf64a50` + `4cc636e` poussés
  origin (Gitea) puis github (mirror).
- **Restes du lot** : C10 (README/notices déjà propres — STATUS = historique, non réécrit) ;
  C12 (migration historique labo → prod : à la bascule, pas de cible encore).

## 🔧 Micro-fix — 2026-12-29 : doublon « Mur d'écrans v1 ×2 » (catalogue modules)

- **Symptôme** : la famille « Mur d'écrans » affiche 2 entrées « v1 ».
- **Cause** : `DEFAULT_MODULES` (shared) code la famille `wall` ; le plugin réel
  est `wall_v1`. `reconcileModules` (store auth) **re-crée** l'entrée famille
  absente à chaque chargement + la donne à tous les users (globale) — toute
  chirurgie data est annulée par conception. Le fantôme `wall` (aucun plugin)
  s'affichait « v1 » comme le vrai `wall_v1`.
- **Fix (règle UI, décision utilisateur)** : `module-catalog` masque une entrée
  catalogue **sans plugin enregistré** quand une autre version de sa famille en
  a un (fantôme inerte en base — aucune chirurgie data ; famille sans aucun
  plugin = laissée intacte). Suppression du `wall` de `data/auth.json` tentée
  2× puis abandonnée (reconcile la recrée) — backup `/tmp/opencode/`.
- Gates web : tsc 0 · 35/35 · build ✓.
- **Suites (retours utilisateur 29/12)** : (1) `?range=` **couplait tous les
  graphiques** (write-back URL → `defaultRange` → propagation) — corrigé :
  valeur INITIALE one-shot (init `useState`), graphiques indépendants (v2) ;
  (2) libellés d'onglets **clés brutes** — cause : 17 clés i18n ajoutées au
  source shared SANS rebuild du dist shared (le bundle web résout
  `@prox4u/shared` → dist périmé) — rebuild shared + web, clés vérifiées dans
  `dist/assets` (piège de gate : comparer le SOURCE, pas le bundle).

## ✅ Constat — 2026-12-29 : anomalie K10 backup labo (verdict : artefact de relances chevauchées)

- **Test propre** (instance unique vérifiée) : backup db `raw` déclenché
  17:48:08 UTC via POST /api/influxdb/actions/database/backup → tâche
  `78babe6c-da44-4785-88df-227618c34a0e` **`succeeded`** (fin 17:55:15 UTC,
  27 tables / 58 767 533 lignes).
- **Preuves** : fichier tâche `data/tasks/78babe6c-….json` = statut terminal
  `succeeded` + `result.file = backup-raw-2026-12-29-174808.zip` ; ZIP final
  `data/influx-backups/backup-raw-2026-12-29-174808.zip` présent
  (570 774 685 o) ; **plus de `.part` 174808** (seul subsiste un `.part`
  `proxmox-173005` hérité des relances précédentes).
- **Verdict** : l'échec antérieur « interrompue par un redémarrage du serveur »
  (9 tâches au catalogue) est un **artefact de relances serveur chevauchées**
  lors des recettes — **pas un bug K10** ; en instance unique le backup
  aboutit proprement.

## ✅ Fait — 2026-12-29 : plan 70 livré (G4 — page InfluxDB par onglets, influxdb_v3) — PLAN 70 CLOS

- **Périmètre** : dernier chantier restant de la famille influxdb (plan 07 §G4) —
  refonte de la page `/influxdb` en **onglets** portée en **`influxdb_v3`**
  (convention de versionnement — v2 gelée en rollback, copie autonome D4).
- **W1** `c03a56c` : copie autonome v2 → `plugins/influxdb_v3/` (manifest
  `influxdb_v3` v3.0.0) + enregistrement `plugins.ts` sous le même flag
  `USE_PLUGIN_INFLUXDB` (`[V2, V3]` — précédent hypervision/vm-view).
- **W2** `8919e77` : page par onglets (D1 figé : Santé · Données · Sauvegardes ·
  Tâches · Instances **admin** · Dimensionnement — KPI toujours visible) + état
  URL `?tab=` (défaut `sante`, valeur inconnue → défaut) / `?range=` (échelle
  HistoryCharts — valeurs canoniques InfluxHistoryRange, inconnue ignorée) /
  `?instance=` (sélection Instances) ; **route add-only**
  `GET /api/admin/influx-shards/status` (ping + bases par instance globale +
  shards, échec isolé → ok:false) + carte **Instances** (labo 0 shard → 1 ligne
  « globale », pas de message vide trompeur) + props add-only HistoryCharts
  (`defaultRange`/`onRangeChange` — rangeMap PAR graphe conservé) + i18n
  FR/EN (17 clés, apostrophes typographiques).
- **W3** `e64c910` : refresh 30 s **suspendu onglet caché**
  (`useVisibilityInterval` branché — hook existant non câblé en v2) +
  rechargement léger après fin de tâche (`onTasksSettled` add-only TasksCard →
  page `load`) + accessibilité dialogue de confirmation (`aria-describedby`
  bloc impact + focus initial « Continuer » — pas de focus trap dans Dialog,
  non réécrit).
- **W4** : docs FR/EN (notice influxdb — section « Page par onglets (v3) ») +
  STATUS + MASTER.
- Gates : web tsc 0 + 35/35 + build ✓ (W1-W3) · server tsc 0 + shard-routes
  10/10 · i18n FR==EN **3259** clés (17 ajoutées, aucun manquant).
- **Recette live** (29/12, build serveur + relance propre) : health 200 ;
  login test-admin 200 ; `GET /api/admin/influx-shards/status` → 200,
  **1 instance globale ok** + 4 bases (`_internal`, `consolidated`, `proxmox`,
  `raw`). Validation UI onglets/URL : à faire par l'utilisateur (version
  `influxdb_v3` à activer — onglet Administration → Versions).

## ✅ Fait — 2026-12-29 : plan 69 livré (INF-F — sélecteur d'instance par politique + actions ciblées shard) — PLAN 69 CLOS

- **Constat fondation** : la cible d'instance côté **restauration** était déjà
  livrée (plan 55 — option `instance` + sélecteur UI) → INF-F limité au
  versant politique + sauvegarde manuelle.
- **W1** `f9cb4ad` : `endpoints?: string[]` add-only sur `BackupPolicyEntry`
  + fonction PURE `resolvePolicyForInstance` (**spécifique prime** ; l'instance
  globale jamais ciblable) + normalize anti-ambiguïté (doublon db toléré si
  les deux ciblées, recouvrement d'ids refusé) + worker/statut par groupe +
  **correctif `enabled:false`** (champ ignoré depuis plan 54 — D4).
- **W2** `979db8d` : PUT policy valide les ids contre `shardEndpointIds()`
  (400 `unknown-instance` — D2 échec immédiat, pas d'entrée muette) + bloc
  « Instances ciblées » dans l'éditeur admin + i18n.
- **W3** `1f6d5ae` : `shard` add-only sur backup + recreate + drop +
  table/drop (D3 **étendu** utilisateur — pré-sauvegardes cohérentes avec la
  cible ; appel legacy strictement mono-argument sans shard) + sélecteur
  « Instance » dans les 4 dialogues web (visible seulement si shards) + i18n.
- **W4** : docs FR/EN (notice influxdb — §5 actions + §10 politique) +
  STATUS + MASTER.
- **Décisions figées** : D1 liste `endpoints` · D2 `shardEndpointIds()` ·
  D3 backup+recreate/drop · D4 fix `enabled` dans 69.
- Gates : shared 1621 · server 1456 · web tsc 0 + 35/35 + build · i18n
  FR==EN (3241 clés).
- **Recette labo** : politique — endpoints inconnu 400 / vide 400 / sans
  endpoints 200 (compat) / cleanup ✓ ; actions — shard inconnu 400
  `unknown-instance` ×3 ✓ ; **sweep W3 observé en live** (`influxdb.backup.copy`
  succeeded spontaneously). E2E multi-instances impossible en labo (aucun
  shard — pas de 2ᵉ instance InfluxDB) : couverture par tests purs + fakes.
- **Anomalie labo (non résolue, non bloquante)** : le backup `raw` en labo
  échoue en boucle avec le message « interrompue par un redémarrage du serveur » (K10)
  SANS redémarrage (progress ~25/27, table `system` 201 k lignes) — un seul
  processus vérifié ; chemin legacy W3 strictement couvert par les 1456 tests
  (dont l'appel mono-argument historique). À creuser hors plan 69.

## ✅ Fait — 2026-12-29 : plan 68 livré (INF-E V2 — cron + plages par table + copie bornée) — PLAN 68 CLOS

- **W1** `7433c70` : `schedule:'cron'` — parser 5 champs shared PUR
  (`parseCron`/`parseCronField`/`nextCronAfter` heure locale, règle Vixie
  dom/dow OR) + `nextPolicyRun`/`normalize` add-only + éditeur admin
  (sélecteur + champ expression) + i18n. Recette live : PUT cron valide 200 /
  invalide 400 / cleanup.
- **W2** `e128fe7` : plages PAR table côté sauvegarde — `ranges` add-only
  (politique + normalize borné), filtre ligne à ligne dans `backupDatabase`
  (`[from,to)` epoch s), **manifeste = lignes réellement écrites** (`dumped`),
  pass-through worker/tâche, éditeur admin repliable (datetime-local ⇄ epoch)
  + i18n.
- **W3** `3935820` : copie bornée — `copyRetryDue` shared PUR (cap 3 +
  throttle 15 min), compagnon add-only `attempts`/`lastTryAt`, handler
  `influxdb.backup.copy` + **sweep worker** (seule tâche d'un tick si aucune
  sauvegarde due), route `POST /api/admin/influx-backup/copy` (202/400/404/409,
  miroir verify), bouton **« Recopier »** carte + i18n. Recette live :
  copyDir cassé (ENOTDIR) → échec suivi `attempts` → 2ᵉ essai manuel →
  copyDir valide → ok + fichier sur disque → restauration + cleanup.
- **W4** : docs FR/EN (notice influxdb — planification cron, plages par
  table, réessai borné) + STATUS + MASTER.
- **Incident recette (non code)** : `copyDir=/proc/1/forbidden` →
  `mkdirSync` **se bloque de façon synchrone** sur cette machine (particularité
  noyau/sandbox `/proc`) → event loop bloquée → appli KO. Réparé : config
  corrigée sur disque + relance ; recette refaite avec chemin ENOTDIR
  (échec instantané). `copyBackup` (mkdirSync synchrone) date de D5 (plan 54)
  — risque préexistant, non aggravé par 68.
- **A4 reporté avec raison** : `logs/server.log` périmé = relique d'un ancien
  lancement labo (PID mort du 24/12) ; **pas de `server.sh` au repo** — le
  service labo tourne en nohup ; rien à corriger côté code.
- Gates : shared 1614 · server 1451 · web tsc 0 + 35/35 + build · i18n
  FR==EN (3236 clés).
- **Login admin confirmé par l'utilisateur 2026-12-29** (incident du 28/12 :
  service tombé, pas mot de passe — hash identique au backup 05/12, service
  relancé en nohup).

## ✅ Fait — 2026-12-29 : plan 67 clos au constat (banc rendu — stop rule) — 3b-item2 NON refactoré

- **W0** `af649ea` : harnais `?prof=1` gated (Profiler + compteurs
  reconstructions/durée catalogue + long-tasks — neutre en prod).
- **Baseline 22 s** (`inf-67-bench-baseline.json`) : catalogue ~0,42 ms moyennes
  × ~7 reconstructions / 22 s ≈ **3 ms / 22 s** ; long-tasks 0 → le coût ciblé
  par le refactor 3b-item2 (closures paresseuses) est NÉGLIGEABLE.
- **Stop rule plan 67 §3 déclenchée** : refactor NON exécuté — optimiser à
  ~1 ms/rebuild sur la page phare = risque non rentable. Anomalie notée :
  `onRender` Profiler React 18.3 prod ne fire pas (harnais conservé gated).

## ✅ Fait — 2026-12-29 : plan 66 W1+W2+W3 livrés (dashboard sur le mur) — PLAN 66 CLOS

- **W1** `d7d31b4` : famille catalogue « dashboard » — `dash-fleet-cpu/ram/disk`
  (agrégat fleet pondéré, sans sélecteur par carte) + `dash-cluster-<id>`
  (une courbe CPU par cluster, cap `MAX_GRID_CLUSTERS = 6`) ; corps réemployés
  `ResourceChartBody` ; tests catalogue (37 specs + cap).
- **W2** `cec5ee8` : seed premier accès (config `wall` ABSENTE uniquement —
  migration tolérante) : pages « Overview » / « Général » / « Clusters » ;
  recette live captures `inf-66w2-wall-general/clusters` (2 clusters du labo).
- **W3** : docs FR/EN (notice mur §6 « Pages dashboard ») + STATUS + MASTER.
- Gates : shared 1603 · web tsc 0 + 35/35 + build.

## ✅ Fait — 2026-12-29 : plan 65 livré (INF-D V2 ns + plages par table + fix W1bis + garde-fou cron) — PLAN 65 CLOS

- **W1** `c241b2f`+`ffdf5bb`+`450faec` : shared `ns`/`ranges` add-only (défaut
  preserve, normalisation bornée) ; archiver : ns réécrits en chaîne EXACTE
  (pas d'arrondi double) + plages par table primes sur la globale + whitelist
  manifeste ; `writeLp` precision add-only (défaut s) ; 4 tests W1.
- **W1bis** `ae7439b` : FIX PRÉ-EXISTANT MAJEUR — le restore lisait via Unzip
  incrémental fflate qui TRONQUE les data descriptors bit3 du writer en flux
  (EOF cpu.csv sur TOUS les backups réels — restauration morte en prod depuis
  l'origine, masquée par les tests `zipSync` sans bit3) → lecture par
  RÉPERTOIRE CENTRAL (offsets exacts) + compteurs pré-enregistrés (race
  `rejected` pendant le flux) + test de régression bit3.
- **W2** `0ee3dbb` : dialogue web — bascule « Tronquer à la seconde » (défaut
  preserve) + section repliable « Plages par table » + rapport « ns préservés »
  + i18n FR/EN ; recette labo : dry-run, plage par table (out-of-range 2/3),
  new-db réel + relecture, backup ns factice → fractions
  `123456789/987654321/555555555` RÉÉCRITES TELLES QUELLES ; captures
  `inf-65w2-restore-dialog/form`.
- **W3** : garde-fou cron `command -v git/tar` + ligne de démarrage horodatée
  (script gitignoré par design — vit sur disque + dans le tar) ; diagnostic
  cron 06/12→28/12 EN ATTENTE sudo utilisateur.
- **W4** : docs FR/EN (section restauration + limites mises à jour).
- Gates : shared 1603 · server tsc 0 + 1443 · web tsc 0 + 34/34 + build · i18n.

## ✅ Fait — 2026-12-29 : plan 64 W3+W4 livrés (rotation skip + docs) — PLAN 64 CLOS

- **W3** : rotation 15 s prouvée live sur les pages À GRAPHIQUES uniquement
  (16,5 s sans bouger quand la page 2 est vidée ; ←/→ manuel toutes pages) ;
  barre haute (retour app + onglets + ajout + Bibliothèque) ; capture
  `inf-w-23` ; menu « Le mur » order 11 (sous Vue d'ensemble — retour
  utilisateur, `253a448`).
- **W4** : notices `wall` FR + EN (structure 6 sections) + catalogue docs
  (`DOC_MODULES` id `wall`) ; gates web tsc 0 + 34/34 + build.
- Plan 64 clos : W1 module/menu · W2 multi-pages+drag+librairie · W3 rotation
  skip · W4 docs. Rollback : flag `USE_PLUGIN_WALL=false`.

## ✅ Fait — 2026-12-29 : plan 64 W2 livré (mur multi-pages + bibliothèque)

> Retour utilisateur : « déplacer/dimensionner les graphiques », « plusieurs
> fenêtres », « bouton bibliothèque pour choisir les graphiques ».

- shared : `WallConfig`/`WallPageConfig` + `setWallConfig` pur + `wall` dans
  `parseUserConfig` (borné : ≤12 pages, ids/noms bornés — strict comme le
  reste) + `WidgetDef.chart` add-only ;
- web : grille kiosk = page active (drag/resize/persistance PAR page via
  `updatePage`-équivalent `setWall`) ; seed unique depuis overviewV5 ;
  rotation 15 s UNIQUEMENT sur les pages à graphiques (drapeau catalogue
  `chart` sur res-cpu/ram/storage) ; ←/→ manuel toutes pages ; barre haute
  (retour app + onglets pages + ajout page dupliquante + **Bibliothèque**
  liée à la page active) ;
- recette live : tabs Overview/Page 2 persistés au reload (config serveur
  wall.n=2) ; bibliothèque ouverte sur le mur ; captures `inf-w-21/22` ;
- gates : shared 1599 · server tsc 0 + 1438 · web tsc 0 + 34/34 + build ·
  i18n 3217=3217.

## ✅ Fait — 2026-12-29 : plan 64 W1 livré (module « Mur d'écrans » + menu)

- module dédié `wall_v1` (`plugins/wall/` : manifest, page kiosk, menu
  `nav.wall` order 25, flag `USE_PLUGIN_WALL`) ; route `/wall` + bouton
  d'en-tête retirés d'hypervision_v5 ;
- catalogue : famille `wall` (globallyEnabled) dans `DEFAULT_MODULES` +
  réconcilation au boot ; **deux gaps corrigés** : `syncModuleCatalog`
  inheritait pas la sélection aux versions d'une famille globale +
  réconciliation rétroactive (versions déjà créées) — sans cela le module
  restait invisible (`wall_v1` au catalogue mais non sélectionné) ;
- recette live : entrée « Mur d'écrans » au menu → `/wall` kiosk ;
  captures `inf-w-20` ; gates : shared 1599 · server tsc 0 + 1438 · web tsc 0
  + 34/34 + build · i18n 3215=3215.

## 🔁 Reprise — 2026-12-29 : mur d'écrans = KIOSK de la grille utilisateur

> Retour utilisateur : « le mur est null, je veux pouvoir ajouter des
> graphiques » — les 4 écrans figés ne portaient PAS les widgets de
> l'opérateur.

- `OverviewPage({ kiosk })` : conteneur plein écran, en-tête/périmètre/chrome
  masqués, Échap + pastille de sortie ; la grille affichée = celle de
  l'utilisateur (disposition + bibliothèque) — ajouter un graphique se fait
  via « Bibliothèque de graphiques » de la vue d'ensemble, le mur le reflète ;
- `wall.tsx` = wrapper mince `<OverviewPage kiosk />` ; écrans figés supprimés
  + 12 clés i18n mortes retirées (3214=3214) ; déviation documentée ;
- recette live : 23 frames (grille utilisateur), pastille de sortie, sélecteur
  cluster masqué ; capture `inf-w-19` ; gates web tsc 0 + 34/34 + build.

## ✅ Fait — 2026-12-29 : plan 63 lot 3c livré (mur d'écrans) + fix audit mdp

> Fusion documentée : le correctif d'angle mort d'audit (incident mots de
> passe du 29/12) touche les mêmes fichiers i18n que le mur — commit fusionné.

- **Mur d'écrans** (`/wall`, opt-in : URL + bouton en-tête vue d'ensemble) :
  4 écrans en rotation 15 s (KPIs / matrice nœuds / top consommateurs /
  alarmes), contrôles clavier ←/→/Espace/Échap, **pause auto sur alarme
  critique** (overlay vivant) + badge ; recette live : écran 2/4 matrice
  nœuds réel, pause vérifiée ; capture `inf-w-17`.
- **Fix incident 29/12** : `/api/auth/change-password` (self-service) n'était
  PAS tracé — une restauration de hash pouvait rollback un changement
  utilisateur sans trace (caisse de l'incident du matin). Audit
  `user.change-password` ajouté (routes + ADMIN_AUDIT_ACTIONS + i18n) ;
  recette live : 2 changements test-admin tracés (mdp test restauré).
- i18n 3226=3226 ; gates : shared 1599 · server tsc 0 + 1438 · web tsc 0 +
  34/34 + build.

## ✅ Fait — 2026-12-29 : plan 63 lot 3b livré (perf item 4 — montage paresseux)

> Spec 02 §D — items 2+4 ; le banc (3a) montre que le côté données n'est pas le goulot.

- **Item 4 (livré)** : `LazyWidgetBody` dans `core/widgets/widget-grid.tsx` —
  la closure `render` n'est appelée qu'une fois la carte VUE (Intersection-
  Observer, marge 200 px), puis reste montée (pas de churn). Recette live :
  3 canvas montés au premier paint (900 px), 4 après scroll — les en-têtes
  (frames) restent, les corps sont paresseux ; capture `inf-w-16`.
- **Item 2 (REPORTÉ, choix argued)** : le refactor complet « sortir les
  données des closures » touche ~30 closures lisant 27 entrées volatiles au
  moment du rendu — refactor à haut risque sur la page principale, sans gain
  mesurable côté données (banc 3a) ; le gain rendu exige la souscription
  PAR widget (store) + validation au React profiler → micro-lot dédié
  (`3b-2`) avec plan écrit, pas de commit précipité sur la page phare.
- Gates : web tsc 0 + 34/34 + build.

## ✅ Fait — 2026-12-29 : plan 63 lot 3a livré (banc de mesure)

> Prérequis des items perf spec 02 §D — mesurer avant d'optimiser.

- shared PUR `synthetic-parc.ts` : générateur déterministe (LCG) de parcs
  synthétiques (clusters × nœuds × VMs, snapshots VALIDES pour les modèles
  purs) + 4 tests (déterminisme, plages, consommation par les modèles) ;
- `scripts/bench-vue-ensemble.mjs` : timings médians des modèles purs
  (buildNodeMatrixModel / buildEndpointTableModel / aggregateKpis) à 100 /
  500 / 2000 nœuds + timings API labo (login test-admin) ;
- Baseline mesurée : modèles LINÉAIRES et rapides (1,85 ms à 2000 nœuds,
  table/kpis < 0,1 ms) ; API labo 1–3 ms → le coût perf des items 2+4 est
  CÔTÉ RENDU (catalogue reconstruit à chaque push WS 5 s + montage de tous
  les widgets), pas côté données.
- Gates : shared 1599/1599 + build.

## ✅ Constat — 2026-12-29 : plan 63 lot 2d déjà couvert (DRF-E2, plan 52)

> Q3 plan 63 (fenêtres planifiées dérive MINIMALES) = exactement le périmètre
> livré par DRF-E2 : config JSON `data/maintenance-windows.json` (effet STRICT
> `drift: 'planned'`, pas d'éditeur UI dédié), consommation moteur
> (`markPlannedDiffs` pur shared, posé par le poller à chaque tick — les deux
> chemins), badge + panneau « Fenêtres planifiées » page Dérive (vérifié live
> 29/12). Aucun code nouveau — lot 2 clos (2a W4 + 2b ALM-G V2 + 2d DRF-E2).

## ✅ Fait — 2026-12-29 : plan 63 lot 2b livré (ALM-G V2 — échantillons + noData 24 h)

> Backlog V2 — « ce qu'on te dit d'agir est vérifié » : preuve visible +
> inconnu ≠ ok.

- shared : `AlarmRuntimeState.samples` (add-only — ring 1 point/min, 500
  conservés ≈ 8 h) + `ALARM_RUNTIME_KEYS` ; métrique `alarm_nodata_24h`
  (METRIC_IDS + EVENT_METRICS + METRIC_UNITS/SHORT) ; test 21 métriques.
- server : ring persisté par le moteur (seedé depuis le runtime, écrit ≤ 1×/min
  par règle) + route `GET /api/alarms/rules/:id/samples` ; compteur `nodata`
  dans les buckets santé (bump à la bascule « pas de donnée ») + métrique
  `alarm_nodata_24h` (CLUSTER_METRICS) + engine-health.
- web : graphe ECharts des échantillons dans le panneau détail (seuil +
  récupération en lignes de référence) + compteur « noData 24 h » sur la carte
  santé moteur ; i18n 3210=3210.
- Recette live : engine-health `nodata: 0` (honnête) ; samples ring 2 points à
  1 min d'écart sur la règle CPU ia-u24 ; graphe + compteur visibles —
  capture `inf-w-15`. Gates : shared 1595 · server tsc 0 + 1438 · web tsc 0 +
  34/34 + build.

## ✅ Fait — 2026-12-29 : plan 63 lot 2a livré (WIF W4 — bascule manuelle)

> Backlog V2 — réplication SANS règle HA ≠ bascule automatique.

- shared whatif.ts : kind `manual-recovery` + poids 0,7 (plan 10) + raison
  `replicated-no-ha` + WHY_STEPS ; branches node_failure/storage_failure
  conditionnées par la règle HA — répliquée AVEC HA → `moved` inchangé,
  SANS HA → `manual-recovery` (jamais supposer une bascule automatique) ;
- shared whatif-hypothesis.ts : compteur `manualRecovery` ;
  server routes.ts : champ `gain.manualRecovery` ;
- web whatif_v2 : KIND_CLASS/KIND_ORDER (entre unknown et protection-lost) ;
- i18n 3206=3206 ; gates : shared 1595 · server 1438/1438 · web tsc 0 + 34/34
  + build — recette live : /api/whatif opérationnel ; 0 job de réplication au
  labo → aucun outcome manual-recovery en direct (état honnête ; chemin couvert
  par tests unitaires + routes).

## ✅ Fait — 2026-12-29 : plan 63 lot 0 livré (collecte HA + réplication par VM)

> Pré-requis lots 1/2 du backlog V2 — collecte transverse, une fois pour toutes.

- shared PUR `vm-ha-replication.ts` : `parseHaResources` (champ PVE 9 **`sid`**
  — bug trouvé en recette live : PVE nomme l'id de ressource `sid`, pas `id`),
  `matchReplicationJob` (premier job du vmid), `replicationWithoutHa` (prédicat
  W4 lot 2) + 6 tests ; `VmSummary` add-only `haState` / `replication`.
- server : client `getHaResources()` (`/cluster/ha/resources`, défensif {}) +
  `id` du job dans `getReplicationStatus()` ; poller cache 5 min par endpoint +
  champs snapshot ; mock + interface `DataSource` alignés.
- Recette live : `haState: 'started'` sur vm 104/105 (proxmox) et 100/2101
  (clusterproxmox) = accord exact avec `/cluster/ha/resources` PVE ; `replication:
  null` partout = 0 job de réplication au labo (vérifié directement contre PVE —
  jamais inventé). Gates : shared 1578+6 · server tsc 0 + 1438/1438.

## ✅ Fait — 2026-12-29 : plan 62 Phase 7 P4 livré (OVW-E) — 5 widgets + dispositions DSI/Exploitation + clôture rollback v(N-1)

> ① `90a59cc` top-consumers + `visibleWidgetSpecs` ; ② `e32b855`
> audit-summary ; ③ `7065d3e` costs-month ; ④ `289f03e` timeline-recent ;
> ⑤ `165e967` pve-versions ; ⑥ `a9bf404` dispositions DSI/Exploitation ;
> fix `7b65c30` (hooks conditionnels) ; ⑦ pré-requis `994dc14` +
> suppressions `2e7d460` `f5ec69d` `f7f9518` `acb2e38` `9bf4837` `7a5f88b`
> `edd293b` `84915f9` `fc1e055` `7693e0a` + fix libs `bd288bd` ;
> ⑧ docs `15eccd1`.

- **OVW-E** : 5 cartes add-only (`defaultInLibrary`) — top-consumers
  (snapshot WS), audit-summary (snapshot WS + module `audit`), costs-month
  (`/api/costs` 30 j + module `costs`), timeline-recent (`/api/timeline` 24 h
  + module `timeline`), pve-versions (snapshot WS, PUR `pveVersionSummary`) ;
  filtre de droits `visibleWidgetSpecs` (PUR shared) ; **dispositions
  DSI / Exploitation** (`overview-presets.ts` PUR + `packPresetLayout`,
  confirmation, disposition utilisateur ensuite).
- **Bug trouvé et corrigé en recette** : deux `useMemo` appelés DANS le
  callback du useMemo catalogue → hooks conditionnels → crash React au clic
  disposition (`7b65c30`).
- **Clôture rollback v(N-1)** (arbitrage D, 1 commit/version) :
  `hypervision_v2/v3/v4`, `vm-view_v2/v3/v4`, `whatif` v1, `drift` v1,
  `centreon-nsca` v1, `influxdb` v1 supprimés ; composants croisés migrés
  v4→v5 au pré-requis ; libs admin (nsca-api, influx-backup-api) restaurées
  dans les familles v2 ; v5 = seule version des familles hypervision/vm-view.
- **Recette live** : captures `inf-w-08→11` (top-consumers réel AMD-IA,
  disposition Exploitation 6 cartes, disposition DSI 10 cartes + coûts/audit/
  versions PVE réels, reset disposition) ; persistance rechargement validée.
- Gates : shared 1578/1578 · web tsc 0 + 34/34 + build · i18n 3188=3188.
- **Chantier DASHBOARD demandé** (graphiques généraux + clusters) — planifié
  après P4 (plan 62 §5).

## ✅ Fait — 2026-12-29 : plan 61 Phase 7 P3 livré (piste Résilience) — WIF-F, DRF-F/G, TOP-F4/F5/F6

> ① `949df11` hypothèses avant/après ; ② `e526550` historique 90 j + timeline
> whatif ; ③ `669774a` Synthèse tous clusters ; ④ `c66a1a4` exports CSV/XLS/PDF ;
> ⑤ `63364c5` DRF-F1 (7 sources) ; ⑥ `2f750a2` DRF-F2 (firewalls) ; ⑦ `0c0a2af`
> DRF-G (retour arrière) ; ⑧ `e8f4ece` TOP-F4 (PNG/SVG) ; ⑨ `058076d` TOP-F5
> (diff 30 j) ; ⑩ `8476f7d` TOP-F6 (chemin VM↔VM) ; ⑪ docs + clôture.

- **WIF-F** : hypothèses nommées (`data/whatif-hypotheses.json`, patch PUR
  `applyWhatIfPatch` + rejeu du pipeline partagé — RAM hors modèle documentée),
  avant/après + gain live (« +réplication 101 » : down −1, moved +1, score
  9.0→8.1) ; historique quotidien 90 j (worker K2, `data/whatif-history/`,
  kind timeline `whatif` add-only) ; Synthèse tous clusters (pire verdict PRA,
  RTO/RPO max) ; exports CSV/XLS/PDF (writers 58/60 réemploys).
- **DRF-F/G** : 17 catégories (9 nouvelles : VNets+subnets, pools,
  users/groups/roles, réplication, notifications, metrics servers, config
  nœud, firewall nœud, firewall par VM — `pos` CONSERVÉ D4, toggle
  `drift.json` disabledCategories) ; **17 catégories live au labo, jeton OK** ;
  retour arrière : `driftRevertHint` PUR (whitelist stricte + échappement,
  secrets/listes → manuel) + bouton Copier.
- **TOP** : export PNG/SVG (`html-to-image`, fitView) ; diff quotidien 30 j
  (`diffTopology` PUR, worker K2) ; chemin VM↔VM (L2 définitif / L3 `assumed`
  — « ne pas sur-promettre ») ; verdict L2 live (100↔101 vmbr0 VLAN natif).
- **Recette live** : captures `inf-w-01→07` (hypothèses gain, historique,
  Synthèse 2 clusters, exports 3 formats validés fichier, catégories dérive,
  export topo, chemin VM↔VM).
- Gates : shared 1569/1569 · server tsc 0 + 1438/1438 · web tsc 0 + 34/34 +
  build · i18n 3162=3162. Service relancé par l'agent (nohup).

## ✅ Fait — 2026-12-29 : plan 60 Phase 7 P2 livré (SIM V2 + réserve stockage) — 58+60 CLÔTURÉS — PHASE 7 P2 TERMINÉ

> ① `55bb481` fenêtre PBS + coût marginal ; ② `98de693` comparaison A/B/baseline +
> exports CSV/XLS/PDF ; ③ `e11ad76` réserve stockage S1→S4 ; ④ `3a08aac` docs FR/EN.

- **SIM V2** : shared NOUVEAU `backup-sim.ts` (`backupWindowBusySec`,
  `backupWindowDays` jour civil + débordement créneau Q4 tous workers,
  `marginalCostBreakdown` 1er backup plein vs deltas, `diffScenarioMetrics`) ;
  NOUVEAU `spreadsheet.ts` (SpreadsheetML générique — `invToSpreadsheetML` 58b
  refactoré en délégation, sortie identique) ; NOUVEAU `pdf-text.ts` (writer PDF
  texte PUR zéro dépendance : Courier, translittération ASCII, échappement,
  coupure 54 lignes/page — Q1 CSV+XLS+PDF) ; web sim-section : panneau fenêtre
  (créneau h/jour, 7 jours, badge débordement), coût marginal (€/Go/mois),
  leviers B + tableau A/B/baseline (divergences surlignées), exports 3 formats.
- **Réserve stockage** : badge « inventaire en cache (5 min) » (Q2) + refresh
  manuel ; `clusterFilter` dashboard = whitelist ids endpoints connus (injection
  testée : 400) ; `exportCsv` simplifié ; statuts VM paused/unknown distincts.
- **Recette live** : fenêtre PBS réelle (7 jours, 0 h 2 m/j, tâches réelles),
  coût 15/60/75 €, comparaison A/B/baseline (58,4 Go vs 135 Go vs 2,4 To,
  divergences surlignées), exports PDF (`%PDF-1.4`) + XLS (5 lignes valides) +
  CSV téléchargés, badge stockage visible — captures `inf-s-01/02/03`.
- **Service relancé par l'agent** (nohup `node packages/server/dist/index.js`,
  `NODE_ENV=production` — le unit systemd n'était pas installé dans ce scope ;
  à réinstaller via `deploiement/install-service.sh` si persistance requise).
- Gates : shared 1547/1547 · server tsc 0 + 1429/1429 · web tsc 0 + 34/34 +
  build · i18n 3091=3091.

## ✅ Fait — 2026-12-28 : plan 58 phase 7 P1 — chantier 58a VMS-E livré (détail VM enrichi) — 58a CLÔTURÉ

> ① `976e755` E1+E3 (shared `vmProtectionSummary` + widget `vm-protection` +
> `protection` dans `/api/vm-config` + onglet Disques) + ② `70fdefe` E2 onglet
> Historique + ③ `cc22dbf` E4 comparaison + portage `bf93aed` + seed `84a2188`
> + shell `517c66e`.

- **E1** widget `vm-protection` (backup âge/échec vzdump, réplication, HA
  `disabled`/`ignored`/absent, liens Backups/Dérive/Audit) — modèle pur shared
  + 4 tests ; **E2** onglet Historique (timeline unifiée `/api/timeline?vmid=`,
  tâches/alarmes/nœuds/dérives/admin) ; **E3** onglet Disques (`config.disks` +
  `/api/vm-fs` 24 h + alerte > 90 % + lien `/storage?sel=`) ; **E4** comparaison
  2–4 VMs (`?compare=ep/vmid,…`, colonne checkbox du tableau, panneau côte à
  côte, divergences surlignées) ; **E5** clos par constat source `pve-console.ts`
  (l'UI PVE classique n'a pas de deep-link fiable VM/nœud — hash dictionnaire
  compressé ; le bouton Console web existant couvre « ouvrir dans PVE »).
- **Piège famille consigné** : `vm-view_v4` est GELÉE 100 % en rollback
  (`?v=vm-view_v4`), la canonique est **v5** — les 3 commits initiaux avaient
  touché v4 → portage intégral `bf93aed` (v4 restaurée à `fd6ea29`).
- **Piège seed consigné** : un widget neuf du catalogue est INVISIBLE pour un
  user sans config stockée (`mergePageConfig` n'ajoute les widgets neufs qu'aux
  configs existantes) → `vm-protection` ajouté au seed du layout Résumé v5
  (`84a2188`).
- **Demande utilisateur 2026-12-28** : zone morte du shell (centrage
  `max-w-1400` ≈ 444 px/côté à 2560 px) supprimée (`517c66e`, contenu pleine
  largeur) + prose docs recentrée `max-w-5xl`.
- **Recette live v5** (relance 22:03) : Protection (Jamais / non répliquée /
  inconnue / liens), Disques (rapide `vm-103-disk-0` + `/` rootfs 89 %),
  Historique (vzstart/vzshutdown OK), Comparaison 2 VMs (divergences surlignées)
  — captures `.playwright-mcp/inf-n-01→04`.
- Gates : shared 1523/1523 · server tsc 0 + 1416/1416 · web tsc 0 + 34/34 +
  build · i18n 3046=3046. Reportés V2 : colonne HA du tableau, format disque
  lisible (bonus E4/E3), ligne pare-feu du widget (non collectée).

## ✅ Fait — 2026-12-28 : plan 58 phase 7 P1 — chantier 58e VMS-F livré (aide à l'exploitation) — 58e CLÔTURÉ — **PLAN 58 TERMINÉ**

> `414285c` — F1 shared `vmRightsizing` + widget Résumé v5 ; F2 navigation
> VM précédente/suivante (boutons + J/K) ; F3 vérifié sans code.

- **F1** : shared pur `vmRightsizing` (p95 CPU/RAM 30 j vs allocation ;
  < 20 % surdimensionnée, > 85 % sous-dimensionnée ; suggestion arrondie —
  cible 60 % / +25 %) + 6 tests ; widget `vm-rightsizing` (catalogue + seed
  v5, `fetchVmMetrics` month, repli noData) ;
- **F2** : boutons ‹ › du détail VM + raccourcis **J/K** (détail ouvert, hors
  champs de saisie) — ordre d'affichage = filtre + tri shared (même pipeline
  que VmTable ; repli « name » si tri `lastBackup`, preset exclu du repli —
  cas limite consigné) ;
- **F3** : **vérifié sans code** — l'onglet VMs du détail nœud réutilise déjà
  `VmTable` (tri URL partagé 19.3 + exports CSV/JSON D3 via `vm-columns`) ;
- **Recette live** : widget Rightsizing (verdict « Bien dimensionnée »,
  CPU p95 35 %, RAM p95 40,1/58,6 Go — données Influx réelles) ; J → #107,
  K → #103 — captures `inf-r-01/02`.
- Gates : shared 1537/1537 · server tsc 0 + 1429/1429 · web tsc 0 + 34/34 +
  build · i18n 3075=3075.

## ✅ Fait — 2026-12-28 : plan 58 phase 7 P1 — chantier 58d INV-F5 livré (historique d'inventaire) — 58d CLÔTURÉ

> `9e2376a` (shared diff + store jsonl + worker + routes + panneau web) +
> fix `e9ba616` (snapshot indépendant de l'échéance d'export).

- **Shared pur** `inventoryDiff` (ajoutées/supprimées/modifiées — champs
  name/node/type/status nommés, ordre vmid croissant) + `invHistoryKpis` +
  4 tests ;
- **Server** : `InventoryHistoryStore` (`data/inventory-history.jsonl`, 1
  entrée/jour civil, **keep 30 jours**, lignes corrompues ignorées, écriture
  atomique tmp → rename) ; worker K2 (même acteur `inventory-export`) écrit
  le snapshot du jour au tick ; routes GET `/api/inventory-history` (méta par
  jour) + `/snapshot?day=` ;
- **Web** : panneau « Historique » (Jour A = veille / Jour B = jour, KPIs
  Parc/VMs/LXC, diff +/−/~ avec champs changés — diff client via `inventoryDiff`) ;
  i18n 3062=3062 ; notice FR/EN (§9).
- **Bug attrapé en recette** : les `return` d'échéance d'export sortaient de
  `runTick` et sautaient le snapshot (posé après try/catch) → extrait dans
  `tryScheduledExport()`, runTick appelle les deux étapes systématiquement.
- **Recette live** (relance 22:26) : snapshot écrit au premier tick
  (11 machines — 8 qemu + 3 lxc), méta API OK, panneau Historique affiché
  (premier jour = diff tout « added », attendu) — capture `inf-q-01`.
- Gates : shared 1531/1531 · server tsc 0 + 1429/1429 · web tsc 0 + 34/34 +
  build · i18n 3062=3062.

## ✅ Fait — 2026-12-28 : plan 58 phase 7 P1 — chantier 58c INV-F6 livré (exports programmés) — 58c CLÔTURÉ

> `3dcc07f` (core + worker K2 + tâche K3 + routes + panneau web) + `53688fa`
> (tâches K3 dans le panneau — le /tasks PVE et la carte tâches InfluxDB ne
> les montraient pas).

- **Config add-only** `data/inventory-export-schedule.json`
  `{enabled, intervalHours, format}` — défauts intégrés absents (pattern
  audit/overcommit), hot-reload mtime au `get()`, clamp 1–720 h, formats
  csv/json/xls ; **worker K2** tick 60 s, acteur dédié `inventory-export`,
  échéance = âge du plus récent artefact (rattrapage immédia si absent),
  TaskBusyError reporté au tick suivant, jamais bloquant ;
- **Tâche K3** `inventory.export` : `computeInventory` exporté (caches agent
  partagés), `invToFormat` WYSIWYG, artefact `data/inventory-exports/`
  **keep 10** (purge best-effort), progression par endpoint ;
- **Routes** : schedule GET/PUT (admin strict), run POST (admin, 409 si
  verrou, 503 runner edge), liste artefacts + téléchargement (regex nom,
  anti-traversal) ;
- **Web** : panneau « Exports programmés » (toggle + intervalle + format +
  Exporter maintenant + **tâches K3 récentes** + artefacts téléchargeables) ;
  i18n 3054=3054 ; notice FR/EN (§5, renumérotation §6-8).
- **Recette live** (relance 22:18) : PUT schedule (actif 24 h XLS) → POST run
  → tâche `succeeded` (acteur `inventory-export`, 11 VMs) → artefact
  `inventory-20261228-2218.xls` téléchargé via la route (XML valide 12
  lignes, 0 formule) — capture `inf-p-01`.
- **Consigné** : `/tasks` = tâches PVE ; carte tâches InfluxDB = kinds
  `influxdb.*` → aucune UI générique K3 → panneau inventaire comme écran.
- Gates : shared 1527/1527 · server tsc 0 + 1425/1425 · web tsc 0 + 34/34 +
  build · i18n 3054=3054.

## ✅ Fait — 2026-12-28 : plan 58 phase 7 P1 — chantier 58b INV-F2 livré (export XLS) — 58b CLÔTURÉ

> `687b6ce` — shared pur `invToSpreadsheetML` + grille commune `invExportGrid`
> (refactor `invToCsv` sans changement de sortie) + 4 tests ; web sélecteur
> CSV/TXT/JSON/**XLS** + MIME `application/vnd.ms-excel` ; i18n 3047=3047 ;
> notice inventaire FR/EN.

- **Q1 respectée** : `.xls` = SpreadsheetML 2003 XML, zéro dépendance ; cellules
  `ss:Type="String"` → formules neutralisées **structurellement** (aucun
  `<Formula>`), échappement XML ; WYSIWYG = colonne écran + « Groupement » en
  première + conformité en FIN (même grille que le CSV).
- **Piège consigné** : clé i18n ajoutée → **rebuild shared OBLIGATOIRE** avant
  rebuild web (le web importe `shared/dist`) — sinon la clé s'affiche brute
  (vu en live 22:12, corrigé 22:13).
- **Recette live** : sélecteur « XLS (Excel 2003) » + export réel →
  `proxmox-inventory-2026-12-28-2213.xls` téléchargé, XML valide (12 lignes ×
  15 colonnes, 0 formule, en-têtes FR) — capture `inf-o-01`.
- Gates : shared 1527/1527 · server tsc 0 + 1416/1416 · web tsc 0 + 34/34 +
  build · i18n 3047=3047.

## ✅ Fait — 2026-12-28 : plan 57 phase 6 — chantier 6.6 ALM-G livré (santé moteur + couverture) — PHASE 6 COMPLÈTE

> ① `18e1450` shared+server + ② `3780d0b` web+docs + fix `116279c` whitelist,
> poussés origin + github.

- **G1 santé** : compteurs moteur buckets journaliers persistés
  (`data/alarm-engine-health.json`, ring 48 h) : échecs envoi NSCA (chokepoint
  mapLimit), ticks en échec, flaps (changements d'état par tick) ; métriques
  `alarm_send_failures_24h` / `alarm_flaps_24h` (cible cluster, globales) ;
  carte « Santé du moteur (24 h) » sur /alarms.
- **G3 couverture** : `alarmCoverage` (shared pur, testé) : part VMs/nœuds
  couverts par ≥1 règle active — carte + route `/api/alarms/engine-health`.
- **G2 échantillons par règle + G4 cohérence Centreon + métrique noData 24 h** :
  reportés V2 (consignés notice + plan 57 §8).
- **Recette live** : engine-health 200 (couverture 9.1 % VMs 1/11, nœuds 0/3) ;
  règle labo `alarm_flaps_24h` seuil −1 → warn (value 0), seuil 0 → warn
  (value 1 — la règle s'auto-flappe, assumé labo Q5) ; capture `inf-m-01.png`.
- **Gates** : shared 1519/1519 · server tsc 0 + 1416/1416 · web tsc 0 + 34/34
  + build · i18n 3001=3001 · docs parité ## 14=14.

## ✅ Fait — 2026-12-28 : plan 57 phase 6 — chantier 6.1 ALM-F livré (duplication + packs + groupes)

> ① `fc7126d` server F1 + ② `ed48aca` web/docs F1 + ③ `ab6a231` server F2 +
> ④ `24bd88f` web/docs F2, poussés origin + github. Add-only strict.

- **F1 duplication + packs** : `POST /api/alarms/rules/:id/duplicate` (nom
  « X (copie) » unique, provisionnement inline) ; `GET /api/alarms/packs/export`
  (définitions seules) ; `POST /api/alarms/packs/import` (même validation,
  dryRun compté, collisions signalées) ; `validateRuleBody`/`finalizeProvision`
  extraits (création/duplication/import partagés) ; UI bouton Dupliquer +
  toolbar Pack ↓ / Importer un pack.
- **F2 groupes** : sorte `group` LIVE (identité groupId seul) ; `AlarmGroup`
  (store add-only, migration) ; métrique `group_alarm_count` (membres en
  warn/crit) ; routes CRUD groupes ; UI panneau « Groupes » + règle kind group
  dans le RuleForm ; S10.1 migré sur sorte inconnue (toutes les 6 sortes live).
- **Recette live** : pack export 10 règles → dryRun compté → réel 10 →
  collision `rule-name-exists` → nettoyage ; duplication UI (« CPU ia-u24
  (copie) ») ; groupe « grp-lab » (2 membres) + règle « Groupe labo » value 1 →
  **crit** (RAM test en WARNING) ; provisionnement service groupe confirmé ;
  captures `inf-l-01/02.png`. Règles labo conservées (Q5).
- **Pièges consignés** : i18n interpolation `{{double}}` (clés F1/F2 corrigées)
  + clé `alarm.metric.group_alarm_count` ajoutée.
- **Gates** : shared 1517/1517 · server tsc 0 + 1415/1415 · web tsc 0 + 34/34
  + build · i18n 2993=2993 · docs parité ## 13=13.

## ✅ Fait — 2026-12-28 : plan 57 phase 6 — chantier 6.2 BKP-A livré (`kind=pbs` + 3 métriques)

> ① `e6cd190` shared+server+web+i18n + ② `afdc912` docs, poussés origin + github.

- **Sorte `pbs` LIVE** (identité serverId seul) + `AlarmTarget.serverId` +
  `MaintenanceTarget` + 'pbs' ; 3 métriques : `pbs_backup_age_hours`
  (oldestAgeHours), `pbs_job_failures` (jobs activés ≠ OK),
  `pbs_datastore_maintenance` ; préfixes PBS-* ; EVENT_METRICS 17 ; cas engine
  AVANT le garde `ep.snapshot` (endpointId vide) ; routes whitelist +
  `serverId` requis + `targets.pbs` ; RuleForm v2 « Serveur PBS » + sélecteur
  serveur (endpoint masqué) ; i18n 2974=2974.
- **Recette live** : serveur réel `ServeurBackup` → âge 383.9 h > 48 →
  **warn** (chemin valeur prouvé) ; serveur absent → null → noData (jamais de
  faux OK) ; capture `inf-k-01.png`. S10.1 migré sur `group` (pbs live).
- **Gates** : shared 1517/1517 · server tsc 0 + 1411/1411 · web tsc 0 + 34/34
  + build · docs parité ## 11=11.

## ✅ Fait — 2026-12-28 : plan 57 phase 6 — chantier 6.5 WIF livré (`whatif_critical_exposed`)

> ① `5ac04ff` shared+server + ② `5abee4a` docs, poussés origin + github.

- **Métrique** `whatif_critical_exposed` : VMs critiques (facteur ≥ 3) exposées
  down/protection-lost au scénario panne de nœud (union par vmid) ; provider
  posé par le module whatif sur ctx (rankWhatIfSpof + cache topo 5 min) ;
  cible cluster ; préfixe WHATIF-EXPOSED ; EVENT_METRICS 14.
- **Recette live** : labo = 0 VM critique exposée → valeur 0 ok (simulateur
  prouvé) ; PATCH seuil −1 → warn intermédiaire, retour 0 → ok ; capture
  `inf-j-01.png` (libellé FR après rebuild web). Règle labo conservée (Q5).
- **Piège consigné plan 57 §7-bis** : rebuild web obligatoire à chaque clé i18n.
- **Gates** : shared 1517/1517 · server tsc 0 + 1409/1409 · docs parité 10=10.

## ✅ Fait — 2026-12-28 : plan 57 phase 6 — chantier 6.3 DRF livré (`config_drift_critical`)

> Plan 57 FIGÉ (Q1–Q5 propositions retenues). Chantier 6.3 = ① `2f0ac6f`
> shared+server + ② `69cbf07` docs, poussés origin + github. Add-only strict.

- **Métrique** `config_drift_critical` : écarts courants `driftSeverity === 'crit'`
  (sécurité firewall/ACL/HA/storage + options dc), planned exclus (comme
  `config_drift`), acceptés exclus de fait (appliqués à la baseline) ; cibles
  cluster ET node ; préfixe `CONFIG-DRIFT-CRIT` ; EVENT_METRICS 13.
- **Recette live** : labo = 15 écarts crit non planifiés → règle seuil 0 →
  **warn** value 15 ; PATCH seuil 20 → ok ; retour 0 → warn (transitions
  prouvées) ; capture `inf-i-01.png` (libellé FR après rebuild web — clé i18n
  ajoutée au ①, bundle web rebuildé). Règle labo conservée (Q5).
- **Gates** : shared 1517/1517 · server tsc 0 + 1408/1408 · web build ·
  docs parité ## 10=10.

## ✅ Fait — 2026-12-28 : plan 56 INF-G livré (alertes InfluxDB — cible `kind=influx`)

> Plan figé `56-inf-g-alertes-influxdb-detail.md` (Q1 nouveau kind `influx` ·
> Q2 max(time) raw global · Q3 lien docs · Q4 règles labo CONSERVÉES).
> Commits ① `5c2e7b4` (shared+server) + ② `7d721b5` (web+i18n+docs) + 4 fixes
> recette (`8b63e4f`, `ab91cdf`, `251419f`, `68b1533`), tous poussés origin
> Gitea + mirror github. Add-only strict.

- **Commit ① (shared+server)** : `TargetKind` + `'influx'` ; `TARGET_KIND_SPECS.influx`
  PASSÉ live (le garde S10.1 `assertTargetKindHandled` ignorait les règles
  influx — sorte « planned ») ; `MaintenanceTarget` étendu ; 2 métriques
  événementielles `influx_consolidation_lag_min` (lagSec/60 du consolidateur) +
  `influx_source_silent` (minutes depuis max(time) raw global, cache 5 min) ;
  `influx_backup_age_hours` acceptée aussi sous kind influx (rétrocompat D9) ;
  whitelist `INFLUX_METRICS` validée à la création (leçon a91ee4d) ; kind
  influx : endpointId NON requis (label obligatoire).
- **Commit ② (web+i18n+docs)** : RuleForm v2 option « Instance InfluxDB »
  (endpoint masqué, sélecteur de métriques dédié) + correctif TYPE ONLY v1 ;
  i18n 2967=2967 (clé `alarm.metric.influx_backup_age_hours` manquante depuis
  plan 54 ajoutée) ; notice centreon-nsca FR/EN section « Règles InfluxDB ».
- **Fixes recette (IOx)** : `FROM <base>` invalide → max(time) PAR table
  (`8b63e4f` + `251419f` échec individuel ignoré — tables système IOx
  non interrogeables) ; `SHOW TABLES` 1re colonne = CATALOGUE → `table_name`
  explicite (`ab91cdf`) ; horodatages IOx sans fuseau forcés UTC (`68b1533` —
  sinon +1 h en CET → faux « silence ») ; payload create/edit : branche influx
  (`{kind:'influx', endpointId:'', label:nom}`) dans `8b63e4f`.
- **Recette live** : règle lag créée via UI (kind influx, endpoint masqué,
  service auto `INFLUX-CONS-LAG`) — PATCH seuil 0 → état **crit** prouvé
  (value 9.25), seuil remis 30 → **ok** (value 5.5) ; règle silencieuse créée
  via API → value 0 min → ok ; règle âge (cluster, D9) ok 2.5 h. Captures
  `.playwright-mcp/inf-g2-01/02/03.png` (formulaire, table 3 règles live,
  panneau détail + transitions CRIT↔OK). Règles labo CONSERVÉES (Q4).
- **Gates** : shared 1517/1517 · server tsc 0 + 1406/1406 · web tsc 0 + 34/34
  + build · i18n 2967=2967 · docs parité ## 9=9.

## ✅ Fait — 2026-12-28 : plan 55 INF-F livré (multi-instances InfluxDB — restauration routée par instance)

> Plan figé `55-inf-f-multi-instances-detail.md` (Q1 erreur explicite +
> architecture dormante · Q2 OUI sélecteur d'instance · Q3 conserver PAR db ·
> Q4 runbook FR/EN). Commits ①②③ + fix recette, tous poussés origin Gitea +
> mirror github. Add-only strict (dormance : option absente = comportement
> pré-INF-F inchangé).

- **Commit ① `aa55e44` (server)** : `restoreBackup` gagne l'option ADD-ONLY
  `client?` (même motif que `backupDatabase`) ; handler routé par le manifeste
  (`endpointId`) ; shard absent → erreur EXPLICITE `instance « X » inconnue
  (shard retiré ?)` — PAS de repli global silencieux (misplaced data) ; rapport
  `RestoreReport.instance` add-only ; dry-run et replace héritent du routage ;
  tests D4 (deux clients mockés).
- **Commit ② `c318ce0` (web)** : sélecteur « Cible de la restauration »
  (instance du manifeste défaut avec endpointId affiché / instance globale /
  chaque shard configuré) + confirmation 🟠 source→cible dédiée + ligne rapport
  « Instance d'écriture » + body add-only `instance` + i18n 6 clés FR/EN.
- **Commit ③ (docs)** : runbook déploiement FR/EN « activer le sharding en
  production » (ping shards, reconfig Telegraf, décision migration, sauvegarder
  chaque instance AVANT activation, test routage sur instance jetable) +
  sélecteur documenté + STATUS + MASTER.
- **Fix recette `f64110f`** (bugs découverts en recette live) : (a) la route
  POST restore ne relaisait pas `instance` dans la réponse HTTP → le dialogue
  web retombait sur « Instance globale » quelle que soit la cible routée
  (test de relais ajouté) ; (b) clé i18n `influxdb.restore.instance.confirm`
  écrite `{x}` au lieu de `{{x}}` (convention i18next) → placeholders bruts
  dans la confirmation 🟠 (FR+EN corrigés). Gates : server tsc 0 + 1401/1401 ·
  web tsc 0 + 34/34 + build · i18n 2963=2963 · dists shared/server/web
  rebuildés.
- **Gates chaîne** : shared 1517 · server 1400→1401 · web 34 + build ·
  i18n 2963=2963 · docs parité `####` 7=7.
- **Recette live (labo, shard temporaire `clusterproxmox` sur la même
  instance)** :
  1. ✅ lignes shard sur la carte Sauvegardes (raw/consolidated/proxmox
     `(clusterproxmox)`, groupes `(endpointId, db)`) — capture inf-f-01 ;
  2. ✅ sélecteur : manifeste (défaut, endpointId affiché) / globale /
     clusterproxmox — capture inf-f-02 ;
  3. ✅ essai à blanc routé `clusterproxmox` (résultat de tâche
     `instance: clusterproxmox`, 10 tables, 0 écrite) — ligne UI « Instance
     d'écriture : clusterproxmox » **re-capturée après la relance 20:03**
     (fix `f64110f` déployé) — capture inf-f-03 + preuve
     `/tmp/opencode/inf-f-task-restore-dryrun.json` ;
  4. ✅ confirmation 🟠 interpolée « Écrire dans « Instance globale » au lieu
     de l'instance du manifeste (« backup-clusterproxmox-… ») ? » — capture
     inf-f-04 — annulée ;
  5. ✅ restauration réelle new-db `test_restore_55` : 507 680 lignes, 10/10
     tables, `instance: clusterproxmox` (résultat de tâche) — rejouée le
     2026-12-28 soir après relance (backup shard consolidated 508 935 lignes,
     10/10 tables, 0 avertissement) : succès UI (bandeau « Restauration
     terminée » + ligne « Tâches système » Terminée) — capture inf-f-05 +
     preuve `/tmp/opencode/inf-f-task-restore-real-20261228.json` ; la ligne
     « Instance d'écriture » du dialogue est, par conception, le rapport de
     l'essai à blanc (bloc « Rapport d'essai à blanc ») — pour la
     restauration réelle, l'instance effective est prouvée par le résultat
     de tâche ;
  6. ✅ shard retiré → même backup (essai à blanc) → erreur EXPLICITE
     `instance « clusterproxmox » inconnue (shard retiré ?)` (HTTP 500
     task-failed ; carte Tâches système « Échec 0 s » avec le message) —
     capture inf-f-06 ;
  7. ✅ sans shard : essai à blanc d'un backup GLOBAL → succès, rapport
     « Instance globale », sélecteur sans option shard (dormance) — capture
     inf-f-07.
- **Constat labo (comportement documenté, pas un bug)** : `allWithIds()`
  déduplique par URL — un shard pointant sur l'URL globale est IGNORÉ (fan-out
  / sauvegarde / archivage ne traitent pas deux fois la même instance). Le
  shard labo initial (`https://localhost:8181` = URL globale) était donc
  invisible au scheduler et au routage restore (aucun backup shard ne se
  soumettait) ; reconfig labo en `https://127.0.0.1:8181` (même instance, SAN
  valide, chaîne distincte). En production les shards ont des URLs distinctes
  → sans impact.
- **Décisions** : Q1–Q4 figées (plan §7) ; politique labo `consolidated` daily
  19:13 keep 3 (plan 54) ; nettoyage labo POST-recette fait : politique [],
  backups shard + copies supprimés, `test_restore_55` supprimée, shards [] ;
  copyDir + backups globaux antérieurs conservés (plan 54 « garder les deux »).
- **Clôture 2026-12-28 soir (relance service 20:03 faite par l'utilisateur)** :
  shard temporaire `https://127.0.0.1:8181` reconfiguré, backups shard
  régénérés (raw 20:07, consolidated 20:16, proxmox 20:17 — file sérielle),
  essai à blanc + restauration new-db `test_restore_55` rejoués : les deux
  preuves UI obtenues (inf-f-03 = ligne « Instance d'écriture :
  clusterproxmox » du rapport d'essai à blanc ; inf-f-05 = succès de la
  restauration réelle), **recette 1→7 complète** ; nettoyage identique au
  précédent (base jetable supprimée, backups shard + copies supprimés,
  politique [], shards []).
- **Captures** : `.playwright-mcp/inf-f-01/02/03/04/05/06/07.png` (série
  complète — 03 + 05 obtenues à la reprise du 2026-12-28 soir).

## ✅ Fait — 2026-12-28 : plan 54 INF-E livré (politique de sauvegarde InfluxDB) — recette PARTIELLEMENT validée live

> Plan figé `54-inf-e-politique-sauvegarde-detail.md` (Q1–Q5 « ok pour tout » +
> exigence Q2 : copie externe JAMAIS bloquante). 7 commits + 2 correctifs recette,
> tous poussés origin Gitea + mirror github. Add-only strict.

**Commits** — ① `41d15c7` shared (types + purs + métrique alarme + i18n 66 clés) ·
② `a8768fd` serveur (planificateur tick 60 s acteur `influx-backup-policy`, backoff
30 min, `pruneGroup` AUTO uniquement, garde disque D8, sweep `.part`) ·
③ `23d549f` serveur (sha256 EN FLUX `streamZip` → compagnon SEUL, `verifyBackup`
lecteur ZIP streaming maison, `copyBackup` atomique ne lève JAMAIS,
`applyPostBackupChain` best-effort) · ④ `8fd4d24` serveur (routes status/policy/verify,
reschedule à chaud, cas moteur `influx_backup_age_hours` AVANT le garde snapshot) ·
⑤ `32751e0` web (carte « Sauvegardes » + éditeur politique admin + docs §10 FR/EN) ·
⑥ `2b6d3fc` serveur+web (import ZIP `@fastify/multipart@9.4.0` — manifeste interne
REQUIS sinon 422 `not-a-prox4u-backup`, compagnon `imported:true` SANS auto) ·
fix `e756363` (clé i18n `influxBackup.scope` manquante — bug préexistant lot 4a) ·
fix `d443607` (**`pruneGroup` purgeait `keep.count` au lieu de `length−keep.count`** —
désaccord de sémantique entre ① et ② : `retentionPruneCount` retourne le NOMBRE à
purger, consommé comme index de slice ; + 3 tests directs `pruneGroup` — ils
manquaient, seuls des mocks existaient, d'où le bug passé inaperçu aux gates) ·
⑦ présent commit (STATUS + MASTER).

**Gates** : shared 1516/1516 + build · serveur tsc 0 + 1396/1396 · web tsc 0 +
34/34 + build · i18n 2949=2949 · docs parité FR/EN (6 sous-titres §10).

**Recette live §5 (labo, dist déployé + 2 relances service utilisateur)** — VALIDÉ :
1. Éditeur politique admin : consolidated daily 02:00 keep {count:3} + vérification
   ON + copyDir → save → reschedule immédiat (journal « politique : 1 entrée(s)
   (PUT admin) ») ; carte « Sauvegardes » : états par base, prochaine exécution,
   badges vérification/copie, boutons admin Vérifier/Supprimer.
2. Tick politique ≤ 60 s après save → tâche K3 (acteur `influx-backup-policy`,
   progression par table) → **rétention après succès** → vérification enchaînée
   (empreinte conforme · lignes 503 330/503 330) → copie OK dans copyDir. Fix
   rétention prouvé live après `d443607` : 5 autos → keep 3 → « 2 purge(s) ».
3. **Copie NON bloquante (exigence Q2) prouvée** : copyDir `/mnt/prox4u-recette-nope`
   → EACCES mkdir → tâche RÉUSSIT, compagnon `copy.ok=false`, carte « En échec —
   EACCES: permission denied… », journal warn « (sauvegarde conservée) » —
   sauvegarde/rétention/vérification/cycle continuent.
4. Captures : `.playwright-mcp/inf-e-01-admin-editeur.png` + `inf-e-02-carte-copie-ko.png`.

**Reportés (reprise — détail plan 54 §8.4)** : reprise copie sur carte, bouton
« Vérifier » + bit-flip, suppression manuelle 🟠, import ZIP + essai à blanc
(boucle INF-D), alarme D9 optionnelle, nettoyage labo + décisions utilisateur.

**Observations (non fixées, à arbitrer)** — (a) le backoff 30 min (`lastAttemptAt`)
est posé après CHAQUE tentative Y COMPRIS RÉUSSIE (`influx-auto-backup.ts`), alors
que le commentaire annonce « échec/garde récente » — inoffensif en config valide
(échéances daily/weekly ou intervalle ≥ 1 h ne retombent jamais dans les 30 min
d'une réussite) ; (b) une sauvegarde importée/manuelle n'apparaît dans AUCUNE
ligne de la carte (seule la dernière AUTO par groupe porte les boutons) →
suppression UI impossible pour elle (route DELETE OK) ; (c) `logs/server.log`
périmé (24-12) — le service systemd loggue dans `journalctl -u prox4u.service`.

**Reprise 2026-12-28 soir — recette §5 COMPLÈTE validée** (relance service
utilisateur ×2, captures `inf-e-03`→`inf-e-05`) :
- Reprise copie carte : politique reculée (18:24) → tick ≤ 60 s → auto +
  rétention 1 purge + vérification 505 448 lignes + **copie OK** (badge
  « Copiée le … ») ;
- « Vérifier » manuel carte → badge succès ; **bit-flip** d'un octet →
  « Échec de la vérification — empreinte DIVERGENTE » (tâche `ok:false`,
  `sha256Match:false`) ;
- Suppression manuelle du backup corrompu → confirmation 🟠 « Action
  irréversible » → fichier parti du disque + audit `influxBackup.delete` ;
- Import ZIP (bouton carte) → `backup-import-20261228-182610.zip` + compagnon
  `imported:true` → **restauration essai à blanc dessus : réussie** (28 428
  lignes valides, 0 écrites — boucle INF-D fermée) ;
- **D9** : règle `influx_backup_age_hours` cible cluster créée (API — pas de
  formulaire UI), provisioning Centreon **ok**, moteur : `currentState ok`,
  `lastValue ≈ âge (h)` continu, trame NSCA acceptée ;
- Décisions utilisateur : entrée politique consolidated **supprimée** (retour
  intervalle global 24 h — `policy:null`, next = dernière auto + 24 h) ;
  artefacts de recette **conservés** (dossier copie test + ZIP importé) ;
  observation « importées invisibles carte » **traitée** : section
  « Autres sauvegardes (manuelles et importées) » (fichier/base/origine/date/
  taille + suppression admin 🟠) — commit `617c3dd` (web + i18n +7 clés +
  docs §10 FR/EN, zéro changement serveur).

**Fix recette supplémentaires** : `a357cc4` (clé i18n
`influxdb.tasks.kind.backup.verify` manquante — clé brute dans « Tâches
système », même classe que `scope`) et `a91ee4d` (`influx_backup_age_hours`
absent de `CLUSTER_METRICS` — la route de création rejetait la règle D9 ;
oubli du commit ④ sur la whitelist serveur).

**Observations restantes (non bloquantes)** : backoff 30 min posé après chaque
tentative y compris réussie (inoffensif en config valide) ; `logs/server.log`
périmé (→ `journalctl -u prox4u.service`) ; pas de formulaire UI de création
de règle d'alarme (API seule pour l'instant).

**Plan 54 INF-E LIVRÉ — recette §5 complète (étapes 1→7) + décisions
utilisateur appliquées.**

## ✅ Fait — Quick wins 2026-12-27 : clôture empirique plan 52 (journal dérive DRF-E1) + fix race `.part` (archiver)

> Deux quick wins approuvés en fin de session plan 53 — aucun ne change le
> périmètre fonctionnel livré.

### 1. Clôture plan 52 — journal d'événements de dérive vérifié EN PROD
- Constat 22 h : aucun `data/config-drift/events-*.jsonl` — **cohérent, pas un
  bug** : le code journal (DRF-E1, commit `ca5d901` 18:40) n'a tourné qu'après
  la relance 19:21 ; les scans dérive 12:45 (25 écarts) et 18:45/18:46
  (41/20 écarts) ont utilisé l'ANCIEN dist ; depuis, ni tick (intervalle 6 h —
  prochain ~00:45) ni acceptation → aucune écriture possible.
- Mécanique confirmée dans le code : écriture UNIQUEMENT (a) au tick de
  réconciliation — `appeared`/`resolved` (delta prev vs current,
  `emitDriftEvents` poller) — et (b) à l'acceptation — `accepted` (double
  écriture, `DriftAcceptJournal` inchangé). Un tick sans delta n'écrit RIEN
  (correct : pas de bruit).
- **Preuve empirique (labo, 22:18)** : acceptation `vm.105.description`
  (test-admin, commentaire « Vérif clôture plan 52 — journal d'événements de
  dérive (labo) ») → ① `GET /api/config-drift/events` : 1 événement
  `accepted` COMPLET (t/path/category/op/before/after/author/comment) ;
  ② fichier `events-proxmox.jsonl` (249 o, mode **600**, JSONL valide,
  gitignoré via data/) ; ③ onglet **Historique** de /drift : « 27/12/2026
  22:18 · Accepté · Proxmox — 192.168.1.80 · +vm.105.description → site2 ·
  par test-admin » — capture
  `.playwright-mcp/drf-e1-journal-historique-cloture-plan52.png`. Effet de bord
  propre : écarts proxmox 41 → **40** (écart intégré à la référence).
  **Plan 52 clos avec preuve live** (en plus des 13 tests).

### 2. Fix race `.part` — archiver InfluxDB (domaine INF-A, suivi plan 53)
- Symptôme : test `backupDatabase : échec en cours → .part supprimé, ni ZIP ni
  compagnon` FLAKY en suite complète (charge parallèle), vert en isolation.
- Cause : `createWriteStream` ouvre le fd **asynchronement** — sur chemin
  d'erreur précoce, `unlinkSync(part)` pouvait tourner AVANT `fs.open` → le
  fichier est créé APRÈS la suppression → `.part` orphelin → assertion
  `readdirSync` échouée. Bug réel de prod au passage (`.part` orphelin sous
  contention CPU lors d'un backup/export en échec).
- **Fix** (`packages/server/src/core/influx-archiver.ts`, les DEUX chemins
  d'erreur — `streamZip` + `streamTextFile`) : après `stream.destroy()`,
  attendre la fermeture COMPLÈTE du stream avant `unlinkSync(part)`
  (`stream.closed` déjà vrai → suppression directe, sinon `once('close')` —
  fd relâché) ; la rejection n'intervient plus qu'APRÈS le nettoyage → le test
  devient déterministe.
- Gates : server tsc **0** · archiver **10/10 runs × 50 tests** · suite server
  complète **1329/1329** (78 fichiers, 6,6 s). Dist serveur rebuildé (22:24) ;
  relance `prox4u.service` demandée à l'utilisateur (chemin d'erreur
  backup/export uniquement — faible risque).

## ✅ Fait — Plan 53 INF-D : restauration maîtrisée InfluxDB (livré 2026-12-27)

> Spec `07-influxdb-ameliorations.md` §D/I5 — dernier gros bloc Phase 5 avant INF-E/F.
> Plan figé : `~/.opencode/plan/plan/53-inf-d-restauration-maitrisee-detail.md`
> (« go » utilisateur : seconde + signal subSecondRows · plage globale · replace in
> scope · 4 commits). Périmètre IN : cible (original/new-db/replace) · tables ·
> plage [from,to) epoch secondes · essai à blanc · raisons typées · progression.
> OUT (reporté) : instance cible shard (§D.6 → INF-F) · politique/rétention/copie/
> import (INF-E) · préservation ns (V2) · plage par table (V2).

**LIVRÉ — 5 commits poussés (origin Gitea + mirror github)** : ① `254ab8e` shared ·
② `514c261` server archiveur · ③ `44db357` server routes · ④ `cc527f3` web + docs ·
fix `ed13a8b` (message de validation = lignes de la sous-sélection — polish live).
**Gates finaux** : shared **1476** · server **1329** · web **34** + build · i18n
**2882=2882**. Dist serveur + web rebuildés ; `prox4u.service` relancé par
l'utilisateur (21:24:57).
**Vérif live « de mes yeux » (Playwright + captures `.playwright-mcp/`)** : login
test-admin → page /influxdb → dialogue « Restaurer une base » → **essai à blanc** sur
vrai backup `consolidated` (485 218 lignes, 10 tables) → rapport « Schéma conforme » +
compteurs valides = manifeste + `emptyTagOmitted` (node_metrics 69, smart_device 2156,
vm_metrics 275) → restauration **nouvelle base `test_restore_53`** (table `zfs` seule)
→ **3193 lignes réinjectées** (rowCount 3190 après fusion de 3 doublons série/time —
comportement InfluxDB normal) → vérif API (base + table zfs, schéma `arcstats_*`) →
**nettoyage** (drop `test_restore_53`). Polish attrapé en live : message de validation
corrigé (`ed13a8b` — « 1 tables, 3193 lignes » au lieu du total backup 485218).
**Roadmap** : INF-E (politique de sauvegarde, worker K2/K3/K4) → INF-F (multi-instances)
→ Phase 6 sérialisée (6.1 ALM-F → 6.2 BKP-A → 6.3 DRF `config_drift_critical` → …).
**Reportés assumés** : préservation ns (V2), plage par table (V2), instance cible shard
(→ INF-F), politique/rétention/copie/import (→ INF-E). Obs. préexistante hors INF-D :
test `backupDatabase .part` flaky sous charge parallèle (race fd asynchrone) — fix en
suivi séparé (cœur `streamZip`, domaine INF-A).

### Commit ① — shared : types + normalisation d'options (purs) + i18n

- **`packages/shared/src/influx-restore.ts` (NOUVEAU)** : types `RestoreTarget` /
  `RestoreIgnoredReason` / `RestoreTableReport` / `RestoreReport` (SUPERSET add-only
  du legacy `{db, tables[].written/skipped}` — D8) + `RestoreOptionsInput` /
  `NormalizedRestoreOptions` / `RestoreOptionsResult` + constantes `RESTORE_TARGETS`
  / `RESTORE_IGNORED_REASONS` / `RESTORE_TARGET_DB_RE` + **`normalizeRestoreOptions`**
  (pur, défauts + validations D1-D3 : target ∈ 3 cibles, new-db → targetDb regex
  `[a-z0-9][a-z0-9_-]{0,63}`, replace hors dry-run → force exigé, tables liste non
  vide dédoublonnée, plage epoch secondes `to > from`).
- **`influx-restore.test.ts`** : 10 tests (défauts/corps absent, cibles, targetDb
  borné, force replace, dryRun/force booléens, tables, plage, regex, raisons).
- **Exports `index.ts`** + **clés i18n `influxdb.restore.*`** FR/EN (25 clés :
  cible/targetDb/tables/plage/essai à blanc/rapport/4 raisons/confirm replace —
  apostrophes typographiques ’ en i18n).
- Gates : shared build OK · **1476 tests** (1466 + 10) · i18n **2882=2882**.

### Commit ② — server archiveur : `restoreBackup` étendu (cibles/tables/plage/dry-run)

- **`core/influx-archiver.ts`** : `restoreBackup(file, opts)` enrichi (opts
  **ADD-ONLY** D8 — sans eux comportement + réponses identiques à 20.2) :
  - `target` : `original` (append base d'origine — défaut) / `new-db`
    (`targetDb` — **erreur si la base existe déjà**, pas d'écrasement silencieux) /
    `replace` (**destructif** : sauvegarde de sécurité `backupDatabase` AVANT
    `dropTable` des tables sélectionnées, `force: true` exigé hors dry-run) ;
  - `tables` : sous-ensemble du manifeste (dédoublonné, **liste blanche** — nom
    hors manifeste → erreur) ; absent = toutes ;
  - `from`/`to` : plage `[from, to)` epoch **secondes** (lignes hors plage →
    raison `out-of-range`) ;
  - `dryRun` : essai à blanc — **aucune écriture** (ni base, ni table, ni ligne),
    rapport seul ; validation du schéma **par rapport à la base cible** (champs
    cibles absents du backup → avertissement « deviendront NULL », spec 07 §D.3) ;
  - rapport **SUPERSET** `RestoreReport` (shared) : par table `valid`/`written`/
    `skipped` (legacy = somme des raisons) + raisons typées D5 (`no-timestamp`,
    `no-fields`, `out-of-range`, `rejected`), `emptyTagOmitted` (informatif —
    ligne écrite), `schemaOk` (en-tête CSV ⊇ manifeste), `subSecondRows`
    (D6 — seconde conservée, simple signal) + `warnings` globaux ;
  - lot refusé par `writeLp` → lignes comptées `rejected` + avertissement, le
    **reste continue** (un lot invalide ne perd pas la restauration entière) ;
  - `onTable(done, total, table)` : progression par table (branchée aux tâches
    au commit ③) ; validations défensives (targetDb regex, force replace) —
    l'archiver reste sûr appelé directement.
- **Tests** : 6 assertions `toEqual` → `toMatchObject` (rapport = superset,
  champs legacy vérifiés à l'identique) + **13 nouveaux tests INF-D** (new-db,
  new-db existant → erreur, replace sans force, replace force + sauvegarde de
  sécurité + drop, sélection tables, table hors manifeste, plage out-of-range,
  dry-run sans écriture, dry-run replace sans force, raisons no-fields/
  emptyTagOmitted, subSecondRows, onTable, rejected).
- Gates : tsc server OK · **1324 tests** (1311 + 13) · archiver 50/50.

### Commit ③ — server routes : corps restore étendu (options ADD-ONLY) + tâches

- **`modules/influxdb/routes.ts`** :
  - `POST /api/influxdb/actions/database/restore` : corps normalisé via
    **`normalizeRestoreOptions`** (shared) — erreur → **400 `bad-options`** AVANT
    toute soumission (D8/D9 : pas de nouvelle route, `dryRun` + cible dans le
    corps) ; **pré-check 409 `db-exists`** si `target=new-db` et que `targetDb`
    existe déjà (pattern INF-C : échec avant soumission, l'archiver re-vérifie) ;
    options voyagent en **params de la tâche** (legacy = `{ file }` seul) ;
    **audit** : champs `target`/`dryRun` **conditionnels** (payload legacy
    strictement identique) ; **réponse = SUPERSET** (`target`/`dryRun`/`warnings`
    ajoutés en suffixe — `undefined` sous mock → striés, contrat legacy préservé).
  - `taskTargetKey` `influxdb.restore` += `target`/`targetDb`/`dryRun` (un
    dry-run et une restauration réelle du même fichier = actions DISTINCTES).
  - `submitAndWait` : mapping d'erreurs enrichi — `table hors manifeste` → **400
    `bad-table`** (liste blanche D2), `database already exists` → **409
    `db-exists`** (D1) ; mapping legacy 404 `file-not-found` inchangé.
- **`modules/influxdb/tasks.ts`** : handler `influxdb.restore` re-normalise les
  params défensivement (`normalizeRestoreOptions`) et transmet
  `target`/`targetDb`/`tables`/`from`/`to`/`dryRun`/`force` + **`onTable`**
  (progression par table → `report`) à `restoreBackup`.
- **Tests** : type `MockOpts.restoreResult` élargi (superset INF-D) + **5 tests
  de route** (options invalides → 400 bad-options ×6 payloads, new-db cible
  existante → 409 db-exists sans tâche, options valides → 200 + transmission,
  dryRun → 200 + tracé audit, table hors manifeste → 400 bad-table).
- Gates : tsc server OK · **1329 tests** (1324 + 5) · routes influxdb 132/132.
- **Observation (préexistante, hors INF-D)** : le test
  `backupDatabase : échec en cours → .part supprimé` est **flaky** sous charge
  parallèle (race `createWriteStream` fd asynchrone vs `unlinkSync` — le `.part`
  peut résider). Passe en isolation ; non causé par INF-D (`backupDatabase`
  inchangé). Piste de fix : attendre l'événement `close` du stream avant
  l'`unlinkSync` (cœur `streamZip`, domaine INF-A) — à traiter en suivi séparé.



### Commit ④ — web + docs : dialogue de restauration maîtrisée + rapports

- **`plugins/influxdb_v2/components/actions-panel.tsx`** : dialogue «restore »
  enrichi (INF-D) — **cible** (radio original / nouvelle base / remplacement),
  **targetDb** (saisie si new-db), **tables** (cases cochées depuis le manifeste
  `tableList` + nb de lignes, « Toutes » + indeterminate), **plage** (2
  datetime-local → epoch secondes), **« Essai à blanc »** (`dryRun`, sans écriture)
  + **rapport** inline (valid/written, ignorées **par raison**, `schemaOk`,
  `subSecondRows`, `emptyTagOmitted`, **warnings**) ; **replace** = encart rouge +
  `force: true` (le dialog EST la confirmation — pattern INF-C) + impact dédié à
  la validation. Réinitialisation à l'ouverture ; `restoreFormValid` (fichier +
  tables + cible) garde les boutons.
- **`core/api/apiClient.ts`** : type `fetchInfluxBackups` += `tableList?`
  (noms + lignes PAR table). Types `RestoreReport`/`RestoreTarget`/
  `RESTORE_TARGETS` importés de `@prox4u/shared` dans le panel ; l'appel passe
  par `postInfluxAction('database/restore', body)` (body = options ADD-ONLY).
- **`core/influx-archiver.ts`** (serveur, add-only nécessaire aux cases à
  cocher) : `listBackups()` += **`tableList: Array<{name, rows}>`** (le
  manifeste compagnon les a déjà en mémoire) + assertion de test.
- **Docs FR + EN** (`plugins/docs/content/influxdb.md` + `en/`) : item « Restaurer
  une base » → **restauration maîtrisée** (3 cibles, tables, plage, essai à blanc,
  rapport) ; FAQ « restaurer une base supprimée » mise à jour (cibles) ;
  **« Limites connues »** += limites INF-D (seconde conservée / plage globale /
  instance de l'endpoint — ns, plage par table, multi-instances reportés).
  Apostrophes **droites** dans le content, guillemets « » FR / “ ” EN.
- Gates : web tsc OK · web **34 tests** · web **build OK** · i18n **2882=2882** ·
  server tsc OK · server **1329 tests** (listBackups `tableList` couvert).

## ✅ Fait — Chantier 31 : InfluxDB hors docker — 5 modes de déploiement + procédure matricielle (livré 2026-12-22)

**Contexte** : la carte « Réparation & redémarrage » du chantier 30 était docker-only.
L'utilisateur a demandé **la même gestion de crash** pour un InfluxDB **hors docker**
(package systemd local ou sur serveur autre, compose distant, Kubernetes) — décision
2026-12-22 : **les 5 modes d'un coup** + **page de procédure point par point, une
colonne par scénario** (D3) + **réparation distante automatique ET runbook manuel**
(D2). Scope : `31-influxdb-hors-docker.md`.

**Décisions** : **D1** = 5 modes (`docker` défaut / `systemd` / `ssh-systemd` /
`ssh-docker` / `k8s`) · **D2** = distant : quarantaine automatique via SSH/kubectl exec
**et** runbook manuel dans la procédure · **D3** = page de procédure = matrice une
colonne par scénario (section §8 de la notice InfluxDB, FR+EN) · **D4** = k8s
redémarrage = `kubectl delete pod --wait=false` (restartPolicy recreate) ; `stop()` =
no-op documenté (la quarantaine `kubectl exec mv` dans le volume PVC **précède** le
delete — survit à la recréation) · **D5** = UI : badge du mode lu depuis la config
serveur (pas de sélecteur), commandes du runbook **par mode** (texte technique universel).

**Livré** (3 commits poussés origin + github) :
- **Serveur `e8476f4`** : NEUF `modules/influxdb/runtime.ts` — interface `InfluxRuntime`
  (probe/state/logs/restart/stop/start + `WalStore` exists/mkdirp/move/scan/list) +
  `createRuntime()` + 5 adaptateurs + `runCmd` argv fixes + cache sonde 60 s par clé
  mode+cible ; argv **docker identiques** au chantier 30 (compat tests) ; ssh =
  `ssh -o BatchMode=yes -o ConnectTimeout=10 [-i clé] cible -- cmd` (jamais de shell) ;
  k8s = `kubectl get pod json|jsonpath` / `logs --tail` / `delete pod` / `exec mv|find|ls` ;
  `repair.ts` réécrit en orchestration runtime (helpers purs conservés/ré-exportés,
  `parseCorruptWalPaths` + paramètre `exists` pour les modes distants) ; `RestartReport`/
  `RepairStatus` += `mode`+`target` (add-only) ; config add-only `INFLUX_DEPLOY_MODE`/
  `INFLUX_SYSTEMD_UNIT`/`INFLUX_SSH_TARGET`/`INFLUX_SSH_KEY`/`INFLUX_K8S_POD`/
  `INFLUX_K8S_NAMESPACE` ; NEUF `runtime.test.ts` 21 tests (argv exacts par mode, stores,
  parseurs, invalidReason — spawn mocké).
- **Web + shared `0d36a27`** : types += `mode`+`target` ; carte : badge du mode +
  badge cible adapté (conteneur/service/service distant/conteneur distant/pod),
  **runbook manuel par mode** + note D2 pour les modes distants ; i18n FR/EN 11 clés
  (`mode.*` ×5, `target.*` ×5, `runbook.remoteNote`) + hint/dockerKo/s1 neutres en mode
  (52 clés `influxdb.repair.*` FR == EN).
- **Docs** : notice `influxdb.md` FR+EN **§8 « Procédure par scénario de déploiement »**
  (matrice 7 étapes × 5 colonnes), table config += 6 variables, FAQ « quel mode choisir ? » ;
  skills `api` (champs mode/target + variables).

**Invariants repris sans concession** : admin strict restart/repair · audit même en échec ·
quarantaine **réversible jamais de suppression** · argv fixes sans shell + regex d'entrée ·
timeouts/commande · dégradation gracieuse par mode · santé vérifiée en HTTP
(mode-indépendant) · annulation coopérative.

**Recette** : typecheck 0 · shared 1121 + web 27 + server 1152 = **2300 tests verts** ·
builds web OK · build web de contrôle docs OK.

**Notes** : les modes `ssh-*` exigent une clé SSH acceptée par la cible (BatchMode — pas
de demande interactive ; sans clé → échec explicite + runbook) ; `INFLUX_DATA_DIR` doit
être **absolu** pour les modes distants ; les lectures/health restent pilotées par
`INFLUX_URL` quel que soit le mode.

**Lot 4 (2026-12-22) — sauvegardes automatiques + cadre/limites de la carte** (demande
utilisateur : « perdre le moins de data » — audit : backup manuel = par base, instance
globale seule, sans scheduling ; archivage auto = `consolidated` > 90 j seulement) :
- **4a serveur `d0e3287`** : NEUF `core/influx-auto-backup.ts` — `InfluxBackupConfigStore`
  (`data/influx-backup.json`, atomique, fail-fast, `lastRunAt` persisté = rattrapage <60 s
  après redémarrage) + `InfluxAutoBackup` (cycle : **globale + chaque shard** × raw/agg/rrd
  via `backupDatabase(client, auto, endpointId)` — nommage à plat `backup-<endpointId>-<db>-…`
  compatible listBackups/restore ; tolérance partielle ; purge `keepPerDb` **auto-only** —
  manuels et v1 jamais purgés) ; routes `GET/PUT /api/admin/influx-backup` (guard admin,
  validation, audit `influxBackup.update`, reschedule immédiat — pattern health-backup) ;
  `GET /api/influxdb` += `autoBackup` (add-only) ; config add-only
  `INFLUX_BACKUP_INTERVAL_HOURS` (24, 0=désactivé au démarrage) + `INFLUX_BACKUP_KEEP_PER_DB`
  (7) ; 23 tests (store/planificateur/purge/routes).
- **4b web+docs** : onglet admin **« Sauvegardes InfluxDB »** (activation, intervalle
  1–720 h, conservation, état dernier/prochain cycle) ; carte réparation : bloc replié
  **« Cadre & limites »** (sans mention incident — cadre 5 modes/quarantaine réversible,
  limites : pas de restauration, perte ≤ dernière sauvegarde, cause racine, clés SSH,
  instance globale seule) + **lien `/docs/influxdb`** (bloc + runbook) ; runbook intro et
  hint neutralisés en mode (plus de « CLI docker »/« incident 2026-12 ») ; notices FR/EN :
  §7 neutre, §8 += « Limites & sauvegardes automatiques », table config += 2 variables,
  FAQ « couverture périmètre » ; i18n FR==EN (23 clés lot 4b).
- **4c correctif live (2026-12-22)** : premier cycle auto → `raw`/`proxmox` en échec
  « Cannot create a string longer than 0x1fffffe8 » — **bug latent préexistant** (limite
  string V8 ~512 Mo : réponse SQL lue en un string par fenêtre de 30 j ; `systemd_units`
  = 1,3 M lignes/j ; aucun backup `raw` manuel n'avait jamais été tenté). Corrigé :
  `forEachSqlChunk` **divise la fenêtre par 2 récursivement** sur cette seule erreur
  (plancher 1 h, fenêtres réussies jamais re-requêtées) + `BACKUP_CHUNK_DAYS = 1` pour
  les sauvegardes ; 4 tests (division, plancher, chunkDays, nommage shard). **Vérifié en
  réel** : cycle complet `files: 3, errors: []` — raw 426 Mo/27 tables/44,5 M lignes,
  proxmox 127 Mo/7,2 M lignes, consolidated 2 Mo — manifestes `auto: true`, manuels
  intacts, ~6 min/cycle.

- **4d fusion des onglets admin (2026-12-22)** : demande utilisateur « une seule
  entrée InfluxDB » — l'onglet admin `influxShards` + `influxBackup` fusionnés en
  **une entrée unique « InfluxDB »** (`tab === 'influxdb'` → les deux composants
  autonomes empilés `space-y-6`, chacun avec son titre/état/bouton) ; i18n :
  `admin.tab.influxdb` remplace les 2 clés ; formulation « Administration →
  “InfluxDB” » alignée (carte `scope.limites`, notices FR/EN §8+FAQ, skill
  `general`) ; aucun changement serveur, onglet non persisté (pas de migration).
- **4e fusion des onglets « Seuils » (2026-12-22)** : demande utilisateur — les
  onglets admin `sensorThresholds` (« Seuils capteurs ») + `overcommit` (« Seuils
  d'usage ») fusionnés en **une entrée unique « Seuils »** (icône Thermometer, même
  position) empilant les deux composants autonomes **sans modification interne**
  (`space-y-6`, chacun garde son titre/état/bouton) ; i18n `admin.tab.thresholds`
  (FR « Seuils » / EN « Thresholds ») remplace les 2 clés ; refs docs FR/EN
  (node-sensors ×2/langue, centreon-nsca ×2/langue) et skills alignées
  (« Administration → Seuils ») — titres de fonctionnalités « Seuils capteurs
  personnalisés » conservés ; aucun changement serveur, onglet non persisté.
- **4f séparation visuelle des sections fusionnées (2026-12-22)** : demande
  utilisateur « mieux marquer la séparation » (options carte bordée + repliable
  retenues conjointement) — les 4 composants admin des pages fusionnées passent
  en **`CollapsibleSection`** (carte bordée `rounded-xl border bg-card` + en-tête
  chevron accessible, pattern `tasks-card`) : `sensor-thresholds` (+ `count` =
  nb capteurs), `overcommit-config`, `influx-shards`, `influx-backup` — en-têtes
  internes (icône + h3 + hint) remplacés par le titre de la section, bannières
  erreur/sauvé conservées DEHORS (visibles replié), hint déplacé dans le contenu,
  blocs bordés internes dépromus (formulaire shards ; état + configuration
  sauvegardes) pour éviter « carte dans carte » ; `admin/index.tsx` inchangé,
  zéro clé i18n nouvelle, zéro changement serveur. Recette : web typecheck 0,
  web 27/27, build web OK.
- **4g menu admin en deux barres 50/50 centrées (2026-12-22)** : la barre à 16
  onglets débordait (items coupés, pas de wrap ni scroll) — au lieu de fusionner
  des onglets sans lien (What-if+audit-weights, trio Annonces/Notifications/
  Status page : écartés, trouvéabilité préservée), le menu passe en **DEUX barres
  50/50** : liste des onglets extraite en constante `tabs` (`as const`), coupe
  automatique `Math.ceil(length/2)` (8+8 — s'ajuste si la liste change), deux
  rangées bordées empilées (`gap-1`) dans un conteneur **`self-center`** → les
  barres restent **centrées à chaque redimensionnement** (CSS pur, même largeur =
  bords alignés), chaque rangée en `flex-wrap` (sur écran étroit les items
  replient en sous-lignes au lieu de déborder). Boutons/état actif/contenu/
  titre inchangés ; zéro changement i18n/serveur/shared/docs. Recette : web
  typecheck 0, web 27/27, build web OK.

## ✅ Fait — Chantier 30 : module InfluxDB V2 — réparation/redémarrage WAL (livré 2026-12-21)

**Contexte** : automatisation de la procédure de l'incident InfluxDB 2026-12-20/21
(débrief `29-incident-influxdb-debrief.md` — crash-loop, WAL corrompus après arrêt
d'hôte, conflit de numérotation WAL, env Python) : diagnostic / redémarrage /
réparation WAL désormais pilotables depuis l'app. Plan : `30-influxdb-restart-repair.md`
(décisions figées D1–D4).

**Décisions** : **D1** = restart/repair **admin strict** — le guard global
`/api/influxdb/actions/*` laisse passer les groupes `INFLUX_ACTION_GROUPS`, d'où un
contrôle `role === 'admin'` EXPLICITE en plus ; les kinds `influxdb.restart|repair`
sont HORS de la whitelist `INFLUX_TASK_KINDS` du POST `/api/influxdb/tasks` générique
(pas de contournement du admin-only). **D2** = exécution via les tâches K3 (socle
existant, progression + annulation coopérative). **D3** = WAL corrompus →
**quarantaine réversible** `data/influx-quarantine/<ts>/` (déplacement, JAMAIS de
suppression). **D4** = documentation obligatoire (notice + runbook in-app).

**Livré** (3 commits poussés origin + github) :
- **Serveur `10b3393`** : module NEUF `modules/influxdb/repair.ts` — `runDocker` (argv
  tableau FIXES, jamais de shell, timeout par commande), `probeDocker` (cache 60 s),
  `containerState` (`docker inspect .State`), `parseCorruptWalPaths` (regex des logs
  « Skipping corrupt WAL file … path= » — couvre les DEUX modes de corruption de
  l'incident — + garde-fou traversal + dédoublonné), `scanZeroByteWals` (scan FS, utile
  même sans docker), `quarantineWals` (rename + repli cross-FS + liste `failed`),
  `restartInflux` (`docker restart -t 60` + attente de santé), `repairInfluxWal` (stop →
  détection → quarantaine → start → santé, `onStep` 1-5 + `signal`), `repairStatus`
  (diagnostic lecture seule) ; config `INFLUX_CONTAINER_NAME`/`INFLUX_DATA_DIR` ;
  handlers tâches `influxdb.restart|repair` ; routes `GET /api/influxdb/repair-status`
  (gate canAct) + `POST /api/influxdb/actions/restart|repair` (admin explicite, audit
  tracé **même si ok:false → 422**) ; dégradation gracieuse docker KO → message runbook.
  34 tests (23 `repair.test.ts` + 11 routes, `node:child_process` mocké).
- **Web + shared `3be24bf`** : plugin NEUF `influxdb_v2` (copie AUTONOME de v1 — v1
  intacte en rollback, v2 canonique de la famille, id `influxdb_v2` v2.0.0) + carte
  NEUF `repair-card.tsx` (état conteneur/santé, WAL corrompus + 0 octet, quarantaine
  récente, boutons **Diagnostiquer** (canAct) / **Redémarrer** / **Réparer les WAL**
  rendus SEULEMENT si admin avec étape de validation risque+impact, bannière de rapport
  + excerpts de logs, bandeau dégradation docker KO + **runbook manuel repliable**) ;
  apiClient `fetchInfluxRepairStatus`/`postInfluxRestart`/`postInfluxRepair` (rapport
  renvoyé même en 422 ok:false) ; types `InfluxRepairStatus`/`InfluxRestartReport`/
  `InfluxRepairReport` ; i18n FR/EN 41 clés `influxdb.repair.*`.
- **Infra `586f2d9` (A′)** : `stop_grace_period: 60s` sur le service `influxdb` du
  compose (RC1 : grace Docker par défaut 10 s < drain/flush WAL ~30 s → arrêt hôte =
  WAL corrompus) + `chown -R 1002:1002 data/influxdb` (propriété mixte 1500/1002
  exposée par la recréation — débrief §6.2, `data/` gitignoré).

**Recette** : shared 1121 + web 27 + server 1131 = **2279 tests verts** ; typecheck 0 ;
builds OK. Conteneur `running/healthy`, `Config.StopTimeout = 60` (= 60 s, prouvé par
test jetable compose), app récupérée (`flushed` +777/30 s, `dropped`/`failedBatches`
figés, `queue` 0). **Item OUVERT préexistant** (débrief §7, PAS causé par A′) : erreurs
`invalid column type for column 'type'` récurrentes depuis 192.168.1.201/.202 (autre
écrivain sur un nœud Proxmox, base RRD `proxmox` ?) — diagnostic SUR le nœud, une
mesure par écriture perdue, RRD du poller intactes.

## ✅ Fait — Plan 29 : Phase 3 restants — quick wins front + INF-C/ALM-C/WIF-A/DRF-A (livré 2026-12-21)

**Contexte** : phase 3 « scope MINIMAL » (priorité : facilité de maintenance) — les
points restants des rétrospectives Phase 1/2. Plan : `29-phase3-restants-scope-minimal.md`
(lots 1–5, reports consolidés R1–R10, décision D-1). Add-only strict (contrats
`DataSource` non touchés — parsers exportés à la place).

**Livré** (5 lots, 13 commits) :
- **Lot 1 — quick wins front** : BKP-C (`?sort`/`?dir` dans l'URL page /backups), TOP-C
  (accessibilité des lignes dépliables de la topologie : `aria-expanded`/`onKeyDown`),
  TOP-B (deep-link des scénarios incident/PRA/filtre), STO-A (historique stockage chargé
  à la demande — plus de `Promise.all` aveugle au montage).
- **Lot 2 — INF-C** : protections des actions InfluxDB destructives — 2a serveur
  (`activeDbs`, verrou `taskBusyOnDb` → 409, `force:true`), 2b web (sauvegarde préalable
  généralisée, retape du nom, impact « N tables » dans la validation).
- **Lot 3 — ALM-C cœur** (chemin critique) : R6 KPIs alarmes (transitions timeline +
  en alarme / inconnues / acquittées / en maintenance), R7a audit admin (acquittement),
  R7b fenêtres de maintenance consommées par le moteur d'évaluation.
- **Lot 4 — WIF-A minimal** : W1 échelle de gravité + `outcomeWeights` admin, W2 PBS
  retiré, W3 éléments par nœud `kind:id@node`, W5 matrice HA, W6 config illisible,
  W7 périmètre réseau (W4 « réplication sans HA » reporté R5).
- **Lot 5 — DRF-A minimal** : 5a cœur « faux écarts » (D1 échec ≠ vide `partial` +
  reprise du snapshot précédent, D2 comparaison PAR identifiant, D3 volatiles par
  catégorie, D4 **promu** op `moved` règles firewall, D5 clés passagères vm, D7
  parallélisme `mapLimit` + `Promise.all`) ; 5b D6-lite (`firstSeenAt`/`lastSeenAt`,
  `driftMergeDiffs`, purge par âge réel corrigée, `diffTotal` pré-plafond + web « N
  affichés sur M ») + D8-lite (instantané à la demande `POST /api/admin/config-drift/
  snapshot` admin+audit, intervalle réglable `data/drift.json`).

**Décisions** : D-1 (2026-12-20) = D4 « moved » firewall **PROMU** (livré au lot 5, plus
de report) ; W4 **reporté R5** ; reports consolidés R1–R10 tracés avec déclencheurs.

**Recette** (lot 5b) : shared 1121 + web 27 + server 1097 = **2245 tests verts** ;
typecheck 0 ; builds OK ; vérification navigateur Playwright /drift (0 erreur console).
**Bruit ponctuel attendu après déploiement** (D3) : diffs `ha[…].state added` sur une
baseline ancien format — transient, effaçable par « Définir comme baseline » ; les
`after: "undefined"` existants sont des données pré-5a recalculées au prochain tick.

## ✅ Fait — Plan 28 : pénalité « Backup » du Health Score (livré 2026-12-19)

**Contexte** : D1 reportée du plan 27 (OVW-B) — la pénalité Health Score « Backup »
isolée dans son propre plan (change les scores → risque à isoler). Add-only strict :
6ᵉ argument **optionnel** de `computeHealthScore`, section config à défauts z, module
routes NEUF, tests add-only ; **désactivée par défaut** (impact zéro tant que l'admin
n'active pas) ; vue d'ensemble / détail endpoint à **zéro changement** (rendu générique
des pénalités). Plan : `28-health-penalty-backup.md` (décisions D1–D5 figées).

**Livré** (3 chantiers code + docs) :
- **28.1 shared** : `HealthBackupConfig` + `HealthConfig.backup` (défauts
  `{ enabled: false, staleHours: 48, runningNoBackup: 20, stale: 10 }`) ;
  `backupHealthCounts(states, runningVmids, staleHours, nowMs)` (VMs **EN MARCHE**
  sans backup / backup > seuil strict — templates exclus, pas de double comptage D4) ;
  `computeHealthScore` 6ᵉ argument `backupCounts` (null = pas de données → **aucune**
  pénalité D2) + 2 pénalités `health.penalty.backupRunningNoBackup` /
  `backupStale` (points FIXES par condition D1, max −30 borné) ; i18n FR/EN ×2.
  10 tests → shared **1086/1086**.
- **28.2 server** : `healthSchema` étendu (section `backup`, défauts par clé) +
  `healthBackupSchema` / `healthWritePath()` / `parseHealthBackupPayload()` ; module
  NEUF `modules/health/` — `GET/PUT /api/admin/health-backup` : PUT **fusionne** la
  section backup dans health.json DISQUE (thresholds/pénalités PRÉSERVÉS, defense in
  depth `bad-health-file`), zod → 400 `bad-health-backup`, écriture atomique tmp+rename,
  `reloadTunableConfigs` immédiat, audit HMAC `healthBackup.update` (avant/après).
  Poller : si `enabled` → `getEndpointBackups` (cache 15 min partagé) →
  `backupHealthCounts` → 6ᵉ argument ; désactivé = **zéro appel**. 6 tests → server
  **1056/1056**.
- **28.3 web** : composant NEUF `admin/health-backup.tsx` (pattern overcommit-config —
  formulaire enabled/staleHours/points + Save/Recharger, erreurs serveur sans écraser
  le formulaire) ; page admin : onglet **« Health Score »** (icône HeartPulse) ; i18n
  FR/EN `admin.tab.health` + `admin.health.*` (parité). Web 27/27, typecheck 0 erreur.

**Décisions (actées 2026-12-19)** : D1 = points FIXES par condition (20/10, pas par VM) ;
D2 = pas de données → aucune pénalité ; D3 = réutilisation `getEndpointBackups` (coût
zéro désactivé) ; D4 = `staleRunning` = en marche + backup > seuil strict (jamais-backupées
→ `runningWithoutBackup` seul) ; D5 = réglage par UI admin (nouvel onglet « Health Score »,
PAS dans l'onglet audit/journal ni backup/sauvegardes système).

**Recette** : shared 1086/1086, server 1056/1056, web 27/27 ; builds OK ; E2E Playwright
labo données réelles : onglet Health Score défauts affichés → activer + seuil 24 h →
health.json fusionné (sections préservées) → pénalités « 5 VM(s) en marche sans aucun
backup » (−20) + « 2 VM(s) en marche dont le backup dépasse 24 h » (−10) → score
100→70 sur l'endpoint concerné (75 inchangé — 0 VM en marche) → désactiver → **scores
exactement d'avant** (preuve impact zéro) → PUT invalide curl → 400 + fichier intact
(md5) → audit tracé (2 entrées HMAC) → `git checkout health.json` + hot-reload défauts
→ 0 erreur console. Docs : notices FR/EN (table Configuration récap + détail endpoint +
FAQ), skill hypervision §12.13, MASTER.

## ✅ Fait — Plan 27 : OVW-B — volet Backup de la vue d'ensemble (livré 2026-12-19)

**Contexte** : après la **série OVW-C complète** (plans 21→26), prochain chantier de la
Phase 4 : **OVW-B « volet Backup »**. Add-only strict : 4 widgets NEUFS + 2 colonnes
ajoutées masquables ; v1–v4 gelées ; **aucune modification serveur** (`GET /api/backups`
+ `GET /api/pbs` existent déjà — appels API client toutes les 5 min, pattern `useTasks`).
Plan : `27-ovw-b-volete-backup.md` (décisions D1–D4 figées).

**Livré** (2 chantiers code + docs) :
- **27.1 shared** : `BACKUP_STALE_HOURS = 48` (constante partagée — remplace les `48` en
  dur du plugin backups) ; module pur NEUF `backup-overview.ts` : `backupFleetSummary`
  (couverture/sans backup/stale/**running sans backup**/jobs en échec — templates exclus,
  seuil + sets en marche en options), `backupByCluster` (couverture %, plus vieux + flag
  ≥ seuil, dernier échec, collecte, indisponible → erreur), `backupByNode` (couverture par
  nœud), `pbsDatastoreRows` (usage %, saturation estimée, échecs maintenance = jobs
  prune/sync/verify + tâches GC **sans double comptage**, mode maintenance, erreur).
  16 tests vitest → shared **1076/1076**.
- **27.2 web v5** : hook `useBackupsOverview` (5 min, échecs silencieux) ; 4 composants
  `backup-*.tsx` — `BackupKpiBody` (4 tuiles + **bandeau rouge** VM démarrée sans
  backup), `BackupClustersBody` (tri persisté G1, clic → `/backups?ep=…`),
  `PbsDatastoresBody` (barres Progress, décomposition échecs au survol),
  `BackupNightBody` (tâches vzdump 24 h de `useTasks` — **zéro appel en plus**) ;
  catalogue : 4 specs **famille `backup`** (D2 : kpi-backup + backup-clusters en grille,
  pbs-datastores + backup-night en bibliothèque) + layout par défaut (rangée KPIs élargie)
  ; colonnes D4 masquables G1 (`showBackupCol`) : matrice « Sans backup » + table
  endpoints « Backup » ; seuils `staleHours` G1 par widget (D3, `StaleHoursSetting`) ;
  plugin backups : `>= 48` → `BACKUP_STALE_HOURS` (comportement inchangé).

**Décisions (actées 2026-12-19)** : D1 = pénalité Health Score « Backup » **reportée en
plan 28** (change scores + alarmes — risque à isoler) ; D2 = grille allégée (2 widgets en
bibliothèque) ; D3 = seuil réglable par widget ; D4 = colonnes visibles par défaut,
masquables.

**Recette** : shared 1076/1076, web 27/27, server 1050/1050 ; typecheck + builds OK ;
E2E Playwright labo : KPI parc données réelles (couverture 2/11 · 18 %, bandeau rouge
« 5 VM(s) en marche sans aucun backup »), **validation croisée /backups** (cluster
proxmox : 2/9 · 7 · 7 j identiques widget ↔ page), tri « Sans backup » desc, seuil 48→24
(label + recalcul + persistance), masquage colonnes matrice/table persisté et
**indépendant par carte**, bibliothèque (pbs-datastores rendu avec données réelles PBS
3 % / « dans 1587 j » ; backup-night état vide honnête), layout par défaut « nouvel
user » vérifié (positions px), **0 erreur console** ; réglages test-admin remis aux
défauts (page overviewV5 effacée = défauts purs). Docs : notices FR/EN §11 (+ §10 point
4 mis à jour — colonne Backup ajoutée), skill hypervision §12.12, MASTER.

## ✅ Fait — Plan 26 : OVW-C C5 — table des endpoints (tri + ligne d'agrégat) (livré 2026-12-19)

**Contexte** : **dernier morceau de la série OVW-C** (C1 = plan 21, hiérarchie = plan 22,
C2 = plan 23, C3 = plan 24, C4 = plan 25). C5 = enrichissement **add-only** du widget
existant `table` (v5) : tri par colonne sur les 13 colonnes + ligne d'agrégat en pied.
Plan : `26-ovw-c5-table-endpoints.md`. **Série OVW-C COMPLÈTE.**

**Livré** (2 chantiers code + docs) :
- **26.1 shared** (`6686dca`) : module pur NEUF `endpoint-table.ts` —
  `buildEndpointTableModel(eps, opts)` : lignes null-safe (endpoint sans snapshot →
  « — », état error/nodata/label santé), tri 13 clés avec **null toujours en dernier**
  sans inversion + départage par nom, rang état nominal→error ; **agrégats** (sommes
  nœuds/VMs, moyennes CPU/RAM/disque/ratios/scores, pire risque non-na) sur TOUTES les
  lignes, indépendants du tri. 10 tests → shared 1060/1060.
- **26.2 web v5** (`6686dca`) : en-têtes `SortableHead` sur les 13 colonnes (`aria-sort`,
  clavier), tri **persisté** (`useWidgetSetting('overviewV5','table')`, G1), direction
  initiale par colonne (nom A→Z, le reste « problèmes/plus d'abord »), risque triable via
  la sévérité globale du store overcommit-risk (`na`/absent → dernier), pied **tfoot
  « Agrégat — N clusters »** (sommes/moyennes/pire risque badge) ; `ratioCell` null-safe.

**Décisions (actées 2026-12-19)** : D1 = colonne « couverture backup » **reportée**
(aucun champ backup par endpoint dans le snapshot WS — les types BackupJob/BackupFile
appartiennent au plugin backups via API séparée ; l'ajouter briserait le « zéro API » ou
exigerait un champ poller = chantier serveur distinct) ; D2 = édition en place du corps
local (helpers partagés) ; D3 = cellule État de l'agrégat = « N clusters ».

**Recette** : shared 1060/1060, web 27/27, server 1050/1050 ; typecheck + builds OK ;
E2E Playwright labo : 13 en-têtes triables, agrégat 2 clusters (3/3, 7/11, ×1.6/×0.9/×0.6,
Modéré, 88, 85), tri Health Score + CPU (desc + ordre des lignes), persistance après
reload, 0 erreur console ; docs notices FR/EN (§10) + skills + MASTER.

## ✅ Fait — Plan 25 : OVW-C C4 — alertes groupées par cluster (livré 2026-12-19)

**Contexte** : suite OVW-C (C1 = plan 21, hiérarchie = plan 22, C2 = plan 23, C3 = plan
24). C4 = enrichissement **add-only** du widget existant `alerts` (v5) : groupement par
cluster repliable, filtre sévérité + cluster, compteurs par groupe, limite d'affichage
avec « voir tout » → timeline. Plan : `25-ovw-c4-alertes-groupes.md`.

**Livré** (2 chantiers code + docs) :
- **25.1 shared** (`81f65e1`) : module pur NEUF `alert-groups.ts` — `buildAlertGroups(eps,
  opts)` : sections par identifiant (OVW-A3), compteurs crit/warn/total + santé **avant
  filtre sévérité** (l'en-tête décrit le cluster), totaux modèle **après filtre cluster**
  (ce que le segment compte), tri crit>warn puis id (déterministe — `Alert` ne porte pas
  d'horodatage), groupes vidés omis. 8 tests → shared 1050/1050.
- **25.2 web v5** (`81f65e1`) : composant `alerts-groups-card.tsx` — sections repliables
  (chevron + pastille santé + nom + badges compteurs), segment sévérité « Toutes/Crit/
  Warn » avec compteurs globaux, sélecteur cluster dans le périmètre, limite 5
  alertes/groupe + « Voir tout (N) » → `/timeline` (D2), badge endpoint par ligne
  retiré (D3), filtres + repli **persistés** (G1, CSV ≤ 128 car.), états vides
  `alerts.none` / noMatch ; corps local `OverviewAlertsBody` supprimé (code mort v5).

**Décisions (actées 2026-12-19)** : D1 = **récence reportée** (`Alert` sans horodatage —
ids stables vérifiés poller ; tri crit>warn/id déterministe ; « cycle de vie d'alerte »
= chantier serveur distinct) ; D2 = limite 5 + voir-tout → timeline ; D3 = badge ligne
retiré ; D4 = filtres + repli persistés.

**Recette** : shared 1050/1050, web 27/27, server 1050/1050 ; typecheck + builds OK ;
E2E Playwright labo (**2 alertes réelles** : 1 crit « Stockage à 94,3 % » + 1 warn) :
sections + badges 1+1, segment avec compteurs (2/1/1), filtre sévérité (lignes filtrées,
en-tête inchangé), filtre cluster → noMatch, repli persisté après reload, tri crit d'abord,
0 erreur console ; docs notices FR/EN (§9) + skills + MASTER.

## ✅ Fait — Plan 24 : OVW-C C3 — carte de chaleur des nœuds (widget `nodes-heatmap`) (livré 2026-12-19)

**Contexte** : suite OVW-C (C1 = plan 21, hiérarchie = plan 22, C2 = plan 23). C3 =
**nouveau widget add-only** de la vue d'ensemble v5 : une tuile par nœud groupée par
cluster, teinte = pire sévérité, métrique au choix, survol = détail, clic = page nœud,
lisible à 100+ nœuds. Décision utilisateur D2 : « **on garde l'ancien graphique et on
crée un nouveau** » — aucun remplacement codé (matrice + cartes `ep-<id>` et G3 intacts).
Plan : `24-ovw-c3-heatmap-noeuds.md`.

**Livré** (1 chantier code + docs) :
- **24.1 web v5** (`4699b6b`) : spec catalogue `nodes-heatmap` (famille `noeuds`, 12×4 min
  6×3) après `nodes-matrix` + rangée de layout dérivée `HEAT_ROW_Y` (layouts sauvegardés
  inchangés — le merge ajoute le widget en bas pour eux) ; composant
  `nodes-heatmap-card.tsx` : sections par cluster (pastille santé + nom + n/total), tuiles
  fixes en `flex-wrap` + conteneur scrollable, teinte = **pire sévérité tous facteurs**
  (D1 : hors ligne crit, maintenance warn + icône clé D3, sinon pire des `usageSeverity`
  CPU/RAM/disque), métrique affichée au choix (CPU/RAM/Disque) **persistée**
  (`useWidgetSetting`, G1), survol = détail complet (`title` + `aria-label`), clic → page
  nœud ; réemploie `buildNodeMatrixModel` (plan 23) — **zéro nouveau module shared** ;
  helper pur `heatmapTone` + 4 tests (web 27/27) ; catalogue.test 21→22 specs ; i18n
  FR/EN `overview.nodesHeatmap.*`.

**Décisions utilisateur (actées 2026-12-19)** : D1 = couleur **pire sévérité tous
facteurs**, D2 = widget nouveau ajouté sans remplacer l'existant, D3 = maintenance
**warn + clé à molette**.

**Recette** : shared 1042/1042, web 27/27, server 1050/1050 ; typecheck + builds OK ;
E2E Playwright labo : tuiles + liens nœud, détail au survol, sélecteur métrique (valeur
affichée qui suit), persistance après reload, sections par cluster, 0 erreur console ;
docs notices FR/EN (§8) + skills + MASTER.

## ✅ Fait — Plan 23 : OVW-C C2 — matrice des nœuds (groupes repliables, tri, recherche, filtre) (livré 2026-12-19)

**Contexte** : suite de la série OVW-C (C1 = plan 21 périmètre global, hiérarchie
physique = plan 22). C2 = enrichissement **add-only** du widget existant
`nodes-matrix` (v5) : groupes **repliables par cluster** avec en-tête agrégé, tri par
colonne, recherche, filtre « alertes / hors ligne », état persisté. v1–v4 gelées (la v4
a sa propre copie de `node-matrix-card.tsx` — intacte). Plan :
`23-ovw-c2-matrice-noeuds.md`.

**Livré** (2 chantiers code + docs) :
- **23.1 shared** (`46aba3a`) : module pur NEUF `node-matrix.ts` —
  `buildNodeMatrixModel(eps, opts)` : groupes par **identifiant** d'endpoint (OVW-A3),
  en-tête agrégé (n/total, CPU/RAM moyens des nœuds **en ligne**, compteur d'alertes,
  santé = pire sévérité), recherche (sous-chaîne insensible à la casse), filtre
  `alertsOnly` (sévérité != ok OU hors ligne), tri **dans** les groupes (D1 — clusters
  jamais aplatés) ; valeurs null (hors ligne) toujours en dernier ; départage par nom =
  déterminisme ; agrégats calculés **avant** filtres (l'en-tête décrit le cluster, les
  lignes la vue filtrée) ; groupes vidés omis. 15 tests vitest → shared 1042/1042.
- **23.2 web v5** (`46aba3a`) : en-têtes de groupe repliables (chevron + pastille santé +
  agrégats + badge alertes, `aria-expanded`), état replié **persisté** en CSV d'ids
  (D2 — limite 128 car. → dégradation gracieuse), tri par colonne via `SortableHead`
  (socle S5, `aria-sort`, clavier ; état tri persisté ; direction initiale : nom A→Z,
  usage/état « problèmes d'abord »), recherche **transitoire**, filtre alertes persisté
  (`aria-pressed`), colonne « Cluster » **conservée par ligne** (D3) ; tendances 7 j,
  teintes `usageSeverity`, badges HA/maintenance, clic → page nœud conservés (add-only
  strict). i18n FR/EN `overview.nodesMatrix.v2.*` (parité testée).

**Décisions utilisateur (actées 2026-12-19)** : D1 = tri **dans les groupes** (clusters
restent des sections repliables), D2 = groupes repliés **persistés** (CSV ≤ 128 car.),
D3 = colonne « Cluster » **conservée** (en-tête de groupe ET par ligne).

**Recette** : shared 1042/1042, web 23/23, server 1050/1050 ; typecheck + builds OK ;
E2E Playwright labo : en-têtes de groupe + agrégats, tri dans les groupes (`aria-sort` +
ordre des lignes vérifiés), recherche, filtre alertes (+ état no-match), **persistance
tri + groupes repliés après reload**, 0 erreur console ; docs notices FR/EN (§7) +
skills + MASTER.

## ✅ Fait — Plan 22 : hiérarchie physique cluster → site → bâtiment → salle → nœud (livré 2026-12-19)

**Contexte** : aligner la carte des sites (`sites-map`) sur le modèle du plan 21 et
visualiser la hiérarchie **cluster → site → bâtiment → salle → nœud** sur l'overview
**et** la page cluster. Principe : **on ajoute, on ne supprime rien** ; v1–v4 gelées ;
trois rendus consommant un **modèle pur shared unique** (`buildSitesMapAligned`).
Plan : `22-sites-map-alignement-plan21.md`.

**Livré** (4 chantiers code + docs) :
- **22.1 shared** (`b67bc0c`) : `buildSitesMapAligned(endpoints, meta, pra?)` + types
  add-only (`SitesMapRoom/Building/SiteAligned/ModelAligned`) — hiérarchie via
  `topologySituation` (réemploi), absorption PRA croisée **par ensemble de nœuds** du
  bâtiment, agrégat site = **pire bâtiment** (conservateur), `sharedWith`/`sharedSites`
  via `sharedSitesByTopology` (risque corrélé), endpoint **sans topologie → blocs plats**
  depuis les sites PRA (repli sites.json — historique conservé), `buildSitesMap`
  **inchangé** (garde v4). Tests shared 1027/1027 (+11).
- **22.2 web overview** (`acb6223`) : `SitesMapBody` v5 aligné — **un bloc séparé par
  cluster**, site → bâtiment → **box salle avec nœud(s) dedans** (tuiles cliquables →
  page nœud), badges PRA cluster/site/bâtiment, risque corrélé (badge « Partagé » +
  infobulle + ligne de synthèse — décision D2), suit le **périmètre global** (D1).
- **22.3 web page cluster** (`9726439`) : widget add-only `cluster-schema` — **diagramme
  SVG arborescent** (layout maison déterministe, connecteurs Bézier) + **métriques
  option 1** (pastilles santé, comptes, absorption PRA), tuiles nœud cliquables ; ajouté
  au catalogue `endpointViewV5` **et** à `ENDPOINT_DEFAULT_LAYOUT`.
- **22.4 web magasin** (`2b0e357`) : widget `topology-tree` (`defaultInLibrary`) —
  explorateur repliable avec **indentation renforcée 24 px/niveau + guides verticaux**
  (demande utilisateur), métriques par niveau (comptes, PRA, **CPU/RAM des nœuds**).
  Catalogue overview 20→21 specs.

**Décisions utilisateur** : option 1 en overview (box salle + nœud dedans, blocs par
cluster), option 3 + métriques en page cluster, option 2 au magasin (indentation
renforcée) ; emplacement « les deux » ; D1 (périmètre global) et D2 (badge + synthèse)
= recommandations confirmées.

**Recette** : shared 1027/1027, web 23/23, server 1050/1050 ; typecheck + builds OK ;
E2E Playwright labo (topologie SITE_A/BATIMENT_A/SALLE_A + SITE_B/DATACENTER/SALLE_1
déclarée le 19/12) : hiérarchie complète sur les 3 rendus, 0 erreur console ; docs
notices FR/EN (§6) + skill.

## ✅ Fait — Plan 21 : périmètre global, PRA par cluster, carte physique (livré 2026-12-19)

**Contexte** : production multi-clusters + autres environnements — périmètre global
applicable à toute la vue d'ensemble, PRA « sur le cluster lui-même » (cas du
serveur backup partagé), carte de situation physique par cluster
(site/bâtiment/salle). Principe transverse : **on ajoute, on ne supprime rien** ;
v1–v4 gelées. Plan : `21-ovw-c-scope-pra-carte.md`.

**Livré** (5 chantiers) :
- **21.1 shared+server** (`770bd63`) : `OverviewScope` + résolveur pur
  (facettes clusters/sites/env, jamais inventer), sérialisation URL `?scope=`,
  `topologySituation` (site→bâtiment→salle), `sharedBackupRisk` + parts backup ;
  clusters.json add-only `env` + `serves`/`shares` (validation des ids) ; poller :
  `endpointMeta` + `backupResources` poussés en WS.
- **21.2 web** (`ee78fe1`) : `ScopeBar` (clusters multi + site + env + reset +
  avertissement ids inconnus), règle URL > mémorisé > « tous », persistance
  add-only `PageConfig.scope` (survit à merge/remove/add), propagation à TOUS les
  widgets (KPIs, matrice, alertes, table, CVE, `ep-<id>`, widgets Telegraf via
  `matchNodeRef`, tâches) ; sélecteur d'en-tête + `globalPra` CONSERVÉS.
- **21.4 web** (`e000e5b`) : carte `physical-map` (site→bâtiment→salle, groupes
  repliables, bucket non-mappés, clic → page nœud) ; catalogue 18→19 specs.
- **21.3 web** (`8299247`) : PRA sous périmètre = PRA du cluster scopé (badge « PRA
  du cluster »), sinon globalPra « Parc entier » (conservé).
- **21.5 web** (`28074a0`) : widget `vms-by-tag` (facet tag au niveau VM —
  décision D2 ; source inventaire, tags absents du snapshot VM) ; famille
  bibliothèque `vms` ; catalogue 19→20.

**Décisions utilisateur** : backup = serveur externe multi-clusters (parts
déclarées en config) ; facet tag écartée du filtre physique (tags = niveau VM) ;
clusters multi ; add-only strict ; facet `env` oui.

**Recette** : shared 1016/1016 (+26 tests plan 21), web 23/23, server 1050/1050 ;
typecheck + builds OK ; E2E Playwright (scope → URL/KPIs/table, reload mémorisé,
reset, carte physique, PRA scopé, vms-by-tag, 0 erreur console) ; docs DEPLOY §6.2
+ notices FR/EN + skill.

## ⏳ Suivi des tâches (GitHub)

Le **backlog et le suivi des tâches** sont désormais dans les **issues GitHub**
(`github.com/prox4u/prox4u`) — les fichiers `*.md` ne font plus de tracking.
Les sections « ✅ Fait » ci-dessus conservent l'historique des livraisons ; le détail
de référence (ProxMenux, Telegraf) est dans les skills (`monitoring-proxmenux`, `audit`,
`node-sensors`, `centreon-nsca`).

> **Tracker GitHub** (repo public `prox4u/prox4u`, créé 2026-11-19) : les tâches ci-dessous sont tracées en issues — **#1 Alarmes & Centreon (validation) (clôturée 2026-11-27 — E2E central réel : passe UI Playwright 13/13 + check sécurité, sans CLAPI)** · **#2 Gestion des utilisateurs (clôturée 2026-11-20 — validation + journal d'audit + import/export)** · #3 P1 quorum (clôturée) · **#4 P0 règles d'alarme capteurs (clôturée 2026-11-27 — SMART / température / systemd / ZFS, seuil effectif perso ≤ firmware)** · **#5 P2 moteur d'alarmes v2 (clôturée 2026-11-27 — hystérésis / suppression / ack)** · #6 P3 audit best-practices (Phase 1 livrée) · **#7 P5 certificats + NTP (clôturée 2026-11-28 — 2 checks d'audit P5 : `certificate_expiry` (sonde TLS du certificat présenté, expiré/<7 j → crit, <30 j → warn) + `time_synchronisation` (drift horloge via header Date des réponses API, +500 ms correction, ≥5 s → crit, ≥1 s → warn) ; sondes dégradées (échec → silencieux), seuils `audit.json` hot-reload, 19 checks au total, tests 492 shared + 515 server + E2E drift réel ≈2,5 s)** · #8 Phase 1B (Ceph + PBS + événements — **PBS livré 2026-12-12** via #70/#71/#72 + taille par guest sans issue ; dispo/événements + détail nœud livrés par lots existants ; reste : Ceph + mock PBS industrialisé — issue mise à jour 2026-12-12) · **#9 Phase 3 (opérations VM) (clôturée 2026-12-10 — décision utilisateur : Prox4u RESTE en lecture seule, les opérations (console/power/snapshot/migration) passent par l'UI PVE — auth/ACL/audit PVE préservés, token `Prox4uReader` inchangé ; options écartées : realm auth PVE + console noVNC embarquée (analyse sécurité dans la section vm-inventory §Roadmap))** · #10 décisions utilisateur · **#11 PRA multi-sites (clôturée 2026-11-22 — code livré + `sites.json` documentée via `sites.example.json` + guide `DEPLOY.md` §6)** · **#14 InfluxDB Enterprise (stratégique)** · **#15 InfluxDB export Parquet (clôturée 2026-11-27)** · **#16 InfluxDB affichage Version + Rétention (clôturée 2026-11-27)** · **#17 InfluxDB vérifs/tests restants (clôturée 2026-11-27 — P2 vue 1 an validé partiellement + influxAlerts)** · **#18 InfluxDB sharding multi-endpoints (stratégique) (clôturée 2026-11-28 — Phase 0 « dormant » livrée : code complet (routeur + écritures routées + lectures fan-out + consolidator/archiver per-client + santé `/influxdb` + `?shard=` + admin UI/API), zéro changement sans shard configuré, tests 506 + E2E ; décision : Enterprise d'abord (#14) — code dormant reste disponible, réactivation = Phase 1 seule (instances par endpoint + reconfig Telegraf par nœud + migration historique))** · **#19 InfluxDB P3 calculateur de dimensionnement (clôturée 2026-11-27)** · **#20 centreon-nsca suppression service Centreon à la suppression d'une règle (clôturée 2026-11-28 — cohérence Prox4u↔Centreon : service supprimé AVANT la règle, état « suppression en attente » + réessai auto, filtre `filter[name]`, E2E 3 cas + UI 5/5)** · **#21 centreon-nsca gestion des orphelins d'hôtes Centreon (clôturée 2026-11-28 — `managedHosts` + 3 garde-fous + suppression hôte orpheline + balayage périodique `orphanSweepMinutes`, E2E 25/25 + UI 6/6)** · **#23 déploiement git-only (clôturée 2026-12-03 — 3 fichiers source ignorés par `.gitignore` `data/` (→ `/data/`) + kit autonome : `25-build.sh`, `up.sh` en dist, units templatés, `--write-clusters`, `verify-fresh-clone.sh` 100 % vert)** · **#24 10-proxmox-token.sh reprise des modifications production (clôturée 2026-12-03 — rôles `PVEAuditor` + `Prox4uAgent` (remplace `ManagerReader`), user `prox4u@pve`, `PVE_TOKEN_VALUE` (re-validation sans rotation), `PVE_URL`/`PVE_ENDPOINT_ID`/`PVE_ENDPOINT_NAME`, parsing JSON robuste, auto-test renforcé (validation `get-fsinfo`), bloc `clusters.json` prêt à coller auto-détecté, `--write-clusters` conservé, docs FR/EN ; pas de migration des comptes `manager@pve` existants, pas de E2E labo)** · **#25 reprise des améliorations production : préflights toolchain + §Dépannage pnpm/corepack (clôturée 2026-12-03 — préflight node/npx `up.sh`, npx `server.sh`, pnpm `20-package-release.sh`, DEPLOY.md/en §9 « Dépannage pnpm / corepack » ; découvertes lors de la sync prod 2026-12-03 — 13 fichiers modifiés localement par la session prod du 2026-11-30, prod mise à jour `7410124`→`71cb03b` + build OK)** · **#26 60-telegraf-nodes.sh : kit autonome (.deb telegraf local) + robustesse nœuds sans internet (clôturée 2026-12-03 — .deb 85 Mo commité dans `deploiement/packages/` (aucun Depends → `dpkg -i` sans internet), détection .deb local (`TELEGRAF_DEB`/à côté/`packages/`) avec dépôt InfluxData en repli, fail-fast `curl --max-time 5 $INFLUX_URL/health` avant apt/config/service, `--max-time 60` sur les curls GPG, 30-env-setup.sh pose le défaut `INFLUX_URL` de 60 depuis `INFLUX_LAN_BIND` (idempotent), docs FR/EN §10 ; découvertes lors du déploiement prod VM-REC-46 — nœud PVE internet lent (hang clé GPG) + défaut INFLUX_URL labo)** · **#27 InfluxDB : logguer le motif d'échec d'écriture dans le flush (clôturée 2026-12-03 — `catch (err)` + `errMsg` dans les `logDrop` du flush (throttlés 60 s) ; a révélé la cause racine des écritures 400 prod → #28)** · **#28 InfluxDB : écritures 400 — un tag se termine par un antislash (vm_fs) (clôturée 2026-12-03 — quirk InfluxDB 3 Core « may not end with a backslash » ; `escapeTag()` retire les antislashs de fin (`C:\` → `C:`), test unitaire, validé prod : file vidée 0, 0 abandonnée, 15261 flushées, En ligne 25 ms ; suivi non bloquant : schéma `smart_device` prod différent (`No field named reallocated_sectors_count`))** · **#29 SMART : requêtes robustes au schéma smart_device (clôturée 2026-12-03 — helper `querySmartDevice` (try full → retry base sur « No field named ») dans les requêtes audit + nodesensors ; l'app fonctionne avec le schéma prod « résumé de santé » (`healthOk === false` = CRIT), pas de redéploiement Telegraf ; tests 50/50 influx+data + 17/17 poller)** · **#30 sensors : requêtes robustes au schéma (clôturée 2026-12-03 — helper renommé `querySchemaTolerant`, appliqué à la requête sensors (`fan_input`/`in_input` absents prod — matériel sans ventilo/tension) ; audit schéma complet : seules `smart_device` + `sensors` décalées ; validé prod : températures visibles en UI)** · **#31 Topologie physique clusters.json + PRA dérivée (clôturée 2026-12-03 — `topology.nodes[] {name,site,batiment,salle}` par endpoint, `sitesFromTopology` (groupement site+bâtiment, même bâtiment → `na`), `10-proxmox-token.sh` émet le JSON complet (nœuds auto-détectés + saisie localisation, env non interactif), `sites.json` en repli legacy, docs FR/EN ; tests 506 shared + 533 server)** · **#32 mots-clés clusters.json + avertissement démarrage (clôturée 2026-12-03 — template `clusters.example.json` avec `SITE_A_CHANGER`/`BATIMENT_A_CHANGER`/`SALLE_A_CHANGER` ; warning au démarrage (`buildEndpoints`, regex `/a_changer/i`) si non remplis, sinon tous les nœuds groupés sous un seul site → PRA `na` silencieuse ; docs FR/EN)** · **#33 failover cold-start : URL API par nœud (clôturée 2026-12-03 — `topology.nodes[].url?` (optionnel, après `name`) ; `topologyNodeUrls` + init constructeur + merge `getNodes` → bascule possible dès le boot même si le nœud primaire est HS (cold-start) ; `10-proxmox-token.sh` émet l'`url` (IP de `/cluster/resources` via python3) ; docs FR/EN ; tests 506 shared + 540 server)** · **#34 saisie topologie interactive : défaut A_CHANGER affiché (clôturée 2026-12-03 — le prompt affiche `Site [SITE_A_CHANGER]` / `Bâtiment [BATIMENT_A_CHANGER]` / `Salle [SALLE_A_CHANGER]` ; validé à vide → mot-clé écrit → avertissement de démarrage #32, modifiable par la suite dans `clusters.json` ; branche « par nœud » : 1er nœud = mot-clé, suivants héritent de la valeur saisie ; docs FR/EN + skill operations)** · **#35 Intégrité cryptographique du journal d'audit admin (clôturée 2026-12-11 — piste F1 du backlog « reprise PegaProx » : HMAC-SHA256 par ligne autonome + chaînage `seq`/`prev` (GENESIS) + ancre signée `admin-audit.anchor.json`, fail-open via `AUDIT_HMAC_KEY`, `GET /api/admin/audit/verify` + bouton « Vérifier l'intégrité », commit `d50ad71` ; issue recréée depuis Gitea #15 — espaces de numérotation séparés)** · **#36 Drag-to-zoom ECharts (clôturée 2026-12-11 — piste G1 : dataZoom inside+slider injecté par le hook partagé `use-echart.ts` sur tous les graphiques à axe x, préservation du zoom, grid.bottom relevé, slider thème-aware, commit `0b718df` ; **correctif clignotement `5d87c91`** : updates live en fusion — slider préservé — notMerge réservé aux changements de structure)** · **#37 Sélecteur d'échelle de temps dans l'en-tête des widgets (clôturée 2026-12-11 — l'overlay masquait la légende ; `RangeSelectorInline` dans le slot `extra` pour hypervision_v4 + vm-view_v4 + influxdb, état remonté par métrique sur `ResourceChartBody`, garde-fous wrap min-w-[150px] sur cartes étroites, legacy intactes, commit `b3b67bf`)** · **#38 Clignotement graphiques 2-3 s (clôturée 2026-12-11 — re-fetch à chaque render (fetcher inline dans les deps de `useTfFetch`) + `opacity-50` pendant re-fetch ; fetcher en ref + retrait de l'assombrissement, commit `f54fad3`)** · **#39 Slider dataZoom plus haut 16 → 26 px (clôturée 2026-12-11 — bande occupée 20 → 30 px + ZOOM_RESERVE 38 → 48 px, hook partagé use-echart.ts → tous les graphiques, commit `85e6969`)** · **#40 Tooltips date/heure complète (clôturée 2026-12-11 — en-tête jj/mm/aaaa hh:mm:ss au lieu du timestamp unix brut, helpers fullTimeLabel/axisTooltipFormatter + flag fullTimeHeader opt-in → legacy v2/v3 inchangés, commit `ac7d127`)** · **#41 G2 lignes de seuils warn/crit markLine (clôturée 2026-12-11 — pointillés ambre/rouge « warn N % »/« crit N % » dérivés de overcommit.json, opt-in thresholdLines → legacy inchangés, rootfs gagne les bandes, commit `3b27e45`)** · **#42 Onglet admin « Seuils d'usage » (clôturée 2026-12-11 — édition de overcommit.json par formulaire COMPLET : GET/PUT /api/admin/overcommit, validation zod + écriture atomique + rechargement immédiat poussé en WS + audit HMAC, 4 tests vitest, i18n FR/EN, commit `baf62a6`)** · **#43 Garde-fous de projection de capacité (clôturée 2026-12-11 — R² ≥ 0.5 + pente ≥ 1 %/j relative, champ `reliable`, badge « projection non fiable » UI v4, garde-fou global poller/serveur → legacy en bénéficient sans changement de code, 9 tests shared, commit `a85cc01`)** · **#44 PSI par VM (clôturée 2026-12-11 — pressions CPU/mémoire/I/O dans le détail VM : champs `pressure*` du status PVE QEMU+LXC, réchauffage background poller TTL 60 s, `VmSummary.pressure` → snapshot WS + /api/vm-config, widget Résumé « Pression (PSI) » vm-view_v4 avec sévérité warn/crit, parseVmPressure/psiSeverity shared testés, commit `fce1f3f`)** · **#45 Bannières in-app — annonces admin (clôturée 2026-12-11 — piste G8 : store `data/announcements.json` (gitignoré, chmod 600, atomique), ciblage all/rôles/groupes + expiration + accusé de lecture requis, routes user GET /api/announcements + POST ack, CRUD admin `/api/admin/announcements` (zod + audit HMAC), bannière globale AppShell (refresh 5 min, FR/EN repli croisé, « Compris »/fermeture locale), onglet admin « Annonces », i18n FR/EN, 13 tests serveur, E2E création→bannière→ack→suppression, commit `c120f22`)** · **#46 Canaux webhook d'alarmes (clôturée 2026-12-11 — piste A1 : module générique `modules/notify/` (store `data/notify-channels.json`, CRUD admin zod + audit HMAC, URL masquée), payloads Slack/Discord/Teams/ntfy(JSON)/générique avec couleur par sévérité, garde SSRF (isPrivateIp + opt-in `allowPrivate`) + pinning IP + retries, routage par règle `AlarmRule.notifyChannels`, fan-out engine aux seules transitions alarme/récupération, onglet admin « Notifications » + multi-select formulaire de règle, i18n FR/EN, 17 shared + 23 notify + 31 engine tests, E2E receiver local, commit `4c48e87`)** · **#47 Règles d'événements A3 lot 1 (clôturée 2026-12-11 — piste A3 : 3 métriques événementielles `task_failed` (vm/nœud — tâches PVE en échec sur fenêtre figée 1 h, cache poller 60 s ; **correctif `8ff14c9`** : contrat réel PVE 9.1 sondé au labo — `GET /cluster/tasks` n'accepte AUCUN paramètre (`?start=` → 400 silencieux → comptait jamais), échec = `endtime` renseigné + `status ≠ 'OK'` (message d'erreur brut, pas le littéral « FAILED »), `id` = vmid en chaîne, fetch complet + filtrage client), `replication_stale` (nœud — âge max des jobs de réplication, sentinelle « âge infini » si job en erreur/jamais exécuté, cache audit 5 min réutilisé) + `clock_drift` (nœud — drift du constat d'audit `time_synchronisation`, zéro fetch) ; sémantique fire-once/clear-once par comptage fenêtré 1/0 (machine à états existante : hystérésis/suppression/ack/fan-out webhook A1 inchangés) ; shared purs testés `filterFailedTasks`/`replicationStaleValue`/`clockDriftValue` + type `PveTaskInfo` + `EVENT_METRICS`/`isEventMetric` ; `getTasks()` dans prox4u-client/DataSource/mock ; getters publics `Poller.getEndpointTasks`/`getEndpointReplications` ; VM_METRICS/NODE_METRICS étendues (formulaire via GET /api/alarms) ; i18n FR/EN ; 16 tests shared + 5 engine (A3) + 152 centreonnsca/notify ; E2E réel : règle `clock_drift` sur nœud proxmox → état warn (drift 0,3 s mesuré) + trame NSCA acceptée par le Centreon labo → restauration seuils audit → récupération (clear-once validé), commit `d9e5b54` + correctif contrat PVE 9.1 `8ff14c9`, E2E `task_failed=0` heartbeat validé)** · **#48 Backups PVE natifs vzdump (clôturée 2026-12-11 — piste B1 : décisions utilisateur = lot 1+2 ensemble, source HYBRIDE fichiers+tâches, RPO = seuil de la règle d'alarme (aucun fichier de config dédié). Collecte poller `getEndpointBackups` cache 15 min/endpoint : `GET /cluster/backup` (jobs) + `GET /storage` (définitions légères — piège PVE 9.1 : `content`/`nodes` en ChaîNE CSV pas tableaux, helper `csvList`) → `GET /nodes/{n}/storage/{s}/content?content=backup` par nœud exposant (dédup volid pour stockages partagés) + tâches vzdump (cache 60 s A3 réutilisé) + guests (`st.lastVms`, templates exclus, VM arrêtées incluses) ; posture CONSERVATRICE : datastore backup illisible / endpoint down → `null` (pas d'échantillon plutôt que fausse alarme RPO), mis en cache aussi. Shared purs `backups.ts` : `parseBackupVmid` (vzdump + PBS best-effort `[:/]vm/<id>/`), `jobCoversGuest` (vmid/all/pool), `backupGuestStates`, `backupAgeValue` (sentinelle `BACKUP_AGE_SENTINEL_HOURS` 1e6 h si jamais backupé), `backupCoverageValue` ; types `PveBackupJob`/`PveBackupFile`. 2 métriques événementielles A3 : `backup_age` (vm — âge h du dernier fichier, seuil = RPO) + `backup_coverage` (nœud+cluster — nb guests sans fichier, templates exclus), fire-once/clear-once. Route `GET /api/backups` (module serveur `backups/`, tous endpoints en parallèle, `backupSummary` pur). Page `/backups` (plugin web `backups`, menu order 55, icône DatabaseBackup) : sélecteur endpoint, 6 KPIs, table guests tri/recherche + table jobs + export CSV `;`, âge colorisé. Module catalogue `DEFAULT_MODULES` += backups. i18n FR/EN (~50 clés backups.* + 2 alarm.metric). Doc bilingue FR/EN (notice plugin docs, 10ᵉ module). Tests : 16 shared backups + 5 routes + 4 engine + catalogue auth += backups → 620 shared + 665 server verts. E2E réel : UI Playwright (page /backups rendue, 8 VMs « Jamais » crit, jobs vides, switch endpoint ClusterProxmox) + 2 alarmes RÉELLES déclenchées (labo sans backup = état légitime) : `backup_coverage` nœud proxmox > 0 → warn « = 8 (seuil 0) » + `backup_age` VM 100 > 24 → warn « = 1000000 (seuil 24) » sentinelle — trames NSCA acceptées par le Centreon labo, cleanup règles+services+hôtes validé. Récupération couverte par tests unitaires (token lecture seule → pas de vzdump déclenchable)** · · **#49 Timeline unifiée C1 (clôturée 2026-12-11 — piste C1 « flight recorder » : décisions utilisateur = store JSONL borné `data/timeline-events.jsonl` (50 000 lignes / 30 j) pour les seuls kinds NON reconstruables (transitions d'alarmes fire/clear + flips up/down nœuds), tâches PVE relues EN LIVE (cache poller 60 s, zéro duplication), audit admin admin UNIQUEMENT (lecture live du journal HMAC), plugin dédié `timeline`. Shared purs `timeline.ts` : `timelineTaskEvent` (t = endtime ?? starttime, vmid depuis id numérique), `timelineAdminEvent` (périmètre global endpointId ''), `timelineFilterEvents` (périmètre + kinds + fenêtre ; le filtre endpoint EXCLUT les événements globaux admin), `timelineSortDesc`, `timelineNearby` (corrélation ±10 min plafond 120, deux pointeurs O(n), PRÉSERVE l'ordre d'entrée). Store serveur `core/timeline-store.ts` `TimelineEventStore` : append-only chmod 600, compaction atomique tous les 500 appends (double cap lignes+âge), `list()` clampe âge 30 j + slice maxLines, jamais d'exception. Hooks : `AlarmEngine.sendAndRecord` (9ᵉ ctor arg `timeline`, param `sample {value, threshold}`) archive chaque transition RÉELLE (jamais heartbeat) ; poller `recordNodeFlips` (map `nodeOnlineSeen`, premier tick = pas de flip fictif, endpoint down = pas d'observation). Route `GET /api/timeline` (module `timeline/`) : fusion 3 sources + filtres endpoint/nœud/vmid/kinds/fenêtre (défaut 24 h, clamp 30 j) + pagination 200/1000 + corrélation sur l'ensemble filtré. Page `/timeline` (plugin web, menu order 65, icône Activity) : sélecteur endpoint (snapshot WS), filtres nœud/VMID/chips kinds/période 24h-7d-30j, liste triée desc avec icônes+couleurs par kind/sévérité, badge « N proches » (tooltip ±10 min), « Charger plus ». Module catalogue `DEFAULT_MODULES` += timeline. i18n FR/EN (~35 clés timeline.*). Doc bilingue FR/EN (11ᵉ notice docs). Tests : 14 shared timeline + 7 store + 7 routes + 2 engine (transition archivée / heartbeat PAS archivé) → 634 shared + 681 server verts. E2E réel : règle temporaire `backup_coverage` (labo 0 backup = état légitime) → transition ok→warn (8/threshold 2) archivée + rendue dans l'UI Playwright (4 kinds de lignes, 49 badges nearby, admin visible test-admin) ; admin-only validé test-user (`adminVisible: false`, 0 ligne admin) ; cleanup règle (service+hôte Centreon supprimés) + purge store + relogin. **Pièges corrigés en route** : (1) React #185 — `useDashboard((s) => s.multi?.endpoints ?? [])` = nouvelle référence à chaque appel → boucle infinie ; pattern établi = `useMulti()` + `useMemo` (cf. topbar) ; (2) `task_failed` fenêtre 1 h → tâche FAILED du labo à J-0,14 ne déclenche PAS → E2E basculé sur `backup_coverage` ; (3) serveur sous **systemd `prox4u.service`** (restart auto) — le pattern kill+nohup laisse un service qui repend le port ; tuer le process suffit (systemd relance avec le nouveau dist) ; `systemctl restart` exige sudo ; (4) `grep -v` sur fichier dont TOUTES les lignes matchent → exit 1 → chaîne `&&` interrompue (purge fait via python)** · · **#50 Dérive de configuration D1 (clôturée 2026-12-11 — piste D1 « config drift » : décisions utilisateur = (1) baseline AUTO-PREMIÈRE + reset admin (« Définir comme baseline »), (2) périmètre lot 1 = les 8 catégories (spec PegaProx complète), (3) alerte = métrique événementielle `config_drift`, (4) plugin dédié `drift`. Endpoints PVE 9.1 vérifiés au labo avant implémentation. Shared purs `config-drift.ts` (19 tests) : `driftNormalize` (clés volatiles retirées récursivement — `digest`/`state`/`pos`/`version`, listes triées par clé stable par catégorie : ha `sid`, acl `path+ugid+roleid+type`, backup `id`, storage `storage`, sinon JSON ; objets map triés par vmid numérique), `driftNormalizeSnapshot`, `driftDiffSnapshots` (walk profond → `{path, op, before, after}`, queues de listes = added/removed, clés présentes d'un seul côté = added/removed, attribution nœud des diffs `vm.*` via vmid→node), `driftCountByCategory`, constantes DRIFT_* (6 h / 500 diffs / 30 j). Sécrets hachés côté serveur `driftRedactSecrets` (SHA-256, clés /pass|secret|crypt|token|private|^keys?$|_key$|key$/i) AVANT normalisation — jamais de clair au repos. Collecte `modules/configdrift/collect.ts` : config VM (`getVmConfig` par guest `st.lastVms`), `getStorageDefs`, SDN zones+controllers, `/cluster/options`, firewall rules+options, `/cluster/ha/resources`, `getBackupJobs`, `/access/acl` — via nouveau getter `DataSource.getPveJson(path)` (null si échec, POSTURE CONSERVATRICE : catégorie en échec OMITTE du snapshot, jamais tableau vide = « tout supprimé » ; snapshot entièrement vide → null → pas d'écrasement). Store `core/config-drift-store.ts` : un fichier par endpoint `data/config-drift/<id>.json` (chmod 600, atomique, bornage 500 + purgeAged 30 j, jamais d'exception — 6 tests). Poller `driftTick` (6 h, fire-and-forget après poll réussi, premier tick = baseline auto) + `getEndpointDrift(endpointId, node?)` + `resetDriftBaseline`. Moteur : métrique `config_drift` (NODE_METRICS + CLUSTER_METRICS, fire-once/clear-once — 2 tests engine). Routes `GET /api/config-drift[?endpoint=]` (session) + `POST /api/admin/config-drift/baseline` (admin + audit HMAC `config-drift.baseline` — 6 tests). Module catalogue `DEFAULT_MODULES` += drift. Page `/drift` (plugin web, menu order 70, icône FileDiff) : sélecteur endpoint, KPIs baseline/snapshot, chips catégories filtrantes, table diffs (op colorisé +/−/~, path monospace, before→after tronqués, nœud), bouton admin baseline avec confirm. i18n FR/EN (~25 clés drift.*). Doc bilingue FR/EN (12ᵉ notice docs). Tests : 653 shared + 695 server verts. E2E réel : baseline auto posée aux 2 endpoints (7 catégories, `backup` omis = 0 job légitime) ; injection de 2 diffs factices (dc.keyboard fr→en, vm.101.cores 4→8 node proxmox) → API counts corrects ; règle temporaire `config_drift` cluster > 0 → warn « = 2 » + ARCHIVÉE DANS LA TIMELINE C1 (synergie validée) ; UI Playwright /drift rendue (2 lignes, chips, bouton baseline) ; test-user → POST baseline 403 admin-required, GET visible ; cleanup : règle DELETE (service+hôte Centreon), fichier drift restauré (0 diffs), lignes timeline E2E purgées. **Piège vérifié** : la liste des règles d'alarme est `GET /api/alarms` (PAS `/api/alarms/rules` → 404 masqué en parse `rules: []`) · · **#51 Analytics coûts/énergie/right-sizing E1+E2+E3 (clôturée 2026-12-11 — lot 3 « pistes PegaProx » : décisions utilisateur = (1) E1+E2+E3 ENSEMBLE, (2) fenêtre RÉGLABLE 7/30/90 j sur consolidation InfluxDB (table agrégée `vm_metrics` bins 5 min — zéro nouvelle collecte, `quantile_cont(x, 0.95)` vérifié au labo, DuckDB), (3) taux dans `chargeback.json` (hot-reload mtime) + onglet admin « Coûts & énergie », (4) plugin dédié `costs`. Shared purs `chargeback.ts` (23 tests) : `computeVmCost` (modèle linéaire DOCUMENTÉ — CPU/RAM au prorata des HEURES ACTIVES = n échantillons × 5 min, VM arrêtée = non facturée ; stockage = Go alloués × tarif × jours/30 ; `lowData` < 12 échantillons → pas d'extrapolation), `rightSize` (verdicts typés idle/oversized_cpu/undersized_cpu/undersized_mem/oversized_mem/ok/unknown — min 24 échantillons = 2 h), `nodeAvgWatts`/`computeNodeEnergy` (W = idle + (max−idle)×cpu% + Go×W/Go ; kWh = W×PUE×h/1000 ; part « unallocated »), `csvCell`/`buildCsv` anti-injection (= + - @ préfixés, séparateur `;`). Config `ChargebackConfigStore` (`data/chargeback.json`, défauts intégrés si absent, overrides endpoint + profils nœud, écriture atomique chmod 600, audit HMAC `chargeback.update` — 6 tests). Agrégation `modules/costs/aggregate.ts` : UNE requête `GROUP BY vmid` (avg/p95/max CPU, avg/max mem, disques) + repli « No field named » ; **piège endpoint** : ni vm_metrics ni node_metrics ne portent de tag endpointId → client via `influxShards.forEndpoint()` + filtre `allowedNodes` (nœuds du snapshot — validé E2E : ProxSite1/2 exclus du endpoint proxmox) ; collision vmid inter-endpoints = limite documentée. Routes GET /api/costs (cache 5 min) + GET /api/costs/export (CSV) + GET/PUT /api/admin/chargeback (admin — 8 tests). Page `/costs` (menu order 75, icône Coins) : fenêtre 7/30/90 j, KPIs total/mois/kWh/CO₂, table ventilation € + verdict colorisé + suggestion, énergie par nœud (% unalloué), top 10, export CSV. Onglet admin : taux défauts (9 champs) + surcharges par endpoint (useMulti). Module catalogue += costs. i18n FR/EN (~45 clés costs.*). Doc bilingue (13ᵉ notice, 86 lignes). Tests : 676 shared + 716 server verts. E2E réel labo : 208,14 € / 30 j + extrapolation 231,30 € + 174,66 kWh + 142 kg CO₂ ; verdicts réels (103 AMD-IA ok, 100/102 idle, 101/107/108 low data) ; CSV export ; PUT admin pue=1.6 → audit HMAC visible + restauration défauts ; test-user → GET/PUT admin 403, GET costs ouvert ; UI Playwright /costs (9 lignes, 9 verdicts, badges low data, sections énergie/top spenders) + onglet admin (27 inputs, PUE 1.5, 2 endpoints). **Piège** : cache 5 min — un appel /api/costs fait avant le 1er tick poller met `vms: []` en cache (redémarrer ou attendre 5 min après deploy)** · · **#52 What-if / SPOF E5 (clôturée 2026-12-11 — piste E5 « simulateur de panne » clean-room : décisions utilisateur = (1) lot 1 = les 3 scénarios (`storage_failure`, `network_failure` bridge/VLAN, `pbs_failure`), (2) criticité HYBRIDE = tags PVE (poids réglables, défauts critical ×3 / important ×2) + surcharges JSON admin — priorité override > tag > défaut ×1, (3) plugin dédié `whatif` (page `/whatif`, menu order 80, icône ShieldAlert), (4) rang SPOF = classement par élément. `node_failure` NON simulé (déjà couvert par le PRA N-1). Shared purs `whatif.ts` (21 tests) : `simulateWhatIf` (moteur PUR — outcomes typés `down|moved|restarted|degraded` + raison typée + AFFIRMATION `known|calculated|assumed` pour ne jamais survendre la prédiction ; ordre de résolution storage : réplication fraîche → moved/calculated, sinon HA + datastore partagé → moved/known, sinon HA → restarted/known (averti : datastore non partagé), sinon down/assumed ; réseau : 2ᵉ carte sur autre bridge → degraded, carte unique → down), `whatIfCriticality` (priorité override JSON > tag le plus élevé > ×1), `mergeWhatIfCriticality` (fusion défauts), `rankWhatIfSpof` (classement par score décroissant, éléments sans impact en fin), `SPOF_WEIGHTS` down=3/moved=2/degraded=1/restarted=0.5/unknown=1. Store `core/whatif-criticality.ts` (`data/whatif-criticality.json` hot-reload mtime, défauts intégrés, écriture atomique chmod 600). Collecteur `modules/whatif/collect.ts` (cache 5 min/endpoint) : règles HA live (`getPveJson('/cluster/ha/resources')`, parsing tolérant `parseHaSids`), mappings VM via `getVmConfig` par guest (disques/bridges/tags — `VmSummary` ne porte ni disks ni tags), types storage (`getStorage()` — `type: pbs` + `shared`), réPLICATIONS réutilisées du cache poller (`getEndpointReplications`, dernier résultat ok), seuils = plus bas des règles d'alarme ACTIVES NscaStore (`activeThresholds`). Routes GET /api/whatif (simulation) + GET /api/whatif/spof (classement) + GET /api/whatif/elements (candidates : datastores ou bridges selon scénario) + GET/PUT /api/admin/whatif-criticality (admin, validation vmid numérique + poids 0–1000, audit HMAC `whatif.criticality`) — 12 tests. Module catalogue `DEFAULT_MODULES` += whatif (réconciliation auto). Page `/whatif` : sélecteur endpoint/scénario/élément + tag VLAN optionnel, table outcomes (badge colorisé + raison + affirmation + criticité avec source), classement SPOF en barres cliquables, bandeau seuils d'alerte actifs. Onglet admin « What-if » (poids par tag + surcharges VMID, lignes dynamiques). i18n FR/EN (~55 clés whatif.*). Doc bilingue FR/EN (14ᵉ notice). Tests : 697 shared + 735 server verts. E2E réel labo : panne `local-lvm` → VM 101/106 down/assumed + VM 105 (ProxSite2) restarted/KNOWN (règle HA `vm:105` lue dans PVE, datastore non partagé → averti), score 6,5 ; classement SPOF réel (vg-lent 9,5 · local-lvm 6,5 · rapide 6 · local 0 ; réseau vmbr0 17/9 VMs) ; surcharge admin VM 105 ×5 → score 8,5 immédiat (hot-reload) ; test-user → GET admin 403 admin-required ; UI Playwright /whatif (4 datastores, seuils réels CPU>12/RAM>30, table + classement) + onglet admin (critical=3/important=2 préremplis) + notice /docs/whatif rendue ; cleanup `data/whatif-criticality.json`. **Pièges** : `VmSummary` (snapshot) ne porte ni `disks` ni `tags` (ce sont des champs de `PveVmResource`/`VmConfigInfo`) → mappings via `getVmConfig` par guest ; score SPOF = poids × criticité (oublier le facteur en test = attente fausse)** · **#53 Task center C2 (clôturée 2026-12-11 — piste C2 « task center PVE » clean-room : décisions utilisateur = (1) plugin dédié `task-center` (page `/tasks`, menu order 67, icône ListChecks) + 2 widgets dans la grille hypervision_v4 (merge auto en bas pour les layouts existants), (2) périmètre COMPLET + alarme, (3) fenêtres 1 h / 24 h / 7 j / 30 j, défaut 24 h. Source = cache poller 60 s d'A3 `getEndpointTasks` (zéro nouvelle collecte — même `GET /cluster/tasks` que `task_failed` et la timeline C1, 100 % lecture seule). Shared : fonction pure `failedTaskCount(tasks, nowMs, windowMs, node?)` (nb échecs=endtime+status≠OK dans la fenêtre, filtre nœud optionnel — 4 tests, EVENT_METRICS passe à 7) + métrique `task_failed_window` (libellé TASK-FAILED-WINDOW). Serveur : module `taskcenter/` — route `GET /api/tasks?endpoint=&window=` (fusion multi-endpoints, jointure nom VM via snapshot vmid→name, tri desc starttime, plafond 500, résumé {total, running, failed24h, migrations}, fenêtre figée 24 h pour failed24h indépendante de la fenêtre affichée, endpoint inconnu 404 — 6 tests) ; moteur : case `task_failed_window` (fenêtre figée 24 h — cible nœud = tâches du nœud, cluster = toutes, complément de `task_failed` 1 h — 2 tests) + NODE_METRICS/CLUSTER_METRICS += metric. Web : plugin `task-center` (page KPIs ×4 + table filtrable recherche locale type/VM/nœud/vmid + badges statut OK/En cours/Échec avec message brut PVE au survol + sélecteur endpoint/fenêtre), apiClient `fetchTasks`/`TaskRow`/`TasksResponse`, hypervision_v4 overview : widgets `recent-tasks` + `last-migrations` (composant `tasks-card.tsx`, hook `useTasks` tick 60 s fenêtre 24 h), i18n FR/EN (~45 clés tasks.* + libellés FR/EN de 27 types de tâches courants + nav.taskCenter + overview.recentTasks/lastMigrations), DEFAULT_MODULES += task-center, feature flag `USE_PLUGIN_TASK_CENTER`. Doc bilingue FR/EN (15ᵉ notice docs, icône ListChecks dans le catalogue docs.tsx). Tests : 701 shared + 743 server verts. E2E réel labo : `GET /api/tasks` sur les 2 endpoints (35 tâches 24 h, 1 en cours, 6 échecs, 0 migration ; fenêtre 1 h proxmox → 0 tâche mais failed24h=1 figé ; 30 d → 75 tâches/15 échecs ; endpoint inconnu 404 ; jointure VM BackupServeur (108) visible) ; règle temporaire `task_failed_window` cluster proxmox > 0 → **déclenchement réel crit « task_failed_window = 1 (seuil 0) »** en 1 tick (15 s) puis cleanup DELETE (service Centreon supprimé, 3 règles restantes intactes) ; UI Playwright : page /tasks rendue (KPIs 35/1/6/0, table EN libellés « VM start »/« VM create », switch 7 d → 45 tâches avec failed24h figé à 6), navigation menu validée, widgets overview v4 rendus (« Recent tasks » avec tâches réelles + « Last migrations » état vide), notice /docs/task-center rendue EN. **Pièges** : (1) apostrophes droites dans les chaînes i18n single-quoted cassent fr.ts (`d'erreur`, `d'ensemble` → typographiques ’) ; (2) `NOW_MS / 1000` est en SECONDES — les offsets de tests doivent être en secondes (pas HOUR_MS qui est en ms) ; (3) trame NSCA : la valeur est dans le MESSAGE (`metric = N (seuil M)`), la colonne dédiée est le code retour — assert sur `'task_failed_window = 2'` pas `\t2\t` ; (4) le champ PVE `id` des tâches est une chaîne (vmid ou id de job) — jointure vmid via `/^\d+$/`** · **#54 Comparaison N-1 G3 (clôturée 2026-12-11 — piste G3 « période précédente en pointillés » : décisions utilisateur (lot G3/G5/F2, ordre G3→G5→F2) = toggle PAR widget (non persisté au lot 1), périmètre CPU/RAM nœud & VM, legacy v2/v3 intactes. Principe : les deux périodes sont agrégées par date_bin sur la MÊME grille absolue → timestamps précédents = `time − fenêtre` ; alignement par recherche de timestamp (`alignPrevSeries` shared pur, pas de downsample), `null` = trou légitime, `prevPoints` absent au wire sans série. Shared `metrics-compare.ts` (8 tests) : `doubleWindow` (regex avec singulier `1 hour`, sortie plurielle), `timeframeWindowSec` (synchrone TF_SQL), `alignPrevSeries` + types `prevPoints?` sur MetricsResponse/VmMetricsResponse. Serveur `?compare=prev` sur /api/metrics ET /api/vm-metrics — Promise.all fenêtre `[now−2w, now−w)`, cache key += `:prev`, repli RRD = pas de comparaison (documenté). Web : toggle N-1 ResourceChartBody v4 (haut-GAUCHE — le RangeSelector overlay occupe le haut-droit) + toggles par widget CPU/RAM du Monitor vm-view_v4 (cmpMap, hook à clés `tf`/`tf:prev`) + `MonitorSeries.dashed?` rétrocompatible. i18n FR/EN (metrics.comparePrev/compareHint). Tests : 709 shared + 743 server verts. E2E réel labo : API 32 buckets/20 alignés (week, endpoint all + node proxmox), VM 103 137/178 non-null, VM 108 récente → prevPoints absent (correct) ; UI Playwright : toggle overview CPU actif + requête compare=prev 200 + ligne pointillés visible, Monitor VM 103 → requête vm-metrics compare=prev 200 + **tooltip DOM 2 séries « CPU : 13,2 % | N-1 : 12,3 % »**. Pièges : (1) tfsKey doit inclure les clés des toggles ACTIFS sinon pas de re-fetch (bug attrapé E2E) ; (2) canvas ECharts = tooltip DOM pour vérifier une série, pas le snapshot a11y) · **#55 Latence API PVE G5 (clôturée 2026-12-11 — piste G5 « latence API PVE » : décisions utilisateur (lot G3/G5/F2) = périmètre endpoint + nœud + métrique d'alarme `api_latency_ms`. ZÉRO charge : mesures `Date.now()` autour d'appels DÉJÀ effectués par le poller — endpoint = mur du `Promise.all` des appels API du tick (`EndpointSnapshot.apiLatencyMs`, complète `apiVia`), nœud = `/nodes/{n}/status` dans `getNodes` (map `nodeLatencies`, getter `getNodeLatencies?` optionnel DataSource — mock absent → vide) → `NodeHealth.apiLatencyMs`. Influx : table `pve_api_latency` (1 ligne/tick — kind='endpoint' tags {cluster}, kind='node' tags {cluster,node}, champ `latency_ms`, shardée). Serveur : module `apilatency/` — `GET /api/api-latency?endpoint=[&range=1h|24h|7d|30d]` (défaut 24h, cache 5 min, fanOutQuery, 404 endpoint inconnu, `latencyRowsToSeries` pur : endpoints d'abord puis nœuds alpha) ; alarme `api_latency_ms` ÉCHANTILLONNÉE (machine à états standard — PAS fire-once), cible nœud (`NodeHealth.apiLatencyMs`) + cluster (`ep.apiLatencyMs` 3ᵉ arg `clusterMetricValue`), nœud hors ligne → null → pas d'échantillon. Web : widget « Latence API PVE » détail endpoint v4 (`api-latency-chart.tsx` — graphe ms par nœud + ligne endpoint avec points pleins, KPI endpoint actuel + nœud le plus lent, sélecteur 1h/24h/7d/30d, refresh 60 s ; layout ENDPOINT_DEFAULT_LAYOUT, merge auto bas). i18n FR/EN (alarm.metric.api_latency_ms + endpoint.apiLatency.*). Tests : 709 shared + 757 server verts (9 route + 5 engine). E2E réel labo : API 5 séries réelles (2 endpoints 124/178 ms + 3 nœuds), filtre endpoint + 404 + range OK ; UI Playwright widget rendu (KPI 177 ms / 6 ms, tooltip DOM « Endpoint (poll) 177 ms | proxmox 6 ms ») ; règle temporaire nœud seuil 5 ms → **warn réel « api_latency_ms = 24 ms (seuil 5 ms) »** trame NSCA acceptée → cleanup DELETE (service+hôte Centreon supprimés). **Pièges** : (1) `cluster` est un MOT RÉSERVÉ InfluxDB 3 dans une liste SELECT/GROUP BY nue → toujours `"cluster"` entre guillemets (COALESCE passe sans, mais sécurisé) — 400 ParserError silencieux côté route (log warn + series []) ; (2) `Number(null)` = 0 — guard explicite `r.ms == null` avant Number() ; (3) le conteneur labo s'appelle `prox4u-influxdb` (pas `proxmox-influxdb` = legacy éteint) et n'a pas de CLI influx → vérifier la table via /api/influxdb/tables)**  · **#56 CVE par nœud via debsecan F2 (clôturée 2026-12-11 — piste F2 « CVE par nœud » : PIVOT validé utilisateur — `debsecan --format json` N'EXISTE PAS (vérifié code debsecan 0.4.20 + doc trixie — formatters bugs/packages/summary/detail/report/simple) → parsing `--format detail` (choix utilisateur). Conséquence assumée : comptages par URGENCE Debian (high/medium/low/none) — l'urgence n'est PAS la sévérité CVE (pas de palier critical côté debsecan). Décisions lot : affichage seulement (pas de check audit — pas de doublon `security_updates`), node page v4 + widget overview. Kit : section 5i `60-telegraf-nodes.sh` — script `prox4u-telegraf-cve.sh` (throttle 6 h stamp /var/tmp, suite via /etc/os-release VERSION_CODENAME → lsb_release, parsing python3 embarqué, override PROX4U_DEBSECAN_BIN, FAIL-GRACEFUL #26 : absent/suite inconnue/téléchargement tracker en échec → exit 0 SANS écriture) → tables `node_cve` (total/high/medium/low/fixable/remote_exploitable + present=1i — TOUJOURS 1 ligne, total=0 = sain) + `cve_packages` (tags package/bug/urgency, champs version/fixed string, fixable/remotely/obsolete 0/1i) ; entrée [[inputs.exec]] timeout 130 s + résumé dry-run += cve. Shared : types DebsecanUrgency/NodeCve*. Serveur : module `cve/` — `GET /api/node-cves?endpoint=` (défaut defaultEndpointId, 404 inconnu, filtrage `node IN (…)` du snapshot poller — tables Telegraf SANS tag cluster, fenêtre 1 h ORDER BY time DESC, cache 5 min, tolérant not found ; purs cveSummaryFromRows/cvePackagesFromRows/assembleNodeCves — tri urgence desc puis bug). Web : widget overview `cve-nodes` (table par nœud tous endpoints, badges urgence, refresh 5 min) + widget `cve` Résumé nœud v4 (badges + table CVE×paquet version→corrigée + drapeaux Corrigeable/À distance/Obsolète). i18n FR/EN (~26 clés cve.*). Docs DEPLOY FR/EN §10.3 (dépendance optionnelle `apt install debsecan`, internet requis, throttle 6 h, cron debsecan-update conseillé, urgence ≠ sévérité). Tests : 709 shared + 770 server verts (13 module cve). Script validé sur VRAIE sortie debsecan bookworm (535 558 lignes — Ubuntu×données Debian, 25 151 CVE analysées en 2 s) + cas sain total=0 + throttle + absent/échec silencieux. E2E labo : lignes synthétiques injectées (POST /api/v2/write 204 — proxmox 3 CVE high/med/low + ProxSite1 0) → route (tri urgence, drapeaux, 404) + UI Playwright overview (badges high rouge/medium ambre/low gris) + détail nœud v4 (`/vms?node=proxmox/proxmox` — « 3 CVE total », table triée, Fixable/Remote) ; lignes E2E expirent seules (fenêtre route 1 h — pas de cleanup). **Pièges** : (1) line-protocol InfluxDB 3 : champs multiples JOINTS PAR VIRGULES (`present=1i` collé aux autres champs — un espace = 400 « trailing content ») ; (2) échappement : TAGS `\ , = espace` mais champs STRING entre guillemets = `\` et `"` seulement (contrat escapeFieldString — virgule SANS risque dans quoted) ; (3) `debsecan --suite <codename Ubuntu>` → 404 tracker (suite invalide → exit 1) ; (4) le détail nœud vm-view_v4 s'ouvre via `?node=<endpoint>/<nœud>` (pas via le lien de l'arbre /vms → page nœud hypervision)**  **#57 A2 Email SMTP — canal de notification mail (clôturée 2026-12-11 — piste A2 « alertes mail » : décisions utilisateur = SMTP **manuel node:net/tls** (zéro dépendance — cohérent kit autonome ; NSCA + webhooks déjà écrits à la main) — PAS nodemailer. Shared : `NotifyChannelType` += `'smtp'` + `NotifySmtpSettings {host,port,security:'starttls'|'tls'|'none',user?,pass?,from,to[]}` (champs structurés — l'`url` des webhooks ne colle pas) + purs `buildSmtpSubject`/`buildSmtpBody` (texte brut, sujet sans emoji) + `maskSecret` (••••). Serveur `modules/notify/send-smtp.ts` : client SMTP manuel — conversation `SmtpSession` (buffer, réponses multi-lignes, timeout 10 s/commande) EHLO → STARTTLS via `tls.connect({socket})` (API documentée, SNI sur le nom d'origine, `rejectUnauthorized` TOUJOURS true) → EHLO → AUTH PLAIN de préférence (repli LOGIN) → MAIL/RCPT×destinataires/DATA (dot-stuffing RFC 5321) → QUIT ; **garde SSRF réutilisée** (`isPrivateIp` + opt-in `allowPrivate` — relays mail souvent internes) + pinning IP ; retries comme webhooks (0/500 ms/2 s) ; ne jette jamais ; les messages d'erreur ne contiennent JAMAIS le mot de passe. Sujet non-ASCII encodé en encoded-word **RFC 2047** (=?UTF-8?B?…?= — tirets cadratins/« œ »). Notifier : `deliverChannel` branche smtp/webhook, fan-out + bouton Tester inchangés. Store TYPES += smtp. Routes : zod `discriminatedUnion('type', [webhookSchema, smtpSchema])` + normalisation PUT (le type FINAL décide des champs requis — webhook→smtp sans réglages = 400) + pass masquée « •••• » au PUT = inchangé (pattern secrets NSCA). `send.ts` case smtp défensif. Web : formulaire admin type « Email » (hôte/port/sécurité/user/pass/from/toText une adresse par ligne), liste `host:port (security) → from → N destinataires`, i18n FR/EN ~16 clés `notify.admin.smtp.*` + hint mis à jour. Tests : 713 shared + 787 server verts (+17 : send-smtp.test.ts 11 contre FAUX SERVEUR SMTP node:net scripted — nominal/AUTH PLAIN/AUTH refusé 535/RCPT 550 partiel+tous refusés/greeting coupé/SSRF sans retry/réglages manquants + routes smtp 6). E2E labo : puits SMTP 127.0.0.1:2525 → canal smtp créé via API (pass masquée) → bouton Tester « 250 accepté » + mail reçu (sujet RFC 2047) → règle temporaire `node_cpu_pct > 0.001` avec notifyChannels → **warn réel 7,9 % → 2ᵉ mail fan-out reçu** → onglet admin Playwright affiche le canal (2 successful sends) → cleanup règle DELETE (3 restantes) + canal DELETE (0 canaux) + sink tué. **Pièges** : (1) `new TLSSocket(socket)` pour STARTTLS = risqué — l'API documentée est `tls.connect({ socket })` ; (2) dot-stuffing DOUBLE le point (RFC 5321 — `.b` → `..b`) ; (3) le reçu DATA se termine par `.\r\n` pas `.`)** · **#58 H3 Status page publique — santé globale + clusters, incidents 14 j, uptime 30 j, maintenance (clôturée 2026-12-11 — piste H3 « écran de salle serveur » : décisions utilisateur = clé **générée dans l'admin** (toggle + affichée UNE fois, masquée à la relecture « ••••XXXX », bouton régénérer — pattern secrets NSCA #42), PAS de variable .env. Shared purs `status-page.ts` (17 tests) : `computeUptimePct` (ΣupTicks/Σticks, null si aucune observation, arrondi dixième), `deriveGlobalStatus` (tous ok → operational / aucun → down / partiel → degraded), `aggregateStatusIncidents` (transitions d'alarmes timeline C1 groupées par règle+cible sur fenêtre 14 j — la dernière gagne, comptage des flips, tri desc, plafond 20, kinds non-alarme ignorés, repli cible node → « VM <vmid> »). Store serveur `modules/statuspage/store.ts` (`data/status-page.json` chmod 600 atomique) : `{enabled, key?, maintenance, uptime}` + accumulation uptime EN MÉMOIRE par endpoint {jour → ticks/upTicks} avec **flush throttled 60 s** (le tick poller 5 s ne touche pas le disque) + purge 30 j + `recordTick` ne jette jamais. Poller : `ctx.statusPage?.recordTick(ep.id, ep.ok)` à chaque tick (AppContext += statusPage optionnel — mocks inchangés). Routes : `GET/PUT /api/admin/status-page` (admin — vue sanitisée clé masquée, PUT `{enabled?, maintenance?, regenerateKey?}` zod partial + audit HMAC `statuspage.update`, **clé fraîche renvoyée UNE fois** dans la réponse) + `GET /api/status?key=…` PUBLIC (ajouté à la liste publique du guard auth — `/api/status`) : clé absente/erronée/désactivée → **404** (ne fuite pas l'existence), comparaison **temps constant** `crypto.timingSafeEqual` (longueurs inégales → false), payload `{status, generatedAt, maintenance, endpoints[id,name,ok,healthScore,quorum,nodesOnline,nodesTotal,uptime30d], incidents}`, 503 si snapshot pas prêt. Web : page `/status` PUBLIQUE (hors ProtectedRoute/AppShell comme /login — `pages/status.tsx`, clé en query param, refresh 60 s, bandeau global coloré + bandeau maintenance + lignes clusters (santé/quorum/nœuds/uptime colorisés) + incidents 14 j (from→to ×N, horodatage) + « Page indisponible » sur 404) ; onglet admin « Status page » (toggle + maintenance + clé masquée/régénérer avec confirm + clé fraîche une fois avec bouton copier + uptime par endpoint). i18n FR/EN (~45 clés status.* + admin.status.*). Tests : 730 shared + 804 server verts (+17 statuspage : 9 store dont purge 30 j/throttle/ENOTDIR + 8 routes dont safeEqual/404×3/200 payload/503). E2E labo : activation admin → clé 32 hex affichée une fois (masquée ••••ff0e à la relecture) → `GET /api/status?key=…` **200 SANS cookie** (2 endpoints réels : Proxmox health 100, ClusterProxmox health 75 quorum OK 2/2 nœuds) → mauvaise clé/sans clé 404 → uptime 100 % après premier flush (~70 s) → bandeau maintenance « Migration réseau samedi 02h–04h » rendu sur la page publique → page sans clé « Page indisponible » → onglet admin Playwright (toggle/maintenance/clé masquée/uptime 100 %×2) → cleanup : désactivation + régénération (clé E2E invalidée → 404) + purge des artefacts E2E de la timeline (lignes « (temp ») + audit HMAC tracé ×3. **Pièges** : (1) `mkdirSync('/proc/…', {recursive:true})` BLOQUE indefinitely (quirk noyau /proc) — test « répertoire illisible » via un chemin sous un FICHIER (ENOTDIR immédiat) ; (2) vi.useFakeTimers + horloge figée nécessaire pour tester le throttle 60 s (sinon dépendance à l'heure réelle) ; (3) le guard auth s'applique aux routes enregistrées APRÈS lui — `/api/status` exempté par la liste d'URL, pas par l'ordre d'enregistrement)** · **#59 G6 Export PDF rapports analytiques — coûts E1/E2/E3 + drift D1 (clôturée 2026-12-11 — piste G6 « reprise PegaProx » : décisions utilisateur = (1) PDF par **impression navigateur** `window.print()` + feuille `@media print` (zéro dépendance — jsPDF/puppeteer écartés, cohérent kit autonome), (2) **4 graphiques ajoutés aux rapports** (données existantes — zéro nouvelle collecte), (3) **PNG par graphique natif** ECharts `getDataURL()` fond blanc (html2canvas écarté), (4) mécanisme print **générique réutilisable** (audit, backups…). Shared : `VmCost` += `avgCpuPct`/`avgMemPct` (null si pas d'échantillons — passent via `computeCosts` sans changement serveur) + purs `report-charts.ts` (10 tests) : `topSpendersChartData` (top N triés desc coût total, ventilation € CPU/RAM/stockage, arrondi centime), `energyChartData` (W alloués vs non alloués = avgWatts − allocatedWatts borné ≥ 0), `rightSizeScatterData` (1 point par VM avec données + verdict connu — x = CPU moyen %, y = RAM moyenne % du provisioning), `driftCategoryChartData` (catégories non vides triées par compte desc). Web : composants génériques `components/report/` — `ReportChart` (carte ECharts + bouton **PNG** `getDataURL({pixelRatio:2, backgroundColor:'#ffffff'})` → téléchargement nomme-slugifié, `print:break-inside-avoid`) + `PrintHeader` (`hidden print:block` — Prox4u + titre + périmètre + date de génération). `/costs` : 3 graphiques (top spenders barres horizontales empilées € — plus coûteux en haut ; right-sizing scatter 0–100 % coloré par verdict ; énergie par nœud barres empilées W alloué/non alloué) + bouton PDF + en-tête imprimable (endpoint+fenêtre) + `.no-print` (barre d'actions, carte sélecteur). `/drift` : graphique « Écarts par catégorie » (barres, libellés `drift.cat.*`) + PDF + en-tête imprimable (baseline/snapshot) + `.no-print` (chips catégories, carte sélecteur). Chrome app en print : `print:hidden` sidebar (aside) + topbar (header), `print:h-auto print:overflow-visible` AppShell (h-screen/overflow-hidden + main) → contenu complet dans le PDF. `index.css` `@media print` générique : variables du thème sombre ré-alignées sur le clair (rendu imprimable même en mode sombre), fond blanc, `print-color-adjust: exact` (couleurs séries/badges survivent), `.no-print{display:none!important}`. apiClient : `CostsResponse.vms` typé `VmCost[]` shared (le `verdict.kind: string` inline bloquait les helpers — TS2345). i18n FR/EN (13 clés report.* + costs.chart.* + drift.chart.categories). Tests : 740 shared verts (+10). E2E réel labo : /costs → 3 graphiques rendus (9 VMs, verdicts idle/ok/low data) + **téléchargement PNG `top-10-spenders.png` valide 964×600 (63 Ko)** + `emulateMedia({media:'print'})` → sidebar/topbar `display:none`, PrintHeader `block` (« Prox4u · Generated on … · Costs & energy · Proxmox — 30 days »), 5 éléments `.no-print` `none`, cartes graphiques `block` ; /drift → 4 diffs injectés au store (restauré après) → graphique rendu + émulation print OK (snapshots drift toutes les 6 h → injection dans `data/config-drift/proxmox.json`, lu disque à chaque appel, pas de cache). **Pièges** : (1) type inline `verdict.kind: string` du client API incompatible `RightSizingKind` shared → typer directement `VmCost[]` ; (2) Playwright MCP : `browser_evaluate` prend `function` (pas `fn`), `browser_emulate_media({media:'print'})` existe pour tester le print, `browser_run_code_unsafe` n'a pas `require` → `download.saveAs()` + vérification `file`** · **#60 Réordonnancement du menu des modules par glisser-déposer + mémorisation par user (clôturée 2026-12-12 — proposition utilisateur 2026-12-11 : réordonnancement des entrées du menu latéral par drag & drop HTML5 **natif** (zéro dépendance — décisions utilisateur : nouveaux plugins / clés inconnues ajoutées EN FIN triées par `order` défaut, poignée visuelle au survol uniquement) + mémorisation **côté serveur par user** via `/api/user-config` existant (même pattern que les layouts de grilles) → même ordre à la reconnexion / autre poste. Shared `user-config.ts` : `UserConfig` += `menu?: string[]` à **clés composées `pluginId:menuId`** (les ids de menu ne sont PAS uniques entre versions — hypervision v1-v4 partagent `hypervision-overview`, vm-view v1-v3 `vm-view`) + bornes MAX_MENU_ITEMS 100 / MAX_MENU_ID_LEN 128 ; `parseUserConfig` valide strictement (forme invalide → null → 400 au PUT, dédoublonne premier gagne) ; purs `applyMenuOrder` (clés connues = position du menu, inconnues = EN FIN triées par order défaut — jamais écrasées) + `setMenuOrder` (pose/supprime la clé, PRÉSERVE les pages) ; **`setScopePage`/`clearScopePage` préservent désormais `menu`** (sinon perdu à chaque édition de grille). Serveur : `userconfig/store.save()` préserve la clé racine `menu` (le remplacement complet `{schemaVersion, pages, lastUpdated}` la jetait — seul changement serveur). Web : `store/user-config.setMenu(menu|null)` + sauvegarde débridée 800 ms (flush keepalive pagehide) ; `PluginMenu` : tri défaut PUIS `applyMenuOrder` — lignes `draggable` + lien interne `draggable={false}` (sinon le navigateur démarre un drag de **lien** et la ligne n'est jamais la source), poignée GripVertical au survol (group-hover), indicateur d'insertion haut/bas (point milieu) en pseudo-éléments sans shift de layout, ligne source `opacity-40`, drop = réordonnancement des entrées RENDUES + sauvegarde des clés, sous-menus attachés à leur entrée, bouton **« Réinitialiser l'ordre »** visible seulement si ordre personnalisé. i18n FR/EN (`nav.menu.dragHint`/`resetOrder`). Tests : 755 shared (+15 : parse menu/applyMenuOrder 6 cas/setMenuOrder 4 cas) + 806 server (+2 : round-trip PUT/GET menu avec pages coexistantes, 400 menu invalide ×4 formes) verts. E2E labo complet : drag Timeline → tête (opacité 40 + indicateur) + persistance serveur (20 clés composées, page `endpointView` existante préservée) + **reload → ordre conservé** + reset (ordre défaut, `menu` supprimé, bouton disparu, pages intactes) + id fantôme ignoré sans casse + test-user isolé (ordre défaut, config null). **Pièges** : (1) `browser_drag` MCP ne déclenche PAS le DnD HTML5 natif → E2E par dispatch d'événements `DragEvent` **un par tick séparé** (dragstart/dragover/drop/dragend dans le même tick = l'état React `dragKey` n'est pas encore posé au drop — `setDragKey` est asynchrone) ; (2) les reconstructions complètes de `UserConfig` (save serveur, setScopePage/clearScopePage) jettent les clés racine inconnues — toute clé nouvelle doit y être explicitement préservée ; (3) le type inline divergent du type shared (cf. #59 `verdict.kind`) — ici les clés composées évitent toute collision d'ids entre versions. Commit `af72957`** · **#61 Favoris par user — VMs/nœuds épinglés dans l'arborescence /vms (clôturée 2026-12-12 — piste G9 du backlog « pistes PegaProx » : section « Favoris » en tête de l'arborescence vm-view v4 + étoile par ligne VM/nœud, mémorisés **côté serveur par user** via `/api/user-config` existant (même pattern que #60 menu) → mêmes favoris à la reconnexion / autre poste. Shared `user-config.ts` : `UserConfig` += `favorites?: FavoriteRef[]` — entrées **structurées `{kind: vm|node, endpoint, vmid?, node?}`** (PAS de clé string : résolution par (endpoint, vmid) contre l'arbre **live** → un favori **suit sa VM après migration** d'un nœud à l'autre ; référence inconnue (machine supprimée) masquée mais conservée — réapparaît si elle revient) + borne MAX_FAVORITES_ITEMS 200 ; `parseUserConfig` valide strictement (`parseFavoriteRef` : kind/endpoint/vmid entier positif/node, dédoublonnage kind+endpoint+porteur, forme invalide → null → 400 au PUT) ; purs `toggleFavorite` (épingle/désépingle, liste vide → clé supprimée, plafond, spread `...config`) + `resolveFavorites` (index des feuilles VM par endpoint/vmid + nœuds par id, ordre = insertion, non résolues ignorées). **Refacto anti-piège** : `setScopePage`/`clearScopePage`/`setMenuOrder`/`store.save()` passent tous au SPREAD `...config` → toutes les clés racine préservées (menu #60, favorites, futures) — le piège #60 (reconstruction partielle jetant les clés inconnues) est éliminé pour de bon. Web : store `toggleFavorite(ref)` + debounce 800 ms ; `vm-view_v4 vm-tree.tsx` — étoile sur les lignes VM/nœud (`opacity-0 group-hover`, remplie ambre + `aria-pressed` si épinglée, `stopPropagation` — le clic étoile ne sélectionne PAS la ligne ; ligne épinglée → `pr-6` pour que la pastille/compteur reste visible) + section « Favoris » en tête de l'arbre (en-tête ⭐ compté, lignes résolues en live : label + pastille/compteur + `title`=id arbre, clic = sélection via `handleTreeSelect`, étoile ambre = désépingler) ; datacenter/endpoint non épinglables ; vm-view v4 SEUL (legacy intactes). i18n FR/EN (`vm.favorites`/`favorite.add`/`favorite.remove`). Tests : 774 shared (+19 : parse 5 dont plafond 201 + coexistence menu/pages, toggle 7 dont plafond + pas d'effet de bord, resolve 7 dont **migration VM** + même vmid sur 2 endpoints + ordre insertion) + 809 server (+3 : round-trip PUT/GET favorites+menu+pages coexistantes, 400 ×6 formes, `save()` préserve toutes les clés racine) verts. E2E labo complet : étoile VM Centreon → section « Favorites 1 » + serveur `{kind:vm, endpoint, vmid:106}` + URL inchangée ; étoile nœud ProxSite1 → reload → « Favorites 2 » ; clic favori → détail VM (deep-link `tree`+`vm`) ; désépingler depuis la section → retrait serveur ; dernier favori → section disparaît + clé `favorites` supprimée côté serveur (après debounce — vérifier avec délai) ; pages `endpointView` + menu préservés (refacto spread) ; test-user isolé (config null) ; cleanup test-admin fait. **Pièges** : (1) le debounce 800 ms — un `fetch('/api/user-config')` immédiat après clic voit encore l'ancien état (attendre ~1 s) ; (2) sélecteur CSS `.group/row` INVALIDE (le `/`) → `[class*="group/row"]` ou filtre `className.includes` ; (3) le labo a des VMs nommées comme des nœuds (ProxSite1/2) → cibler l'étoile par position DOM (row après la ligne endpoint). Commit `6c04cfe`** · **#62 Recherche globale : catégorie « Pages » + fuzzy (clôturée 2026-12-12 — piste G7 du backlog « pistes PegaProx », **scope tronqué validé utilisateur 2026-12-12** : le champ de recherche du header (`GlobalSearch`) couvre DÉJÀ ~70 % de G7 — Ctrl/⌘+K global, catégories vm/node/cluster/storage/network, navigation clavier ↑↓/Enter/Escape, filtres par modules visibles, a11y combobox — seuls les surplus à valeur ont été implémentés. Shared `global-search.ts` : `SearchCategory` += `'page'` (en fin d'ordre d'affichage — les entités gardent la priorité) ; **fuzzy en repli** : pur `isSubsequence` (deux pointeurs — « centrn » → Centreon, « tmeln » → Timeline) + garde `SEARCH_FUZZY_MIN_LEN` 3 (anti-bruit) ; score 3 = toujours après l'exact sous-chaîne (0 préfixe titre / 1 contient titre / 2 contexte) ; insensible accents/casse (haystack normalisé). Web : index **PAGES** depuis le registry — même source que `PluginMenu` (initialized ∩ `visibleVersionIds` du profil, clés composées `pluginId:menuId`, href `?v=` versions inactives) → chercher « timeline »/« audit »/« coûts » → Entrée → navigation directe ; catégorie toujours visible au préfiltre (entrées déjà restreintes aux versions visibles — `CAT_FAMILY.page=''` + cas explicite) ; icône LayoutGrid ; placeholder mis à jour. i18n FR/EN (`search.cat.page`). **Hors périmètre écarté** : overlay `?` (marginal — il n'y a que Ctrl+K + flèches) + palette d'ACTIONS (app en lecture seule — la navigation pages couvre le besoin). Tests : 786 shared (+11 : isSubsequence 3, fuzzy 5 dont priorité exact>fuzzy + garde <3 car. + accents, page 4 dont coexistence entités). E2E labo : Ctrl+K → « timel » → Timeline → Entrée → `/timeline` ; « centrn » → VM Centreon (exact) D'ABORD puis pages fuzzy (tri alpha à score égal) ; chip « Pages » → résultats restreints ; **pièges** : (1) la fermeture du dropdown observée en test = artefact du `.click()` synthétique (séquence mousedown+mouseup+click réelle → le dropdown reste ouvert) ; (2) `.group/…` invalide en sélecteur CSS (cf. #61) ; (3) le snapshot a11y MCP ne montrait pas le champ — vérifier via `browser_evaluate` DOM. Commit `6e55946`** · **#63 Sparklines « Tendance 7 j » CPU/RAM dans la matrice nœuds — tous les clusters (clôturée 2026-12-12 — piste G4 du backlog « pistes PegaProx », **périmètre A validé utilisateur 2026-12-12** : matrice « Nœuds — tous les clusters » (hypervision_v4 overview), métriques **CPU + RAM seulement** (réseau/disque écartés), **SVG natif zéro dépendance** (clean-room PegaProx — kit autonome), fenêtre 7 j fixe côté UI (bin SQL 3 h ≈ 56 points/nœud). Shared purs `node-trends.ts` : `nodeTrendsFromRows` — re-grid sur axe de temps **FIXE** (trous → `null`, jamais de valeur inventée), clamp 0–100, filtre `expected` (paires endpoint|nœud du snapshot poller — pas de nœud fantôme, modèle #56), attribution `COALESCE("cluster", défaut)` (modèle apilatency #55), tri stable + `lastTrendValue` (dernière valeur non null → teinte/tooltip). Serveur module `nodetrends/` : `GET /api/node-trends?endpoint=[&days=1..30]` — requête **UNIQUE** `fanOutQuery` date_bin 3 h sur `node_metrics` (table Telegraf, zéro nouvelle collecte), cache 5 min, 404 endpoint inconnu, tolérant au schéma (table absente → `rows: []`, jamais de 500), endpoint down (snapshot vide) → `rows: []` (posture conservatrice). Web : `components/ui/sparkline.tsx` — Sparkline générique SVG natif (segments coupés aux trous `null`, autoscale + plancher `minRange` anti-ligne plate, point sur la dernière valeur, `aria-label`) + colonne « Tendance 7 j » dans `node-matrix-card.tsx` (CPU gauche / RAM droite ~56×16, teintes `usageSeverity` overcommit.json de la dernière valeur connue — cohérent avec les cellules %, tooltips dernières valeurs, fetch interne montage + refresh 5 min — carte autonome dans la grille personnalisable, offline/sans données → « — ») + apiClient `fetchNodeTrends` + re-export types. i18n FR/EN (`overview.nodesMatrix.trend` + hint). Tests : 798 shared (+12 : re-grid/trous/clamp/expected/fenêtre/tri/days/last) + 816 serveur (+7 : contrat SQL date_bin 3 h/7 jours, 404 + filtre COALESCE, filtre snapshot + nœud fantôme + endpoint down, Influx désactivé, table absente, clamp days 1–30 singulier/pluriel, cache 5 min) verts. E2E labo : API 3 nœuds × 56 points **grille alignée sur le bin** (trous → null), `endpoint=proxmox` → 1 série, `endpoint=nope` → 404 ; matrice overview → 6 sparklines (24 paths = segments coupés aux trous du labo, 6 points finaux), teintes, tooltips « CPU — 8 % »/« RAM — 46 % », aria-label CPU/RAM. **Pièges** : (1) prop JSX `aria-label` (tiret) ≠ prop `ariaLabel` — un attribut hyphenaté passé à un composant React arrive sous la clé `aria-label` → `undefined` côté composant (vérifier via DOM evaluate) ; (2) données labo CREUSES (~14/56 non-null — le labo est éteint hors travaux) → segments coupés LÉGITIMES en labo, quasi continus en prod (Telegraf 10 s) ; (3) `INTERVAL '${days} day${days > 1 ? 's' : ''}'` — pluriel grammatical Influx.** · **#64 Polish G4 bis : sparklines lissées + favoris menu (⋮) + étoile à droite du statut (clôturée 2026-12-12 — prolongement #63 validé utilisateur 2026-12-12, **option A sparklines choisie** par l'utilisateur. (1) **Sparklines** : composant réécrit — courbe lissée par cubique **monotone Fritsch-Carlson** (pas d'overshoot), **remplissage** dégradé sous chaque run mesuré (opacité 0,15), **ponts pointillés** à travers les trous `null` (solide = mesuré, pointillé = interpolé — jamais de valeur inventée), point sur la dernière valeur connue, plancher `minRange` 25 (anti-ligne plate AND anti-pics), taille 72×18 — en prod (agent continu) runs quasi continus, labo (données éparses) ponts dominent = comportement honnête. (2) **Favoris menu** : **étoile directe** par ligne du menu (visible au survol/focus, remplie ambre + `aria-pressed` si épinglée, clic = épingle/désépingle sans navigation — même pattern que l'étoile de l'arbre /vms) ; **correctif post-clôture utilisateur 2026-12-12 (`40c4aaa`)** : le dropdown ⋮ du #64 initial a été SUPPRIMÉ à la demande (« je ne veux pas les … mais l'étoile ») — clé i18n `nav.menu.more` retirée ; nouveau composant `MenuFavorites` (core/ui) = section « Favoris » en tête du sidebar **HORS de la liste draggable** → réorganisation des modules (#60) JAMAIS affectée (DnD validé E2E drag + reset) ; résolution registry ∩ versions visibles (même source que PluginMenu / recherche #62), références inconnues ignorées mais conservées. Shared : `FavoriteRef` en **union discriminée** (vm/node/**page** — page = clé composée `pluginId:menuId`, convention #60) + helper pur `favoriteKey` ; `parseFavoriteRef` + dédoublonnage `parseUserConfig` étendus ; `resolveFavorites` pur reste vm/node (pages résolues côté web) ; plafond inchangé (200, déjà large). (3) **Étoile à droite du statut** (arbre /vms) : sortie du positionnement absolu (chevauchement pastille/compteur au survol) → **flux normal** juste à droite du statut, place TOUJOURS réservée (span `w-5`) → zéro saut de layout ; idem lignes de la section « Favoris ». i18n FR/EN (`nav.menu.more`/`nav.favorites`/`nav.favorite.add`/`remove`). Tests : 805 shared (+7 : favoriteKey, parse page ×4 formes, toggle page, resolve ignore page) verts. E2E labo : 14 aires + 14 courbes monotones + 18 ponts pointillés (72 px) ; étoile en flux zéro chevauchement ; ⋮ → épingler → section sidebar → clic → `/alarms` → reload → persistance serveur `{kind:page, page:centreon-nsca:centreon-nsca}` (endpointView préservé) → désépingler → config propre ; DnD Alarms en tête puis reset → ordre défaut. **Pièges** : (1) attribut SVG `fillOpacity` React → DOM `fill-opacity` (hyphené) — tester avec le nom DOM ; (2) prop JSX hyphenatée ≠ prop camelCase pour un COMPOSANT (cf. #63) ; (3) le ⋮ dans la ligne draggable ne casse PAS le drag (clic ≠ drag) — validé.** · **#65 Carte « CVE — par nœud » exploitable — drill-down par CVE, liens Debian Security Tracker, explications (clôturée 2026-12-12 — retour utilisateur après le fix fenêtre 24 h `febdc52` : « on ne peut rien faire de cela — il faudrait des explications et/ou un lien vers le problème ». NOUVEAU composant partagé `components/ui/cve.tsx` : `CveUrgencyBadge` + `CveBugLink` (identifiant → `https://security-tracker.debian.org/tracker/<bug>` — CVE-* ET DSA-*, `_blank` + `noopener noreferrer`) + `CvePackagesTable` (bug = lien, version installée → corrigée, badges urgence/fixable/remote/obsolete) + `CveExplainHint`. Carte overview (`cve-nodes-card`) : lignes **dépliables** (chevron `aria-expanded`, seulement si paquets dispo — ProxSite1 sans paquets n'a pas de chevron) → drill-down CVE du nœud ; tooltips sur les 5 en-têtes ; explication pied de carte (urgence Debian ≠ CVSS ; « corrigeable » = dépôt corrigé → `apt update && apt upgrade`). Widget Résumé nœud (`cve-card`) : table locale → partagée (mêmes liens). i18n FR/EN ×9 clés. **Zéro changement serveur** (`packages[]` déjà dans `/api/node-cves`). Tests 805 shared verts, E2E labo : 3 liens tracker corrects (CVE-2023-29533 openldap, CVE-2024-21733 apache2, CVE-2023-43787 libx11-6), tracker HTTP 200, tooltips + explications, Résumé nœud idem.** · **#66 A3 lot 2 : règles d'événements `snapshot_age` + `restart_loop` (clôturée 2026-12-12 — prolongement #47, périmètre validé utilisateur. (1) `snapshot_age` (cluster) : fraîcheur de la **collecte prox4u elle-même** — âge (s) du dernier snapshot réussi (`EndpointSnapshot.snapshot.generatedAt`) ; complément réel de `node_online`/`vm_status` (état PVE) ; endpoint JAMAIS sondé → pas d'échantillon (« jamais mesuré » ≠ « trop vieux ») ; endpoint DOWN → la valeur vieillit (dernier réussi conservé) → l'alerte tombe pendant la panne ; usage type op `>` 600. (2) `restart_loop` (vm + nœud) : boucle de redémarrages par **reset d'uptime** (diminution entre échantillons) — `RestartTracker` partagé (pur, testé) : comptage fenêtré 1 h glissante, ≥ 2 resets → valeur 1 (fire-once via la machine à états) ; état mémoire purgé au restart = ré-apprentissage ; limite v1 documentée : migration vm ≈ reset. Shared : MetricId/EVENT_METRICS (9)/METRIC_SHORT + purs `snapshotAgeValue`/`RestartTracker` + i18n FR/EN ; serveur : listes VM/NODE/CLUSTER (formulaire data-driven — zéro changement UI) + 2 cases `eventMetricValue`. **Bonus** : clé i18n `alarm.metric.task_failed_window` manquante (#53 — clé brute au formulaire) traduite. Tests : 816 shared (+11) + 820 serveur (+4 moteur) verts ; E2E labo (API + formulaire + validation utilisateur).** · **#67 G10 Carte des sites (schématique) — widget overview `sites-map` (clôturée 2026-12-12 — piste G10 du backlog PegaProx, option (a) validée utilisateur « go G10 avec choix a » : positions FIXES (grille déterministe), fond SVG dessiné, ZÉRO géocodage/GPS ; option (b) GPS écartée pour l'instant. Shared `sites-map.ts` : pur `buildSitesMap(pra, endpoints)` — modèle dérivé du PRA global cross-endpoints (`MultiDashboardSnapshot.globalPra`, snapshot WS — zéro API) croisé avec les snapshots endpoints : par site → endpoint d'origine (préfixe `endpoint/` du siteId), nœuds dépréfixés avec état online résolu, santé ok/warn/crit (endpoint down → crit ; un nœud à l'état inconnu EMPÊCHE le « ok » — posture honnête), absorption PRA + sévérité, unmappedNodes, multiSite ; tri déterministe par siteId (17 tests). Web `sites-map-card.tsx` : fond SVG trame de points, blocs sites en grille déterministe (couleur = santé, dots nœuds vert/rouge/gris, puce endpoint, badge absorption PRA — / % / impossible), clic → `/e/:endpointId`, chip nœuds non mappés, légende, état vide ; `sitesMapSummary` pour le badge extra (N sites hors ligne / partiels / tous opérationnels). overview.tsx : widget après `pra-global` (rangée SITES_ROW par défaut ; layouts sauvegardés préservés — merge ajoute en fin de grille, mécanisme existant testé). i18n FR/EN 16 clés `overview.sitesMap.*`. Tests : 833 shared (+17) + 820 serveur verts. E2E labo : 3 sites réels (ProxSite1 67 %, ProxSite2 75 %, Site principal 957 %), badge « All sites operational », légende, trame de points ; clic ProxSite1 → /e/clusterproxmox ; validation utilisateur (captures). Piège CSS : puce endpoint `shrink-0` dans l'en-tête avec `truncate` = nom compressé à 1 car./ligne → restructurer en 2 lignes (nom+badge / puce+dots).** · **#68 Reconnexion WS rapide (clôturée 2026-12-12 — signal utilisateur « la reconnexion est lente », symptôme confirmé : « Reconnecting… » qui traîne après restart serveur ou sommeil du navigateur. Deux causes : (1) backoff exponentiel 1 s → 30 s JAMAIS remis à zéro (`use-snapshot-stream.ts`) → après restart ~25 s, retry à ~31 s ; (2) cause DOMINANTE : sessions EN MÉMOIRE invalidées au restart → handshake /ws (cookie obligatoire) ne repasse JAMAIS → boucle « Reconnecting… » infinie (mesuré > 105 s, aucun redirect). Correctifs (1 fichier web, zéro serveur/UI) : plafond backoff **5 s** (rampe 1/2/4/5 anti-martèlement) ; retry immédiat (reset backoff) sur `online` + `visibilitychange` → visible ; à chaque perte de connexion sonde `GET /api/auth/me` — **401 = session morte → `useAuth.refresh()` → UNAUTHED → AppShell démonté → ProtectedRoute → /login** (le hook se remonte au re-login) ; serveur injoignable = transitoire → retry ≤ 5 s. Le serveur pousse déjà un snapshot au connect → fraîcheur immédiate. E2E chronométré : avant hang > 105 s ; après kill → serveur up ~4,3 s → redirect /login à 7,3 s après le kill.** · **#69 H1 export Prometheus/OpenMetrics (clôturée 2026-12-12 — arbitrages utilisateur : (1) Prometheus/Grafana en cible → dashboard JSON inclus ; (2) auth = token scrape admin uniquement (pattern clé #58) ; (3) contenu = KPIs CALCULÉS Prox4u seulement — pas de duplication Telegraf/Influx. Shared `prometheus.ts` pur `buildPrometheusPayload` : 13 familles OpenMetrics (`endpoint_up`, `endpoint_health_score`, `endpoint_api_latency_ms`, `node_up/cpu_pct/ram_pct/disk_pct`, `vm_up`, `cluster_quorum`, `audit_score`, `overcommit_ratio{kind}`, `pra_absorption_pct` — siteId `endpoint/site` dédoublé en labels, `influx_up`), valeurs null OMITES (jamais de 0 inventé), tri déterministe, échappement labels, terminaison `# EOF` (exigence OpenMetrics — sans ça Prometheus rejette « data does not end with # EOF », attrapé par le conteneur de test réel). Serveur module `promexport/` : store `data/prom-export.json` chmod 600 + `GET/PUT /api/admin/prom-export` (guard admin, audit HMAC `promexport.update`, clé 32 hex affichée UNE fois, masquée « ••••XXXX » à la relecture) + `GET /metrics` (HORS guard cookie — son propre check Bearer `timingSafeEqual`, 404 si désactivé/token faux = posture #58, 503 snapshot pas prêt, content-type `application/openmetrics-text`, payload reconstruit à la demande depuis le snapshot poller — zéro nouvelle collecte). Web : onglet admin « Prometheus » (toggle + token une fois + snippet `scrape_config` prêt à coller avec scheme/TLS/bearer) ; i18n FR/EN 20 clés. Grafana : `deploiement/grafana/prox4u-dashboard.json` (11 panels). Tests 842 shared (+10) + 828 serveur (+8). E2E : conteneur `prom/prometheus` temporaire → scrape OK (`endpoint_up` 2 endpoints, `node_cpu_pct` 3 nœuds, `pra_absorption_pct` 66,7/75/957,1 = carte des sites) ; 1ᵉʳ essai ÉCHOUÉ (`# EOF` manquant) → correctif + test de garde ; cleanup conteneur + export désactivé au labo.** · **#70 B2 supervision PBS (clôturée 2026-12-12 — section « PBS » de /backups : KPIs (datastores, capacité util./tot., utilisation, guests, âge le plus vieux, saturation estimée, jobs en erreur), table des datastores, guests triés par âge du dernier snapshot, jobs prune/sync/verify, tâches récentes ; shared `pbs.ts` pur (12 tests) ; serveur `pbs-client.ts` (auth `PBSAPIToken` `:` puis repli `=` mémorisé, 404 tolérés sur les vieilles versions, kebab→camel, **double forme `/admin/datastore`** : `name` = DataStoreConfig (master) vs `store` = DataStoreListItem (**PBS 4.2 réel** — divergence sonde réelle, correctif + test) + config zod `pbs` rétro-compatible + poller `getPbsServer(s)` cache 15 min + module `GET /api/pbs` ; déploiement `12-pbs-token.sh` (user `prox4u@pbs` + token + ACL built-in `Audit`/`DatastoreAudit` lecture seule, auto-test, `--dry-run`/`--write-clusters`) + DEPLOY §2.2 FR/EN ; notices backups FR/EN. E2E réel ServeurBackup (PBS 4.2) : datastore `Backup-FS-300go` 5,8/299,9 Go, 0 guests (datastore neuf), forecast null (historique vide), 5 tâches ; UI vérifiée Playwright. Tests 855 shared (+12) + 838 serveur (+9)** · **#71 Refresh forcé (clôturée 2026-12-12 — piège « backup invisible après sauvegarde » : cache serveur 15 min (`PBS_TTL_MS`/`BACKUPS_TTL_MS`) et bouton « Rafraîchir » qui re-fetchait l'API sans forcer. `GET /api/pbs?refresh=1` + `GET /api/backups?refresh=1` court-circuitent le TTL (`getPbsServer(id, force)` / `getEndpointBackups(id, force)`) ; le bouton « Rafraîchir » de /backups force la re-collecte PBS + PVE (au montage de la page : pas de force). 2 tests de route (`force` transmis `[false, true]`) ; i18n `pbs.hint` FR/EN. E2E : backup PBS affiché immédiatement, sans attendre le TTL)** · **#72 Fusion PBS dans la table PVE (clôturée 2026-12-12 — l'API content PVE renvoie `[]` pour les storages de type `pbs` (fichiers côté PBS) → « Jamais » alors qu'un backup vzdump vers PBS a réussi. `getStorageDefs` expose type/server/datastore ; `fetchEndpointBackups` : pour un storage `pbs` dont le couple serveur+datastore matche un serveur PBS supervisé (hôte de l'URL + nom du datastore), les guests sont lus via le client PBS (groups → `last-backup`) et synthétisés en `PveBackupFile` (convention chemin `vm/` et `ct/`, ctime = last-backup, size null) ; `parseBackupVmid` reconnaît `ct/` ; fonctions pures `pbsGuestsToBackupFiles` + `pbsServerForStorage` (parse manuel de l'hôte — pas de `new URL`, shared isomorphe). Sans serveur supervisé appairé → comportement PVE actuel. Notices backups FR/EN. Tests 858 shared (+7) + 840 serveur ; E2E labo : vm 105/106 avec dates réelles via le storage `PBS-lent`. La « Taille » par guest était N/A à l'origine (groups PBS sans taille) — complétée par l'entrée suivante)** · **#73 Backups : taille par guest via `/snapshots` PBS (SANS issue — décision utilisateur 2026-12-12 « pas d'issue, on essaie de trouver le problème ») : `GET /admin/datastore/{store}/snapshots` (sondé sur PBS 4.2, 200) expose la taille par snapshot → `lastBackupSizeBytes` = taille du snapshot au `backup-time` max (3 appels datastore en parallèle, 404 toléré → null, pas d'erreur datastore) ; colonne « Taille » de la table PVE remplie (labo : vm 105 = 30,0 Gio, vm 106 = 60,0 Gio) ; `pbsGuestsToBackupFiles` propage la taille ; notice backups FR/EN corrigée. Rappel : colonne « JOBS » = N/A tant qu'aucun job n'est déclaré (`GET /cluster/backup` vide) — fidèle, pas un bug. Tests 858 shared + 841 serveur (+1 client : dernier snapshot gagnant, guest sans snapshot → null)** · **#74 Backups : liste complète des sauvegardes + compteurs par VM et par type (SANS issue — décision utilisateur 2026-12-12 « pas de issue, on affine après ») : (1) **liste « Sauvegardes disponibles »** = TOUS les snapshots conservés (`/admin/datastore/{store}/snapshots` mappé en entier — `PbsSnapshot` : date, taille, owner, protected, comment — tri date desc, 100 affichées) ; (2) **compteurs « Backups (30 j) »** par guest + **résumé « Tâches (30 jours) »** par type de worker (miroir du Task Summary PBS) depuis `/nodes/localhost/tasks` déjà collecté (`limit` 50→500, parse `worker_id` `Datastore:type/id`, statuts OK/WARNINGS/Error/running) — zéro appel PBS neuf ; (3) colonne « Backups 30 j » dans la **table PVE fusionnée** (`backupGuestStates` 5ᵉ arg optionnel `pbsRuns`, cumulé multi-datastores) + CSV ; (4) tables PBS guests / sauvegardes disponibles : libellé **« NomVm (Id) »** (`pbsGuestLabel` — nom lu côté PVE via la map vmid→nom de l'endpoint, repli Id seul, backups `host` inchangés, recherche inclut le nom) ; (5) table PVE fusionnée : colonne NOM au **même format « NomVm (Id) »** (validation utilisateur 2026-12-12) ; fonctions pures `pbsTaskTone` / `pbsTaskCountsOf` / `pbsWorkerIdGuestKey` / `pbsBackupCountsByGuest` / `pbsTaskSummary` + `PBS_TASK_WINDOW_DAYS=30` ; i18n FR/EN ; notices backups FR/EN (+ FAQ refresh périmée corrigée — #71). E2E labo 8090 : 3 snapshots mappés (owner root@pam, comments Centreon/ProxSite2), vm 105 → 1 ✓, vm 106 → 2 ✓ dans les deux tables. Tests 858 shared (+12 : pbs.test.ts 11 + pbsRuns30d) + 841 serveur (test /snapshots étendu)** · **#75 Release v1.0.0 (2026-12-12 — décision utilisateur « V1.0.0 !!! sur les deux git ») : première version stable — bump versions 0.1.0→1.0.0 (shared/server/web), CHANGELOG.md créé (entrée initiale par pilier + limites connues : Ceph, alarmes PBS, mock PBS), tag annoté v1.0.0 poussé sur origin (Gitea) + github (mirror) avec GitHub Release + Gitea Release. Justification : ~74 lots clos E2E réels, tests 858+841 verts, kit déploiement autonome, docs FR/EN — le restant (Ceph, mock PBS, alarmes PBS) est additif, listé en limites connues** · · Labels : `validation` / `feature` / `decision` / `enhancement`.

---

## Fichiers clés
```
up.sh                         # démarrage complet : InfluxDB (Docker) + application
server.sh                     # start/stop/restart/status de l'app seule (healthcheck TLS-aware)
docker-compose.yml            # InfluxDB 3 Core (8181 HTTPS, user non-root, secret token)
deploiement/                  # LIVRABLE de déploiement autonome (dans le tarball) : DEPLOY.md + scripts numérotés 10-proxmox-token.sh (PVE), 20-package-release.sh (dev), 30-env-setup.sh (.env), 40-tls-init.sh (certs, clés 644), 50-influxdb-init.sh (token admin) + prox4u.service
data/                         # tls/, influxdb/ + explorer/ (chown 1500:1500), consolidation-state.json
.env / sites.json             # config cluster (repli mono-endpoint) + topologie sites (repli legacy si pas de `topology` — champ endpoint)
clusters.json                 # endpoints Proxmox multi-cluster + topologie physique (PRA) (600, gitignored) — template : clusters.example.json
overcommit.json               # politique de surallocation + seuils d'usage (hot-reload, source unique du code couleur)
health.json                   # seuils + pénalités Health Score / PRA (hot-reload) — template : health.example.json
audit.json                    # checks + seuils du score de configuration (hot-reload) — template : audit.example.json
packages/shared/src/          # types (MultiDashboardSnapshot…), health.ts, pra.ts, capacity.ts, overcommit.ts, network.ts (builder topologie pur, 22 tests), storage-inventory.ts (vue stockage vCenter, 18 tests), storage-volumes.ts (cartographie iSCSI → LVM en arbre, 15 tests), vm-inventory.ts (filtre/tri/tree inventaire VM, 15 tests), i18n/ (+ 8 suites de tests)
packages/server/src/core/     # config (clusters.json + overcommit.json hot-reload), proxmox-client (getNetwork, getStorage, diskStorageOf — parse du datastore du disque VM), mock-source, poller multi-endpoints, influx, influx-consolidator, ws-hub
packages/server/src/modules/dashboard/routes.ts   # /api/* (?endpoint=, InfluxDB d'abord, repli RRD + "source")
packages/server/src/modules/supervision/routes.ts # /api/network-topology + /api/storage-inventory (cache 5 min) + /api/storage-datastore-history (séries d'occupation par datastore + prévision, datastore_metrics InfluxDB / repli RRD)
packages/server/src/modules/vminventory/routes.ts # /api/vm-config (live + config cache 1 h + snapshots à la demande, cache 5 min) + /api/vm-metrics (historique VM InfluxDB, cache 5 min)
packages/server/src/modules/nodesensors/routes.ts # /api/node-sensors (métriques locales Telegraf : SMART, capteurs, ZFS ARC, unités systemd — cache 1 min, base raw)
packages/server/src/modules/influxdb/routes.ts    # /api/influxdb (+ /history?range= + 7 POST /actions/*) — module InfluxDB 3 Core (santé + actions, guard groupes INFLUX_ACTION_GROUPS, audit influxdb.action)
packages/server/src/modules/auth/     # store (data/auth.json) + routes (login/me/logout/preferences/admin) + guard API & WS
packages/server/src/index.ts  # entry Fastify HTTPS + SPA + WS (buildEndpoints, fallback default)
packages/web/src/app.tsx      # router host : routes des plugins actifs + layout shell (ModuleDisabled si flag OFF)
packages/web/src/core/plugin/ # contrat (types zod, registry, loader, eventBus, logger) + core/config/features.ts (flags VITE_USE_PLUGIN_*)
packages/web/src/components/layout/           # sidebar (PluginMenu — l'arbre endpoints/nœuds Proxmox est un sous-menu repliable sous « Vue d'ensemble », plus de section PROXMOX), topbar (santé globale)
packages/web/src/plugins/hypervision/         # index.tsx (submenu + statusDot) + pages overview/endpoint/node (titres de page) + proxmox-nav-tree.tsx (sous-menu sidebar + pastille agrégée) + composants (menu order 10)
packages/web/src/plugins/network/             # topology.tsx + topology-flow (React Flow : layout pur, filtre, impact, PRA, drag, IfaceEdge), network-inventory, multi-select (menu order 20)
packages/web/src/plugins/storage/             # storage.tsx + storage-inventory (table vCenter : barre de capacité colorée, hiérarchie iSCSI → LVM, drill-down graphe Occupation + VMs, recherche, export CSV) + storage-volumes (panneau « Volumes physiques » en arbre repliable) (menu order 30)
packages/web/src/plugins/vm-inventory/        # vm-inventory.tsx + vm-tree (Datacenter→cluster→nœud), vm-table (filtres/tri), vm-detail (onglets Config/Réseau/Snapshots) (menu order 40)
packages/web/src/plugins/vm-inventory_v2/     # approche vCenter : arbre avec feuilles VM + détail plein écran (onglets, grille Résumé style vSphere) + bouton « Console web (UI PVE) » + colonne « Agent PVE » (version canonique = la plus récente)
packages/web/src/plugins/proxmox-inventory/   # inventaire consolidé multi-endpoints (une machine par ligne QEMU+LXC) : OS réel (agent), disques par fs, interfaces/IPs, tags, état agent PVE, filtres par colonne + export TXT/CSV/JSON (menu order 50)
packages/web/src/plugins/influxdb/            # page /influxdb (module InfluxDB 3 Core, menu order 80) : kpi-row, history-charts (24h/7j/30j), databases-card, archive-card, actions-panel (7 actions, visibles si canAct) — + widget `influxdb` dans hypervision_v4 (overview)
packages/web/src/components/auth/             # login-form, protected-route (ProtectedRoute+ModuleRoute), change-password-form, module-selector (une case par version)
packages/web/src/components/admin/            # module-catalog (une carte par version, sans activation), group-manager, user-manager
packages/web/src/pages/{login,profile,admin}/ # auth + admin (3 onglets : catalogue / groupes / utilisateurs)
data/auth.json                                # users/groups/modules/préférences (600, gitignored — comptes migrés de l'ancienne app)
packages/web/src/hooks/use-echart.ts              # wrapper ECharts (init paresseux)
packages/web/src/index.css                        # Tailwind v4 + tokens Tremor + @source inline
packages/web/public/                              # assets branding (WebP) : favicon + apple-touch-icon + images/ (emblème, wordmark, robots) — servis par Vite
images/                                           # sources PNG mascottes/logo (commitées) — sources des WebP de public/ et du site vitrine
skills/                                           # base de connaissance (trackée, livrée en prod) : 12 SKILL.md + README.md (inventaire, renvoi vers la skill `website` du repo prox4u_web) — .opencode/skills/ = symlinks locaux
```
