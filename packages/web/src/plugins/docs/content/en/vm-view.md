# VM view

Inventory of **VMs and LXC containers** across the entire multi-cluster Proxmox fleet, presented like vCenter: `Datacenter → cluster → node` tree, live table, and full-screen details per VM and per node with monitoring. **Read-only**: no power actions (start/stop/reboot).

- **Who it's for**: the IT director / Proxmox admin doing drill-down on the fleet, and the NOC that wants to check the state of a VM or a node and open its console.
- **What it does**: continuously lists (5 s) all VMs and LXC from all endpoints, lets you filter/sort/search them, open the detail of a VM (Summary / Monitor / Configuration / Network / Snapshots / Disks / History) or of a node (Summary / Monitor / VMs), and open the VM's console in the PVE UI.

---

## How to use it

### 1. Browse the inventory

1. Open **VM view** (route `/vms`).
2. On the left, the **Datacenter → cluster → node** tree: VMs are listed as leaves under each node, with counters (running / total).
3. In the center, the multi-endpoint table (VMs + LXC), **refreshed every 5 seconds**:
   - **extended** search (case-insensitive): name, exact VMID, node, **IP**, **tags**, **guest hostname**, **pool**, status — with the `tag:prod`, `node:pve2`, `ip:10.0.`, `status:running` syntax (combinable prefixes, the rest is free text);
   - filters by **status** (running / paused / stopped), by **type** (VM / LXC), by **cluster** and by **node** (the node filter carries the full `cluster/node` identity — two clusters may share a node name);
   - **optional grouping** by cluster or node: collapsible header rows with subtotals ("X running · Y total");
   - **pagination** 50 / 100 / 250 / all with a "1–100 of N" counter (large fleets);
   - sort by any column: name, VMID, node, type, status, CPU, RAM, disk, **PVE agent**;
   - the **Cluster** column appears as soon as the scope spans several clusters;
   - the **PVE agent** column flags the guest agent: green **active** badge, red **inactive** badge (VM running without an agent — to be addressed), or "—" if not applicable.
4. Click a **VM** → its full-screen detail. Click a **node** → its full-screen detail.
5. The selection is in the URL (`?vm=`, `?node=`, `?tree=`, `?q=`, `?status=`, `?type=`, `?cluster=`, `?nodef=`, `?group=`): the link is shareable and reloads exactly as-is.
6. **Sort and tabs too**: the table sort (`?sort=`/`?dir=`) is shared between the main table and the "VMs" table of a node detail; the open tab of a VM detail (`?tab=`) and of a node detail (`?ntab=`) survives reload and sharing. When you come back from a detail, the last VM you viewed is **highlighted and scrolled into view**. The detail offers **previous/next VM** buttons (filtered-list order) and the **J** / **K** keyboard shortcuts do the same; the summary widget **"Rightsizing"** compares p95 CPU/RAM (30 days) to the allocation and suggests a sizing (oversized/undersized).
7. The same VM number (e.g. 100) can exist in **two clusters**: the URL identifies the machine by `cluster/vmid` (e.g. `?vm=proxmox/100`) — no more risk of opening the wrong one. An **old link** carrying only the VMID, if ambiguous, shows an explicit cluster choice instead of opening a VM at random.
8. **The tree is personalizable too** (v5): **tree search** field on top (filters branches and expands matches), **grouping** `Cluster → node` / `Cluster → pool` / `Tags` (`?tgroup=`), **open branches remembered** per account, node indicators (● red offline, amber key maintenance, ● amber elevated risk), full **keyboard** navigation (↑ ↓ ← → Home/End, Enter) and VM leaves **capped at 100 per node** with "Show N more VMs" (large fleets).

![VM inventory — tree + table](/screenshots/vm-inventory.png)

### 2. View a VM's detail

1. Click the VM (in the tree or the table).
2. The full-screen detail opens: header (state, **Web console** button) + tabs **Summary / Monitor / Configuration / Network / Snapshots / Disks / History** (the **Protection** summary widget aggregates backup/replication/HA; the Disks tab crosses declared disks and guest-agent usage; the History tab lists the VM timeline events).
3. **Summary** tab: 10 widgets — guest OS, details, hardware, network interfaces, usage (CPU/RAM/disk bars), related objects, and 3 **cluster-level capacity planning** charts (CPU / RAM / disk: when the resource will be saturated if the trend continues).
4. **Monitor** tab: CPU, RAM, disk, network histories (timeframes **1 h / 24 h / 7 d / 30 d**), disk usage **per filesystem** (via the guest agent), I/O **per disk** of the VM and traffic **per network card** (one chart per card). **CSV** export of the displayed timeframe, per chart.
5. **"Summary" values are live**: state, CPU, RAM, disk, uptime and IPs follow the live stream (5 s push) — the detail no longer freezes the state at opening. The **detail footer** distinguishes two timestamps: "Live" (live stream) and "Configuration read at …" (last call to Proxmox, 1 h cache) with a **Refresh** button to re-read the configuration on demand; the configuration is also reloaded every 5 min and when the VM's state or node changes.
6. **Web console** button: opens the VM's console **in the PVE UI** (new browser tab).

