# Idées récupérées de ProxMenux (référence lecture seule)

Source : `/home/opencode/projet/ProxMenux` (toolkit d'admin PVE par nœud, AppImage).
Objectif : alimenter le monitoring/graphiques de prox4u sans réécrire le cœur.
Détail architecture/profil sécurité : skill `.opencode/skills/monitoring-proxmenux`.

Légende statut : ✅ déjà dans prox4u · 🔜 candidate (à planifier) · ⏸ écart assumé (architecture différente)

## 1. Alarmes & santé

| Idée ProxMenux | Détail | Placement prox4u | Statut |
|---|---|---|---|
| Hystérésis sortie (seuil de récupération distinct) | CPU : crit ≥95 % soutenu 5 min, sortie < 75 % pendant 2 min | moteur alarmes v2 (zone morte + durée min) | ✅ fait |
| Suppression par catégorie | durée de non-ré-alerte par type d'erreur | moteur v2 (suppression firing) | ✅ fait |
| Acknowledgment manuel | l'opérateur acquitte, plus d'alerte | ack moteur v2 + bouton UI | ✅ fait |
| Auto-résolution | condition disparue → erreur fermée seule + timeout 48 h | résolution sur récupération | ✅ fait |
| Persistances SQLite | survit redémarrages/updates | store timeline/disque prox4u | ✅ fait |
| **Notifications multi-canal** (Telegram/Gotify/Discord/Email/Pushover/Apprise) | `notification_channels.py`, retry, templates | canal NSCA existe ; un canal webhook/Telegram serait le prolongement naturel | 🔜 |
| **Alarme avec sa courbe** (`send_photo`, rendu ECharts serveur) | « combo InfluxDB + Telegram » | exporter un PNG du graphique via l'historique Influx | 🔜 |
| **Seuils utilisateur = overrides only** | `health_thresholds.json` ne contient que les overrides (forward-compatible) | pattern overcommit.json/audit.json déjà en place | ✅ fait |

## 2. Métriques nœuds (Telegraf / capteurs)

| Idée | Détail prox4u |
|---|---|
| **Historique température par DISQUE** (`disk_temperature_history.py`) | on a `smart_device` + `smart-temps` ; une courbe par disque physique dans l'UI (même infra que l'historique capteurs) 🔜 |
| **zram** (`zram_metrics.py`) | swap compressé lu depuis procfs/sysfs ; seuil « meaningful bytes » 1 MiB avant de rendre le ratio. Plugin `node-sensors` (table `zram`) 🔜 |
| **Résolveur capteurs CPU** (`cpu_sensors.py`, `temperature_sensor_resolver.py`) | « quel capteur appartient au CPU » — jamais montrer un capteur NIC/NVMe comme température CPU ; topology mise en cache | notre page capteurs liste tout — un regroupement « CPU / disques / autres » serait plus lisible 🔜 |
| **État lien par interface via sysfs** (`net_if_status.py`) | `psutil`/ethtool peut manquer les NIC down admin (r8169) ; sysfs = vérité | notre plugin `net` Telegraf lit déjà `/sys/class/net` — vérifier la couverture 🔜 |
| **Montages distants + stale NFS** (`mount_monitor.py`) | `/proc/mounts` filtré NFS/CIFS + `stat` borné en timeout — « stale NFS » = panne typique (c'est exactement l'incident NFS quorum du lab !) | table `mounts` Telegraf + check d'audit `stale_remote_mount` 🔜 |
| **Stockages PVE indisponibles** (`proxmox_storage_monitor.py`) | suivi des storages configurés devenus indisponibles | check d'audit Phase 2 (`storage.connected_storage`) 🔜 |
| **GPU SoC non-PCI** (`soc_gpu_stats.py`) | V3D/Mali/Adreno via sysfs driver | sans objet parc PVE x86 ⏸ |
| **Identité disque stable** (`disk_identity.py`, `smartctl_resolver.py`, `disk_temperature_history` keying) | udev/lsblk sans ouvrir le device ; quirks USB (sntasmedia/sat…) | notre table `smart_device` + `dm_names` couvrent l'essentiel ; resolver USB = si parc USB 🔜 |
| **Mémoire installée détaillée** (`memory_info.py`) | SMBIOS → EDAC → device-tree → meminfo | `node_hardware` existe ; enrichir DMI mem si besoin 🔜 |

## 3. Audit / bonnes pratiques

| Idée | Détail | Statut |
|---|---|---|
| 43 checks `audit_checks_pve.py` | catalogue annoté dans la skill §2.2 | Phase 1 ✅ (7) · Phase 2 ✅ (5) · Phase 3 ✅ (5) · Phase 5 ✅ (2) — restent : autostart ✅ fait, snapshots bloqués, bonds ✅, ARC ✅, orphaned_volumes, pool_integrity, ha_state, journal_size, boot_loader 🔜 |
| **Base d'erreurs connues** (`proxmox_known_errors.py`) | causes+solutions+sévérités pré-vérifiées → réduit les hallucinations IA et enrichit les alertes | join avec les alarmes (message enrichi) 🔜 |
| **Journal des changements** (`changes_journal.py`) | chaque script qui modifie l'hôte écrit un JSON par changement + copie digest | « timeline des changements » prox4u (plugin timeline existe — source PVE ; une source « changements config nœud » Telegraf serait complémentaire) 🔜 |
| **Grace period au démarrage** (`startup_grace.py`) | source unique de vérité : pas d'alerte pendant le boot (latence, storage pas prêt) | notre moteur a la durée min de firing ; un « boot grace » global serait un plus 🔜 |
| **Profils/politiques d'audit** (`audit_profiles.py`, `audit_policy.py`) | sévérités ajustables par profil | audit.json externalisé ✅ ; profils 🔜 |

## 4. Sécurité (leçons — skill §3)

- ❌ Ne JAMAIS shipper auth-off + bind toutes interfaces + HTTP clair (défaut ProxMenux) — prox4u est déjà plus prudent (auth module, Influx 127.0.0.1 par défaut).
- ✅ Scopes lecture vs opération si Phase 3 (actions power).
- **IA : Ollama local par défaut**, cloud opt-in explicite (ProxMenux envoie hôtes/sériels/SMART au cloud par défaut — risque documenté §3.2.3).
- Rate-limiting login + 2FA si module auth étendu.

## 5. Ceph (issue #8 — synthèse intégrée)

- ProxMenux `storage.ceph_health` = verdict + checks nommés + preuves, **rien d'autre** (pas de pool/PG/OSD séparés).
- prox4u va plus loin : `ceph_health/check/mon/osd/pg/pool/io/ver` en continu (Telegraf, shapes squid validées 2026-12-30) + checks en liste OU dict (shape ProxMenux gérée).

## 6. Priorités suggérées (prochaines récupérations)

1. **Alarme avec courbe** (Telegram/webhook + PNG depuis Influx) — forte valeur, infra prête.
2. **Stale NFS/montages distants** — l'incident quorum du lab montre le besoin ; table Telegraf simple.
3. **Historique température par disque** dans l'UI — réemploi du dialog historique capteurs.
4. **Regroupement capteurs CPU/disques/autres** — lisibilité page capteurs.
5. **zram** — table Telegraf + KPI swap complet.