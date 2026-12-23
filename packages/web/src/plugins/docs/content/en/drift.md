# Config drift

Proxmox **drift detection**: a snapshot of your infrastructure configuration, taken at a **configurable interval** (default **6 hours**), compared to a **baseline** reference — every difference is listed and can trigger an alarm.

- **Who uses it**: the operator who wants to know « what changed since everything was last known good? » and the admin who validates planned changes.
- **What it does**: snapshots 8 PVE configuration categories (read-only), normalizes them (volatile keys removed **per category**, lists compared **by identifier**, secrets hashed) and compares to the baseline. Differences feed the page and an alarm metric.

---

## How to use it

### 1. Read the differences

Open **Config drift** from the menu. Select the endpoint; the page shows:

- the **baseline** and **last snapshot** dates, with their **relative age** (« N h ago »);
- the **difference count** (critical / medium / low breakdown) — if the list is capped, « **N shown of M** » (M = real total before truncation) — and per-category filters (chips);
- a possible **« Partial snapshot »** banner: some categories could not be read (degraded endpoint) — their previous state is **resumed** rather than compared (see [behind the scenes](#what-happens-behind-the-scenes));
- the differences table: operation (**+** added, **−** removed, **~** changed, **⇄** reordered — e.g. firewall rules whose order changed without their content changing), category, **severity** (critical / medium / low — default rules: security = critical, descriptive fields = low), **path** (e.g. `vm.101.cores`, `storage[nfs1].content`, `ha[vm:101]` — lists are keyed by a stable identifier, not by position), **before → after** value (truncated, hover = full), **first seen** (relative age) and node for VM configs.

The table is **sortable** (path, category, severity, first seen — keyboard-accessible headers) and **paginated** (50 / 100 / 250 per page). **Search** filters paths and values; **severity** and **category** filters stack with it. All state (endpoint, filters, search, view) lives in the **URL** (`?ep/cat/q/sev/view`) — a shareable or bookmarkable view.

**Click a difference** (mouse or keyboard) to open the **before/after detail side by side** — JSON is pretty-printed when the value is JSON. The **List / Object** toggle groups differences **by object** (VM, datastore, SDN zone, datacenter options…) into collapsible sections, with a direct link to the **VM** (VM view) or the **datastore** (Storage page). The **CSV** / **JSON** buttons export the **filtered view** (CSV `;` + BOM, Excel FR friendly; JSON = metadata + filters + differences).

### 2. Set a new baseline

After a **deliberate and approved** configuration change, an admin clicks **« Set as baseline »**: an **inline confirmation** recalls the endpoint name and the number of differences that will be purged. **Confirm** collects the current configuration fresh and makes it the reference (the action is journaled in the admin audit); **Cancel** closes without doing anything.

### 3. Get alerted

An alarm rule on the **`config_drift`** metric (cluster or node target, « > » operator, typical threshold 0) fires as soon as there is at least one difference vs baseline and recovers when everything returns to the reference — fire-once/clear-once, hysteresis, suppression and webhook apply as for other metrics.

---

## What happens behind the scenes

Collection is **100 % read-only** (Prox4u decision: no write on the PVE side):

1. **At the configured interval** (poller tick; default **6 h**, adjustable via `data/drift.json`, floor 15 min), per endpoint: VM configs (`qm`/`pct config` per guest), storage definitions, SDN network (zones/controllers), datacenter options, firewall (rules + options), HA rules, backup jobs, access/ACL — categories are read in **parallel** (bounded concurrency);
2. **Normalization**: volatile keys removed **per category** (`digest`+`version` everywhere; `state` KEPT for HA rules — a `started`→`disabled` is a real change; `pos` KEPT for the firewall — a rule's position is its identity; transient keys removed for VMs), lists compared **by stable identifier** (e.g. `storage.nfs1`, `ha[vm:101]` — otherwise a PVE reordering would parse as drift), **sensitive values hashed (SHA-256)** — no password at rest;
3. **Comparison** to the baseline → differences `{path, op, before, after}`; a firewall rule reordered (content unchanged, position changed) yields the **`moved`** operation (⇄); first snapshot = **automatic baseline** (no alert at startup);
4. **Conservative posture (failure ≠ empty)**: a category whose read fails marks the snapshot **`partial`** and the **previous snapshot is resumed** (never re-hashed empty — which would parse as « everything removed »); a successful `[]` = real empty, kept; unreachable endpoint with no previous state → no overwrite.

**Difference tracking**: each difference keeps `firstSeenAt`/`lastSeenAt` — a known difference (same path + same value) keeps its first appearance; a difference that disappears = resolved. **Retention**: the journal is bounded (**500 differences / 30 days**, purged by **real age** since last observation) and the pre-truncation total is reported (`diffTotal` → « N shown of M »).

---

## Configuration (recap)

| Item | Where | Default |
|---|---|---|
| Snapshot interval | `data/drift.json` (admin, hot-reloaded) | 6 h (floor 15 min) |
| Initial baseline | automatic | first snapshot |
| Baseline reset | page (admin only) | manual, HMAC audit |
| On-demand snapshot | `POST /api/admin/config-drift/snapshot` (admin, HMAC audit) | on demand — without touching the reference |
| Differences retention | server (constants) | 500 differences / 30 days (purge by real age) |
| Alert | `config_drift` alarm rule | to create (opt-in) |

---

## Known limits

- **No causation or approval**: the page lists differences; it does not know whether a change was planned (an « approved change plan » would be a future evolution).
- **Network limited to SDN**: classic bridges/bonds live in `/etc/network/interfaces`, outside the PVE API — not snapshotted (VM network config remains covered via `net0…`).
- **Non-atomic snapshots**: two reads of the same category at different instants are not atomic (theoretical false-difference risk if a change happens mid-collection). A category whose read fails is marked `partial` and its previous state is **resumed** (never a false « everything removed »); an on-demand re-snapshot is possible via `POST /api/admin/config-drift/snapshot` (admin) or by waiting for the next tick.
- **Manual baseline after big changes**: forgetting to set it generates noise until the next reset.
- **Default severity**: difference severity (critical / medium / low) follows **default rules** computed page-side; per-category override (`drift.json`) and a dedicated alarm metric are planned (DRF-C).

---

## FAQ / troubleshooting

**I see « No baseline yet »?**
The first snapshot has not happened yet (recent startup) or the endpoint is unreachable. The snapshot runs at the first poller tick; check endpoint health.

**A difference appears even though I changed nothing?**
Check the path: some legitimately volatile values escape the list (e.g. fields added by PVE during an upgrade). If the difference is intentional, set a new baseline; otherwise investigate.

**Are storage passwords stored in clear text?**
No: values of sensitive keys (passwords, keys, tokens…) are replaced by a SHA-256 hash before storage — a secret change is visible (different hash) without ever exposing the value.

**Why doesn't my RAM/core change create an alarm?**
The `config_drift` alarm is opt-in: create a rule (metric `config_drift`, cluster or node target, « > » operator, threshold 0) to be alerted.

**What does the ⇄ (`moved`) operation mean?**
A firewall rule whose **order** changed but not its **content** (action/type/source/dest/proto/ports). Prox4u identifies rules by their content, not their position — a reordering becomes `moved` rather than a false « remove + add ». If the reordering is intentional, redefine the baseline.

**The « Partial snapshot » banner is shown?**
One or more categories could not be read at the last snapshot (degraded endpoint, timeout). Instead of risking a false « everything removed », Prox4u **resumes the previous snapshot** for those categories. Check endpoint health; the next successful tick clears the banner.

**The difference count went down / « N shown of M »?**
Differences are now deduplicated by path + value (a known difference keeps its `firstSeenAt` date) and the journal is purged by **real age** (no more resolved differences piling up). « N shown of M » means the list is capped at 500, M = real total before truncation.