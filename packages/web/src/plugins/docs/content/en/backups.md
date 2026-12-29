# PVE Native Backups

Full visibility into **native PVE backups (vzdump)**: declared jobs, per-guest backup status and the “VMs without backup” summary. The page also hosts the **PBS monitoring** (Proxmox Backup Server): datastores, capacity, per-guest age, jobs and saturation forecast.

- **Who uses it**: the manager / IT director who must prove backup coverage across the fleet, and the operator who checks no VM was left without a backup.
- **What it does**: Prox4u collects (**read-only**) the PVE backup jobs, the content of backup-enabled datastores and the vzdump task log, then shows per endpoint the list of **VMs without backup** and the **age of the last backup** for each. If a **PBS** server is configured, its section additionally shows: datastore capacity, last-backup age per guest, prune/sync/verify jobs and the **estimated saturation date** (PBS linear regression over 30 days).

---

## How to use it

### 1. Browse the Backups page

Open **Backups** in the menu. Pick an **endpoint** (each cluster has its own datastores), then read:

- the **coverage KPIs**: number of VMs, with backup, **without backup** (in red if any), oldest backup age, scanned datastores, collection timestamp;
- the **per-guest backups** table: VMID, name — **« Name (Id) » format** (e.g. « Centreon (106) ») —, type (qemu/lxc), node, covering jobs, last backup date, **age** (highlighted if never backed up), last vzdump attempt status, file size and — for VMs backed up to a **supervised PBS** — the **“Backups 30d”** counter (PBS backup runs of the last 30 days);
- the **backup jobs** table: identifier, enabled, schedule, scope (single VM / all VMs / pool), datastore, retention, forced node (collapsible **section**, open by default, with counter).

The guest table is **sortable** (including by age — “never backed up” first) and **searchable** (name, VMID, node, job). The **sort** (column + direction) is **persisted in the URL** (`?sort=`/`?dir=`) — a shareable or bookmarkable view. The **Export CSV** button downloads the filtered view (`;` separator, Excel FR friendly).

### 2. Get alerted automatically

Real monitoring goes through the **Alarms & Centreon** module (event metrics, same fire-once / clear-once mechanism as `task_failed`):

| Metric | Target | Value | Typical rule (RPO) |
|---|---|---|---|
| **Backup — last age (h)** | a VM | age in hours of the last backup file; **“never backed up” sentinel** if no file | `> 24` (24 h RPO) |
| **VMs without backup (count)** | a node or a cluster | number of guests WITHOUT a backup file (templates excluded) | `> 0` |

The **RPO is defined by the rule threshold** — no dedicated configuration file. A VM never backed up counts as if its last backup was a million hours ago: any rule `> <reasonable RPO>` fires.

### 3. Simulate a retention (PBS)

The collapsible section **"Retention simulator (PBS)"** (below the PBS section, shown only
when a supervised PBS server exists) answers a capacity question: **"if the datastore
retention were such-and-such, would the steady-state footprint exceed capacity?"** — a
READ-ONLY simulation fed by the kept snapshots (timestamps + sizes):

- **datastore selector** (PBS server × datastore);
- **simulated retention**: 6 buckets `keep-last/hourly/daily/weekly/monthly/yearly` +
  presets ("Typical 7/4/4/6/2", "Last 7", "Keep all (out of model)");
- **backup window** (plan 60): cumulative duration of finished PBS tasks per civil
  day + **overflow** alert on a configurable slot (h/day);
- **A vs B vs baseline comparison** (plan 60): second `keep-*` lever set + comparison
  table (steady footprint, retained, saturation ETA, cadence) — diverging rows
  highlighted;
- **scenario export** (plan 60): **CSV**, **XLS** (SpreadsheetML 2003) and **PDF**
  (pure-text zero-dependency writer) — budget arbitrage evidence;
- **KPIs**: current used/capacity, kept snapshots, measured cadence (median of history
  intervals), retained (now → steady state), steady-state footprint;
- **verdict**: "Capped by retention — never saturates" (steady footprint < capacity),
  "Real saturation" + linear ETA, or "Verdict unknown" (empty policy = "keep all", out of
  model; capacity unknown);
