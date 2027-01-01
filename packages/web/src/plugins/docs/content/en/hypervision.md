# Overview

Provides a **real-time view of the entire fleet** (all Proxmox clusters) and lets you drill down to the **cluster** and then to the **node**.

- **Who uses it** : the IT department / admin who wants a global view of the fleet, and the **NOC** that continuously monitors clusters, nodes and VMs.
- **What it does** : Prox4u aggregates all Proxmox endpoints into a single real-time view — resources, Health Score, PRA (N-1 failover), overcommit, alerts — then lets you drill down into the detail of a cluster and a node.

---

## How to use it

### 1. Open the overview

1. Click on **Overview** in the left menu (1st entry).
2. The page shows **the entire fleet, multi-cluster** :
   - the **resource charts** (CPU, RAM, disk — 7 days) with a **cluster selector** (« All clusters » or a specific cluster) ;
   - the **KPI cards** (nodes, CPU/RAM, storage, VMs & containers) — the VMs card shows a **red** counter if some VMs have no **PVE agent** ;
   - the **Nodes — all clusters** matrix (**collapsible groups per cluster** with aggregated header, per-column sorting, node search, "alerts / offline" filter — status, CPU, RAM, disk, VMs, 7-day trend; see §7) ;
   - the **System — per node** card (load, I/O wait, swap, uptime) ;
   - the **Temperatures — per node** widget (max sensors + max disks) ;
   - the **Global PRA** widget (cross-cluster failover) ;
   - the **InfluxDB 3 Core** widget (health of the metrics database) ;
   - the **endpoint cards** (health score + status) and the **endpoint table** (status, nodes, VMs, usages, overcommit, risk, audit score) ;
   - the **alerts** (critical ones first).
3. The **Proxmox submenu** (chevron under « Overview ») lists all endpoints and nodes — direct access to the details.

![Multi-cluster overview](/screenshots/overview.png)

### 2. Open the endpoint (cluster) detail

1. Click on an **endpoint card** or a row of the **table** (or the Proxmox submenu).
2. The page shows the **cluster dashboard** (17 blocks) :
   - 7-day resource charts + KPIs with sparklines ;
   - **Health Score** gauge (with penalties — including the optional « Backup » penalty, disabled by default: RUNNING VMs without any backup −20, or with a backup older than the freshness threshold −10; stopped VMs do not count; configurable in the Administration tab « Health Score ») ;
   - **PRA N-1** (intra-cluster failover) ;
   - **capacity planning** (CPU/RAM/disk, with projection) ;
   - **storage**, **network** (cluster traffic), **Top 5 consumers** (VMs + pools) ;
   - **overcommit** (ratios + dynamic risk) ;
   - **nodes table** (link to the node detail) ;
   - **configuration score** (audit) ;
   - **cluster metrics** (CPU / RAM / network, one metric at a time, CSV export).
3. The header carries **badges** of the cluster status :
   - **Quorum** : green « Quorum x/y » or red « Quorum lost » ;
   - **Qdevice** : 🟢 online / 🔴 offline ;
   - **Failover** : « API via … (endpoint node unreachable) » if Prox4u has switched to another node.

![Endpoint detail — cluster dashboard](/screenshots/endpoint-detail.png)

![Quorum lost + API failover](/screenshots/quorum-lost-failover.png)

### 3. Open the node detail

1. From the cluster page, click on a node in the **nodes table** (or the « Nodes — all clusters » matrix, or the submenu).
2. The page shows :
   - the header : node name, **online / offline** badge, CPU/RAM overcommit badges, IP · PVE version · uptime ;
   - the **4 KPI cards** (CPU, RAM, disk = system disk, load) ;
   - the **Host details** card (identification + CPU/DMI hardware) ;
   - the **Capacity & usage** card (used vs capacity bars) ;
   - the **VMs table** (vmid, name, KVM/LXC, status, CPU, RAM) ;
   - the **Node monitor charts** (system, CPU per core, I/O per disk, network per interface, temperatures, SMART, ZFS ARC, load, swap).

![Node detail](/screenshots/node-detail.png)

### 3 bis. Ceph health — multiple clusters (v6 / API v2)

The **Ceph** widget on the cluster page (and local OSDs on the node page) reads API v2:

