# Config drift

Proxmox **drift detection**: a snapshot of your infrastructure configuration, taken at a **configurable interval** (default **6 hours**), compared to a **baseline** reference — every difference is listed and can trigger an alarm.

- **Who uses it**: the operator who wants to know « what changed since everything was last known good? » and the admin who validates planned changes.
- **What it does**: snapshots 17 PVE configuration categories (read-only; 8 legacy + 9 added by plan 61: SDN VNets, pools, users/groups/roles, replication, notifications, metrics servers, node config, node firewall, per-VM firewall), normalizes them (volatile keys removed **per category**, lists compared **by identifier**, secrets hashed) and compares to the baseline. Differences feed the page and an alarm metric.

---

## How to use it

### 1. Read the differences

Open **Config drift** from the menu. Select the endpoint; the page shows:

- the **baseline** and **last snapshot** dates, with their **relative age** (« N h ago »);
- the **difference count** (critical / medium / low breakdown) — if the list is capped, « **N shown of M** » (M = real total before truncation) — and per-category filters (chips);
- a possible **« Partial snapshot »** banner: some categories could not be read (degraded endpoint) — their previous state is **resumed** rather than compared (see [behind the scenes](#what-happens-behind-the-scenes));
- the differences table: operation (**+** added, **−** removed, **~** changed, **⇄** reordered — e.g. firewall rules whose order changed without their content changing), category, **severity** (critical / medium / low — default rules: security = critical, descriptive fields = low), **path** (e.g. `vm.101.cores`, `storage[nfs1].content`, `ha[vm:101]` — lists are keyed by a stable identifier, not by position), **before → after** value (truncated, hover = full), **first seen** (relative age) and node for VM configs.

The table is **sortable** (path, category, severity, first seen — keyboard-accessible headers) and **paginated** (50 / 100 / 250 per page). **Search** filters paths and values; **severity** and **category** filters stack with it. All state (endpoint, filters, search, view) lives in the **URL** (`?ep/cat/q/sev/view`) — a shareable or bookmarkable view.

**Revert help (plan 61, DRF-G)**: the **« Revert »** column suggests, for simple reversible differences (scalar VM/DC config key, storage `content`), the **command that would restore the old value** (`qm set`/`pct set`/`pvesh set`/`pvesm set`, shell escaping) — **Copy** button, to **verify before execution** (never executed by Prox4u). Hashed values (secrets), complex lists (firewall/ACL) and adds/removes → **« manual revert »** (strict whitelist, pure `driftRevertHint`).

**Click a difference** (mouse or keyboard) to open the **before/after detail side by side** — JSON is pretty-printed when the value is JSON. The **List / Object** toggle groups differences **by object** (VM, datastore, SDN zone, datacenter options…) into collapsible sections, with a direct link to the **VM** (VM view) or the **datastore** (Storage page). The **CSV** / **JSON** buttons export the **filtered view** (CSV `;` + BOM, Excel FR friendly; JSON = metadata + filters + differences).

### 2. Set a new baseline

After a **deliberate and approved** configuration change, an admin clicks **« Set as baseline »**: an **inline confirmation** recalls the endpoint name and the number of differences that will be purged. **Confirm** collects the current configuration fresh and makes it the reference (the action is journaled in the admin audit); **Cancel** closes without doing anything.

### 3. Accept a difference per unit (admin)

When a difference is **intentional** but the baseline should not be reset entirely: check the differences concerned (checkbox per row — both **List** and **Object** views), then **« Accept selection (N) »**. An inline confirmation recalls the endpoint, offers an **optional comment** (why the difference is normal) and traces the action (admin audit + acceptance journal). The reference then takes the **current value** of the checked differences — without PVE collection (the value reviewed in the UI is applied; the operation works even if the endpoint is unreachable at click time). Accepted differences disappear from the journal immediately; a difference that cannot be resolved in the reference is **skipped with its reason** (never blocking). Global acceptance (« Set as baseline ») remains available.

### 4. Exclude noise (`drift.json` file, admin)

Fields that are **voluntarily volatile** (backup locks, descriptions, tags…) can be excluded from counting and alarming via `data/drift.json` (hot-reloaded, like `audit.json`):

```json
{ "exclusions": ["vm.*.lock", "vm.*.description", "vm.*.tags"] }
```

A pattern = a path of segments; **`*` replaces ONE segment** (`vm.*.lock` excludes `vm.101.lock` but not `vm.101.cores`); **`[*]` is an identifier wildcard** (`storage[*].content` excludes the `content` field of all datastores); a pattern without wildcard is a strict equality. Excluded differences are **neither counted nor alarmed** — the page shows a **« N exclusion(s) active — drift.json »** chip (hover = patterns) and the count drops immediately (hot-reload, without waiting for the next tick). A malformed pattern is ignored (never blocking).

### 5. Get alerted

An alarm rule on the **`config_drift`** metric (cluster or node target, « > » operator, typical threshold 0) fires as soon as there is at least one difference vs baseline and recovers when everything returns to the reference — fire-once/clear-once, hysteresis, suppression and webhook apply as for other metrics.

### 6. All-clusters view and overview card (DRF-D)

- **"All clusters" table** (top of the `/drift` page): one row per cluster —
  counters by **severity** (critical / medium / low), real **total**, **baseline
  age**, **last snapshot**, **partial** badge, **last event**. Sortable columns
  (`aria-sort`), unknown values always last; clicking a row opens that cluster's
  detail. Exclusions are **global** patterns (`drift.json`) — counted in the
  table footer.
- **Overview card** ("Configuration drift", library, *Drift* family): the same
  per-cluster summary in the `/` grid — added from the card library (the default
  grid is unchanged), refreshed every 5 min (**paused** when the tab is hidden),
  failure → "—" (never a false zero).
- The summary comes from `GET /api/config-drift` (**add-only** enrichment:
  severity counters computed on the bounded journal — 500 diffs — `diffTotal`
  remains the real total).

### 7. "Coherence" tab — comparing two clusters (DRF-D)

The **"Coherence"** tab (`/drift?tab=coherence`) compares the **policies** of a
model cluster against the other clusters:

- **Category × cluster matrix**: one row per comparable category — datacenter
  options, firewall, backup jobs, ACL, storage — one column per compared
  cluster. Cells are **Coherent** (no difference), **N** differences (tone =
  worst severity), or "—" (category not read during collection / failed
  comparison). Click a cell → difference details (model value vs compared
  cluster value).
- **VMs, network and HA are NEVER compared**: vmids, node names and
  identifiers specific to each cluster — comparing them would be meaningless
  (whitelist enforced server-side).
- **Model cluster**: any cluster, or a saved **template** (a cluster snapshot
  at a given moment, reusable as a reference). Template creation (admin,
  audited): "Create a template" button — the cluster current snapshot becomes
  the reference; deletion via the trash badge. The model choice lives in the
  URL (`?model=` — shareable view).
- **Infrastructure identifiers excluded by default**: IP addresses/CIDRs and
  MACs are filtered (a firewall rule whose source differs between clusters
  reflects infrastructure, not policy). **Advanced** section: extra regex
  patterns (node names, identifiers…) — added to the default patterns; an
  invalid regex is ignored.
- The comparison is **computed server-side**: raw snapshots are never exposed
  by the API, only the differences are returned.

### 8. "History" tab — event journal (DRF-E)

The **"History"** tab (`/drift?tab=history`) lists the configuration drift
events:

- **Types**: `Appeared` (new difference observed during collection), `Resolved`
  (difference gone — back to the reference), `Accepted` (per-unit acceptance,
  with author + comment). **Bounded** journal (1000 events per cluster),
  read-only.
- **Filters**: cluster, type, period (24 h / 7 d / 30 d / all), path
  (substring — Enter key).
- **"Likely" attribution** (`Appeared` rows): correlated PVE task (e.g.
  "Likely: root@pam, qmconfig, 12/27 14:32") — ±5 min window around the
  observation, task type matching the category (VM → `qmconfig`/`qmcreate`…,
  storage → `pvesm_scan`, datacenter → `pvesh`), VM tasks must carry the right
  identifier. **This is a correlation, not proof**: without a correlated task,
  nothing is displayed (never a false culprit).
- **Critical drift timeline**: **critical** differences that appeared/resolved
  (security categories firewall/ACL/HA/storage + datacenter options) are also
  published in the **Timeline** ("Drift" type filter) — medium/low stay in the
  History tab (no noise).

### 9. Planned windows — approved change (DRF-E)

A configuration change **approved in advance** must not trigger an alarm. The
**"Planned windows"** panel (Differences tab) reuses the **maintenance
windows** (S7 foundation):

- **Create a window** (admin): **cluster** scope (enforced — the only scope
  that marks drift), start/end (local timezone), **required reason** (audit) +
  optional ticket.
- **Automatic marking**: a difference whose observation (`firstSeenAt`) falls
  inside an **active** window is marked **"planned"** (badge on the row) — it is
  **no longer counted** by the `config_drift` alarm metric (planned change = no
  alarm). Collection runs every 6 h, so marking is applied at **each cycle**
  (and at each on-demand snapshot).
- **Window expired** → the mark is **removed**: the difference becomes visible
  and counted again (a "planned" change persisting beyond the window becomes
  drift to handle again).
- **"Planned" filter** (toolbar, shown if any): displays only marked differences
  — to verify what a window covers.

### 10. Compare two dates — snapshot history (plan 71)

For the selected cluster, the **« Compare two dates »** section keeps a
**bounded history** of snapshots (**30** most recent — periodic collection
every 6 h + manual « Check now »). Two selectors (default: oldest → newest)
+ **Compare**: the diff is **computed server-side** between the two chosen
instants (`drift.json` exclusions applied) — the answer to « what changed
between date X and date Y », **without touching the baseline**.

**Automatic acceptance at window end** (STRICT): when a « planned » window
**ends**, differences **observed inside the window** (`firstSeenAt` in the
window) are accepted into the reference **automatically** — with a dedicated
audit trail `config-drift.auto-accept` (window, count). Differences that
appeared **outside** the window and windows without the « planned » effect
are **never** auto-accepted (per-unit acceptance remains available); nothing
is accepted **retroactively** at server start.

---

## What happens behind the scenes

Collection is **100 % read-only** (Prox4u decision: no write on the PVE side):

1. **At the configured interval** (poller tick; default **6 h**, adjustable via `data/drift.json`, floor 15 min), per endpoint: VM configs (`qm`/`pct config` per guest), storage definitions, SDN network (zones/controllers), datacenter options, cluster firewall (rules + options), HA rules, backup jobs, access/ACL — **plus, since plan 61 (DRF-F)**: SDN VNets + subnets, pools, users/groups/roles, replication jobs, notifications (targets/matchers), metrics servers, per-node config (dns/time/apt), **per-node and per-VM firewall** (rule ORDER is the configuration, `pos` kept — bounded concurrency D7, each category disableable via `drift.json` → `disabledCategories`) — categories are read in **parallel**;
2. **Normalization**: volatile keys removed **per category** (`digest`+`version` everywhere; `state` KEPT for HA rules — a `started`→`disabled` is a real change; `pos` KEPT for the firewall — a rule's position is its identity; transient keys removed for VMs; keys with an `undefined` value ignored — JSON semantics, no phantom differences), lists compared **by stable identifier** (e.g. `storage.nfs1`, `ha[vm:101]` — otherwise a PVE reordering would parse as drift), **sensitive values hashed (SHA-256)** — no password at rest;
3. **Comparison** to the baseline → differences `{path, op, before, after}`; a firewall rule reordered (content unchanged, position changed) yields the **`moved`** operation (⇄); first snapshot = **automatic baseline** (no alert at startup); the **`drift.json` exclusions** are applied at write time (excluded differences are never journaled) AND at read time (immediate effect on the UI and the alarm metric);
4. **Conservative posture (failure ≠ empty)**: a category whose read fails marks the snapshot **`partial`** and the **previous snapshot is resumed** (never re-hashed empty — which would parse as « everything removed »); a successful `[]` = real empty, kept; unreachable endpoint with no previous state → no overwrite.

**Difference tracking**: each difference keeps `firstSeenAt`/`lastSeenAt` — a known difference (same path + same value) keeps its first appearance; a difference that disappears = resolved. **Retention**: the journal is bounded (**500 differences / 30 days**, purged by **real age** since last observation) and the pre-truncation total is reported (`diffTotal` → « N shown of M »).

---

## Configuration (recap)

| Item | Where | Default |
|---|---|---|
| Snapshot interval | `data/drift.json` (admin, hot-reloaded) | 6 h (floor 15 min) |
| Noise exclusions | `data/drift.json` → `exclusions` (admin, hot-reloaded) | none (all differences counted) |
| Disabled categories | `data/drift.json` → `disabledCategories` (plan 61) | none (all active) |
| Initial baseline | automatic | first snapshot |
| Baseline reset | page (admin only) | manual, HMAC audit |
| Per-unit acceptance | page (admin only) + `POST /api/admin/config-drift/accept` | manual, HMAC audit + acceptance journal |
| On-demand snapshot | `POST /api/admin/config-drift/snapshot` (admin, HMAC audit) | on demand — without touching the reference |
| Differences retention | server (constants) | 500 differences / 30 days (purge by real age) |
| Alert | `config_drift` alarm rule | to create (opt-in) |

---

## Known limits

- **No causation**: the page lists differences; it does not know whether a change was planned — the traced per-unit acceptance (with comment) covers the « intentional difference → applied to the reference » cycle, but an « approved change plan » would remain a future evolution.
- **Network limited to SDN**: classic bridges/bonds live in `/etc/network/interfaces`, outside the PVE API — not snapshotted (VM network config remains covered via `net0…`).
- **Non-atomic snapshots**: two reads of the same category at different instants are not atomic (theoretical false-difference risk if a change happens mid-collection). A category whose read fails is marked `partial` and its previous state is **resumed** (never a false « everything removed »); an on-demand re-snapshot is possible via `POST /api/admin/config-drift/snapshot` (admin) or by waiting for the next tick.
- **Manual baseline after big changes**: forgetting to set it generates noise until the next reset.
- **Default severity**: difference severity (critical / medium / low) follows **default rules** computed page-side; per-category override (`drift.json`) and the dedicated `config_drift_critical` alarm metric remain planned (Phase 6).
- **All-clusters view and drift card (DRF-D)**: severity counters cover the
  **bounded journal** (500 diffs per endpoint) — `diffTotal` remains the real
  total; on a server **not restarted** after the update, severity counters show
  "—" (legacy summary). "Exclusions" has no per-cluster count (excluded diffs
  are filtered poller-side — global pattern count in the table footer).
- **Coherence tab (DRF-D)**: only the 5 **comparable policy** categories are
  compared (datacenter, firewall, backup, ACL, storage) — VMs, network and HA
  are never compared (cluster-specific identifiers; whitelist enforced
  server-side). Infrastructure identifiers (IP/CIDR, MAC) are excluded by
  default; extra regex patterns (node names…) via the collapsed **Advanced**
  section. Comparison snapshots are never exposed by the API (server-computed
  diffs only); templates are admin-created, audited, stored server-side.
- **History and attribution (DRF-E)**: bounded event journal (1000 per
  cluster — oldest evicted); the "Likely" attribution is a **correlation**
  with PVE tasks (±5 min), not proof — categories where PVE creates no task
  for config changes (firewall rules, ACL, job definitions) have no
  attribution. "Compare two dates" is covered by the bounded history
  **N=30** (plan 71 — ≈ 7.5 days at the 6 h step; no compression — small
  snapshots).
- **Planned windows (DRF-E)**: "planned" marking covers only the **cluster**
  scope (vm/rule/node/tag scopes target a specific job — they do NOT mark
  drift); it depends on the **observation instant** (`firstSeenAt`, collection
  tick every 6 h) — a change made just AFTER a window ends is not covered (a
  new window or per-unit acceptance is needed). Automatic acceptance at window
  end is **strict** (plan 71): only differences **observed inside the window**
  are accepted (dedicated audit `config-drift.auto-accept`) — no retroactive
  acceptance at start, out-of-window differences stay human.

---

## FAQ / troubleshooting

**I see « No baseline yet »?**
The first snapshot has not happened yet (recent startup) or the endpoint is unreachable. The snapshot runs at the first poller tick; check endpoint health.

**A difference appears even though I changed nothing?**
Check the path: some legitimately volatile values escape the list (e.g. fields added by PVE during an upgrade). If the difference is intentional, accept it per unit (checkbox + « Accept selection ») or set a new baseline; if it should disappear from the count permanently, exclude its path via `drift.json`; otherwise investigate.

**How do I permanently exclude noise (locks, tags…)?**
Add the patterns in `data/drift.json` → `exclusions` (hot-reloaded, no restart): `["vm.*.lock", "vm.*.tags"]`. A `*` replaces ONE segment, `[*]` is an identifier wildcard. The page then shows a **« N exclusion(s) active »** chip (hover = patterns) and the count drops immediately.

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