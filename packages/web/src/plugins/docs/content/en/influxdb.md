# InfluxDB 3 Core

Monitors the **health** of the **InfluxDB 3 Core** metrics database that powers all of Prox4u's charts, lets you **act** on it (flush, archiving, export, **backup / restore** of databases, recreating / dropping databases and tables) and — since **v2** — **diagnose, restart and repair** the container (corrupt WAL files). Since **v3**, the page is organised into **tabs** (see below).

- **Who uses it**: the **IT department / admin** who monitors the database and intervenes on it, and the **NOC** who tracks health continuously.
- **What it does**: Prox4u reads the state of the InfluxDB database (status, version, write queue, dropped lines, latency, file headroom), displays its health history (24 h / 7 d / 30 d), **tracks the data flow** (consolidator state + freshness per node and per source), lists the databases and their retention, tracks CSV archiving, offers administrative actions restricted to the authorized groups, and (the **Repair & restart** card, admin strict) diagnoses the Docker container, restarts it and puts corrupt WAL files in a **reversible quarantine**.

---

## Tabbed page (v3)

Since module **v3** (to be enabled by the admin — Administration tab → Versions), the `/influxdb` page is organised into **tabs** below the KPI row (always visible):

- **Health**: losses & write counters, server resources, repair & restart;
- **Data**: health history, freshness, database explorer, databases + archive, consolidation, Actions panel;
- **Backups**: automatic backup state per database;
- **Tasks**: InfluxDB system tasks;
- **Instances** (admin only): ping + databases of each instance (global instance + configured shards);
- **Sizing**: sizing recommendations.

Page state travels in the URL (shareable view): `?tab=` (active tab — default **Health**), `?range=` (history charts scale) and `?instance=` (selection in the Instances tab). The 30 s refresh is **suspended when the browser tab is hidden** (resumes immediately on return); the page also reloads after a task finishes. **v2** remains available as rollback (single vertical stack).

---

## How to use it

### 1. Check database health (everyone)

1. Open **InfluxDB** in the sidebar (route `/influxdb`).
2. The **KPIs** row displays the live status:
   - **Status**: Up / Down / Disabled;
   - **Version** (if the InfluxDB API provides it);
   - **Write queue**: lines pending write;
   - **Dropped lines**: lost lines (saturated queue) — highlighted if > 0;
   - **Query latency**: duration of the last query;
   - **File headroom**: OK / Watch / Critical (margin before the InfluxDB file limit).
3. The page **refreshes every 30 seconds**.

![InfluxDB page — health KPIs](/screenshots/influxdb.png)

### 2. Check the health history

1. In the **History — InfluxDB health** card, choose the **window**: **24 hours**, **7 days** or **30 days** (per chart).
2. Five charts:
   - **Write queue** (lines);
   - **Dropped lines (cumulative)**;
   - **Failed batches (cumulative)**;
   - **Query latency** (ms);
   - **Write rate** (lines/s).
3. **A gap in the curve = no data** (not « zero »): when the server or InfluxDB was down, the affected buckets come back `null` — the curve breaks and a **grayed zone** marks the « no data » interval. An outage therefore no longer looks like an « empty queue ». The write rate also shows a gap after an interruption (rate unknown, never a fake 0).

### 2bis. Losses & write counters (24 h / 7 d / 30 d windows)

The **dropped / failed batches / written lines** counters live in **memory**: they reset on every Prox4u restart. The **Losses & write counters** card therefore shows two things:

- **Since startup (current process)** — the in-memory counters, explicitly labelled;
- **Losses per window (24 h / 7 d / 30 d)** — computed from the `influxdb_self` table (self-telemetry, persisted on the InfluxDB side): the sum of **increases of cumulative counters** between buckets. A **collection gap does not reset** the counter (the delta is computed up to the next known value).
- **Detected resets**: a counter that *decreases* = Prox4u restart (the cumulative restarts from 0) — the card shows it (badge + note): losses **before the last restart** within the window are then not accessible (partial losses, bucket resolution).

> The windows are fixed (24 h / 7 d / 30 d) and computed server-side (5 min cache) — three `max(counter)` queries per bucket on `influxdb_self`. If InfluxDB is unavailable, the card shows the honest message (« no data ») and keeps the in-memory counters.

### 3. Track the data flow (consolidation + freshness)

Two cards complete the global health:

**Consolidation** — the state of the `raw` → `consolidated` consolidator (5-minute window):

- **status badge**: active / inactive / **N consecutive failure(s)** (in red);
- the **last consolidated data** and the **consolidation lag** (healthy ≈ the window, 5-10 min; flagged amber beyond 30 min);
- the **last cycle** (duration + rows written) and the **last error** when any;
- the **per-instance state** (global instance + each configured shard): rows of the last cycle + age of the last successful rewrite.

**Data freshness** — is data still being produced, **per node and per source**? (an essential complement in multi-cluster: global health does not say *which* node went silent):