- each Ceph cluster is identified by its **FSID** (`cluster_id`); when several FSIDs are present, explicitly choose one — no average and no arbitrary first cluster;
- collectors and OSD hosts (`collector_node`, stable field `osd_host_name`; legacy tag `osd_host` is still read) remain distinct; missing, ambiguous or stale data shows **unknown / —**, never a false OK;
- history is isolated by FSID and pool; a shard error or incomplete collection is reported and cannot produce a global OK;
- legacy fallback requires a unique, non-empty endpoint ↔ nodes mapping; any older `ceph_*_v2` measurement outside the read window blocks that fallback. A `HEALTH_OK` with missing, zero, inconsistent counters or present checks becomes **unknown**.

> **Manual deployment required — never deploy the collector alone.** The v2 script emits only `ceph_*_v2` measurements, while legacy routes and widgets still read `ceph_*`. Update the server and web v6 first, then copy `deploiement/60-telegraf-nodes.sh` from the **node console** (no SSH), back up the configuration, set `TELEGRAF_INFLUX_TOKEN`, run `--dry-run`, then execute as root on a **pilot node**. `PROX4U_ENDPOINT_ID` remains optional: in PROD, the server uses the endpoint/node topology mapping and rejects ambiguous rows. Pilot, canary and rollback still require validation. No Ceph administration command, no MGR exporter and no InfluxDB DROP/DELETE.

### 4. Customize the layout

1. On the overview, cluster and node pages, each block is a **widget** that you can **move** and **resize** (drag the header).
2. Click on **Chart library** to add or remove widgets, and on **Reset layout** (with confirmation) to go back to the default layout.
3. The layout is **saved per account and per page** — each user has their own view. The current version is **v6**; **v5 is retained for rollback**. v6 uses its own keys (`overviewV6`, `endpointViewV6`, `nodePageV6`), initialized once from v5 and then independent: switching back to v5 does not overwrite the v6 layout.
4. **Ready-made layouts**: the toolbar carries two buttons — **DSI layout** (KPIs, PRA, backup, costs, audit) and **Operations layout** (alerts, nodes heatmap, tasks, night backups, recent events, drift). One click (with confirmation) replaces the current layout with the model; you can then move/remove anything — **your layout is the one persisted**.

**Per-card settings (version 6)** : on the overview (version 6), the **page header** carries a **cluster selector** that drives the 3 CPU, RAM and disk charts **at once**; each of these charts also has **its own cluster selector and time range** (5 min → all) in its card header, for a fine-grained **independent setting saved per account** (kept after reload and re-login). If the 3 charts use different clusters, the header selector shows « Custom per chart » — pick a value to resynchronise them. A removed widget **comes back with its settings** when you re-add it. The library is **grouped by family** (Resources, KPIs, Nodes, PRA, Security, Modules, Endpoints). Beyond 6 clusters, endpoint cards move to the library by default (re-addable one by one).

**Fleet-wide widgets (plan 62)**: five extra cards read the **WebSocket snapshot** or a light API, and follow the global scope:

- **Top consumers (CPU / RAM)** — the 10 most consuming VMs + aggregated pools (WS snapshot, zero API);
- **Audit / best-practices** — configuration score per cluster + worst finding, click to the Audit page (gated by the `audit` module);
- **Costs & energy** — monthly cost (rolling 30 d), kWh and CO₂ per cluster, click to the Costs page (module `costs`);
- **Recent events** — 10 latest operations events (24 h: tasks, alarms, nodes, what-if), click to Timeline (module `timeline`);
- **PVE versions** — PVE version homogeneity per cluster (mixed = cross-migration risk).

A widget whose **target module is not authorized** for your account **does not appear** in the library (rights filter).

### 5. Global scope (clusters / site / environment)

1. The **scope bar** on the overview page (version 6) filters **all widgets** by physical perimeter: **clusters** (multi-select), **site**, **environment** (declared per cluster in `clusters.json` → `env`).
2. The scope is **shareable**: it travels in the page URL (`?scope=…`) — send the link and a colleague sees the same view. The **last scope is remembered** per account.
3. Two new cards come with it: **Physical situation** (site → building → room per cluster, from the declared topology; undeclared nodes land in the "unmapped" bucket) and **VMs by tag** (counters per PVE tag on the scope — tags exist only at VM level; the filtered view remains the inventory).
4. **PRA**: when the scope narrows to a single cluster, the PRA card shows **that cluster's PRA**; otherwise it shows the **whole-park** PRA (a badge states the origin).
5. Nothing is removed by filtering: the header cluster selector (per-chart fine tuning) and the whole-park PRA stay; clearing the scope restores the original view.

### 6. Physical hierarchy (cluster → site → building → room → node)

