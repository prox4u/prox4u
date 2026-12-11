# Costs & energy

Proxmox **chargeback analytics**: a **€ cost per VM** (documented linear model), the **estimated power consumption** of each host (kWh + CO₂) and a **right-sizing verdict** per VM — computed from the existing InfluxDB consolidation, adjustable 7 / 30 / 90-day window.

- **Who uses it**: the IT department billing its teams (chargeback), the operator rationalizing the estate (oversized/undersized VMs) and the admin tracking the energy footprint.
- **What it does**: cross-references aggregated metrics (5-min bins) with current allocations (cores, RAM, disks) and the admin-configured rates. **100 % read-only** — nothing is written on the PVE side.

---

## How to use it

### 1. Read the costs

Open **Costs & energy** from the menu. Select the endpoint and the **window** (7 / 30 / 90 days). The page shows:

- the **KPIs**: window total €, monthly extrapolation, kWh and kg CO₂;
- the **per-VM table**: CPU € / RAM € / storage € breakdown, total, and the **verdict** (see §3);
- the **energy per node** section: average watts, kWh, € and the « unallocated » share (reserve);
- the **top 10 spenders**.

The « low data » badge flags VMs with fewer than 12 samples (1 h): indicative cost, no extrapolation.

### 2. Export

The **« CSV export »** button downloads the full table (`;` separator, cells starting with `= + - @` neutralized against formula injection).

### 3. Understanding the verdicts

| Verdict | Condition (window ≥ 24 samples = 2 h) | Suggestion |
|---|---|---|
| **Idle** | avg < 1 % and p95 < 3 % | shut down or shrink heavily |
| **CPU oversized** | avg < 5 % and p95 < 25 % and ≥ 2 cores | divide cores by 2 |
| **CPU undersized** | avg > 50 % and p95 > 85 % | increase cores by 25 % |
| **RAM undersized** | peak > 90 % of allocated RAM | increase RAM by 50 % |
| **RAM oversized** | avg < 25 % and max < 40 % and ≥ 2 GB | divide RAM by 2 |
| **Right-sized** | otherwise | — |
| **Insufficient data** | < 24 samples | — |

---

## The model (documented, linear)

**VM cost** (window of H active hours = samples × 5 min — a stopped VM is not sampled, hence not billed):

- `CPU € = avg_cpu% / 100 × H × cores × rate(core·h)`
- `RAM € = average GB × H × rate(GB·h)`
- `Storage € = allocated GB × rate(GB·month) × days / 30`

**Host energy**: `W = idle + (max − idle) × cpu% + RAM GB × W/GB` ; `kWh = W × PUE × h / 1000` ; CO₂ = kWh × factor ; € = kWh × rate.

**Default rates** are order-of-magnitude values (0.005 €/core·h, 0.0008 €/GB·h, 0.05 €/GB·month, 0.30 €/kWh, 0.40 kg CO₂/kWh, PUE 1.5, 80/300 W, 0.3 W/GB). **Adjust them** in Administration → « Costs & energy » (per-endpoint overrides supported; per-node profiles in `chargeback.json`).

---

## Configuration (recap)

| Item | Where | Default |
|---|---|---|
| Window | page | 30 days |
| Rates €/energy | Administration → Costs & energy | defaults above |
| Endpoint overrides | same (or `data/chargeback.json`) | none |
| Aggregates cache | server (constant) | 5 min |

---

## Known limits

- **Linear model**: no tiered pricing, no reservations, no licence overhead — a documented order of magnitude, not an accounting system.
- **Estimated energy**: the idle/max × CPU model is an approximation (no PDU measurement); the « unallocated » share = reserve, not waste.
- **Stopped VMs = no cost**: a VM off for the whole window costs 0 € (no samples) — normal for usage-based chargeback.
- **Limited history**: the maximum window is 90 days; beyond that the consolidation is no longer queried.

---

## FAQ / troubleshooting

**« Costs unavailable »?**
InfluxDB is disabled or the aggregated `vm_metrics` table is empty (recent startup, consolidation not produced yet). Check the InfluxDB page.

**All verdicts « Insufficient data »?**
The window holds fewer than 24 samples per VM (2 h) — widen the window or wait for collection.

**Why did a VM's cost drop without any config change?**
The window moved (7 d vs 30 d) or the VM was off part of the period (active hours are pro-rated).

**Do modified rates apply immediately?**
Yes: `chargeback.json` is re-read on every request (hot-reload), 5-min aggregates cache included — just Refresh the page.