- **curve** (90 d, 7 d steps): projected footprint vs capacity and steady-state plateau.

The shared `retention.ts` foundation (BKP-F) is reused: `simulatePrune` over the real
history extended by cadence steps, `retainedCount` / `steadyStateFootprintBytes` for the
plateau.

---

## PBS monitoring (Proxmox Backup Server)

If at least one **PBS** server is declared in the `pbs` section of `clusters.json`, the Backups page shows a **PBS section** with one block per server:

- **KPIs**: datastores, capacity (used / total), usage %, backed-up guests, **oldest backup age**, **estimated saturation** (in red if < 14 days — or **“steady — plateau detected”** when the recent history flattens out: retention is in steady state, the PBS date reflected the fill phase), failed jobs;
- **datastores table**: capacity, usage, guests, oldest age, garbage-collection schedule, maintenance mode;
- **per-guest table**: datastore, type (vm/ct/host), ID — **VM name when known** (« Name (Id) » format, e.g. « Centreon (106) » — name read from the PVE side, falls back to the bare ID), snapshot count, last backup date, **age** (highlighted ≥ 48 h) and the **“Backups (30d)” counter** (✓ / ⚠ / ✗ / ⟳ badges of the PBS backup runs of the last 30 days — failures are visible) — the page search also filters this table (the name is searchable too);
- **“Available backups” table**: **all** restorable backups of the PBS (retained snapshots — prune-job retention removes the older ones): date, datastore, type, ID (« Name (Id) »), size, owner, protected 🔒 — newest first (latest 100 shown);
- **“Tasks (30 days)” table**: summary per worker type (Backups, Prune, Sync, Verify, Garbage collection…) with OK / warnings / errors / running counters — the mirror of the PBS dashboard “Task Summary”;
- **PBS jobs**: prune / sync / verify — schedule, last run (OK / Warning / Error badge), next run;
- **recent tasks**: the server's 10 latest tasks (type, user, start/end, status).

Each table is a **collapsible section** (title + counter) — **collapsed by default beyond 20 rows** to keep the page readable (KPIs stay always visible); the “Available backups” table shows the latest 100 then a **« Show N hidden backups »** button that expands them all.

### Set up a PBS server

1. On the PBS server (root): `deploiement/12-pbs-token.sh` creates the **`prox4u@pbs`** account + the **API token** + the **read-only ACLs** (`Audit` on `/` + `DatastoreAudit` on `/datastore` — PBS built-in roles, **no write rights**), then self-tests the token (including a write attempt that must return **403**). Details: `deploiement/DEPLOY.en.md` §2.2;
2. On the app server: paste the `clusters.json` block printed by the script (`pbs` section: `id`, `name`, `url` (port **8007**), `apiId`, `apiToken`, optional `caFile`) then `chmod 600 clusters.json && ./server.sh restart`.

The PBS section disappears when no `pbs` entry is configured — the PVE Backups page stays unchanged.

---

## What happens in the background

The poller collects backups **per endpoint, 15 min cache** (vzdump files move at job pace, not tick pace):

1. `GET /cluster/backup` — declared jobs;
2. `GET /storage` — datastores allowing `backup` content → for each, `GET /nodes/{n}/storage/{s}/content?content=backup` on every exposing node (a `local` dir datastore is **per node**; dedup by volid for shared storages);
3. `vzdump` tasks — reuses the 60 s event-rules cache;
4. guests — last known resources (QEMU + LXC, **templates excluded** from the “without backup” count, stopped VMs included — vzdump backs up stopped VMs too).

**Where does the age come from?** The **ctime of the last backup file** (reliable source: it survives the PVE task-log rotation, and a failed backup leaves no file). The **last vzdump attempt** (OK or error message) complements the picture to catch recent failures.