- **cluster × node × source** table (10 sources: node/VM metrics, network, API latency from the PVE API — poller; sensors/SMART/ZFS/systemd units/host system/disk I/O — Telegraf agent), with the age of the last point and a **state** — the **« Info » button** (next to the filters) explains each state and each source:
  - 🟢 **OK** — fresh data (age ≤ 3 × the expected interval);
  - 🟠 **Late** — data present but older than the threshold;
  - 🟠 **Silent** — expected node, this source **unexpectedly** silent (the node writes elsewhere) → check the writer (PVE poller or the node's Telegraf);
  - 🔴 **Never seen** — the node has **never** written on any source (most severe);
  - ⚪ **N/A** — *expected* silence: nothing to produce for this node — `vm_metrics` with **no running VM** (a stopped VM produces no runtime metrics), or `sensors` on a **VM without temperature sensors** (Telegraf running elsewhere on the node);
- **state filters** (chips) + header counters; nodes are **linked to their node page**;
- an **« InfluxDB freshness » widget** (overview widget store — add-only) summarizes the same data: state KPIs + **nodes with problems** (node-ref links) — expected silences (« N/A ») are **not counted** as problems.

> **Cluster-level** tables without a node dimension (datastore usage) are deliberately **excluded** from per-node freshness — they are read on the Storage page. A table genuinely absent from a deployment (e.g. `zfs` without ZFS) simply shows « Silent » or « N/A », never an error. The `GET /api/influxdb/freshness` route (server cache 1 min, fan-out across shards) feeds both displays.

### 4. Check the databases and the archive

1. The **Databases** card lists each InfluxDB database and its **retention** ("—" if unknown — the InfluxDB 3 Core API doesn't expose it).
2. The **Archive (consolidated → CSV)** card displays:
   - the **Last archived bound**;
   - the number of **Files** and their total size;
   - the archive **Directory**.
3. The **Sizing** card (P3 calculator) recommends the InfluxDB 3 Core configuration adapted to the **real fleet** (VMs / nodes / datastores from the last poll + tick): **write queue**, **flush**, **query-file-limit**, **retention** — with the **justification** (collapsible) and **warnings** if the current configuration is undersized. Useful before a production deployment (size without guessing).

### 4bis. Database explorer & server resources

**Database explorer** (read-only, open to all sessions) — the **Database explorer** card walks through the tables of a database (**raw** / **consolidated**, selector):

- **schema**: tags and typed fields (hover = full list with types);
- **bounded stats**: row **count**, **first** and **last** data point — computed on demand (one `count/min/max` query per table, through the **InfluxDB query budget** — bounded concurrency, priority to interactions), **server cache 15 min** per database; an unreadable table or failed stats shows "—" (never a fake 0);
- **preview**: a **Preview** button per table → dialog with the **last 50 rows** (columns truncated at 200 characters; "50 rows shown — the table may contain more" when the limit is reached).

**Server resources** — the **Server resources (InfluxDB)** card reads `/metrics` (Prometheus, Bearer) from InfluxDB 3 Core and shows **only what is available**: **DataFusion** memory pool (limit + reserved), **Parquet cache** (size, files, **hit rate**), cumulative server writes (**bytes, lines, rejected lines** — since InfluxDB startup). InfluxDB 3 Core **exposes no process CPU**; if `/metrics` is unreachable, the card says so honestly (no invented value).

### 5. Act on the database (authorized groups)

The **Actions** panel is only visible if your account is an **admin** or a member of one of the authorized groups (default: **Administrateurs**, **Exploitations**).

1. **Every action goes through a validation step**: before execution, a dialog explains **what will happen** and the **impact** (reversible or not), with a **risk level** (🟢 Safe / 🟠 Caution / 🔴 Critical) and the action's parameters — **Cancel / Continue** buttons. Since **INF-F**, the **Backup a database**, **Recreate database**, **Drop database** and **Drop table** actions also expose an **"Instance"** selector (target instance — visible **only if shards are configured**, otherwise: global instance, exact historical behaviour); the **prior backup** of destructive actions follows the same target; restore already handled its own instance target (unchanged); an unknown id → **400** rejection.
2. **Safe actions** (🟢):
   - **Force flush**: empties the write queue immediately;
   - **Archive now**: triggers an archiving cycle;
   - **Export**: exports **one or more tables** from the `consolidated` database over a period (**From**, **To**), in **CSV or Parquet format** — a **table list** (multi-select + **All**) replaces the text field; the **ZIP** (CSV: one file per table; Parquet: one file per 30-day chunk) is **downloaded automatically** to the browser's downloads folder. The export runs as a **task** (see [§6 — System tasks](#6-system-task-tracking)): the server-side temporary file is removed after the transfer, but a **copy (artifact) is kept for 7 days** — re-downloadable from the “System tasks” card. The action **result** shows the number of exported tables (and rows for CSV).
   - **Backup a database**: creates a **full backup** of a database (all tables, full history) — a **persistent ZIP** (one CSV per table) + its **companion manifest** (`.json` next to the ZIP) are kept **on the server** (backup directory). The operation runs as a **task**: per-table progression, **cancellable** (see [§6 — System tasks](#6-system-task-tracking)). The **result** shows the file name + a **Download** link (optional) to fetch it in the browser.
3. **Caution actions** (🟠):
   - **Reset archive**: restarts the archiving from the beginning (next cycle will take longer);
   - **Restore a database**: re-injects the data of a **backup** (chosen from the server's backup list). The **controlled restore** offers three **targets**:
     - **Original database** (default): the database is recreated if missing; if the tables already exist, the rows are **appended** (duplicates possible);
     - **New database**: restores into a **new** database with the entered name (e.g. `restore_20261227`) — refused (409) if that database already exists (no silent overwrite);
     - **Replace** (destructive): first creates a **safety copy** of the original database, then **empties the selected tables** before restoring.
     You can **restrict the tables** (checkboxes from the manifest, with the row count) and bound an optional **date range** (inclusive left, exclusive right) — **per-table ranges** are also available (collapsible “Per-table ranges (optional)” section: empty fields = global range, a per-table range takes precedence over the global one). The **“Dry run”** button reads the backup **without writing anything** and displays a **report**: valid / ignored rows **by reason** (missing timestamp, no fields, out of range, rejected by InfluxDB), **schema** compliance, **sub-second** timestamp rows — by default the backup **nanoseconds are preserved** on restore (opt-out checkbox “Truncate to second” = historical behaviour; the report flags affected tables with “ns preserved”), omitted empty tags and warnings. Since **INF-F**, the **write target** is exposed in the dialog: a “Restore target instance” selector (manifest instance by default, global, or configured shards) with a dedicated confirmation when the override differs from the manifest; the report shows the **effective write instance**. The restore runs as a **task** — **cancellable** while it runs (see [§6 — System tasks](#6-system-task-tracking)); a server restart during the operation marks it “interrupted by a server restart”.
4. **Critical actions** (🔴, irreversible) — **recreate database, drop database, drop table**: each one requires **retyping the name** (database or table) to unlock **Continue** (explicit gesture) and shows the **“N tables”** impact in the validation. A **prior backup** (safety copy) is offered:
   - **Recreate database**: drops then recreates the database (data lost), with an optional **retention** (e.g. `2y`, `365d` — empty = infinite) — the **“Save a safety copy”** checkbox is **ticked by default**;
   - **Drop database**: permanently drops the database and all its tables — the **“Save a safety copy before dropping”** checkbox is **unticked by default** (explicit gesture required);
   - **Drop table**: permanently drops a table from a database — the **“Save a safety copy”** checkbox is **ticked by default**.
   When the prior backup is made, the **result** offers the **Download** of the copy.
5. The **result** of each action is displayed (success / failure) and the page refreshes.

### 6. System task tracking

The **heavy actions** (backup, restore, export, manual archiving) run as **tasks** — the **“System tasks”** card (under the Actions panel) lists the **10 latest**:

- **nature** (Backup / Restore / Export / Archiving) + its **target** (database, file, tables × period);
- **status**: Queued / Running / Succeeded / Failed / Cancelled (colored badge);
- **progression** table by table while running (`4/10 — sensors`);
- **duration** and **creation time**;
- **Download**: the backup (persistent ZIP) or the export (**artifact kept for 7 days**);
- **Cancel** (authorized groups, active task): **cooperative** cancellation — the operation stops between two tables, no truncated file.

The card **refreshes every 5 seconds** while a task is active (otherwise 30 s, like the page). A **failed** task shows its message (e.g. “interrupted by a server restart”). **One heavy task at a time**: a second submission while a task runs is refused (409 “busy”, or “duplicate” for the same target).

### 7. Multi-InfluxDB sharding per endpoint (admin)

When a single InfluxDB node is no longer enough (write volume, file headroom, query performance), metrics can be **spread across multiple InfluxDB instances** — one per endpoint. The feature is **dormant by default**: with no shard configured, everything goes through the global instance (zero behavior change).

1. Open **Administration** → **InfluxDB shards** tab (admin role).
2. **Add a shard**: pick the **endpoint** (dropdown), the **instance URL** (`https://host:8181`), and optionally the **token** (empty = global token), the **raw / consolidated DBs** (empty = global) and the **CA certificate**.
3. **Test** the connection (ping), **edit**, **remove** the shard, or **Remove all** (back to a single instance).
4. The config is persisted in `data/influx-shards.json` and the router is **reloaded on the fly** (no restart). The health of each shard (ping / version / databases / write queue) is visible in the `GET /api/influxdb` response (`shards` field).

**How it works**:
- **Writes**: the poller's PVE API metrics for an endpoint go to that endpoint's shard (if configured), otherwise to the global instance.
- **Reads**: Prox4u queries the global instance **and** all shards (fan-out) and merges the results — history stays **complete** (pre-sharding data, in the global, is included).
- **Telegraf data** (node sensors): written directly by each node's Telegraf agent. To shard these, you must **reconfigure Telegraf on each node** to point to its endpoint's shard (deployment step — Phase 1).
- **Consolidation / archiving**: each instance consolidates and archives its own data (shards write to a `/<endpointId>/` subfolder).

> **Note**: activating sharding (deploying per-endpoint instances + reconfiguring Telegraf + deciding on history migration) is a **deployment** step (Phase 1), not a simple click. The Phase 0 code is in place and dormant.

#### Runbook — enabling sharding in production (INF-F preflight)

Checklist BEFORE routing an endpoint to a dedicated instance:

1. **Reachable instance**: URL + token + CA of each instance tested via
   **Administration → "Shards InfluxDB" → Test** (ping / databases / write
   queue) — a bad URL routes writes into the void (observed in recipe: ping
   false, dropped > 0);
2. **Back up every instance BEFORE enabling**: per-database backup policy (§10)
   + one manual backup of each database — restore is routed by the instance
   named in the manifest (INF-F);
3. **Reconfigure Telegraf per node** toward its endpoint's shard
   (`60-telegraf-nodes.sh`, `INFLUX_URL`) — sensors are written DIRECTLY by the
   agents, not by Prox4u;
4. **History migration: none needed** — fan-out reads include the global
   instance (pre-sharding data);
5. **Enable**: add the shard (admin UI), check its health (`GET /api/influxdb`,
   `shards` field: ping / databases / queue), watch `dropped` / `failedBatches`;
6. **Rollback**: remove the shard (admin UI, hot reload) — writes return to the
   global instance, reads stay complete (fan-out); data already sharded remains
   readable.

### 8. Repair & restart (corrupt WAL files) — admin

> New in **InfluxDB v2** (route `/influxdb`). The **“Repair & restart”** card automates diagnostics, restart, and reversible quarantine of corrupt WAL files (crash-loop at startup, host shutdown) — regardless of the deployment mode (§9).

1. **Diagnose** (authorized groups): the card shows the **Docker container** state (status, health, restart count), the number of **corrupt WAL** files (detected in the container logs) and **zero-byte** ones (disk scan), plus recent **quarantine** entries. The **Diagnose** button (or the refresh icon) recomputes this state.
2. **Restart** (admin): `docker restart -t 60` of the container + waits for the database to become reachable again. Brief metric write/read outage (~30-60 s), **no data lost**.
3. **Repair WALs** (admin): stops the container, **quarantines** corrupt or zero-byte WAL files (**reversible move** to `data/influx-quarantine/<timestamp>/` — **never deletes**), then restarts. On a **healthy** container, it is a clean no-op (still restarts).
4. Each operation goes through a **validation step** (what will happen + impact + risk level); the **report** is then displayed: server message, duration, health, number of WAL files quarantined (and files that could not be moved, if any), plus the **last log lines** on failure.

> **Permissions (admin strict)**: the diagnostic is accessible to authorized groups (`canAct`), but the **Restart / Repair** buttons are only rendered for an **administrator** (explicit server-side check on top of the group guard). Every attempt is traced in the **admin audit** — including on failure.

> **Docker unavailable**: if the server cannot reach the Docker CLI (containerized deployment, etc.), the card shows a **degradation banner** + a collapsible **manual runbook** (5 docker commands to follow by hand).

> **Configuration**: container name (`.env` `INFLUX_CONTAINER_NAME`, default `prox4u-influxdb`) and data directory (`.env` `INFLUX_DATA_DIR`, default `data/influxdb`). The compose service carries `stop_grace_period: 60s` — the time for InfluxDB to flush its WAL files cleanly on stop, preventing their corruption on a host shutdown.

### 9. Procedure per deployment scenario (docker · systemd · SSH · Kubernetes)

The “Repair & restart” card no longer depends on Docker: it follows the configured **deployment mode** (`INFLUX_DEPLOY_MODE`, default `docker` = historical behaviour). **Reads** (health, queries, archiving) are **mode-independent** — `INFLUX_URL` always designates the InfluxDB HTTP entrypoint, local or remote. Pick the column matching your scenario:

| Step | `docker` (compose, same machine) | `systemd` (package on the Prox4u host) | `ssh-systemd` (package on another server) | `ssh-docker` (compose on another server) | `k8s` (Kubernetes) |
|---|---|---|---|---|---|
| **1. `.env` config** | `INFLUX_DEPLOY_MODE=docker` · `INFLUX_CONTAINER_NAME` · `INFLUX_DATA_DIR` | `INFLUX_DEPLOY_MODE=systemd` · `INFLUX_SYSTEMD_UNIT=influxdb3` · `INFLUX_DATA_DIR` (host path) | `INFLUX_DEPLOY_MODE=ssh-systemd` · `INFLUX_SSH_TARGET=user@host` (+ `INFLUX_SSH_KEY`) · `INFLUX_SYSTEMD_UNIT` · `INFLUX_DATA_DIR` (**absolute remote** path) | `INFLUX_DEPLOY_MODE=ssh-docker` · `INFLUX_SSH_TARGET` (+ key) · `INFLUX_CONTAINER_NAME` · remote `INFLUX_DATA_DIR` | `INFLUX_DEPLOY_MODE=k8s` · `INFLUX_K8S_POD` (+ `INFLUX_K8S_NAMESPACE`) · `INFLUX_DATA_DIR` (path inside the pod) |
| **2. Apply** | restart the Prox4u service | same | same | same | same |
| **3. Check status** | card (Docker badge + container) or `docker ps` | card (“systemd service” badge) or `systemctl status <unit>` | card (“remote service”) or `ssh <target> -- systemctl status <unit>` | card (“remote container”) or `ssh <target> -- docker ps` | card (“Kubernetes pod”) or `kubectl get pod <pod>` |
| **4. Restart** | card (admin) or `docker restart -t 60 <container>` | card (admin) or `systemctl restart <unit>` | card (admin) or `ssh <target> -- systemctl restart <unit>` | card (admin) or `ssh <target> -- docker restart -t 60 <container>` | card (admin) or `kubectl delete pod <pod>` |
| **5. Repair WALs (auto)** | card (admin) — local quarantine `data/influx-quarantine/` | card (admin) — local quarantine | card (admin) — **remote** quarantine via `ssh … -- mv` | card (admin) — **remote** quarantine via `ssh … -- mv` | card (admin) — quarantine **inside the pod** via `kubectl exec … -- mv` (PVC volume: survives the pod) |
| **6. Repair WALs (manual — D2)** | card runbook (docker commands) | card runbook (`systemctl stop` → `mv` → `start`) | `ssh <target> -- systemctl stop <unit>` → `ssh <target> -- mv <wal> <quarantine>/` → `ssh <target> -- systemctl start <unit>` | `ssh <target> -- docker stop -t 60 <container>` → `ssh <target> -- mv <wal> <quarantine>/` → `ssh <target> -- docker start <container>` | `kubectl exec <pod> -- mv <wal> <quarantine>/` → `kubectl delete pod <pod>` |
| **7. Check health** | card banner + Prox4u `/api/health` + `curl -sk https://<influx>:8181/health` | same | same (health = HTTP, therefore remote without SSH) | same | same |

> **Remote modes (SSH / k8s)**: SSH authentication runs in `BatchMode=yes` — **never an
> interactive prompt**; without a key accepted by the target, operations fail explicitly
> (diagnostics and the manual runbook remain available). Quarantine stays **reversible**
> in every mode (move, never delete).

#### Limitations & automatic backups

The card **does not restore data**: quarantined WAL files are not re-injected —
possible loss covers data written since the **last backup**. To minimize it:

- **Automatic backups** (lot 4a): each cycle backs up the **global instance and
  every shard** × their **raw/agg/rrd** databases (ZIP + manifest — restorable
  from the Actions panel). **Enabled by default**: **24 h** interval, **7** kept
  per (instance, database) — the loss window is therefore **≤ interval**.
- **Configuration**: **Administration → “InfluxDB”** tab (admin, “Automatic
  backups” section) —
  enable, interval (1–720 h), retention. Or `.env` (initial values):
  `INFLUX_BACKUP_INTERVAL_HOURS` (default `24`, `0` = disabled at startup) and
  `INFLUX_BACKUP_KEEP_PER_DB` (default `7`).
- **Purging**: only **automatic** backups beyond the retention are removed (per
  instance × database); **manual** backups are **never** purged.
- **Out of scope**: the root cause of a corruption (disk, abrupt power loss…) is
  not fixed — if it recurs, diagnose the host; restart/repair only target the
  configured **global** instance (shards are managed as separate instances).
  *Per-database policies, retention, SHA-256 verification, external copy and
  deletion: see [§10 — Automatic backups & per-database policy](#10-automatic-backups--per-database-policy).*

### 10. Automatic backups & per-database policy

The **"Backups" card** (InfluxDB page) reports the state of the automatic
backup policy per **(instance, database)**: last successful **automatic**
backup (date, size, tables/rows), derived state (**OK / failed / late /
never**), next run, effective schedule, **verification** and **external
copy** states, disk space (backup folder + copy folder) and last cycle summary.
An **"Other backups (manual and imported)"** section lists below the
**non-automatic** backups (never pruned by retention), with their origin
(manual / imported) and manual deletion (built-in 🟠 confirmation).

#### Per-database policy (admin)

**Administration → "InfluxDB" → "Per-database policy"** tab: a listed database
follows **its own policy** — it is **excluded from the global interval** (no
double backup); unlisted databases keep the **global interval**:

- **Schedule**: `daily` (every day at HH:MM), `weekly` (every **weekday** at
  HH:MM) or **`cron`** (5-field expression `minute hour day month weekday`,
  server local time; Vixie rule: restricted day **and** weekday = OR) —
  invalid expression → explicit 400 rejection;
- **Retention**: **count** (1–365) and/or **days** (1–3650) — empty = fall back
  to the global retention; when both combine, **the strictest prunes**; only
  **automatic** backups are purged (manual, imported and legacy ones are
  **never**);
- **Tables**: optional subset (checkboxes loaded from the database) — the
  manifest lists only what was actually saved;
- **Per-table ranges** (optional): for each selected table, a **from / to**
  window (local) bounds its backup — `[from, to)`; empty fields = full table.
  The **manifest counts the rows actually written** (out-of-range rows are not
  in the CSV);
- **Enabled**: temporarily disables an entry without removing it — a
  disabled entry is **actually ignored** by the scheduler (before: the field
  was ignored — the policy still applied);
- **Targeted instances** (INF-F): an entry can bound its scope to precise
  **instances** — collapsible **"Targeted instances"** block in the editor
  (checkboxes = **configured shards**; "no shard configured" if sharding is
  dormant); **empty / absent = all instances** (historical behaviour
  unchanged); if a general entry and a targeted entry exist for the same
  database, the **targeted one wins** for the listed instances; two policies
  cannot cover the same instance (overlap **refused** at validation); the
  **global** instance is never targetable via `endpoints`; an unknown shard
  id (shard not configured) → explicit **400** rejection.

Retention runs **after every successful backup** (automatic **or manual**),
**never after a failure**.

#### SHA-256 integrity & verification

Each new backup carries the **SHA-256 fingerprint** of the final ZIP in its
**companion manifest** (`.manifest.json` — the manifest inside the ZIP cannot
contain its own fingerprint). Two ways to verify:

- the **"Verify" button** (card, admin) or the automatic chain **"Verify
  automatically after each backup"** (global config): the ZIP is **re-read in
  streaming** (fingerprint + CSV row count vs manifest) — system task,
  cancellable; result (OK/failed + detail) persisted in the companion and
  shown on the card. Older backups **without fingerprint**: **row count check
  only**;
- the Centreon alarm **`influx_backup_age_hours`**: age (in hours) of the last
  successful backup of **enabled** groups — the weak link (server-global value,
  cluster target).

#### External copy (never blocking)

The **"External copy folder"** field (or the `INFLUX_BACKUP_COPY_DIR` env
variable, e.g. an NFS mount): after each successful backup (+ verification if
enabled), the ZIP and its companion are copied **atomically** (`.tmp-` →
rename). **Any failure is non-blocking** (target missing, permissions, full
disk): "copy failed — reason" state on the card + warning log, **backup /
retention / verification continue normally**. Empty = copy disabled.

**Bounded retry**: a failed copy is retried automatically at most **3 times**,
with at least **15 minutes** between attempts (no storm if the target stays
unreachable); the attempt counter is displayed. Once the cap is reached, only
the **"Re-copy"** button (card, admin — unlimited) triggers a manual copy.

#### Manual deletion & safeguards

- **"Delete"** (card, admin): irreversible removal of a backup (ZIP +
  companion), with **built-in confirmation** and a warning when it is the
  **last** backup of the database — traced in the admin audit
  (`influxBackup.delete`);
- **disk space guard**: before any scheduling, if free space is below
  `max(2 GiB, 1.25 × last backup)`, the group is **skipped** (state on the
  card, no failed task);
- **orphan `.part` files**: truncated files older than 10 minutes are removed
  at worker startup.

#### Importing an external backup

The **"Import a backup"** button (card, admin) uploads a Prox4u ZIP (internal
manifest **required** — a ZIP without a Prox4u manifest is rejected): the file
is streamed to the server (never loaded into memory), renamed `backup-import-…zip`
and marked **imported** — it is **never automatically purged** and remains
**restorable** like a regular backup. Size-limited (4 GB); every import is
traced in the admin audit (`influxBackup.import`).

---

## What happens in the background

Prox4u continuously writes Proxmox metrics into InfluxDB 3 Core, then consolidates and archives them:

| Event | When | Detail |
|---|---|---|
| **Metrics writing** | on every poller tick | Proxmox metrics enter the InfluxDB **write queue** |
| **Auto-telemetry** | on every tick | 1 `influxdb_self` line in the `raw` database (queue, drops, latency) — feeds the charts |
| **Consolidation** | **5 min** window | aggregates the `raw` database (31 d) into the `consolidated` database (infinite retention) |
| **CSV archiving** | every **6 h** | incrementally exports `consolidated` data older than **90 d** to CSV |
| **Health ping** | every **60 s** | checks that the database responds (cached, never blocks the tick) |

**Alerts**: Prox4u raises 3 automatic alerts — **InfluxDB unavailable** (RRD fallback active), **dropped metric lines** (saturated queue), **file limit approaching** (long-term queries).

**Heavy actions = tasks**: backup, restore, export and manual archiving run as persisted **system tasks** — **one at a time** (lock). Streaming writes on disk (never a whole ZIP in memory), a temporary `.part` file **renamed** at the end (no truncated ZIP), a **companion manifest** (`.json` next to backup ZIPs — listing and restore never need to unzip), **export artifacts kept for 7 days** (re-downloadable from the “System tasks” card), and any active task found at **boot** is marked “interrupted by a server restart”.

**Flow**: Proxmox poller → InfluxDB write queue → `raw` database → consolidator (5 min) → `consolidated` database → archiver (6 h) → CSV.

**Fallback**: if InfluxDB is unavailable, the history automatically falls back to the **Proxmox RRDs** (`source: 'rrd'`) — never a crash.

---

## Configuration (recap)

| Parameter | Where | Default |
|---|---|---|
| Groups authorized for actions | `.env` `INFLUX_ACTION_GROUPS` | `Administrateurs,Exploitations` |
| Archiving interval | `.env` `INFLUX_ARCHIVE_INTERVAL_HOURS` | 6 h |
| Minimum archived age | `.env` `INFLUX_ARCHIVE_AGE_DAYS` | 90 d |
| Archive directory | `.env` `INFLUX_ARCHIVE_DIR` | `data/influx-archive` |
| Backup directory | `.env` `INFLUX_BACKUP_DIR` | `data/influx-backups` |
| Docker container name (repair) | `.env` `INFLUX_CONTAINER_NAME` | `prox4u-influxdb` |
| Host data directory (WAL, repair) | `.env` `INFLUX_DATA_DIR` | `data/influxdb` |
| Deployment mode (repair, chantier 31) | `.env` `INFLUX_DEPLOY_MODE` | `docker` |
| systemd unit (systemd / ssh-systemd modes) | `.env` `INFLUX_SYSTEMD_UNIT` | `influxdb3` |
| SSH target `user@host` (ssh-* modes) | `.env` `INFLUX_SSH_TARGET` | empty |
| Optional SSH key (ssh-* modes) | `.env` `INFLUX_SSH_KEY` | empty |
| Kubernetes pod (k8s mode) | `.env` `INFLUX_K8S_POD` | empty |
| Optional Kubernetes namespace (k8s mode) | `.env` `INFLUX_K8S_NAMESPACE` | empty |
| Automatic backup interval (hours, lot 4a) | `.env` `INFLUX_BACKUP_INTERVAL_HOURS` | `24` (`0` = disabled at startup) |
| Automatic backup retention per database | `.env` `INFLUX_BACKUP_KEEP_PER_DB` | `7` |
| Consolidated database | `.env` `INFLUX_AGG_DB` | `consolidated` |
| Shards per endpoint | `data/influx-shards.json` (admin UI) | empty (dormant) |
| Consolidation window | code (fixed) | 5 min |
| Query chunk | `.env` `INFLUX_QUERY_CHUNK_DAYS` | 30 d |
| Query file limit | `.env` `INFLUX_QUERY_FILE_LIMIT` | 10,000 |

---

## Known limitations

- **Version "—"**: some versions of InfluxDB 3 Core do not return the version (`/api/v3/server-info` returns 404) → displayed as "—".
- **Immutable retention**: in Core, the retention of an existing database cannot be changed — to change it, you must **recreate** the database (data lost).
- **Restricted actions**: without the admin role or an authorized group, the **Actions** panel is hidden (403 on the API side).
- **CSV/Parquet export (ZIP)**: the ad-hoc export produces, in **CSV** (one file per table) or **Parquet** (one file per 30-day chunk, ~×3 more compact, analytical reading DuckDB/Excel) format, a **ZIP file** **downloaded directly** in the browser. The server-side temporary file is **removed after the transfer**; a **copy (artifact) is kept for 7 days** then pruned automatically — re-downloadable from the “System tasks” card within that window.
- **One heavy task at a time**: while a backup / restore / export runs, a new submission is refused (409 “busy”, or “duplicate” for the same target).
- **Cooperative cancellation**: **Cancel** stops the operation **between two tables / chunks** (never mid-write) — the task becomes “Cancelled”, the temporary file is cleaned up.
- **Orphan `.part` after a kill**: a hard server restart during a task leaves its temporary `.part` file on disk (the task is marked “interrupted” at boot) — minor residue to delete by hand (automatic cleanup at boot: possible follow-up).
- **Restore — limits**: since **INF-D V2 (plan 65)**, the backup **nanoseconds are preserved** by default (opt-out checkbox “Truncate to second” = historical second-granularity behaviour); **per-table ranges** take precedence over the global range (whitelist = manifest tables); the write follows **the instance named in the manifest** (shard-aware routing, INF-F) with an **override** selector (manifest / global / configured shards).

---

## FAQ / troubleshooting

**The page shows "InfluxDB disabled"?**
InfluxDB is not enabled (or in mock mode): the page is read-only and the history falls back to the Proxmox RRD fallback. Enable InfluxDB on the server side to get the KPIs and the actions back.

**The "Dropped lines" KPI is > 0?**
The write queue got saturated: some metric lines were lost. Use **Force flush** to empty the queue and check that the database responds (**Status** = Up). The "dropped lines" alert is raised automatically.

**The "File headroom" KPI is "Watch" / "Critical"?**
Long-term queries are approaching the InfluxDB 3 Core file limit. Reduce the charts' time window, or increase `INFLUX_QUERY_FILE_LIMIT` / decrease `INFLUX_QUERY_CHUNK_DAYS`. The "file limit" alert is raised automatically.

**A source shows « Silent », « Never seen » or « N/A » on the freshness card?**
- **N/A** (gray): **expected** silence, nothing to report — the node has no running VMs (no `vm_metrics`) or is a VM without temperature sensors (`sensors`).
- **Silent** (amber): the node is expected but did not write **this** source in the 24 h window **while it writes other sources**. Check the concerned writer: **poller** (Prox4u itself — PVE API metrics) or **Telegraf** (the node's agent — sensors/SMART/etc.).
- **Never seen** (red): the node wrote on **no** source at all — most severe (node down, Telegraf missing). Investigate.

**The "Actions" panel does not appear?**
Your account is neither an **admin** nor a member of one of the groups in `INFLUX_ACTION_GROUPS`. Ask an admin to add you to a group (default: **Administrateurs**, **Exploitations**).

**How do I export a precise history?**
**Export**: tick the wanted **tables** in the list (`consolidated` database — multi-select or **All**), the **From / To** period, the **format** (CSV or Parquet), and confirm. The **ZIP** is **downloaded automatically** to the browser's downloads folder; the export runs as a **task** (live progression, copy re-downloadable for **7 days** from the “System tasks” card).

**How do I change a database's retention?**
In Core the retention is immutable: use **Recreate database** with the new **retention** (e.g. `2y`, `365d`). The database is dropped then recreated — the existing data is lost.

**How do I back up a database before dropping it?**
Two ways: **Backup a database** (🟢 action, creates a persistent ZIP on the server, downloadable), or **Drop database** with the **“Save a safety copy before dropping”** checkbox ticked (the backup is created right before the drop). The ZIP contains **one CSV per table**; a **companion manifest** (`.json` written next to the ZIP — table schemas, dates, sizes) accompanies every backup: it is what makes the **listing** and the **restore** possible without unzipping.

**How do I restore a dropped database?**
**Restore a database** (🟠 action): choose the **backup** in the list (the server's backups are listed with their date, database, table/row counts). The **controlled restore** lets you choose the **target**: the **original database** (recreated if missing; existing rows are **appended**, duplicates possible), a **new database** (name to enter — refused if it already exists), or **Replace** (safety copy first, then the selected tables are emptied and restored — a clean restore without manual dropping). You can restrict the **tables** and bound an optional **date range**, and simulate with **“Dry run”** (report of valid/ignored rows + reasons). The restore runs as a **cancellable task** — follow its progression from the “System tasks” card.

**Where are the backups stored?**
On the **server disk**, in the backup directory (`.env` `INFLUX_BACKUP_DIR`, default `data/influx-backups`). They are **downloadable** from the UI (**Download** link in the action result) — copy them elsewhere if you want an off-server copy.

**How do I spread metrics across multiple InfluxDB instances (sharding)?**
Via **Administration** → **InfluxDB shards**: add a shard per endpoint (instance URL, optional token/DBs/CA — empty = inherited from the global). The code is **dormant**: with no shard, everything stays on the global instance. For a full activation (Phase 1), you must also deploy the per-endpoint instances and **reconfigure Telegraf on each node** so it writes to its endpoint's shard — reads, meanwhile, are automatically fanned out (global + shards) and stay complete.

**InfluxDB won't start / the container crash-loops with “corrupt WAL”?**
The WAL files from the previous stop are corrupted (host shutdown during a write). Use the **“Repair & restart”** card (admin): **Repair WALs** quarantines the corrupt files **reversibly** (`data/influx-quarantine/`, never deletes) then restarts. If the Docker CLI is unreachable from the server, follow the **manual runbook** shown on the card. To prevent recurrence, check that the compose service carries `stop_grace_period: 60s` (time to flush the WAL on stop).

**The “Restart / Repair” buttons do not appear?**
These operations are **restricted to administrators** (the diagnostic, meanwhile, is visible to authorized groups). Log in with an admin account to see them.

**Which deployment mode for repair (chantier 31)?**
Depends on where InfluxDB runs: **compose on the Prox4u machine** → `docker` (default);
**package on the Prox4u host** → `systemd`; **InfluxDB on another server** → `ssh-systemd`
(package) or `ssh-docker` (compose), with an SSH target `user@host` and an accepted key
(`BatchMode=yes`: no interactive prompt); **Kubernetes** → `k8s` (pod + `kubectl`). Reads
and health checks are **mode-independent** (`INFLUX_URL` points at the HTTP entrypoint);
the card shows the active mode as a badge.

**Do automatic backups cover the whole InfluxDB perimeter (lot 4a)?**
Yes — each cycle backs up the **global instance and every shard** × their
**raw/agg/rrd** databases. Enabled by default (24 h interval, 7 kept per database),
they are configured in **Administration → “InfluxDB”**. Purging only removes
automatic backups; manual ones are kept. On corrupt WAL, the loss window is therefore
**≤ interval** — restore the affected database from the closest backup (Actions
panel → Restore database).
