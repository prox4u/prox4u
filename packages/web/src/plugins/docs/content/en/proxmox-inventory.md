# Proxmox inventory

A **consolidated inventory of the entire multi-endpoint fleet** : **one machine per row** (QEMU + LXC), cross-referencing live resources, guest agent data (real OS, disks, interfaces/IPs) and the Proxmox configuration (tags, notes).

- **Who uses it** : the IT department / infra admin who needs a single, up-to-date view of the fleet (asset inventory, IP lookups, checking agent status).
- **What it does** : Prox4u aggregates all machines from all Proxmox endpoints into a single table that can be filtered, sorted and exported (TXT / CSV / JSON / XLS).

---

## How to use it

### 1. Opening the inventory

1. In the left menu, open **Proxmox inventory** (route `/proxmox-inventory`).
2. The page shows :
   - a global **search** field (name, hostname, VMID, node, OS, IP, tag, note…) ;
   - **9 summary cards** : Total, Shown, Running, Stopped, RAM alloc. / RAM used, CPU cores, CPU avg (%), and **Agent OK n/total** — the Running / Stopped / RAM / cores / Agent OK cards reflect the **filtered view** (they follow search and filters) ; **Total** stays the whole fleet, **Shown** the current view ;
   - the table : **one row per machine**, all endpoints combined (the **Host** column indicates the source endpoint).

![Proxmox inventory — consolidated multi-endpoint view](/screenshots/proxmox-inventory.png)

### 2. Searching and filtering

1. Type text into the **search** : it covers all columns (name, hostname, VMID, node, type, status, OS, IPs, tags, notes), case-insensitive.
2. Use the **per-column filters** (at the top of each column) :
   - **Node**, **Type**, **Status** : list of the values present in the inventory (the lists stay complete whatever the selection) ;
   - **PVE agent** : fixed values **active** / **inactive** / **N/A** ;
   - **CPU** : min / max range in **%** ; **RAM** and **Disk** : min / max ranges in **GB** ;
   - a machine whose value is **unknown** (stopped, silent agent…) is **excluded as soon as a min/max bound is set** on that column.
3. **Sort** by clicking a column header (name, VMID, node, type, status, agent, CPU, RAM, uptime, disks…) — sorting also works by **keyboard** (Tab to the header, then Enter).
4. **The URL is shareable (deep-link)**: the search, filters, ranges and sort live in the address (`?q=…&type=qemu&sort=vmid:desc&cpuMin=…`). Copy/paste the URL (or share it): the view is restored exactly. Unknown values in a hand-edited URL are ignored (back to the default view).
5. **Pagination**: beyond the chosen page size (**100**, **250** by default or **All**), the view paginates (Previous / page X/Y / Next). Sorting and filtering stay **global** — pagination only splits the display, and the export carries the **complete** filtered view.

### 3. Grouping and subtotals

1. The **"Group by"** selector (toolbar) groups the table by **endpoint**, **node**, **OS family** or **tag**. Each group carries a **collapsible** header (chevron) showing the machine count and the totals (running machines, allocated RAM, cores, disk) ; a **"Subtotal"** row closes the group.
2. The grouping is part of the **URL** (`?group=endpoint|node|os|tag`) — the view is shareable and captured by named views.
3. Good to know : a **multi-tag** machine appears in **each** of its tag groups (the totals are therefore duplicated) ; **untagged** machines form the final **"Untagged"** group ; subtotals cover the **whole group** (not just the displayed page).
4. **Exports follow the grouping** : the CSV adds a **"Group" column in first position** (always exported) ; the TXT groups the detail blocks per group with a **subtotal** per group ; the JSON records `groupBy` (rows stay flat). The **XLS** follows the same grid as the CSV (screen columns, "Group" first, compliance last) with literal-text cells — formulas are neutralised by construction.

### 4. Cross-module links

1. The **"Links"** column (end of the table) opens each machine in the other modules : **VM view** (full detail, monitor), **network topology** (the machine is targeted by its IP) and **backups** (the Backups page opens on the right endpoint and VM). These links are **not exported** (screen column).
2. The **"Last backup"** column shows the age of the last backup file (same data as the Backups page) : warning tint from **48 h**, **"Never"** if no file, **"—"** for templates and when the information is unavailable. Hovering gives the date and size of the last backup.
3. Both columns can be checked/unchecked in the **"Columns"** panel (like the others) and stay out of the exports (CSV/TXT/JSON keep their full structure).

