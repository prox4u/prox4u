# Config drift

Proxmox **drift detection**: a snapshot of your infrastructure configuration, taken **every 6 hours**, compared to a **baseline** reference — every difference is listed and can trigger an alarm.

- **Who uses it**: the operator who wants to know « what changed since everything was last known good? » and the admin who validates planned changes.
- **What it does**: snapshots 8 PVE configuration categories (read-only), normalizes them (volatile keys removed, lists sorted, secrets hashed) and compares to the baseline. Differences feed the page and an alarm metric.

---

## How to use it

### 1. Read the differences

Open **Config drift** from the menu. Select the endpoint; the page shows:

- the **baseline** and **last snapshot** dates;
- the **difference count** and per-category filters (chips);
- the differences table: operation (**+** added, **−** removed, **~** changed), category, **path** (e.g. `vm.101.cores`), **before → after** value (truncated, hover = full) and node for VM configs.

### 2. Set a new baseline

After a **deliberate and approved** configuration change, an admin clicks **« Set as baseline »**: the current configuration is collected fresh and becomes the reference (existing differences are purged). The action is journaled in the admin audit.

### 3. Get alerted

An alarm rule on the **`config_drift`** metric (cluster or node target, « > » operator, typical threshold 0) fires as soon as there is at least one difference vs baseline and recovers when everything returns to the reference — fire-once/clear-once, hysteresis, suppression and webhook apply as for other metrics.

---

## What happens behind the scenes

Collection is **100 % read-only** (Prox4u decision: no write on the PVE side):

1. **Every 6 h** (poller tick), per endpoint: VM configs (`qm`/`pct config` per guest), storage definitions, SDN network (zones/controllers), datacenter options, firewall (rules + options), HA rules, backup jobs, access/ACL;
2. **Normalization**: volatile keys removed (`digest`, `state`, `pos`, `version` — recomputed or runtime), lists sorted by stable key (otherwise a PVE reordering would parse as drift), **sensitive values hashed (SHA-256)** — no password at rest;
3. **Comparison** to the baseline → differences `{path, op, before, after}`; first snapshot = **automatic baseline** (no alert at startup);
4. **Conservative posture**: a category whose read fails is omitted from the snapshot (never an empty list that would parse as « everything removed »); unreachable endpoint → no state overwrite.

**Retention**: the differences journal is bounded (500 differences / 30 days) and purged at each snapshot.

---

## Configuration (recap)

| Item | Where | Default |
|---|---|---|
| Snapshot interval | server (constant) | 6 h |
| Initial baseline | automatic | first snapshot |
| Baseline reset | page (admin only) | manual, HMAC audit |
| Differences retention | server (constants) | 500 differences / 30 days |
| Alert | `config_drift` alarm rule | to create (opt-in) |

---

## Known limits

- **No causation or approval**: the page lists differences; it does not know whether a change was planned (an « approved change plan » would be a future evolution).
- **Network limited to SDN**: classic bridges/bonds live in `/etc/network/interfaces`, outside the PVE API — not snapshotted (VM network config remains covered via `net0…`).
- **Non-atomic snapshots**: two reads of the same category at different instants are not atomic (theoretical false-difference risk if a change happens mid-collection — re-snapshot on demand via the reset or wait for the next tick).
- **Manual baseline after big changes**: forgetting to set it generates noise until the next reset.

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