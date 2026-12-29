# Deployment on a new server

End-to-end procedure to deploy the application on a dedicated server, **outside the Proxmox infrastructure**, without git (transfer of the `deploiement/` kit — the application travels in its tarball) and without any GUI (accounts and tokens created by commands).

> French version: [DEPLOY.md](./DEPLOY.md)

> **This `deploiement/` folder is the deployment deliverable — it is fully self-contained. Move the whole folder to the target and deploy from it**:
> - `DEPLOY.en.md` — this procedure;
> - `10-proxmox-token.sh` — to run **on each Proxmox server** (§2);
> - `11-proxmox-topology.sh` — to run **on the app server**: read-only topology probe + generation of the `topology` block of `clusters.json` (§2.1);
> - `12-pbs-token.sh` — to run **on the PBS server** (Proxmox Backup Server): read-only account + API token, `pbs` section of `clusters.json` (§2.2);
> - `20-package-release.sh` — to run **on the dev machine** to produce the tarball in `releases/` (§3);
> - `releases/prox4u-<date>.tar.gz` — **the application itself** (produced by 20);
> - `30-env-setup.sh`, `40-tls-init.sh`, `50-influxdb-init.sh` — installation **on the app server**, numbered in execution order, taking the install directory as argument (§5);
> - `prox4u.service` — systemd unit of the application server (§8).

```
Target server (app)                Proxmox VE servers × N
┌─────────────────────────┐        ┌──────────────────┐
│ /opt/prox4u    │  API   │ pveum (read-only │
│  app Node.js :8080      │◄──────►│ token)           │
│  InfluxDB Docker :8181  │  8006  └──────────────────┘
│  Explorer Docker :8888  │
└─────────────────────────┘
```

**Network**: outbound TCP **8006** from the app server to each Proxmox (PVE API) · **8007** to the PBS server (if the `pbs` section of `clusters.json` is set) · inbound TCP **8080** from the users' workstations.

---

## 0. Preflight & guided onboarding (plan 72)

Two new entry points for a **greenfield** deployment (fresh server; the client only has Proxmox and Centreon) — the rest of this procedure is unchanged.

- **`00-doctor.sh`** — read-only preflight ("is everything ready?"): system (node, pnpm, docker+compose, InfluxDB container healthy, domain DNS if Caddy deployed, port 8080, systemd, disk/RAM) · configuration (`.env` required keys, `clusters.json` fields/tokens/topology keywords, JSON validation of all `data/*.json` stores, sensitive-file permissions ≤ 600) · services (InfluxDB + token, PVE API per endpoint, PBS, systemd unit) · **TLS certificate expiry at J-30** (app cert + client-PKI cert if `/etc/prox4u/tls/fullchain.pem`, SAN check) · **topology vs API** (PVE nodes missing from `clusters.json`) and **nodes without a Telegraf agent** (`system` table, last 30 minutes). Exit codes: 0 green · 1 warnings · 2 blocking. Flags: `--json`, `--quiet`. **Writes nothing.**
- **`03-docker-install.sh`** — installs Docker + the compose plugin on a fresh server (idempotent, apt/dnf/yum, `--dry-run`); the §1 Docker prerequisite is now automated.
- **`22-wizard.sh`** — onboarding wizard, one entry point, 5 guided flows over the existing kit scripts (confirmation per step, re-runnable): `install` (greenfield chain doctor → docker → build → env → TLS → `docker compose up -d influxdb` + healthy wait → token → service → health check) · `cluster` (guide 10 on the PVE node as root → `clusters.json` upsert with backup → 11 topology → optional PBS → restart + check) · `nodes` (11 `--write` → exact Telegraf command to run **as root on each new node** → doctor) · `tls` (internal-domain DNS check → key + CSR generation with SAN — **the key never leaves the server** → send the CSR to the client PKI → deposit the signed cert → expiry + SAN → Caddy reload if deployed) · `centreon` (guide 70 on the Centreon central → admin-tab configuration → REST API probe). Flags: `--dry-run`, `--yes`.

**Public TLS (client PKI)**: an internal domain (e.g. `prox4u.m6`) rules out public ACME — the certificate is issued **manually by the client's PKI** (the `tls` flow above). The Caddy reverse proxy (`42-tls-pki.sh`, plan 72 lot C) is **pending**: target server chosen + client certificate received. `40-tls-init.sh` (self-signed) remains the lab/offline fallback.

---

## 1. Target server prerequisites

| Prerequisite | Version | Installation |
|---|---|---|
| Node.js | ≥ 20 (enforced by `engines` in `package.json`) | system package recommended (Nodesource) → `/usr/bin/node` |
| pnpm | ≥ 9 (pinned 12.4.2 via `packageManager`) | `npm install -g pnpm` (or `corepack enable`) |
| Docker + compose plugin | recent | `docker compose version` must respond |

## 2. Proxmox tokens — per cluster, no GUI

On **each** Proxmox server, as root. The script is idempotent and self-tests the API:

```bash
# from the development machine (the script is in the kit):
scp deploiement/10-proxmox-token.sh root@<pve>:/tmp/
ssh root@<pve> /tmp/10-proxmox-token.sh
```

The script creates, via `pveum` commands (no GUI):

1. the **"admin readonly" role `Prox4uReader`** — read-only over the whole datacenter: `DA.Read,DA.Audit,VM.Audit,VM.GuestAgent.Audit,Sys.Audit,SDA.Audit,SDI.Audit,SN.Audit`. `DA.Read` is the key: `/cluster/resources`, `/cluster/status`, `/nodes`, `/pools` and `/storage` require it — the predefined `PVEAuditor` role only includes *Audit* privileges (no `DA.Read`) → a `PVEAuditor` token returns **401** on `/cluster/resources`. Revival of the historical `ManagerReader` role, tuned to the app's endpoints — see the box below;
2. the dedicated user **`prox4u@pve`** (independent from LDAP/AD, revocable on its own);
3. the **API token** `prox4u` + rights on the whole datacenter (the role granted via `acl modify` — see the pitfall below);
4. a **self-test** (`GET /cluster/resources` + `/nodes/<n>/status` + `agent/get-fsinfo` on a running QEMU VM) confirming the rights are sufficient.

> PVEs already deployed with the historical `manager@pve` account **keep their account** (no migration) — `clusters.json` references the account per endpoint.

> **Granting the rights to an existing monitoring user** (e.g. `supervision@pam`, already in `.env`/`clusters.json`): the user needs the **`Prox4uReader`** role (datacenter read-only, `DA.Read` included):
>
> ```bash
> pveum acl modify / --user supervision@pam --roles Prox4uReader
> ```
>
> If you use **your own role** (not `Prox4uReader`), make sure it includes at least **`DA.Read`** (node/VM listing — without it, `/cluster/resources` returns 401 with a token) **and** `VM.GuestAgent.Audit` (QEMU disk usage) — otherwise the inventory empties or QEMU disk stays blank:
>
> ```bash
> pveum role modify <YourRole> --privs "DA.Read,DA.Audit,VM.Audit,VM.GuestAgent.Audit,Sys.Audit,SDA.Audit,SDI.Audit,SN.Audit"
> pveum acl modify / --user supervision@pam --roles <YourRole>
> ```

