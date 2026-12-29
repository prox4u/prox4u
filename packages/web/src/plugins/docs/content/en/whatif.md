# What-if / SPOF

Proxmox's **failure simulator**: pick an infrastructure element (datastore, network bridge — the PBS scenario comes in Phase 5), and Proxmox predicts **what will happen to each VM** — down, degraded, moved, restarted or unknown — with the **reason** and a typed **assertion** stating how far the prediction goes. The **SPOF ranking** then orders elements by criticality so you know where to invest first (shared storage, HA, replication).

- **Who uses it**: the infra admin preparing a recovery plan, the CIO arbitrating resilience investments.
- **What it does**: cross-references PVE HA rules, replication jobs, VM↔disk/↔network mappings and configurable criticality. **100 % read-only** — nothing is written on the PVE side (2026-12-10 decision). **Node** failure is NOT simulated here: it is already covered by the N-1 PRA.

---

## How to use it

### 1. Simulate a failure

Open **What-if / SPOF** in the menu. Select the endpoint (or « All clusters »), the **scenario** and the **failed element**:

- **Datastore failure**: every VM with a disk on the datastore;
- **Network failure**: every VM with a NIC on the bridge (optional VLAN tag to target a segment); "other connectivity" (W7) = a NIC whose `(bridge, tag)` pair is **outside** the failure scope;
- **Node failure** (WIF-E1): every VM of the failed node — outcome per protection (fresh replication -> failover; HA + shared disks -> failover; HA + local disks only -> down; restricted HA group -> down; no HA -> down); a **PRA verdict banner** states whether the OTHER nodes can absorb the demand (D3 engine, `health.json` thresholds: absorbed / partial / no / not applicable single node);
- **Physical network failure** (WIF-E3): every VM whose PHYSICAL connectivity is hit (inferred external switches, internal Proxmox switches, LACP bonds, NICs) — resolution **shared with /topology** via `impactAnalysis` (same TOP-A→L model, same failure key encoding): full cut -> "down", partial loss / broken redundancy -> "degraded". Selector grouped like the topology; **cross-links**: the topology incident selector and the SPOF panel open the element in what-if ("Open in what-if"), the simulation header links back to the topology (`?incident=`);
- **Protection loss (PBS)** (WIF-D): simulates the failure of a **PBS datastore** -> per-VM protection loss (RPO/RTO after failure — the VM keeps running, its recovery capability drops): no other source -> **infinite RPO + no recovery possible**; fresh replication remains -> RPO = its age; another (older) backup remains -> degraded RPO. **Verdict banner** per datastore (VMs affected, no recovery possible, replication fallback, older backup remaining, max RPO). Selector grouped per PBS server. Data: PBS (15 min cache) + PVE backups + replications — **no new calls**. The legacy `pbs_failure` scenario (PBS simulated as a disk datastore -> "no impact") stays dormant API-side.

> The **PBS** scenario was **removed from the page** (W2 — the engine could not derive a reliable impact from it); a **real PBS failure** (backup loss, RPO, sync) is planned for Phase 5. The API keeps the `pbs_failure` scenario.

The table shows per VM: the **outcome** (colored badge), the **reason**, the **assertion** and the **criticality factor** (with its source). It is **sortable** (VM, node, outcome, criticality — keyboard-accessible headers), **filterable** by outcome (chips with counters) and **searchable** (name, VMID, node, reason); the VM name is a **link** to its detail view. **Hover the reason**: the "why this result" chain shows the engine rules in order (disks on the element → replication → HA → storage nature). An **admin** can **edit the criticality right from the table** (click the factor — Enter saves, Esc cancels; HMAC audit).

The view state (endpoint, scenario, element, VLAN) lives in the **URL** (`?ep/scenario/element/vlan`) — a shareable or bookmarkable simulation. The topology **collection date** is shown under the title.

### 2. Read the SPOF ranking

The "SPOF ranking" block simulates **all** candidate elements and orders them by descending score (colored bars). Click an element to load it into the simulation. A score of 0 = "no predicted impact" (keep it in view: it is your safety margin).

The ranking is **filterable by element type** (datastores / bridges), **sortable** (score, affected VMs, name), **restricted to the VLAN** entered in the network scenario, and capped at the **top 10** with a "Show N more" button. In the **« All clusters »** view, the ranking **merges all clusters** with a cluster column — clicking an element opens its cluster with the element selected (the detailed simulation stays per cluster: a `storage:local` element exists per node/cluster).

### 3. Understand the outcomes

Each outcome carries an **"impact severity"** (W1 — the old scale was inverted: a *protected* VM weighed more than a *degraded* one). Severity is **adjustable** (Administration → What-if / SPOF, `outcomeWeights`):

