# PVE Native Backups

Full visibility into **native PVE backups (vzdump)**: declared jobs, per-guest backup status and the “VMs without backup” summary.

- **Who uses it**: the manager / IT director who must prove backup coverage across the fleet, and the operator who checks no VM was left without a backup.
- **What it does**: Prox4u collects (**read-only**) the PVE backup jobs, the content of backup-enabled datastores and the vzdump task log, then shows per endpoint the list of **VMs without backup** and the **age of the last backup** for each.

---

## How to use it

### 1. Browse the Backups page

Open **Backups** in the menu. Pick an **endpoint** (each cluster has its own datastores), then read:

- the **coverage KPIs**: number of VMs, with backup, **without backup** (in red if any), oldest backup age, scanned datastores, collection timestamp;
- the **per-guest backups** table: VMID, name, type (qemu/lxc), node, covering jobs, last backup date, **age** (highlighted if never backed up), last vzdump attempt status, file size;
- the **backup jobs** table: identifier, enabled, schedule, scope (single VM / all VMs / pool), datastore, retention, forced node.

The guest table is **sortable** (including by age — “never backed up” first) and **searchable** (name, VMID, node, job). The **Export CSV** button downloads the filtered view (`;` separator, Excel FR friendly).

### 2. Get alerted automatically

Real monitoring goes through the **Alarms & Centreon** module (event metrics, same fire-once / clear-once mechanism as `task_failed`):

| Metric | Target | Value | Typical rule (RPO) |
|---|---|---|---|
| **Backup — last age (h)** | a VM | age in hours of the last backup file; **“never backed up” sentinel** if no file | `> 24` (24 h RPO) |
| **VMs without backup (count)** | a node or a cluster | number of guests WITHOUT a backup file (templates excluded) | `> 0` |

The **RPO is defined by the rule threshold** — no dedicated configuration file. A VM never backed up counts as if its last backup was a million hours ago: any rule `> <reasonable RPO>` fires.

---

## What happens in the background

The poller collects backups **per endpoint, 15 min cache** (vzdump files move at job pace, not tick pace):

1. `GET /cluster/backup` — declared jobs;
2. `GET /storage` — datastores allowing `backup` content → for each, `GET /nodes/{n}/storage/{s}/content?content=backup` on every exposing node (a `local` dir datastore is **per node**; dedup by volid for shared storages);
3. `vzdump` tasks — reuses the 60 s event-rules cache;
4. guests — last known resources (QEMU + LXC, **templates excluded** from the “without backup” count, stopped VMs included — vzdump backs up stopped VMs too).

**Where does the age come from?** The **ctime of the last backup file** (reliable source: it survives the PVE task-log rotation, and a failed backup leaves no file). The **last vzdump attempt** (OK or error message) complements the picture to catch recent failures.

**Conservative posture**: if a backup datastore is **unreadable** (permissions, broken datastore) or the endpoint is unreachable, Prox4u publishes **no sample** rather than fake “VMs without backup” — no false RPO alarm during an outage. The page then shows “collection not possible”.

---

## Configuration (summary)

| Item | Where | Default |
|---|---|---|
| RPO (age threshold) | `backup_age` alarm rule (threshold in hours) | — |
| “VMs without backup” threshold | `backup_coverage` alarm rule | — |
| Collection frequency | poller cache | 15 min |
| “Without backup” scope | PVE templates excluded automatically | — |

---

## Known limits

- **`--all` / pool jobs**: PVE does NOT set the vmid in the vzdump task of an “all VMs” job (`id: ''`) — those runs are not attributable to a VM in “last attempt”. The backup **files**, however, are always attributable (volid).
- **PBS (Proxmox Backup Server)**: full PBS management (datastores, jobs, capacity) is planned in issue #8. Only a **best-effort** attribution of PBS files is done here (`…/vm/<vmid>/…` pattern in the volid).
- **Task log retention**: the PVE log is bounded — for a multi-day RPO, the file-based age remains the reliable source (“last attempt” may be missing).

---

## FAQ / troubleshooting

**“All my VMs show without backup” while backups run?**
Check that your datastore appears in the “Scanned datastores” column. A datastore whose PVE `content` field does not include `backup` is not scanned; an unreadable datastore makes collection unavailable (message shown).

**The age hasn't moved in 15 min?**
Expected: the poller cache is 15 min. The **Refresh** button reloads the page but not the collection (wait for the TTL to expire).

**Why does a VM show “Never” although a job covers it?**
A declared job does not guarantee a file: either the job is disabled, all its runs failed, or retention deleted everything. The “Last attempt” column shows the status of the last known vzdump run.