### 5. Scheduled exports (INV-F6)

The **"Scheduled exports"** panel (under the KPIs) configures an automatic export: enable, interval in hours (1–720), format (CSV/JSON/XLS) and an **"Export now"** button. Artifacts are kept in `data/inventory-exports/` (**keep 10**, oldest pruned) and listed with a download link. The task appears in the **Task center** (actor `inventory-export`); a failure never blocks anything else.

### 6. Exporting (CSV / TXT / JSON / XLS)

1. Choose the **format** : **CSV**, **TXT**, **JSON** or **XLS** (Excel 2003 — SpreadsheetML XML, opens in Excel and LibreOffice).
2. Choose the **scope** : **Filtered view** (the whole view after search and filters, **all pages included** — default) or **Whole inventory** (the file named `…-complet-…` ignores the search and the filters).
3. Click **Export**.
4. The **CSV** follows the **UI language** : in French, `;` separator and **comma decimal numbers** (`94,6`) for French Excel ; in English, `,` separator and dot decimals (`94.6`). Localized values too (agent **actif/inactif** ↔ **active/inactive**, template **oui/non** ↔ **yes/no**). Plain-text "PVE agent" and human-readable "Uptime" columns (`12 d 07 h 20 m`), and "Host" = the endpoint **name**. Unknown numeric cells are **empty** (no `N/A`) so the columns stay summable.
5. The **TXT** contains a summary table (same order as the screen, aligned columns) followed by a **detail block per machine** (OS, uptime, disks, networks, tags, notes), with the **generation date**, the scope (`8/11 VM(s)`) and the **active filters** in the header — an auditable file.
6. The **JSON** is an **auditable envelope** : `{ generatedAt, locale, filters, sort, count, endpoints, rows }` — the filters and the sort applied to the exported view are recorded in the file.
7. The **Refresh** button forces a **server-side recompute** (beyond the 5-minute cache ; an anti-abus guard limits forced refreshes to one per 30 s per endpoint). At the bottom of the page, **"Data as of …"** shows the **real** age of the data (the oldest computation across endpoints), not the response time. An unavailable endpoint is no longer silent : a **banner** reports it and the last known value is served if available.

### 7. Custom columns and views

1. The **"Columns"** button opens a checklist of the screen columns (22 inventory columns + **"Last backup"** and **"Links"** — the **Name** column always stays visible). **By default** (first visit), only **16 readable columns** are shown — re-check the rest here on demand. The choice is **persisted** in your browser and **the CSV export follows it** (the "Problems" column is always exported ; "Last backup" and "Links" are never exported ; TXT and JSON keep their full structure).
2. The **"Columns"** and **"Views"** panels open **under the button that triggers them** and stay fully visible (never clipped under the left menu, even in a narrow window) ; **Escape** or an outside click closes them.
3. The **"Views"** button manages your **named views** ("Prod Windows", "Broken agents"…) : each view memorises the **complete view state** — search, filters, sort, Problems filter, grouping and columns. **Applying** a view restores that state (and the URL) ; **Save** captures the current state ; the cross deletes it. Up to 20 views, per browser.
4. Readability : the **OS** column stays on one line (kernel and architecture on a sub-line) ; the **Notes** column truncates long text — hover it to read the full note.

### 8. Compliance checks (Problems)

The **"Problems (n)"** button (header) lists the machines with at least one deviation ; the view is **shareable** (`?issues=1`). Each affected row carries a badge (🔴 critical / 🟠 warning + count) whose tooltip details the deviations :

| Code | Severity | Meaning |
|---|---|---|
| `os-eol` | 🔴 | OS **past end of support** (versioned table : Ubuntu, Debian, CentOS/Rocky/Alma, Windows Server) |
| `os-eol-soon` | 🟠 | OS reaching end of support **within 6 months** |
| `agent-down` | 🔴 | **Guest agent missing** on a running QEMU |
| `ip-dup` / `mac-dup` | 🟠 | **Duplicate IP / MAC** (across the whole fleet, all endpoints) — **virtual interfaces** (Docker `docker0`/`br-*`, `veth*`, libvirt `virbr*`, `lxcbr*`, `tun*` tunnels) are **excluded** : their addresses are incidental collisions, not a physical identity |
| `unowned` | 🟠 | **No tag and no note** — unknown owner |
| `disk-full` | 🟠 | A filesystem used **over 90%** |