The token value is shown **once only** — the script prints a **paste-ready `clusters.json` block** (endpoint id/name/URL **auto-detected**: PVE cluster name, host IP); with `--write-clusters <file>`, it writes/merges the file directly (upsert by endpoint id, `chmod 600`, never a placeholder):

```
"user"       : "prox4u@pve"
"tokenId"    : "prox4u"
"tokenValue" : "<value>"
```

Optional script variables: `PVE_APP_USER` (default `prox4u@pve`), `PVE_TOKEN_ID` (default `prox4u`), `PVE_COMMENT`, `PVE_TOKEN_VALUE` (re-validate an **existing token without rotation** — its value cannot be re-queried), `PVE_URL` / `PVE_ENDPOINT_ID` / `PVE_ENDPOINT_NAME` (endpoint identity in `clusters.json`). Preview mode: `./deploiement/10-proxmox-token.sh --dry-run`.

> ### Real QEMU VM disk usage — guest agent
>
> The Proxmox RRD `disk` only measures **LXC container** disk usage; for **QEMU VMs it is 0** (PVE aggregates QEMU disk usage at the datastore level only, never per VM). The app therefore reads real QEMU disk usage via the **guest agent** (`qemu-guest-agent`):
>
> - **Endpoint**: `GET /nodes/{n}/qemu/{vmid}/agent/get-fsinfo` — returns **one filesystem per partition** (mount point + device + `used-bytes`/`total-bytes`). Only filesystems backed by a VM disk (non-empty `disk` field) are kept. Real network mounts (NFS/CIFS) have no `disk` field → automatically excluded.
> - **Per-partition chart**: the Monitor tab shows **one chart per filesystem** (e.g. `/` on `sda1`, `/NFS` on `sda6`) — used space + fs size (partition allocation), with a legend. Data is stored in the InfluxDB `vm_fs` measurement (one series per mount point) + a total aggregate in `vm_metrics` (`disk_bytes`/`disk_alloc_bytes`).
> - **Required privilege**: `VM.GuestAgent.Audit` **only** (agent read). `VM.GuestAgent.Unrestricted` is **not needed** (that is the privilege to run commands inside the guest, unused here). The kit grants it via the `Prox4uReader` role (included in its privilege list).
> - **Frequency**: the agent is queried **at most every 5 minutes** per VM (throttled in the poller) — disk usage changes slowly, no need to re-query on every 5 s tick.
> - **LXC**: no agent — a single rootfs filesystem, usage from the `disk` (used) / `maxdisk` (allocated) fields of `/cluster/resources`, already real.
> - **If the agent is absent / VM stopped / PVE without the endpoint**: the field is simply omitted (the chart "starts later", like I/O) — no error.
>
> **⚠️ PVE 9.1.1 caveat**: on that build the agent REST endpoints `agent/fs-info` ("not implemented") and `agent/exec` (HTTP 596 "Broken pipe") are **broken** — only **`agent/get-fsinfo`** works. That is why the app uses `get-fsinfo` (not `fs-info`/`exec`). On versions where `agent/exec` works, nothing changes on the app side.
>
> **⚠️ `pveum acl modify` pitfall**: `pveum acl modify <path> --user <u> --roles <R>` **REPLACES** the user's roles on that path. Running `pveum acl modify /vms --user prox4u@pve --roles <R>` with a `<R>` that does **not** include `VM.Audit` **removes** the VM listing right → `/cluster/resources` returns no VMs → **empty inventory**. That is why the script passes **the full role in a single command** (`--roles Prox4uReader`). To add a right without breaking read access: either the role already includes `VM.Audit` (the `Prox4uReader` case), or use the additive ACL `pveum acl add <path> --user <u> --roles <R>` (which **adds** a path/role without replacing).

### 2.1 Topology probe — read-only (`11-proxmox-topology.sh`)

Once the token is created, this script **probes** the endpoint (100% read-only — `GET` only, no `pveum`, no root, no token rotation) and **generates/updates the `topology` block** of `clusters.json` (PRA). Run from the **app server** (not a Proxmox node), driven by `clusters.json` — **text menu** to pick the cluster (multi-endpoint in prod):

```bash
# app server (user prox4u, /opt/prox4u):
deploiement/11-proxmox-topology.sh                          # text menu: pick the endpoint
deploiement/11-proxmox-topology.sh --endpoint VM-REC-46     # non-interactive (cron, runbook)
deploiement/11-proxmox-topology.sh --endpoint VM-REC-46 --emit    # paste-ready topology block
deploiement/11-proxmox-topology.sh --endpoint VM-REC-46 --write  # writes into clusters.json
deploiement/11-proxmox-topology.sh --endpoint VM-REC-46 --json   # machine output
```