When the **topology** is declared (`clusters.json` → `topology`, with `site` / `batiment` / `salle` per node), the physical hierarchy is rendered **three complementary ways** (same data, three views):

1. **Sites map** (overview): **one separate block per cluster**, then site → building → **room (a box holding the node(s))**. Each level carries its **health dot**, its **online counts** and its **PRA badge** (absorption); node tiles link to the node page. Sites/buildings **shared across several clusters** are flagged ("Shared" badge + summary line — correlated risk).
2. **Cluster schema** (cluster detail page): **tree diagram** cluster → site → building → room → node with connectors, enriched with the same metrics (health, counts, PRA absorption). Handy for reading the structure of a **single** cluster.
3. **Topology tree** (chart library): **collapsible explorer** with reinforced per-level indentation — **add it from the "Library"** at the top of the page if you want it (it is not in the grid by default).

**Undeclared nodes** land in the "unmapped" bucket (PRA safety net). Without a declared topology, the sites map falls back to the `sites.json` sites (historic behavior).

### 7. Nodes matrix (collapsible groups, sorting, search)

The **Nodes — all clusters** matrix (overview) is organized in **collapsible groups per cluster**:

1. **Group header**: health dot (worst severity of the cluster), cluster name, **online nodes / total**, **average CPU and RAM** (of the online nodes), and an **alerts badge** (number of nodes in alert or offline). Click the header to **collapse / expand** the group.
2. **Per-column sorting**: click a header (Nodes, State, CPU, RAM, Disk, VMs) to sort **within each group** — clusters stay separate (no global flattening). First click: A→Z by name, or "problems / most loaded first" for usage and state columns; click again to reverse. The sort is **remembered**.
3. **Search**: the "Search a node…" field filters rows by name (not remembered — it is an on-screen filter).
4. **"Alerts / offline" filter**: the button shows only nodes in alert (severity other than "ok") or offline. The filter is **remembered** per account.
5. **Collapsed groups** stay collapsed after a page reload (remembered per account, like the sort and the filter).
6. Each row keeps the **Cluster** column and links, on node click, to the **node page**; % cells are tinted by the usage thresholds (`overcommit.json`), and the "7-day trend" column shows CPU/RAM sparklines.

### 8. Nodes heatmap

The **Nodes heatmap** card (overview, a widget distinct from the matrix) gives a
at-a-glance view of the whole fleet:

1. **One tile per node**, grouped by **cluster** (each section carries its health dot, the cluster name and its online counts). The tile **color** = the node's **worst severity**: offline → red; in **maintenance** → orange (with a wrench); otherwise the worst of the CPU / RAM / disk usage thresholds.
2. **Displayed metric of your choice** (CPU / RAM / disk) via the selector at the top of the card — your choice is **remembered** per account.
3. **Hover** a tile = full detail (state, maintenance, CPU/RAM/disk, VMs); **click** = node page.
4. Designed for large fleets: compact fixed tiles, internal scrolling — readable at 100+ nodes with no geography and no fragile layout.

The card is added to the default grid **without replacing anything**: the matrix and the endpoint cards keep their usual behavior; it can be removed / re-added like any widget.

### 9. Alerts grouped by cluster

The **Alerts** card (overview) organizes the fleet's alerts **by cluster**:

1. **One collapsible section per cluster** carrying alerts: health dot, cluster name and **counters** (badges `N` critical / `N` warnings). Click the header to collapse / expand; the state is **remembered**.
2. **Severity filter**: "All (N) / Critical (N) / Warnings (N)" segment — the counters give the scope tally; the filter is remembered.
3. **Cluster filter**: "All clusters" selector + the scope's clusters; remembered.
4. **Display limit**: 5 alerts max per section; beyond that, the "**View all (N) — timeline**" link opens the **timeline** page (detailed history).
5. Order: **critical first**, then warnings; at equal severity, sorted by **recency** (newest first — `firstSeenAt`, poller lifecycle, plan 71). Accepted limit: the state is **in memory** — a server restart makes alerts reappear as « fresh » (chronic ones become recent again).
6. The alert rendering (icon + translated message) is preserved; with no alert, the usual "no alert" banner shows.

### 10. Endpoints table (sorting + aggregate row)

The **endpoints table** (overview) sorts and aggregates:

1. **Per-column sorting**: click a header (Proxmox, State, Nodes, VMs, CPU, RAM, Disk, overcommit CPU/RAM/Disk, Risk, Health Score, Audit) to sort — first click: A→Z for the name, "problems / most loaded first" for state and usage columns; click again to reverse. Missing values (failed endpoint or no data) always stay **at the bottom**, whichever direction.
2. The chosen sort is **remembered** per account (like the other card settings).
3. **Aggregate row in the footer**: across the whole page (independent of sorting) — cluster count, **sums** of online/total nodes and running/total VMs, **averages** of CPU/RAM/disk and overcommit ratios, **worst risk** of the scope and average Health Score / Audit.
4. The **"Backup" column** (coverage % per cluster — guests having at least one backup file) was added (plan 27): visible by default, hideable via the "Backup column" button (setting remembered per card). It is not sortable (async data — the 13 other columns remain sortable).

---

### 11. Backup wing (coverage, clusters, PBS)

The overview has a **Backup wing** — 4 cards, all movable / removable / remembered:

1. **Backups — fleet** (KPI): global coverage (backed up / total, **templates excluded**), VMs without backup, VMs older than the threshold, failed jobs. A **red banner** shows when a **running** VM has no backup at all. The staleness threshold is adjustable in the card header (default 48 h — same threshold as the Backups page).
2. **Backups by cluster**: one row per cluster — coverage (bar + %), VMs without backup, oldest backup (red past the threshold), last failure, collection date. An unavailable cluster shows an error badge (no invented numbers). Click a cluster → its Backups page. Columns sortable (order remembered).
3. **PBS — datastores** (in the library by default): one row per PBS server×datastore — usage (bar + %), estimated saturation (PBS forecast), maintenance failures (prune/sync/verify jobs + garbage collection — breakdown on hover), maintenance mode, collection error.
4. **Backups — last 24 h** (in the library by default): vzdump tasks of the last 24 h — succeeded / failed / running + failure list (VM, cluster, node, message). **No extra call**: it reuses the already-loaded PVE tasks.

**New columns on existing cards** (visible by default, hideable via the "Backup column" button — each card has its own setting):
- **Node matrix**: "Without backup" column (guests of the node without any backup file — orange past 0);
- **Endpoints table**: "Backup" column (coverage % per cluster).

**Data**: collected every 5 min from the Backups module (same source as the /backups page — identical numbers for the same cluster). On collection failure, cards show "—" and a message (no invented numbers). PBS is not scoped per cluster (servers independent of Proxmox).

---

### 12. Resilience card (OVW-D)

The **Resilience** card (overview, library — "PRA" family) aggregates, **per cluster in
scope**, three resilience signals:

1. **N+1 capacity** — "does the cluster survive the loss of its largest node?" ✓/✗ verdict
   computed by **allocation** (allocated vCPU / RAM vs free capacity of the other online
   nodes). Computed from the real-time snapshot (**zero API calls**). Card header badge =
   worst verdict in scope.
2. **Top SPOF — node failure** — worst element of the What-if ranking (node + running VMs
   lost + score). Source: `/api/whatif/spof` (server cache 5 min).
3. **RTO/RPO per site** — max RPO, VMs at risk / without RPO, RTO category badges
   (relocate / restart / manual restore) — same model as the What-if page "RTO/RPO
   Resilience" section. Source: `/api/whatif/resilience` (cache 15 min).

The "Analyze in What-if" link leads to the What-if page (node failure scenario).

**Add the card from the library** ("PRA" family) — it is not in the default grid. Its data
loads **only once the card is added** (refreshed every 5 min, suspended when the tab is
hidden). On failure: "—" per block (no invented numbers).

**Limits**: N+1 is **allocation**-based (not live usage — a node at 10 % CPU but
over-allocated can still be ✗); offline nodes are excluded (they host nothing); SPOF =
node failure scenario only (other scenarios: What-if page); RTO is a **category** (no
invented minutes); fewer than 2 online nodes or unknown capacity → "insufficient data".

---

## What happens in the background

- **Real-time (WebSocket)** : the server pushes a fleet snapshot **every 5 s** — KPIs, node status, VMs, alerts, Health Score, quorum, Qdevice, audit score, Global PRA, InfluxDB health. No manual refresh.
- **Heavy data (5 min)** : capacity planning, trends and dynamic risk are reloaded on page mount then **every 5 min**.
- **Poller** : continuously collects Proxmox data (nodes, VMs, storage, cluster), writes it to **InfluxDB**, and computes at each tick the Health Score, the PRA, the audit score and the alerts.
- **Quorum** : read from `quorate` (PVE 9) ; if lost → Health Score −25 + critical alert.
- **Qdevice** : status read from corosync (Telegraf agent), fallback by API deduction ; if offline → Health Score −10 + warning alert.
- **Failover** : if the endpoint node is unreachable, Prox4u automatically switches to another node of the cluster (« API via … » badge).
- **Sensors / temperatures** : read from the nodes' **Telegraf** agent (SMART, chips, ZFS ARC, systemd units), server cache 1 min.