| Outcome | Meaning | Severity (default) |
|---|---|---|
| 🔴 **Down** | the VM will stay down / cut | 1.0 |
| ⚪ **Unknown** | insufficient data to decide (unreadable config — W6) — caution | 0.8 |
| 🟠 **Degraded** | the VM survives with partial loss (second NIC) | 0.4 |
| 🟢 **Moved** | the VM continues elsewhere (HA failover or replication) — no interruption | 0.05 |

A **100 % protected** datastore therefore ranks **below** an unprotected one (that is the point of the scale). The scale also reserves a `restarted` weight (0.3) — not emitted since W5 (a VM "restarted by HA but without its disks" is now **Down**, reason `ha-no-storage`).

### 4. Understand the assertions

Every prediction is **labeled** — Proxmox never oversells its certainty:

- **Known**: HA rule read from PVE (`/cluster/ha/resources`) — a fact;
- **Calculated**: deduced from mappings (disks on the datastore, NICs, fresh replication job);
- **Assumed**: declared assumption (e.g. "no HA rule nor replication → the VM will stay down") — to confirm as admin.

### 5. RTO/RPO resilience (per VM)

The collapsible section **"RTO/RPO resilience"** (bottom of the page, hidden in the all-clusters view) answers a question distinct from failure simulation: **"if this VM (or site) goes down, how much data could be lost (RPO) and how fast would it be back (RTO)?"** — read-only, joined server-side (backup state + HA + replication + sites — no new PVE calls):

- **per-site banner**: VMs, max finite RPO, VMs **without a finite RPO** (no backup nor fresh replication), at-risk VMs (at least one flag), counts per RTO category;
- **per-VM sortable table**:
  - **RPO** (maximum data loss, hours) = age of the **freshest** protection — fresh replication (last result `ok`) or last backup; neither -> **∞ — never**;
  - **RTO** = **category** of the recovery mechanism (no invented minutes): "Failover (HA + replication)" (automatic), "Restart (HA)", "Manual recovery (backup or replica)", "Unknown (config unreadable)";
  - **Missing protections** (flags): "Never backed up", "No HA", "No replication", "Single NIC" (only if the config is readable), "Backup > 48 h".

Templates are excluded. Tested pure shared model (`resilience.ts`); route `GET /api/whatif/resilience?endpoint=` (caches: backup 15 min, whatif collect 5 min).

### 6. Hypotheses (before / after) — plan 61

The collapsible **"Hypotheses (before / after)"** section simulates a **modification without touching PVE** (« + HA on VMs 101, 102 », « + replication », « shared storage »): the patch mutates a **copy** of the engine input and the pipeline is replayed — single source of truth. Hypotheses are **named and persisted** (`data/whatif-hypotheses.json`, shared, admin deletion), runnable on the current element/scenario with the **gain** (outcome deltas + SPOF score). Scope = what the model carries (HA ±, replication, sharing) — **RAM is not carried** by the model (out of scope, documented).

### 7. Resilience trend (90 d) — plan 61

The **"Resilience trend (90 d)"** section plots the daily curve (max SPOF score, affected VMs, critical VMs exposed) — snapshot written by a **server worker** (keep 90 d, `data/whatif-history/`); the past is not reconstructed. When a critical VM **newly appears exposed** vs yesterday, a **« Resilience » timeline event** (kind `whatif`) is journaled.

### 8. Synthesis across clusters — plan 61

In the **« All clusters »** view, the **« Synthesis — all clusters »** section gives one row per endpoint: top SPOF (node failure), critical VMs exposed, **PRA verdict** (worst absorption), max RTO/RPO — row click drills into the cluster.

### 9. Results export — plan 61

The **CSV / XLS / PDF** buttons (header) export the **sorted/filtered outcomes displayed** with an audit header (scope, scenario, element, data date) — arbitration evidence.

---

## The model (documented)

**Per-node elements (W3)**: a **non-shared** storage (or unknown `shared`) and a bridge are **per-node** elements (`storage:local-zfs@pve1`, `bridge:vmbr0@pve2`) — their failure only affects the VMs **of that node**. A **shared** storage remains a single element, limited to the nodes that carry it.

**Datastore failure resolution** (per affected VM, W5 order):

1. **Unreadable config** (VM mapping unknown — W6) → **Unknown** (caution);
2. **Fresh replication job** (last result ok) → **Moved** (the target copy is reachable);
3. otherwise **no HA rule** (`disabled`/`ignored`) → **Down** (assumption);
4. otherwise the failure hits the **shared storage itself** → **Down** (`ha-shared-down`: HA does not compensate — the disks are unavailable to all nodes);
5. otherwise (node-**local** element) HA group restricted to the failed node → **Down** (`ha-no-failover`: no failover possible);
6. otherwise (local element) disks on a **shared storage** → **Moved** (`ha-shared-moved`: HA restarts the VM elsewhere, disks reachable);
7. otherwise (local element) disks on the **failed local storage** (no replication) → **Down** (`ha-no-storage`: HA restarts but the disks are lost).