![VM detail — Summary / Monitor / Configuration / Network / Snapshots tabs](/screenshots/vm-detail.png)

### 3. View a node's detail

1. Click a **node** in the tree.
2. The full-screen detail opens: header (● online / offline, CPU/RAM overcommit ratios, IP, uptime) + tabs **Summary / Monitor / VMs**.
3. **Summary** tab: 4 live KPIs (CPU, RAM, rootfs, load average) + 3 **node-level capacity planning** charts (the "disk" = the node's rootfs).
4. **Monitor** tab: two independent sources, same timeframes and CSV export —
   - **PVE history**: CPU, RAM, rootfs disk, network;
   - **Telegraf host agent**: system (load 1/5/15, iowait, swap, uptime), CPU **per core** (real-time bars), disk I/O **per physical device**, network **per host interface** (PVE firewall interfaces `fw*` are decoded), CPU/chip temperatures, temperatures and **SMART disk health**, **ZFS ARC**, load average, swap.
   
   The host-agent charts are requested **for this node's cluster**: if your fleet has two nodes with the **same name** in two clusters and no dedicated InfluxDB database is configured per cluster, a **warning banner** flags that the data may come from both sources — no misleading chart is shown silently.
5. **VMs** tab: the table filtered to this node — click a row to go to the VM detail.

![Node monitor — v4 widgets (temperatures, SMART, ZFS ARC, load, swap)](/screenshots/node-monitor-v4-widgets.png)

### 4. Customize the grids (per user)

The **Summary** (VM and node) and **Monitor** (VM and node) views are customizable grids:

- **drag & drop** and **resize** cards;
- **remove** a card → it goes to the page's **Chart library**, from which it is re-inserted;
- **Reset layout** (with confirmation) to go back to the default layout;
- the layout is **saved per account, per VM and per node** — it is kept on reconnection and only affects you.
- **VM summary widgets (VMS-C2)**: the library provides three extra cards — **Tags & notes**
  (PVE tags as badges + description rendered as **sanitized** Markdown), **Disks** (all non-ISO
  volumes: volume, datastore linked to /storage, size, known options) and **Identity**
  (hostname, architecture, ostype, autostart, cpu=host or privileged LXC) — added from the
  library (the default grid is unchanged); the **Hardware** card now shows "N disks · total
  size" and **Related objects** lists **all** datastores of the disks.

> ⚠️ **Renaming a node** resets the node's layouts (Summary and Monitor) to zero: the node name is the key.

### 5. VM table: columns, views and export (VMS-D)

The `/vms` table shows **already-collected data** (no new collection):

- **pick your columns** — the **Columns** button lists every column (name, ID, cluster, node,
  type, status, agent, **IP, tags, pool, OS, CPU, RAM, disk, cores, uptime,
  last backup, oldest snapshot, PSI (worst)**); hide, reorder (↑/↓),
  **restore defaults** — the choice is **saved per account** (nobody else is affected);
  the **Name** column is fixed and can never be hidden;
- **sorting** — click a column header (accessibility: `aria-sort`, keyboard);
  unknown values (null) are always sorted **last**, never treated as zeros;
- **saved views** — **Save view** captures the **current filters + columns + sort** under a
  name (max 20, an existing name is overwritten); **5 preset views**: guest agent stopped,
  no backup, backup older than 48 h, old snapshots (older than 7 d), privileged LXC;
- **shareable URL** — a view is the `?view=<name>` parameter (resolved when the page
  opens); changing a filter manually disables the view;
- **CSV / JSON export** — exports the **filtered list** (all pages, not just the current
  page) with the **displayed columns**, values identical to the screen; dated file names;
  CSV: `;` separator (French) / `,` (English), Excel BOM, formula neutralisation;
  JSON: export date, scope, active filters.

---

## What happens in the background

| Event | When | Detail |
|---|---|---|
| Table refresh | every **5 s** | WebSocket push (`snapshot.vms` per endpoint) — state, CPU, RAM, disk, agent. The tree is only **rebuilt when its structure changes** (fingerprint): 5 s pushes only re-render values |
| VM detail | on opening | `GET /api/vm-config`: live VM, configuration (1 h cache), snapshots (PVE call on demand, 5 min cache) |
| Monitor histories | on opening then every **60 s** | InfluxDB, displayed timeframe (1 h / 24 h / 7 d / 30 d) — timers are **suspended when the tab is hidden** (immediate reload on return) |
| Disk usage per filesystem | at most every **5 min** per VM | the poller queries the guest agent (`get-fsinfo`), one call per VM at a time |
| Host agent metrics | every **10 s** | Telegraf on each PVE node (system, CPU per core, disk I/O, network, temperatures, SMART, ZFS ARC) |
| Capacity planning | on demand, **5 min** cache | `GET /api/capacity` (cluster) and `GET /api/node-capacity` (node) — projection on the trend ≥ 7 d |

**Flow**: Proxmox poller (PVE API, read-only token) → InfluxDB (histories) + WebSocket snapshot (live) → `/vms` page. Host agent metrics arrive via Telegraf (10 s) in the `raw` database and are served by the `/api/node-*` endpoints.

---

## Configuration (summary)

| Parameter | Where | Default |
|---|---|---|
| Exposed module version | Administration → Module catalog | v5 (`vm-view_v5`) |
| Module enabled / hidden | Administration (Module catalog) | enabled |
| Summary / Monitor layouts | per user, per VM and per node (automatic save) | default layout |
| Open tree branches | per user (automatic save, `vmTree` key) | root + clusters open |
| PVE token | server `.env` | read-only ("admin readonly" role `Prox4uReader`) |
| Guest agent (QGA) | on each VM (required for per-filesystem usage and the PVE agent column) | — |
| Telegraf host agent | on each PVE node (required for the agent sections of the Monitor) | — |

---

## Known limitations

- **Read-only**: no power actions (start/stop/reboot), no VM creation / migration / deletion — dedicated iteration to come.
- **QEMU disk usage**: the PVE RRD returns `disk=0` for QEMU → the real value comes from the **guest agent** (mandatory). Without an agent, the table displays "—" (unknown) instead of a misleading 0; the Disk column tooltip indicates the source (`guest agent` or `guest agent required`). LXC keep the PVE value (rootfs) **while running**; a stopped/paused LXC displays "—" (PVE returns 0).
- **Web console**: disabled in demo mode (endpoint without a PVE URL) — explanatory tooltip.
- **Renaming a node**: the node's layouts (Summary and Monitor) are reset (the node name is the persistence key).
- **Per-card network of the VM**: if the VM is stopped or on SDN (card without a host `tap`), the chart stays empty — never an invented value.
- **Node Monitor network**: `vnet*` / `tap*` / `veth*` / `lo` are excluded (their traffic is already in each VM's Monitor — double-counting otherwise).
- **Capacity planning**: requires ≥ 7 days of history, otherwise "insufficient data".
- **VM disks (VMS-C2)**: the **format** (qcow2/raw…) is not collected — the PVE config does not
  carry it (it would require the PVE storage content API); only volume, datastore, size and
  known options (`cache=`, `discard=`…) are shown. The description is rendered as **sanitized**
  Markdown (DOMPurify) — HTML is never interpreted.
- **Duplicate node names across clusters**: host-agent metrics (Telegraf) carry no cluster identifier — two nodes with the same name in two clusters are indistinguishable at the source. The Monitor then displays a **warning banner** (data possibly mixed) instead of hiding the ambiguity; the clean fix is one InfluxDB database per cluster (routing of agent metrics).
- **Columns / views / export (VMS-D)**: the **HA** column is deferred (no reliable client-side
  source); the "Stopped for a long time" preset is deferred too (no collected "stopped since"
  field). **Last backup**: provided by `/api/backups` (collected every 5 min,
  **paused** when the tab is hidden, fails silently → "—"); templates are excluded from
  "no backup" (RPO logic of the backups module); a down PBS/datastore produces **no**
  false "no backup". The "Old snapshots" preset uses a **fixed 7-day** threshold
  (audit default — it does not follow a server-side customisation). Saved views are
  **per account** (max 20); the export contains the **filtered list** (not just the
  current page).

---

## FAQ / troubleshooting

**The table displays "—" for a disk?**
The VM is a QEMU **without guest agent** (or stopped): PVE does not provide reliable disk usage (the RRD is 0). Install the guest agent ("PVE agent" badge green) to display the real value — the sum of the filesystems seen by the agent. LXC always display their rootfs.

**What does the "PVE agent" column mean?**
Green **active** badge = the guest agent (QGA) responds. Red **inactive** badge = the VM is running but without an agent — critical for per-filesystem disk usage. "—" = not applicable or unknown.

**How do I open a VM's console?**
**Web console** button in the detail header: opens the console in the PVE UI (new tab). Unavailable in demo mode.

**The Monitor is empty or displays "insufficient data"?**
The node is too new, offline, InfluxDB is down, or the node does not have the Telegraf agent. The two sources (PVE history and host agent) are independent: if one is empty, the other stays displayed with its own empty state.

**Can I move the cards of the Summary or the Monitor?**
Yes — drag & drop, resize, remove (→ **Chart library**), re-insert, **Reset layout**. The layout is saved per account, per VM and per node.

**How do I go back to an earlier version of the module?**
The admin enables the exposed version in **Administration → Module catalog**; in the meantime, previous versions remain accessible via `?v=vm-view_v4` or `?v=vm-view_v3` in the URL.