| Event | When | Detail |
|---|---|---|
| Snapshot push (WS) | every 5 s | KPIs, status, alerts, Health Score, quorum, Qdevice, audit, Global PRA, InfluxDB |
| Heavy data reload | on mount + every 5 min | capacity planning, trends, dynamic risk |
| Poller tick | continuous | Proxmox collection → InfluxDB + scores/alerts computation |
| Sensors refresh | 60 s (1 min cache) | Telegraf agent (SMART, chips, ZFS ARC) |
| InfluxDB ping | 60 s | health of the metrics database (never blocks the tick) |

---

## Configuration (summary)

| Parameter | Where | Default |
|---|---|---|
| Page layout (overview / cluster / node) | per user, saved automatically | default layout |
| Module version | « My profile → Modules » | **v6** (canonical; v5 retained for rollback) |
| Overcommit / usage thresholds | `overcommit.json` (hot-reload) | built-in (if absent) |
| Audit thresholds | `audit.json` (hot-reload) | built-in (if absent) |
| Health Score — « Backup » penalty | `health.json` (hot-reload) — Administration tab « Health Score » | **disabled by default** |

---

## Known limitations

- **Data gaps** : when a node is powered off, its data is missing (expected, not a pipeline defect).
- **Disk curve** : accumulates since the 1st tick — 7 days for a complete view.
- **Node network (PVE ≥ 9)** : Proxmox no longer returns per-node traffic ; the curve is the sum of running VMs.
- **Global PRA** : only if the nodes are spread over **≥ 2 sites** ; requires an **ISO storage** from one site to the other (documented precondition, no config flag).
- **Module-gated widgets** (Audit, Costs, Timeline): visible only if the user has the target module in « My profile → Modules » — otherwise the card does not appear in the library.
- **30-day timeframe** : requires InfluxDB started with `--query-file-limit=10000`.

---

## FAQ / troubleshooting

**The layout is no longer the way I want it?**
Click on **Reset layout** (with confirmation) to go back to the default layout. The layout is saved per account and per page.

**A red « Quorum lost » badge is shown?**
The cluster has lost its quorum (majority of nodes offline) → Health Score −25 + critical alert. On a cluster with Qdevice, the loss of a single node does not lose the quorum (the Qdevice maintains it).

**A red « Qdevice offline » badge is shown?**
The Qdevice (corosync) is offline — the quorum is no longer protected if a node goes down. Health Score −10 + warning alert. No immediate incident as long as the quorum holds.

![Qdevice online badge](/screenshots/qdevice-online-badge.png)

**A « VM(s) running without any backup » penalty appears in the Health Score?**
The « Backup » penalty is **disabled by default** — it is enabled in the Administration tab « Health Score ». When enabled, it deducts points from **RUNNING** VMs: without any backup file (−20 by default), or with a backup older than the freshness threshold (−10 by default, 48 h by default). Stopped VMs do not count (no RPO risk while they are off) ; if backup data cannot be collected, no penalty is applied. Settings live in `health.json` (hot-reload — existing thresholds/penalties are not touched).

**An « API via … » badge is shown?**
The endpoint node is unreachable ; Prox4u has automatically switched to another node of the cluster. The badge disappears as soon as the endpoint node is back.

**The « N VMs without PVE agent » counter is red?**
Running QEMU VMs do not have the guest agent (QGA) active (critical). Check these VMs in the inventory.

**The cluster selector does not change the KPIs?**
By design : the selector (on overview version 6, it lives **in each chart's header** — CPU/RAM/disk — there is no more shared selector at the top of the page) only drives that chart : curves, current value and allocation line. The KPIs stay aggregated over all clusters.

**Are a chart's settings (cluster, time range) kept?**
Yes — on overview version 6, each chart has settings **saved per account** : page reload, re-login, another computer — they follow your account. A removed widget then re-added gets its settings back. However **« Reset layout» wipes the whole page** (layout AND the cards' settings of that page — other pages are untouched).

**The disk curve is empty or partial?**
It accumulates since the 1st tick — 7 days for a complete view. The gaps correspond to powered-off nodes.