The report shows: **access** (API + token, + PVE version if the `/version` endpoint is reachable — *soft* check, some PVE return 401 on `/version` even with a valid token without blocking the script), **cluster** (name, quorum), **nodes** (name · IP · state/maintenance · VMs/CTs · PVE comment), **shared storage** (capacity/used), and **consistency with `clusters.json`** (API nodes missing, stale nodes, remaining `A_CHANGER`, IP/URL drift). **Quorum nodes** (0 VM + 0 CT) are detected and flagged — witnesses with no absorption capacity (if in a separate building, the main site's PRA will be `crit` — expected behavior).

`--write` touches **only the `topology` field** of the selected endpoint (never `user`/`token`/`url`), with a `clusters.json.bak` backup and `chmod 600`. Careful merge: existing real values are **never** overwritten (order: existing value ≠ `A_CHANGER` → PVE node comment → `A_CHANGER` keyword).

Exit codes: `0` = OK · `1` = hard error (file, API, token) · `2` = drift or remaining `A_CHANGER` (cron-able).

### 2.2 PBS token — Proxmox Backup Server (`12-pbs-token.sh`)

If a **Proxmox Backup Server** is monitored (`pbs` section of `clusters.json`), this script runs **as root on the PBS server** (mirror of `10-proxmox-token.sh`, idempotent, self-testing). It creates, via `proxmox-backup-manager` commands (no GUI):

1. the dedicated user **`prox4u@pbs`** (local PBS realm, no password — token only);
2. the **API token** `prox4u` — value displayed **once** (UUID, cannot be re-queried);
3. the **read-only ACLs** — PBS only accepts built-in roles: `Audit` on `/` (task list, status) + `DatastoreAudit` on `/datastore` (datastores, capacity, snapshot listing, jobs — **without** reading backup data). No write privilege. ACLs are set on the user **and** on the token (« API tokens require their own ACL entries »);
4. an **auto-test** with the new token (`GET /admin/datastore` + `/<store>/status` + `/nodes/localhost/tasks` + the job endpoints `/admin/prune` `/admin/sync` `/admin/verify` `/status/datastore-usage`, plus a write attempt that must return **403** — proof of the read-only posture). The auth header is `Authorization: PBSAPIToken <tokenid><separator><secret>` — the PBS docs indicate `:` as separator, the PVE convention is `=`: the script tries both and keeps the one answering 200.

```bash
# from the development machine (the script is in the kit):
scp deploiement/12-pbs-token.sh root@<pbs>:/tmp/
ssh root@<pbs> /tmp/12-pbs-token.sh
```

The script prints a **paste-ready `clusters.json` block** (id/name/URL auto-detected); with `--write-clusters <file>`, it merges the `pbs` section directly (upsert by id, `chmod 600`, never a placeholder — the `endpoints`/`default` keys are never touched). Optional variables: `PBS_APP_USER` (default `prox4u@pbs`), `PBS_TOKEN_ID` (default `prox4u`), `PBS_COMMENT`, `PBS_TOKEN_VALUE` (re-validate an existing token without rotation), `PBS_URL` / `PBS_ID` / `PBS_NAME`. Preview: `./deploiement/12-pbs-token.sh --dry-run`.

Rotation: `proxmox-backup-manager user delete-token prox4u@pbs prox4u && proxmox-backup-manager user generate-token prox4u@pbs prox4u` then re-run the script with `PBS_TOKEN_VALUE=<value>` (or paste the printed block again).

## 3. Getting the code

Dedicated user on the target (common to both paths):

```bash
sudo useradd -r -s /usr/sbin/nologin proxmox
```

**Primary path — git** (the repo is self-contained: source + deployment kit + templates, no tarball needed):

```bash
sudo mkdir -p /opt/prox4u
sudo git clone https://git.prox4u.com/prox4u/prox4u.git /opt/prox4u
# or the public mirror: https://github.com/prox4u/prox4u.git
```

**Alternative — tarball** (no git on the target): the `deploiement/` folder is
**self-contained** (procedure + scripts + application tarball + systemd unit): move the
**whole folder**, nothing else.

```bash
# development machine:
./deploiement/20-package-release.sh    # build + deploiement/releases/prox4u-<date>.tar.gz

# move the whole kit to the target:
scp -r deploiement root@<target>:/tmp/
```

The tarball (in `deploiement/releases/`) contains source + pre-built `dist/`; no secrets are included (`.env`, `clusters.json`, `data/`, `logs/` are excluded — with a built-in guard in the script).

## 4. Application installation

**Git path** (primary) — build on the target:

```bash
cd /opt/prox4u
sudo ./deploiement/25-build.sh       # pnpm install (full) + build shared → server → web
sudo chown -R proxmox:proxmox /opt/prox4u
```

**Tarball path** (alternative — pre-built `dist/`):

```bash
# target server, from the kit:
cd /tmp/deploiement
sudo mkdir -p /opt/prox4u
sudo tar -xzf releases/prox4u-*.tar.gz -C /opt/prox4u
cd /opt/prox4u
pnpm install --prod                  # runtime dependencies only (dist is pre-built)
sudo chown -R proxmox:proxmox /opt/prox4u
```

A single user owns both the app **and** the data: the InfluxDB container will run with the same uid/gid (§5), avoiding any permission conflict on `data/`.

## 5. Local configuration

The scripts are **numbered in execution order** — run them one at a time, **from the kit**, with the install directory as argument:

```bash
cd /tmp/deploiement

# .env: created from the template, INFLUX_UID/GID (uid/gid of the proxmox user)
# and EXPLORER_SESSION_KEY are filled automatically:
./30-env-setup.sh /opt/prox4u proxmox

# self-signed certificates (app + InfluxDB) — add the SAN for remote access:
TLS_SAN_EXTRA="IP:<app-server-ip>" ./40-tls-init.sh /opt/prox4u

# InfluxDB admin token (updates .env automatically):
./50-influxdb-init.sh /opt/prox4u

# data ownership for the non-root container:
# (data/ is created by 30-env-setup.sh if absent — fresh git clone)
sudo chown -R proxmox:proxmox /opt/prox4u/data
```

> The directory argument is optional: from the installed tree (`/opt/prox4u/deploiement/…`), the scripts default to their parent directory.

The only manual check left in `.env`: confirm `TLS_KEY` / `TLS_CERT` / `INFLUX_CA_CERT` / `INFLUX_URL` (pre-filled with the right values).

> The SAN matters: users' browsers reach the app via the server's IP/hostname (not `localhost`) — without a matching SAN, browsers reject the certificate.

**InfluxDB: two databases, created and consolidated automatically** — `raw` (all raw metrics, 31-day retention) and `consolidated` (5-minute consolidated metrics, **infinite** retention, for long-term history). Both are created at app startup; the consolidator runs every 5 minutes (restart-safe via `data/consolidation-state.json`, backfill in one-day chunks after a long outage); reads automatically switch to `consolidated` for long timeframes. Fallback to Proxmox RRD if InfluxDB is unavailable.

### InfluxDB 3 Core — limits and management (target: 500 VMs 24/7)

InfluxDB 3 Core has hard limits (5 databases / 2000 tables / 500 columns — no impact here)
and **time** limits that matter: `--query-file-limit` (default 432 files = 72 h;
1 Parquet file / table / 10-minute block), **no compaction**, **no DELETE**,
**immutable** retention. The app manages these gaps with no new dependency (details:
`docs/plan-limites-influxdb3.md`):

- **Write backpressure**: sized queue (`INFLUX_QUEUE_MAX`, default 20 000) +
  larger batches (`INFLUX_FLUSH_MAX_LINES`, default 1 000) + dead-letter after
  `INFLUX_FLUSH_MAX_RETRIES` (default 3) consecutive failures. Drop counters exposed
  in `/api/health` (`influx` section) + alerts.
- **Chunked long-term queries**: windows > ~69 days are split into chunks of
  `INFLUX_QUERY_CHUNK_DAYS` (default 30 days = 4 320 files < `INFLUX_QUERY_FILE_LIMIT`) —
  the "1 year" sensor/SMART history view works.
- **Self-monitoring**: `GET /api/influxdb` (status, write counters, query stats,
  file headroom) + `influxdb_self` self-telemetry (1 line/tick) + alerts
  `influxdb-down` / `influxdb-write-drops` / `influxdb-file-limit`.
- **Archiving**: an archiver exports `consolidated` beyond `INFLUX_ARCHIVE_AGE_DAYS`
  (default 90 days) to CSV (1 file / table / day) in `INFLUX_ARCHIVE_DIR`
  (default `data/influx-archive/`), every `INFLUX_ARCHIVE_INTERVAL_HOURS` (default 6 h),
  with state resume (`data/archive-state.json`).
- **Backups**: `POST /api/influxdb/actions/database/backup` creates a persistent ZIP
  (one CSV per table + manifest) in `INFLUX_BACKUP_DIR` (default `data/influx-backups/`),
  restorable via `database/restore` (line-protocol re-injection); `database/drop` accepts
  `backup: true` (mandatory prior backup). Downloadable from the UI
  (`GET /api/influxdb/actions/download?file=backup-*.zip`).
- **"InfluxDB" module (vision + action)**: `/influxdb` page (KPIs, 24 h/7 d/30 d graphs,
  databases, archive, backups) + overview widget. **Actions** (flush, archiving, database
  backup/restore, database/table recreate/drop — `POST /api/influxdb/actions/*`) are
  restricted to the admin role
  **or** members of the `INFLUX_ACTION_GROUPS` groups (default
  `Administrateurs,Exploitations`, comma-separated names; empty = admin only). Each action
  is logged in the admin audit (`influxdb.action`). Details: `docs/plan-module-influxdb.md`.

**Retention strategy**:

| Tier | Retention | Mechanism |
|---|---|---|
| `raw` | 31 days | native InfluxDB purge (retention immutable at creation) |
| `consolidated` | ∞ (monitored) | 5/15-min buckets; file headroom tracked via `/api/influxdb` |
| `data/influx-archive/` | beyond 90 days | CSV export queryable outside InfluxDB (DuckDB/Excel) |

> If `consolidated` (∞) growth becomes critical: recreate it with finite retention
> (e.g. 2 years) — "Recreate database" button in the InfluxDB module (restricted to the
> `INFLUX_ACTION_GROUPS` groups) — and rely on the CSV archive for anything older.

## 6. Monitored endpoints

> **UI (plan 73)**: the admin tab **« Monitored servers »** (/admin) does this pasting from the interface — `clusters.json` CRUD (endpoints + PBS + topology), **write-only** tokens (never read back), **Test** button (read-only probe), **Probe PVE** (prefills the topology), **Apply without restart** (hot reload of the poller). The CLI scripts below remain the no-UI / bootstrap path.

```bash
cd /opt/prox4u
cp clusters.example.json clusters.json    # fill in one block per cluster (§2)
chmod 600 clusters.json
```

- **`clusters.json` → `topology` (recommended)**: physical topology per endpoint — the cluster's node list + `site` / `batiment` (building) / `salle` (room) for each node. **PRA sites are derived** from it (grouped by site + building). `10-proxmox-token.sh` auto-detects the nodes (PVE API `/cluster/nodes`) and asks for the location (shortcut "same location for all", or env `PVE_SITE` / `PVE_BATIMENT` / `PVE_SALLE` for non-interactive use) — the `clusters.json` block it prints already includes `topology`. **Each node's PVE `comment` (`GET /nodes/{n}` → `comment`, set via `pvesh set /nodes/<node> -comment "Site X / Building Y / Room Z"`) is read and used as the prompt default**: split on " / ", " - " or ", " (spaced) → `site`/`batiment`/`salle`; single value → `site`; absent → keyword `SITE_A_CHANGER` / `BATIMENT_A_CHANGER` / `SALLE_A_CHANGER`. Press Enter on empty → the displayed default is written; if it is a keyword, the app **warns at startup** to fix it (editable later in `clusters.json` + restart).

  | Field | Type | Role |
  |---|---|---|
  | `topology.nodes[].name` | string | PVE node name (hostname, as in Proxmox). |
  | `topology.nodes[].url` | string (optional) | Node API URL (`https://<ip>:<port>`) — **cold-start failover**: the app initializes its failover list with these URLs at startup (if the primary node is down at boot, it fails over to a valid node without a single successful poll). Emitted automatically by `10-proxmox-token.sh` (IP read from `/cluster/resources`). |
  | `topology.nodes[].site` | string | Site (physical location). |
  | `topology.nodes[].batiment` | string | Building — **PRA unit** (fire, power outage). |
  | `topology.nodes[].salle` | string | Room (informational — not used by PRA). |

  **Example** (`clusters.example.json`):
  ```json
  "topology": {
    "nodes": [
      { "name": "pve-node1", "url": "https://192.168.1.80:8006", "site": "Main site", "batiment": "A", "salle": "S10" },
      { "name": "pve-node2", "url": "https://192.168.1.81:8006", "site": "Main site", "batiment": "A", "salle": "S10" },
      { "name": "pve-node3", "url": "https://192.168.1.82:8006", "site": "Main site", "batiment": "B", "salle": "S20" }
    ]
  }
  ```

  **Rules**:
  - The `clusters.example.json` template contains **keywords to replace** (`SITE_A_CHANGER`, `BATIMENT_A_CHANGER`, `SALLE_A_CHANGER`) + the real node names (as in Proxmox); the app **warns at startup** if keywords are left unfilled.
  - **PRA is only computed when nodes are spread across ≥ 2 buildings** (all nodes in the same building → `na` — "same location → no PRA").
  - Rooms within the same building share the risk (fire, power outage): PRA grouping is at the **building** level, not the room level.
  - The **global PRA** (cross-endpoint) reuses the same derivation: if a building goes down, the other buildings of **all** endpoints can absorb it (prerequisite: identical storage across sites — disk is excluded from the calculation).
  - **API failover**: if the primary URL's node is down, the app fails over to the other cluster nodes (same token, cluster-wide valid) — the topology `url` fields make this failover possible **from startup** (cold-start); runtime discovery (IPs from `/cluster/status`) complements the list on every poll. The UI shows an "API via \<host\>" badge when running through a fallback node.
  - After modifying `clusters.json` → **restart** the application.

- **`sites.json`** (legacy fallback, template `sites.example.json`): node → building mapping, used **only for endpoints without `topology` in `clusters.json`** (backward compatibility). Each site (building) is bound to an endpoint via the `endpoint` field.

  | Field | Type | Role |
  |---|---|---|
  | `id` | string | Stable site identifier (slug) — used in URLs, the InfluxDB tag and the PRA site id. |
  | `name` | string | Display name (the building). |
  | `endpoint` | string | Id of the bound endpoint (cf. `clusters.json`). **Omitted = default** (the site applies to all endpoints). |
  | `nodes` | string[] | Names of the PVE nodes belonging to this building (as in Proxmox). |

  **Example** (`sites.example.json`):
  ```json
  {
    "sites": [
      { "id": "batiment-a", "name": "Building A — datacenter", "endpoint": "cluster-prod", "nodes": ["pve-node1", "pve-node2"] },
      { "id": "batiment-b", "name": "Building B — annex", "endpoint": "cluster-prod", "nodes": ["pve-node3"] },
      { "id": "site-agence", "name": "Branch site", "endpoint": "cluster-agence", "nodes": ["pve-agence1"] }
    ]
  }
  ```

  **Rules**:
  - **Map every node** to a building: an unmapped node shows up in the UI's "unmapped nodes" box and is **not covered by PRA**.
  - **PRA is only computed when nodes are spread across ≥ 2 sites** (single-node cluster, or all nodes on the same site → `na`).
  - After modifying `sites.json` → **restart** the application.

- **`overcommit.json`** (already in the package): overcommit thresholds + usage color code; sane defaults provided, hot-reloadable (no restart).

- **`health.json`** (already in the package, template `health.example.json`): **Health Score + PRA thresholds and penalties**; sane defaults provided, **hot-reloadable (no restart)**. Optional file — absent → built-in defaults.

  | Block | Fields | Role |
  |---|---|---|
  | `thresholds` | `warn`, `crit` | Cluster CPU/RAM usage: ≥ `warn` → warn penalty, > `crit` → crit penalty (%). |
  | | `praWarn`, `praCrit` | PRA absorption: ≥ `praWarn` → warn, > `praCrit` → crit (%). |
  | | `healthNominal`, `healthDegraded` | Score label: ≥ nominal → Nominal, ≥ degraded → Degraded, else Critical. |
  | `penalties` | `nodeDown`, `quorumLost`, `qdeviceDown`, `cpuCrit`/`cpuWarn`, `ramCrit`/`ramWarn`, `diskCrit`/`diskWarn`, `praCrit`/`praWarn` | Points removed from 100 for each penalty reason. |

  **Rules**: `crit ≥ warn`, `praCrit ≥ praWarn`, `healthNominal ≥ healthDegraded` (validated on load). After modification → **applied on the next tick, no restart**.

- **`audit.json`** (already in the package, template `audit.example.json`): **configuration score checks** (Audit / best-practices module); sane defaults provided, **hot-reloadable (no restart)**. Optional file — absent → built-in defaults.

  | Block | Fields | Role |
  |---|---|---|
  | `penalties` | `crit`, `warn`, `info` | Points removed from 100 per finding of each severity. |
  | `labelNominal`, `labelDegraded` | — | Score label: ≥ nominal → Compliant, ≥ degraded → To improve, else To review. |
  | `checks` | one block per check (`enabled` + thresholds) | Enable/disable each check + tune its thresholds (e.g. `stuck_snapshots.maxAgeDays`, `disk_service_life.warnPct`/`critPct`, `zfs_arc_max.maxPctOfRam`). |

  **Rules**: each check can be disabled (`"enabled": false`); thresholds only apply when the check is enabled. After modification → **applied on the next tick, no restart**. The full check catalog (why / how / thresholds) is in the `audit` skill.

### 6.1 TLS verification of the Proxmox APIs (`caFile`) — recommended

By default (`TLS_REJECT_UNAUTHORIZED=false`), Prox4u **accepts the self-signed certificates of the Proxmox APIs without verifying them**: an attacker positioned on the network between the two servers (MITM) could impersonate the PVE node and **steal the PVEAPIToken** (full cluster access). The app **warns at startup** about which endpoints are not verified.

The remedy, per endpoint: **`caFile`** in `clusters.json` — the PEM of the authority that signed the PVE API certificate (the **cluster root CA**, shared by all nodes: `/etc/pve/pve-root-ca.pem` on any node). Setting a `caFile` → **TLS verification is enabled for that endpoint automatically**, without touching `.env`.

```bash
cd /opt/prox4u
./deploiement/41-tls-pve-ca.sh --dry-run     # show the actions (whole fleet)
./deploiement/41-tls-pve-ca.sh               # all endpoints
./deploiement/41-tls-pve-ca.sh my-cluster    # selected endpoints (clusters.json ids)
```

For each endpoint, the script:
1. **fetches the CA** over ssh (`ssh root@<node> cat /etc/pve/pve-root-ca.pem`) → `certs/pve-<id>.pem` (chmod 600);
2. **verifies it** against the certificate actually presented by the API (`openssl s_client … -CAfile …`) — a wrong CA makes the endpoint **fail** (clusters.json not patched);
3. **patches `clusters.json`** (`caFile` added, `clusters.json.bak-<timestamp>` backup beforehand).

**Manual fallback** (ssh not set up): copy `/etc/pve/pve-root-ca.pem` from a PVE node (PVE web shell, `scp`…) to `certs/pve-<id>.pem`, then rerun the script (it detects the file, verifies and patches) — or `--pem <id>=<file>`.

**On restart**, for each endpoint with `caFile`: the CA is read and validated; missing file or invalid PEM → **explicit startup error** (no silent TLS failure on the first poll).

**Global switch (fleet-wide enforcement)**: once **all** endpoints have a `caFile`, set `TLS_REJECT_UNAUTHORIZED=true` in `.env` and restart. The server then **refuses to start** if any endpoint lacks a `caFile` (error listing the concerned ones) — verification cannot silently regress. No development required for this switch.

## 7. Start + verification

```bash
cd /opt/prox4u
./up.sh                                # InfluxDB (Docker) + Explorer + application (dist build — §4)
curl -k https://localhost:8080/api/health
docker compose ps                      # influxdb → "healthy"
tail -n 50 logs/server.log
```

Expected checks:

- `/api/health` → `200`;
- `docker compose ps` → InfluxDB container **healthy**;
- `logs/server.log` → line `InfluxDB prêt : bases raw (31 j) + consolidated (∞)` (or "RRD fallback" if InfluxDB is disabled);
- browser on `https://<server-ip>:8080` (self-signed certificate: accept the exception) → **LIVE** badge, endpoints listed in the sidebar, Health Score computed;
- `logs/server.log`: one tick per endpoint with no PVE authentication error.

> The InfluxDB API port 8181 is bound to **localhost + `INFLUX_LAN_BIND`** (the app connects locally via 127.0.0.1). `INFLUX_LAN_BIND` is auto-filled by `30-env-setup.sh` with the server's IP: it exposes the API on the internal network **for the Proxmox nodes' Telegraf agents only** (local metrics writes: SMART, temperatures, ZFS…). Set `INFLUX_LAN_BIND=` empty to go back to localhost-only. Explorer (8888) stays reachable.

## 8. Boot persistence

```bash
cd /opt/prox4u

# 1. up-to-date build (the service runs dist, not the source):
./deploiement/25-build.sh

# 2. stop the manual instance (port 8080 will be taken by systemd):
./server.sh stop

# 3. install + enable the service (as root) — user + install dir:
sudo ./deploiement/install-service.sh proxmox /opt/prox4u

systemctl status prox4u
```

The `install-service.sh` script (idempotent): checks the build → **frees port 8080** (stops the lab user service §8.1 + any dev tsx instance) → **fills the unit template** (`__APP_USER__`/`__APP_DIR__`/`__NODE_BIN__`) and copies it to `/etc/systemd/system/` → `daemon-reload` + `enable` + `start` → checks `/api/health`.

The unit (`deploiement/prox4u.service`, **template** — no more hard-coded values): `Restart=always` (RestartSec 5), `WantedBy=multi-user.target` → **boot start (no login)** + auto-restart on crash.

InfluxDB and Explorer are Docker containers with `restart: unless-stopped` → they start with the Docker service at boot. The systemd unit restarts the app on crash (`Restart=always`) and at boot.

### 8.1 Lab variant — systemd USER service (no sudo)

For environments without sudo (lab): a **user** unit (`deploiement/prox4u.user.service`), same behaviour (`Restart=always`, auto-start), running the **build** from the repo (not `/opt/prox4u`).

```bash
mkdir -p ~/.config/systemd/user
sed -e "s|__APP_DIR__|$(pwd)|g" -e "s|__NODE_BIN__|$(command -v node)|g" \
  deploiement/prox4u.user.service > ~/.config/systemd/user/prox4u.service
systemctl --user daemon-reload
systemctl --user enable --now prox4u
systemctl --user status prox4u
```

- **Remove the cron** `* * * * * server.sh start` / `@reboot server.sh start` before enabling (port 8080 conflict: the cron would restart the dev tsx over the service).
- After any server change: `pnpm --filter @prox4u/server build && systemctl --user restart prox4u` (the service runs `dist`, not the source).
- Development (hot-reload): `systemctl --user stop prox4u && npm run dev`.
- Boot **without an open session** (once, sudo): `sudo loginctl enable-linger $USER`.
- Logs: `journalctl --user -u prox4u -f` (and `logs/server.log`).

## 9. Day-2 operations

| Operation | Commands |
|---|---|
| **Update** | **Git path**: `cd /opt/prox4u && git pull && ./deploiement/25-build.sh && sudo systemctl restart prox4u` · **Tarball path**: `./deploiement/20-package-release.sh` (dev) → `scp deploiement/releases/prox4u-*.tar.gz target:/tmp/` → `sudo tar -xzf /tmp/prox4u-*.tar.gz -C /opt/prox4u` → `pnpm install --prod` → `sudo chown -R proxmox:proxmox /opt/prox4u` → `sudo systemctl restart prox4u` |
| **PVE token rotation** | on the PVE: `pveum user token del prox4u@pve prox4u && pveum user token add prox4u@pve prox4u --privsep 0` (historical account: `manager@pve manager`) → update `clusters.json` (or re-run the script with `PVE_TOKEN_VALUE=<value>`) → `sudo systemctl restart prox4u` |
| **Topology update** | on the app server: `./deploiement/11-proxmox-topology.sh` (menu) or `--endpoint <id> --write` — read-only on the PVE side, writes only the `topology` field (backup `.bak`) → `sudo systemctl restart prox4u` if `topology` changed (PRA) |
| **Remove an endpoint** | remove the block from `clusters.json` (auth + `topology`) (+ its site in `sites.json` if legacy fallback) → restart |
| **Logs** | `logs/server.log` (app) · `docker compose logs influxdb` |
| **Backup** | all state is in `data/` (InfluxDB, consolidator state, **CSV archive `data/influx-archive/`**, TLS certificates, admin token) — copy `data/` + `.env` + `clusters.json` + `sites.json` |

> **PBS (phase 1B)**: the Proxmox Backup Server token will be created the same way by commands (`pbs config add-user` + token via API) — procedure to be completed when PBS is deployed.

### Troubleshooting "pnpm / corepack"

`./deploiement/20-package-release.sh` (or `./deploiement/25-build.sh`, or plain `pnpm`) fails with:

```
Error: Cannot find module '…/.cache/node/corepack/pnpm/<ver>/bin/pnpm.cjs'
```

**Cause**: the installed `corepack` is too old (typically the apt `node-corepack` 0.24.0 package) and expects the old `bin/pnpm.cjs` binary, whereas pnpm 12.x ships `bin/pnpm.mjs`. The project pins `pnpm@12.4.2` (`packageManager` field).

**Fix** — upgrade corepack:

```bash
sudo apt install -y npm
sudo npm install -g corepack@latest
sudo apt remove -y node-corepack     # removes the /usr/bin/pnpm 0.24.0 shim
corepack enable
pnpm -v                              # should print 12.4.2
```

Alternative without corepack (standalone pnpm):

```bash
curl -fsSL https://get.pnpm.io/install.sh | env PNPM_VERSION=12.4.2 sh -
sudo apt remove -y node-corepack     # prevents the shim from shadowing standalone pnpm
exec $SHELL -l                       # reload PATH
```

## 10. Node agent (Telegraf)

Optional but recommended: the PVE API does not expose **local metrics** (disk SMART,
temperatures, ZFS ARC, systemd units, host I/O, per-NIC network, cluster quorum detail,
pending reboot, pending security updates). The **Telegraf** agent collects them on each PVE
node and pushes them to InfluxDB (`raw` database).

> Without the agent, the application runs in **degraded mode**: no SMART/temperatures, no
> per-disk I/O or per-VM-interface traffic, and the 5 agent-based audit checks
> (`disk_errors`, `disk_service_life`, `failed_units`, `pending_reboot`, `security_updates`)
> stay silent.

### 10.1 Running it

On **each PVE node** (bare-metal — not inside a VM/CT), as **root**, with the kit script:

```bash
export TELEGRAF_INFLUX_TOKEN="<InfluxDB admin token>"   # = INFLUX_TOKEN from the app .env
bash 60-telegraf-nodes.sh            # or --dry-run to preview (nothing is executed)
```

The kit **ships the telegraf .deb** (`deploiement/packages/telegraf_*.deb`): place it in the
current directory, next to the script, or in `packages/` (or point
`TELEGRAF_DEB=/path/to/telegraf.deb`) → the script runs `dpkg -i` **without the InfluxData
repo and without internet** (prod nodes with no/slow access). The InfluxData repo is only used
as a fallback (no local .deb).

The script is **idempotent and re-runnable** (redeployment): the existing `telegraf.conf` is
backed up (`.bak.<ts>`), the exec scripts are overwritten, Telegraf is (re)started. If Telegraf
is already installed, it does **not** re-download the InfluxData GPG key nor re-run `apt`
(the LAN→internet network can be flaky). Before any installation, a **fail-fast probe** checks
that InfluxDB is reachable from the node (otherwise `die` — no apt/config/service only to
discover the failure at the end).

### 10.2 Environment variables

| Variable | Required | Default | Note |
|---|---|---|---|
| `TELEGRAF_INFLUX_TOKEN` | **yes** | — | InfluxDB API token (= `INFLUX_TOKEN` from the app `.env`). **Different in prod** → pass the prod token |
| `INFLUX_URL` | no | `https://192.168.1.180:8181` | InfluxDB address — **30-env-setup.sh bakes the site's `INFLUX_LAN_BIND` IP** into the script (git default = lab); pass as a variable to override |
| `INFLUX_BUCKET` | no | `raw` | target database |
| `INFLUX_ORG` | no | `influxdb` | organization (`influxdb_v2` plugin) |
| `PING_TARGET` | no | = host:port of `INFLUX_URL` | ping target (plugin currently disabled — no `CAP_NET_RAW`) |
| `NODE_TAG` | no | `hostname` | `node` tag written to InfluxDB — **must match the node name in PVE** (otherwise the app does not consume the data) |
| `TELEGRAF_DEB` | no | .deb in the current directory, next to the script, or in `packages/` | path to a local telegraf .deb → `dpkg -i` without the InfluxData repo (the kit ships `deploiement/packages/`) |

> The InfluxData GPG key (fingerprint `24C9…F927`) is the vendor's **official signing key** —
> identical in every environment, and no longer downloaded on redeployment.

### 10.3 Verification

The script **self-tests** at the end of the run (service active + InfluxDB write confirmed).
Then, from the prox4u server, confirm the tables are populated:

```bash
cd prox4u && TOK=$(grep '^INFLUX_TOKEN=' .env | cut -d= -f2)
curl -sk https://localhost:8181/api/v3/query_sql -H "Authorization: Bearer $TOK" \
  -H 'Content-Type: application/json' \
  -d '{"db":"raw","q":"SELECT table_name FROM information_schema.tables WHERE table_name IN ('\''smart_device'\'','\''sensors'\'','\''zfs'\'','\''systemd_units'\'','\''disk'\'','\''diskio'\'','\''cpu'\'','\''mem'\'','\''system'\'','\''dm_names'\'','\''net'\'','\''net_if_mac'\'','\''node_hardware'\'','\''quorum_detail'\'','\''reboot_pending'\'','\''security_updates'\'')"}'
```

**16 tables** expected (10 native plugins + 6 exec scripts). The agent-based audit checks
activate on the next poller tick (5-min caches). Troubleshooting on the node:
`journalctl -u telegraf -n 30 --no-pager`.

> **debsecan CVEs (optional, F2 #56)** : the `node_cve` + `cve_packages` tables (« CVE — per
> node » widget + node section) require `apt install debsecan` on each node — **optional
> dependency**: without it the exec script exits immediately (fail-graceful, no impact).
> debsecan downloads vulnerabilities from security-tracker.debian.org (**internet required** —
> nodes without internet: no writes, never a false 0) and the script is **throttled to 6 h**
> (stamp `/var/tmp/prox4u-cve-last-run`). A weekly `debsecan-update` cron is recommended
> (refreshes the local vulnerability database). Counts are per **Debian urgency**
> (high/medium/low) — debsecan has NO « critical » tier (it is not CVE severity). Verify:
> `SELECT * FROM node_cve` (1 row/node/run, `total=0` = healthy node).

## 11. Centreon — account, API token & NSCA (« Alarmes & Centreon » module)

Optional: the « Alarmes & Centreon » module (`centreon-nsca` family) provisions passive
services on a **Centreon central** (versions **22 → 26**) and sends NSCA frames to it. The kit
script prepares the central, **idempotently**:

1. permission group `groupeprox4u` (CLAPI `ACLGROUP`);
2. account `prox4u` (**global admin**: `contact_admin=1`) + membership in the group. The admin
   flag is set via CLAPI `CONTACT -a setparam -v "prox4u;admin;1"` — **the CLAPI parameter is
   named `admin`, NOT `contact_admin`** (that's the DB column; the other name is a no-op).
   **Required**: without it, the new API `/api/latest/` returns **403** on every resource even
   with a valid token (gotcha validated on Centreon 26.10);
3. **API token** generated + inserted in the DB (`security_token` +
   `security_authentication_tokens`, 21.10+ schema; fallback `token` table ≤ 20.x) — shown
   **once only** — the script's **only DB access** (there is no CLAPI equivalent to generate a
   token);
4. **NSCA password** generated + written to `nsca.cfg` on the **central** (the NSCA listener
   runs on the central's machine — best-effort, the `nsca` daemon is a centreon-engine add-on,
   install it if missing).

> **CLAPI first**: the group + account go through CLAPI (`ACLGROUP`/`CONTACT`), and the NSCA
> target is the central itself (machine IP) — **no DB poller listing**. The DB is only touched
> for the token (and rotation/removal via `--rotate-token`/`--remove`).
>
> ⚠ **Legacy API `/api/restapi` removed in 26.10** (404): the app's REST v1 transport
> (`provision.ts`, Basic auth on `/api/restapi/*`) no longer works on recent versions →
> refactor to `/api/latest/` + `X-AUTH-TOKEN` (issue #13). NSCA (TCP 5668) is independent.

### 11.1 Procedure (admin, on the central)

The script is **self-contained** (a single file, ~420 lines) — dependencies `curl`, `python3`,
`openssl`, `mysql`, all present by default on a Centreon central. It must run **as root on the
central** (DB access is required for the token).

**Step 1 — Copy the script to the central.** From the dev machine (or the Prox4u server, where
the kit lives in `deploiement/`):

```bash
scp deploiement/70-centreon-setup.sh root@<central-ip>:/root/
```

**Step 2 — Preview (nothing is executed, no prompts).** On the central, as root:

```bash
bash /root/70-centreon-setup.sh --dry-run
```

**Step 3 — Real run (interactive).** The admin enters, as prompted:

```bash
bash /root/70-centreon-setup.sh
```

1. **Centreon admin login** (default `admin`) + **password** (masked entry);
2. **`prox4u` account password** (entry + confirmation);
3. **DB password** (only if the automatic access fails — fallback: `centreon.conf.php`/
   `centreon` credentials, then root via unix socket).

The script creates the group (CLAPI) + account (CLAPI) + token (DB) + NSCA password (on the
central), then **self-verifies** (token accepted by the new API `/api/latest/` via the
`X-AUTH-TOKEN` header + NSCA listener over TCP) and prints a **summary** at the end.

**Step 4 — Enter the summary into Prox4u.** Copy the summary config into **Admin → Centreon
(NSCA)** (see §11.3). The token and the NSCA password appear **once only** (§11.3).

**Step 5 — Check the NSCA daemon** (best-effort): the script writes `nsca.cfg` on the central,
TCP-tests the listener, and restarts the `nsca` daemon if it is already running (to load the new
password). Installing the `nsca` daemon (centreon-engine add-on) remains the admin's job
(on-screen warnings).

**Re-run / maintenance** (idempotent — re-runnable with no side effects):

| Flag | Effect |
|---|---|
| *(none)* | recreates what is missing, reuses existing token/NSCA password |
| `--dry-run` | preview, nothing is executed |
| `--rotate-token` | new API token (the old one is revoked) |
| `--rotate-nsca` | new NSCA password (rewrites `nsca.cfg`) |
| `--remove` | cleans up group/account/token (services created by the module are **kept**) |
| `--token-only` | **token only**, non-interactive (no group/account/NSCA) — see §11.4 |

### 11.2 Environment variables

| Variable | Default | Note |
|---|---|---|
| `CENTRON_URL` | `http://localhost/centreon` | central base URL **for the script** (it runs on the central → `localhost` OK) |
| `REST_URL_PROX4U` | computed (central IP + `CENTRON_URL` path) | REST URL to **enter in Prox4u** (reachable over the network, not `localhost`) |
| `GROUP_NAME` | `groupeprox4u` | permission group name |
| `USER_LOGIN` | `prox4u` | account login |
| `USER_EMAIL` | `prox4u@localhost` | account email |
| `NSCA_PORT` | `5668` | NSCA listener port |
| `NSCA_CFG_PATH` | `/etc/centreon/nsca.cfg` | `nsca.cfg` path on the central |
| `NSCA_CHECK_COMMAND` | `/usr/bin/centengine -c /etc/centengine/centengine.cfg --external-command` | check submission to centengine — **verify** per environment |
| `DB_USER` / `DB_NAME` / `DB_PASS` | read from `/etc/centreon/centreon` then `centreon.conf.php` | DB credentials (token) — fallback root via unix socket, then prompt |

### 11.3 Prox4u config (Page 3 + `.env`)

After the run, fill in Prox4u with the printed summary: **Transport** REST (URL = **central's
external URL**, user = `prox4u`) + **NSCA** (server = **central IP**, port). The **non-secret
fields** (URL, user, host, port) are entered in the UI (Admin → Centreon (NSCA)).

**The secrets (token / passwords) go in the Prox4u server's `.env`** — they no longer transit
through the interface:

```bash
# Prox4u server .env (values from the script's summary)
CENTREON_REST_TOKEN="<API token from the summary>"       # API token (REST)
CENTREON_NSCA_PASSWORD="<NSCA password from the summary>" # NSCA password
CENTREON_CLAPI_PASSWORD="<admin mdp>"                     # CLAPI password (if CLAPI transport)
```

> ℹ️ **`.env` precedence**: if a `CENTREON_*` variable is set, it **overrides** the value entered
> in the UI (stored in `data/centreon-nsca.json`). The UI then shows "Provided via .env ({{var}})"
> under the affected field. The UI values remain a fallback if the `.env` is empty. Restart the
> server after modifying the `.env`.

> ⚠ **REST URL ≠ `localhost`**: the Prox4u server is on a **different machine** than the
> central → the URL to enter must be reachable over the network (e.g.
> `http://192.168.1.130/centreon`), **not** `http://localhost/centreon`. The script prints it
> in the summary (`REST URL … ← to enter`) — same scheme + path as `CENTRON_URL`, host = the
> central's real IP. Override: `REST_URL_PROX4U` (if the central is reached via a hostname/proxy).

> ⚠ The token and the NSCA password are shown **once only** (and stored in the DB). If lost,
> re-run with `--rotate-token` / `--rotate-nsca`.
>
> ⚠ **NSCA**: the `nsca` daemon (centreon-engine add-on) must be installed + running on the
> central. The script writes `nsca.cfg`, TCP-tests the listener, and restarts the daemon if it
> is already running; installing the daemon remains the admin's job (best-effort).

### 11.4 API token only — `--token-only` mode

To touch **only the token** (without recreating group/account/NSCA), `70-centreon-setup.sh`
offers a **non-interactive** `--token-only` mode (run as root on the central, like §11.1 — only
DB access is required, no admin credentials to enter). It assumes the `prox4u` account
**already exists** (created by the full mode or manually); otherwise it stops with a clear
message.

```bash
bash /root/70-centreon-setup.sh --token-only                 # creates the token (or reuses the existing one)
bash /root/70-centreon-setup.sh --token-only --rotate-token  # regenerates the token (the old one is revoked)
bash /root/70-centreon-setup.sh --token-only --remove        # deletes the token
bash /root/70-centreon-setup.sh --token-only --dry-run       # preview, nothing is executed
```

The token is inserted in the DB (21.10+ schema `security_token` +
`security_authentication_tokens`, fallback `token` table ≤ 20.x), self-checked against the new
API (`/api/latest/` + `X-AUTH-TOKEN` header) and printed **once only** at the end of the script.

> Typical use case: lost or compromised token → `bash /root/70-centreon-setup.sh
> --token-only --rotate-token` on the central, then report the new token in Prox4u
> (Admin → Centreon (NSCA)).

## 12. Appendix — File matrix (git / generated / secret)

**In git** (shipped with the repo):

| File | Role |
|---|---|
| `packages/{shared,server,web}/src` | application source |
| `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `package.json` | pinned dependencies |
| `.env.example`, `clusters.example.json`, `audit.example.json`, `sites.example.json`, `health.example.json` | configuration templates |
| `audit.json`, `health.json`, `sites.json`, `overcommit.json` | default configs (no secrets, hot-reload) |
| `deploiement/` (scripts 10→70, units, DEPLOY.md) | deployment kit |
| `docker-compose.yml`, `up.sh`, `server.sh` | startup (InfluxDB + application) |

**Generated on the target** (not in git — recreated by the scripts / the app):

| File | Generated by |
|---|---|
| `.env` | `30-env-setup.sh` (from `.env.example`) |
| `clusters.json` | `10-proxmox-token.sh` (`--write-clusters`, or the printed paste-ready block, or manual from the template) · `topology` field: `11-proxmox-topology.sh --write` (backup `.bak`) |
| `data/` (directory) | `30-env-setup.sh` |
| `data/tls/*` | `40-tls-init.sh` |
| `data/influxdb/admin-token.json` | `50-influxdb-init.sh` |
| `data/auth.json` | the app — first start (account `admin`/`proX4u`, forced change) |
| `data/centreon-nsca.json` | `70-centreon-setup.sh` or the admin UI |
| `data/{audit-acks,sensor-thresholds,user-configs,nsca,…}` | the app (auto-created) |
| `packages/*/dist` | `25-build.sh` |
| `/etc/telegraf/*` (PVE nodes) | `60-telegraf-nodes.sh` (embedded exec scripts) |

**Secrets** (never in git): `.env` (PVE/InfluxDB/Centreon tokens), `clusters.json`
(PVE tokens), `data/tls/*` (private keys), `data/influxdb/admin-token.json`,
`data/centreon-nsca.json`.

**Backup** (instance migration): `data/` + `.env` + `clusters.json` + `sites.json` (§9).
