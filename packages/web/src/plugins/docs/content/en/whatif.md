# What-if / SPOF

Proxmox's **failure simulator**: pick an infrastructure element (datastore, PBS, network bridge), and Proxmox predicts **what will happen to each VM** — down, degraded, moved or restarted — with the **reason** and a typed **assertion** stating how far the prediction goes. The **SPOF ranking** then orders elements by criticality so you know where to invest first (shared storage, HA, replication).

- **Who uses it**: the infra admin preparing a recovery plan, the CIO arbitrating resilience investments.
- **What it does**: cross-references PVE HA rules, replication jobs, VM↔disk/↔network mappings and configurable criticality. **100 % read-only** — nothing is written on the PVE side (2026-12-10 decision). **Node** failure is NOT simulated here: it is already covered by the N-1 PRA.

---

## How to use it

### 1. Simulate a failure

Open **What-if / SPOF** in the menu. Select the endpoint, the **scenario** and the **failed element**:

- **Datastore failure** / **PBS failure**: every VM with a disk on the datastore;
- **Network failure**: every VM with a NIC on the bridge (optional VLAN tag to target a segment).

The table shows per VM: the **outcome** (colored badge), the **reason**, the **assertion** and the **criticality factor** (with its source).

### 2. Read the SPOF ranking

The "SPOF ranking" block simulates **all** candidate elements and orders them by descending score (colored bars). Click an element to load it into the simulation. A score of 0 = "no predicted impact" (keep it in view: it is your safety margin).

### 3. Understand the outcomes

| Outcome | Meaning | SPOF weight |
|---|---|---|
| 🔴 **Down** | the VM will stay down / cut | ×3 |
| 🟢 **Moved** | the VM continues elsewhere (HA failover or replication) | ×2 |
| 🟠 **Degraded** | the VM survives with partial loss (second NIC) | ×1 |
| 🟡 **Restarted** | HA rule: auto restart (start uncertain if datastore not shared) | ×0.5 |

### 4. Understand the assertions

Every prediction is **labeled** — Proxmox never oversells its certainty:

- **Known**: HA rule read from PVE (`/cluster/ha/resources`) — a fact;
- **Calculated**: deduced from mappings (disks on the datastore, NICs, fresh replication job);
- **Assumed**: declared assumption (e.g. "no HA rule nor replication → the VM will stay down") — to confirm as admin.

---

## The model (documented)

**Resolution order** for a datastore failure (per affected VM):

1. **Fresh replication job** (last result ok) → **Moved** (the target copy is reachable);
2. otherwise **HA rule + shared datastore** → **Moved** (automatic failover);
3. otherwise **HA rule** → **Restarted** — warned: the datastore is not shared, starting on another node is uncertain;
4. otherwise → **Down** (assumption).

**Network failure**: second NIC on another bridge → **Degraded**; single NIC → **Down** (the VM runs but is unreachable).

**SPOF score** of an element = `Σ weight(outcome) × criticality(VM)`.

**Hybrid criticality** (descending priority): admin per-VMID override > PVE tag (adjustable weights, defaults `critical` ×3, `important` ×2) > default ×1.

---

## Configuration (recap)

| Element | Where | Default |
|---|---|---|
| Weight per tag | Administration → What-if / SPOF | critical ×3, important ×2 |
| Per-VM overrides | same (or `data/whatif-criticality.json`) | none |
| Topology cache | server (constant) | 5 min |
| Displayed thresholds | lowest of the active alarm rules (CPU/RAM) | — |

---

## Known limits

- **No node failure**: covered by the N-1 PRA (overview), not duplicated here.
- **Target node capacity not checked**: the simulation predicts the intent (HA/replication), not whether surviving nodes have enough CPU/RAM — cross-check with the PRA.
- **Replication = binary freshness**: only the last ok result counts (no timestamped RPO in the prediction).
- **Bridges discovered via VMs**: a bridge with no VM attached does not appear in the ranking (no impact = score 0 anyway).
- **Declared assumptions**: "down without HA" assumes no external mechanism (script, manual restore from backup) will intervene.

---

## FAQ / troubleshooting

**Why is a VM with HA "Restarted" and not "Moved"?**
Its datastore is not shared: the HA rule will restart it on another node, but without disk access the start is uncertain — hence the warned outcome (weight ×0.5, not ×2).

**The ranking does not change after a criticality change?**
The topology is cached 5 min server-side, but criticality is re-read on every request — click "Refresh".

**What does "active alert thresholds" mean?**
The lowest CPU/RAM thresholds of your active alarm rules — context to judge whether a failover would hold the load.

**Do I need admin rights to simulate?**
No: simulation is read-only (user session). Only editing criticality (Administration tab) is admin-only (HMAC audit).