A deviation inferred from the configuration (rather than the agent) is marked "inferred". **Templates are excluded** from the checks, and an OS unknown to the table **never** produces a finding (no false positives). **Exports** record compliance : a trailing **"Problems"** column in the CSV, a `findings` field per row in the JSON, a "Conformité" line in the TXT detail block.

---

## What happens in the background

For each machine, Prox4u cross-references three sources :

- **live resources** (status, CPU, RAM, uptime) ;
- the **guest agent** (QGA) : real OS, **real hostname**, disks per filesystem, interfaces and IPs ;
- the **Proxmox configuration** : tags, notes, OS type (fallback when the agent is unavailable), hostname (LXC).

| Event | When | Detail |
|---|---|---|
| Inventory refresh | every **5 min** per endpoint | background recompute of the agent data (OS, disks, IPs) |
| Page load | on every visit | serves the last known value (even if stale) + kicks off the background recompute |

- **5-minute cache per endpoint (stale-while-revalidate)** : the page **never** blocks behind an agent computation — the last known value is displayed immediately, the recompute runs in the background.
- **Best-effort** : a stopped VM or one without an agent does not cause an error — its disks and IPs are simply empty.
- **Bounded concurrency** : a slow VM only holds a few agent calls at a time, not the whole inventory.

**Flow** : Proxmox API (resources + guest agent) → server cache (5 min) → `GET /api/proxmox-inventory` → table.

---

## Configuration (summary)

| Parameter | Where | Default |
|---|---|---|
| Inventory cache | server (internal) | 5 min per endpoint |
| Agent call timeout | server (internal) | 8 s per VM |
| Agent call concurrency | server (internal) | bounded (a slow VM does not block the others) |

> This module has **no user-facing settings** : it is a read-only view of the fleet.

---

## Known limitations

- **Real OS** : read via the guest agent ; for stopped VMs or VMs without an agent, the Proxmox configuration is used as a fallback (less precise).
- **Hostname** : for QEMU machines this is the **real OS hostname** (guest agent) ; stopped VMs or VMs without an agent have no QEMU hostname — the column stays empty (the Proxmox configuration "hostname" fallback only applies to LXC containers).
- **PVE agent "N/A"** : LXC containers, stopped VMs and templates have no guest agent — this is normal, not a failure.
- **TXT in French only** : the TXT format (table + detail blocks) is written in French regardless of the UI language ; CSV and JSON follow the UI language.
- **Cold start** : on the first load after a server restart, the page may take a few seconds (the agent caches are not warm yet).

---

## FAQ / troubleshooting

**Why is the "PVE agent" column red "inactive" on a running VM?**
The VM is running (QEMU) but the guest agent is not started or is not reachable inside the operating system. Check the agent service inside the VM (e.g. `qemu-guest-agent` on Linux).

**Why "N/A" in the agent column?**
Normal for LXC containers, stopped VMs and templates : they have no guest agent. If you see "N/A" on a running QEMU VM right after a server restart, the agent cache may not be warm yet — click **Refresh**.

**Why are the disks or IPs empty on some VMs?**
The guest agent is not responding (stopped VM, agent not installed). The row is still displayed with the available data (status, CPU, RAM, tags…).

**Why is the "Hostname" column empty on some VMs?**
For QEMU machines this column shows the **real OS hostname**, read via the guest agent : stopped VMs or VMs without an agent have no such information (the Proxmox configuration only provides a hostname for LXC containers).

**My export does not contain all my VMs?**
By default, the export covers the **filtered view** (displayed rows). To export the whole fleet, switch the scope to **Whole inventory** — the `…-complet-…` file ignores the search and the filters.

**The data looks stale?**
The inventory is **cached for 5 minutes** per endpoint, and the page shows the real age of the data ("Data as of …"). Click **Refresh** to force a **recompute** (limited to one forced refresh per 30 s per endpoint — anti-abus). If an endpoint is unavailable, a banner reports it and the last known value is served in the meantime.

### 9. History (INV-F5)

A **daily snapshot** of the fleet (one entry per civil day, **keep 30 days** —
`data/inventory-history.jsonl`) is written by the scheduled-exports worker. The
**"History"** panel lets you pick two days (A = previous, B = current) and shows
the **diff** (machines added / removed / changed with the changed fields) + fleet
KPIs (total / VMs / LXC). The diff is computed client-side by the pure shared
function `inventoryDiff`.