**Network failure**: VMs with a NIC on the bridge (of the element's node — W3); **another NIC outside** the failure scope (W7) → **Degraded**; single NIC → **Down** (the VM runs but is unreachable). Unreadable config → **Unknown** (W6).

**SPOF score** of an element = `Σ severity(outcome) × criticality(VM)` (W1 scale above, adjustable). Remember: HA protects against a **node** failure, not against a failure of the **shared storage** itself.

**Hybrid criticality** (descending priority, W8.1): admin per-VM override — key `endpoint/vmid` (one cluster) or wildcard `*/vmid` (all clusters; the old bare `vmid` format stays **accepted** and is migrated on the next admin write) > PVE tag with **per-cluster override** (`clusterTagWeights`) then global weights (`critical` ×3, `important` ×2 by default) > **PVE pool weight** (`poolWeights`) > default ×1.

---

## Configuration (recap)

| Element | Where | Default |
|---|---|---|
| Severity per outcome (SPOF score, W1) | Administration → What-if / SPOF (`outcomeWeights`) | down 1.0 · unknown 0.8 · degraded 0.4 · restarted 0.3 · moved 0.05 |
| Weight per tag | Administration → What-if / SPOF | critical ×3, important ×2 |
| Tag weight **per cluster** (W8.1) | `data/whatif-criticality.json` (`clusterTagWeights`) | no override |
| Weight per **PVE pool** (W8.1) | Administration → What-if / SPOF (`poolWeights`) | none |
| Per-VM overrides | Administration (or v2 page — click the factor), `data/whatif-criticality.json` | none |
| Topology cache | server (constant) | 5 min — **« Refresh » forces it** (`?refresh=1`) |
| Displayed thresholds | lowest of the active alarm rules (CPU/RAM) | — |

---

## Known limits

- **Node failure**: simulated in What-if (WIF-E1) with a per-node PRA verdict; the per-SITE N-1 PRA (overview) remains the "building down" view — the two complement each other.
- **Target node capacity not checked**: the simulation predicts the intent (HA/replication), not whether surviving nodes have enough CPU/RAM — cross-check with the PRA.
- **Replication = binary freshness** (simulation): only the last ok result counts in failure predictions; the RTO/RPO resilience section uses the AGE of the last successful replication (real loss window).
- **Bridges discovered via VMs**: a bridge with no VM attached does not appear in the ranking (no impact = score 0 anyway).
- **Declared assumptions**: "down without HA" assumes no external mechanism (script, manual restore from backup) will intervene.
- **PBS — vmid join is global**: PBS reports neither node nor cluster -> a vmid collision across endpoints is possible (PBS config is in practice attached to one cluster — single cluster in the lab).
- **PBS — latest backup elsewhere**: if a VM's latest PVE file is clearly newer (> 1 h) than its age on the failed datastore, the VM is excluded (the freshest protection remains elsewhere); older snapshots on the failed datastore are lost but the RPO does not change.
- **PBS — native jobs**: a PBS-driven backup (outside vzdump) is invisible in PVE files -> the VM is treated as "affected" when the failed datastore is the only visible source.

---

## FAQ / troubleshooting

**Why is a VM with HA "Down" when HA should restart it?**
Because its disks sit on the **failed local storage** (no replication): the HA rule will indeed restart the VM on another node, but **its disks are lost** (reason `ha-no-storage`) — hence the **Down** outcome. Conversely, if its disks are on a **shared storage**, HA moves it elsewhere → **Moved** (`ha-shared-moved`); and if the failure hits the **shared storage itself**, HA does not compensate → **Down** (`ha-shared-down`).

**The ranking does not change after a criticality change?**
Criticality is re-read on every request; the **topology** is cached 5 min server-side. "Refresh" forces a fresh collection (both) — it recomputes simulation AND ranking.

**The "All clusters" view does not show the VM table?**
The detailed simulation is **per cluster** (a `storage:local` or `bridge` element exists per node/cluster — no unique cross-cluster identifier). The all-clusters view merges the **ranking**; click an element to open its cluster with the simulation.

**What does "active alert thresholds" mean?**
The lowest CPU/RAM thresholds of your active alarm rules — context to judge whether a failover would hold the load.

**Do I need admin rights to simulate?**
No: simulation is read-only (user session). Only **editing criticality** is admin-only — from the page (click a VM's factor) or the Administration tab (HMAC audit in both cases).