**`pbs`-type storages (issue #72).** The PVE content API lists **nothing** for a storage of type `pbs` (the files live on the PBS). When the storage's `server` + `datastore` pair matches a **supervised** PBS server (`pbs` section of `clusters.json`), Prox4u reads the guests straight from that server (groups → `last-backup`) and merges them into the table: “Last backup” / “Age” and the `backup_age` / `backup_coverage` rules become truthful for VMs backed up to PBS. With no matching supervised server, the current PVE behaviour is kept. Per-guest “Size” = the **latest snapshot** size (`GET /admin/datastore/{store}/snapshots`, `size` field at max `backup-time` — probed on PBS 4.2; PBS groups do not carry it; absent on older versions → N/A). The Refresh button forces an immediate re-collection (PBS and PVE).

**Conservative posture**: if a backup datastore is **unreadable** (permissions, broken datastore) or the endpoint is unreachable, Prox4u publishes **no sample** rather than fake “VMs without backup” — no false RPO alarm during an outage. The page then shows “collection not possible”.

**And on the PBS side?** The poller collects each PBS server (`pbs` section of `clusters.json`) with the same **15 min cache**: datastore list, capacity + guests + **full snapshot list** per datastore, prune/sync/verify jobs, usage history + estimated saturation (computed by PBS itself), recent tasks (latest 500). “Optional” endpoints missing on older PBS versions (jobs, forecast) are simply absent — never a global error. The PBS saturation date being a regression that **ignores retention and deduplication**, Prox4u detects the **flattening** of the recent history: when the datastore is in a **plateau** (prune in steady state), the KPI shows **“steady — plateau detected”** instead of a date that will not hold.

**Snapshots ≠ tasks.** Two complementary sources: **snapshots** (`/admin/datastore/{store}/snapshots`) = the **available** backups (restorable — prune-job retention removes the older ones); **tasks** (`/nodes/localhost/tasks`) = the **recent runs** (30 days, failures included). A VM can therefore have 5 runs and 2 retained snapshots — both views are displayed. The “Backups (30d)” counters (guest table + merged PVE table) derive from `backup`-type tasks; the “Available backups” list derives from snapshots.

---

## Configuration (summary)

| Item | Where | Default |
|---|---|---|
| RPO (age threshold) | `backup_age` alarm rule (threshold in hours) | — |
| “VMs without backup” threshold | `backup_coverage` alarm rule | — |
| Collection frequency | poller cache | 15 min |
| “Without backup” scope | PVE templates excluded automatically | — |
| Monitored PBS servers | `pbs` section of `clusters.json` (`12-pbs-token.sh` script) | none (section hidden) |

---

## Known limits

- **`--all` / pool jobs**: PVE does NOT set the vmid in the vzdump task of an “all VMs” job (`id: ''`) — those runs are not attributable to a VM in “last attempt”. The backup **files**, however, are always attributable (volid).
- **PBS (Proxmox Backup Server)**: direct monitoring is available (PBS section above — datastores, capacity, per-guest age, jobs, forecast). However **PBS alarm rules** (datastore nearly full, failed job) are not yet wired into the alarm engine — to alert, use the displayed saturation forecast or an external Centreon. The best-effort attribution of PBS vzdump files (`…/vm/<vmid>/…` pattern in the volid) is still done on the PVE side.
- **Task log retention**: the PVE log is bounded — for a multi-day RPO, the file-based age remains the reliable source (“last attempt” may be missing).
- **Retention simulator**: cadence (median of history intervals) and marginal size (used / snapshot count — PBS dedup ignored, conservative bound) are **coarse with few snapshots**; the jobs' current policy is not mapped PVE storage → PBS datastore (V2).

---

## FAQ / troubleshooting

**“All my VMs show without backup” while backups run?**
Check that your datastore appears in the “Scanned datastores” column. A datastore whose PVE `content` field does not include `backup` is not scanned; an unreadable datastore makes collection unavailable (message shown).

**The age hasn't moved in 15 min?**
The poller cache is 15 min. The **Refresh** button forces an **immediate server-side re-collection** (PBS and PVE) — wait for the collection to finish, the displayed data is then up to date.

**Why does a VM show “Never” although a job covers it?**
A declared job does not guarantee a file: either the job is disabled, all its runs failed, or retention deleted everything. The “Last attempt” column shows the status of the last known vzdump run.
