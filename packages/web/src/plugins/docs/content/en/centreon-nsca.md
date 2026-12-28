# Alarms & Centreon

Turns **monitoring rules** on your Proxmox VMs, nodes and clusters into **alarms** sent to **Centreon** (NSCA passive checks).

- **Who uses it** : the manager / IT director who sets the alert thresholds, and the Centreon **NOC** that receives the statuses.
- **What it does** : Prox4u continuously monitors Proxmox metrics, and as soon as a threshold is crossed, it sends an alarm to Centreon. When the situation recovers, it sends a recovery.

---

## How to use it

### 1. Enabling and configuring the module (admin)

1. Open **Administration → Centreon (NSCA)**.
2. Enable the module.
3. Fill in :
   - the **Centreon central** (NSCA server address, port, NSCA password) ;
   - the **pollers** (name + IP) — the NSCA destination follows the IP of the target poller ;
   - the **provisioning transport** : **CLAPI** (recommended, SSH) or **REST v1** ;
   - the **VM → Centreon host mapping** (which Centreon host corresponds to which VM).
4. Set the **periodic frames** (see below).

> The NSCA password, the REST token and the CLAPI password can be provided via the server `.env` (`CENTREON_NSCA_PASSWORD`, `CENTREON_REST_TOKEN`, `CENTREON_CLAPI_PASSWORD`) — they take precedence over the values entered in the interface.

![Administration — "Centreon (NSCA)" tab](/screenshots/admin-centreon-nsca.png)

### 2. Creating an alarm rule

1. Open **Alarms & Centreon → Create a monitor**.
2. Choose :
   - the **target** : a VM, a node (including the node's **sensors** — see below), or a cluster (quorum / Qdevice) ;
   - the **metric** : CPU, RAM, disk, VM status, IP reachable, uptime, network, node online, quorum, **or a sensor metric** (SMART temperature, SMART health, sensor temperature, systemd unit, ZFS pool state) ;
   - the **condition** : threshold (e.g. CPU > 90 %), direction (above / below), severity (WARNING / CRITICAL) ;
   - the **"WARNING threshold" (optional)** : when set, the rule becomes **TWO-TIER** — the threshold above is the **CRITICAL** tier, this one the **WARNING** tier (full semantics : see the "Two-tier rules" section below) ;
   - the **confirmation window** : the condition must hold for the whole window before alerting (avoids spikes) ;
   - the **"no data"** setting : beyond this delay **without a sample** (10 min by default, 0 = disabled), the rule switches to **Unknown (reported)** state — Centreon frame code 3 with its **reason** (target missing, endpoint unreachable, VM stopped, guest agent absent…) — or **"Keep state"** (silent, historical behaviour) or **"Critical"**. For a VM's **"Disk space (%)"** metric, a notice warns you : QEMU VMs **without a guest agent** have no reliable disk % (they will stay in "no data").
3. Save : Prox4u **provisions the Centreon service** (passive service), then saves the rule.

![Create a monitor — rule form](/screenshots/alarms-new.png)

### 3. Managing the rules

In **Alarms & Centreon**, the table lists all rules with :
- filters (text, poller, state, provisioning) and search ;
- actions : **activate / deactivate**, **Edit**, **Delete**, **Test** (sends a test frame), **Re-provision** (recreates the Centreon service) ;
- state badges : **"no data"** (tooltip = reason + date of the last sample) and **"target replaced"** — the VM carrying that number has been **replaced** (the vmid was reassigned to another VM). In the latter case, verify then click **Reattach** : the fingerprint and label are recalculated on the new VM and the rule resumes normal evaluation (recovery frame sent to Centreon).

**Deleting a rule** also removes the **associated Centreon service** (Prox4u ↔ Centreon consistency) :
- if the central is reachable, the service is deleted then the rule removed (flash « Rule deleted — Centreon service deleted ») ;
- if the service is already gone from Centreon, the rule is removed (flash « Centreon service already absent ») ;
- if the **central is unreachable**, the rule stays in **« Deletion pending »** state (orange badge in the table, tooltip = last error) and is **retried automatically** as soon as the central responds again (or by clicking Delete again).

**Orphan host** : if the Centreon host was **created by Prox4u** (automatic provisioning) and the deleted rule was the **last one** targeting it, the host is **also deleted** — provided **no other service** remains on it (probes added manually by the Centreon admin are preserved) — flash « Rule deleted — Centreon service and host deleted (orphan) ». A host **created directly in Centreon** by the administrator is **never** deleted by Prox4u. A **periodic sweep** (every 30 minutes by default) also cleans up orphan hosts left behind after a deletion failure (unreachable central).

![Active monitoring rules — rules table](/screenshots/alarms.png)

### 4. Track alarm state (KPIs, ack, maintenance)

At the top of the **Alarms & Centreon** page, a **KPI row** gives the current state at a glance: **active rules** / **inactive**, **provisioned OK** / **provisioning failures**, **in alarm now**, **unknown** (no data), **acked**, **in maintenance**. The **State** column of the table shows each rule's status (active / inactive / pending deletion).

- **Acknowledge (ack — "I've seen it")**: for a rule in alarm, an admin (or an authorized group) can **acknowledge** it — a **marker** that does **not** cut the Centreon frame (the alarm keeps being sent to the NOC). The ack is **auto-resolved**: when the condition recovers, the ack is removed. Every ack / unack is traced in the **admin audit** (who, when) — the tooltip shows "Ack by {{by}} on {{at}}".
- **Minimum alarm duration (suppression)**: a rule-form field — once in alarm, the rule **stays in alarm for at least this duration** (anti-flapping; 0 = off).
- **Maintenance window**: a rule can be placed **in maintenance** (from the v2 table — see below); during the window, the engine emits no alert (the "In maintenance" KPI counts them).

---

## Rules table — version 2 (ALM-D)

Since **ALM-D** (plan 32), the **Alarms & Centreon** page serves the **v2 table** (the old version stays available for comparison: `?v=centreon-nsca`):

- **Rich hideable columns** (**Columns** button — choice remembered per browser): **current value + unit**, thresholds (trigger / recovery), **warn→crit** (TWO-TIER rules — `70 → 90` badge), state + **since when**, **last send** (OK / error + message), last alarm, poller by **name**, cluster by **name**, Centreon host / service, provisioning, active. The "Name" column can never be hidden.
- **Clickable target**: a VM opens its **detail page** (VM view), a node opens its **node page**.
- **Filters in the URL** (shareable view): cluster, alarm state (OK / WARNING / CRITICAL / unknown / **acked** / **in maintenance** / **send error**), target kind, metric, provisioning, active/inactive + search + per-column sorting + **pagination** (50 / 100 / 250 rows).
- **Live updates**: state and value follow the engine **without reloading** ("Live" badge in the header). Without WebSocket, fallback: refresh every 30 s, **suspended when the tab is hidden** ("30 s fallback" badge).
- **Grouped actions** (checkboxes): enable / disable, acknowledge, reprovision, test, **maintenance**, delete — with a **per-rule result summary**.
- **Grouped maintenance** (admin only): duration (1 h / 4 h / 24 h / custom) + **mandatory reason** (audit trail) → one **maintenance window per selected rule** (mute: no NSCA frame while the window is active, "maintenance" badge in the table).
- **Deletion**: **built-in confirmation dialog** in the page (no more browser window) — announces the **Centreon service** and **orphan host** deletion when applicable.
- **Detail panel** (row click or Eye icon): full definition, live current state, last sent frame, pending resend if any, and **recent transitions** (last 7 days, timeline store). The **value chart** will arrive with the per-rule history (work item G1).
- **CSV / JSON exports** of the filtered view.

---

## Two-tier rules : WARNING tier + CRITICAL tier (ALM-E)

Since **ALM-E** (plan 47), a rule can carry **two thresholds** instead of one :

- **Threshold (trigger)** = **CRITICAL** tier ;
- **WARNING threshold** (optional form field) = **WARNING** tier.

When set, the rule becomes **TWO-TIER** ; when empty, it stays **single-tier** (fixed severity — historical behaviour intact). The WARNING tier is only valid for the **`>`** and **`<`** operators (with `=` / `!=` the server refuses — no tier ordering) and must be **consistent** with the CRIT threshold (`warn < crit` for `>`, `warn > crit` for `<`).

**Transition semantics** (engine) :

| Transition | Condition |
|---|---|
| **ok → WARNING** | the WARNING tier is crossed and **holds for the confirmation window** (`confirmSeconds`) |
| **ok → CRITICAL** | the CRIT tier is crossed and holds for the confirmation window |
| **WARNING → CRITICAL** (escalation) | **IMMEDIATE** — as soon as the CRIT tier is crossed (no window) |
| **CRITICAL → WARNING** (de-escalation) | the value **leaves the CRIT tier** (recovery threshold) while still above the WARNING tier |
| **CRITICAL → ok** | the value leaves the CRIT tier **and** drops back below the WARNING tier |
| **WARNING → ok** | the value drops back below the WARNING tier |

The **minimum firing duration** (anti-flapping suppression) and the **dead zone** (recovery threshold) still apply. The v2 table shows two-tier rules in a **"warn→crit"** column (`70 → 90` badge, hideable like the other columns).

### Nagios perfdata (service frames)

Every **service frame** sent to Centreon now carries a **Nagios perfdata** — the measured value and the two thresholds :

```
'metric'=value;warn_threshold;crit_threshold;;
```

e.g. `'cpu_pct'=95;70;90;;`. It is **appended after the output** (the perfdata `;` are **not** escaped — this is the format the Centreon/Nagios parser reads to **feed the performance graphs**). **Host** frames (host check) do not carry it. If the value is absent (single-tier rule without a WARNING threshold, or no data), the missing limits stay as empty fields.

---

## Sensor alarm rules (SMART / temperature / systemd / ZFS)

In addition to the VM / node / cluster metrics (Proxmox API), you can create rules on the **nodes' local sensors**, collected by the **Telegraf** agent (InfluxDB database) :

| Metric | What it monitors | Target (node + identifier) |
|---|---|---|
| **SMART temperature** (`smart_temp_c`) | a disk's temperature (°C) | disk (e.g. `nvme0n1`) |
| **SMART health** (`smart_health`) | SMART health (PASSED / FAILED) | disk |
| **Sensor temperature** (`sensor_temp_c`) | CPU / memory temperature (lm-sensors) | chip + feature (e.g. `amdgpu-pci-0300` / `junction`) |
| **systemd unit** (`systemd_unit_failed`) | a unit in failed state | unit (e.g. `openipmi.service`) |
| **ZFS pool** (`zfs_pool_state`) | a pool's state (ONLINE / DEGRADED…) | pool (e.g. `local-zpool`) |

**How it works** :
- These rules read **InfluxDB** (Telegraf agent), **not** the Proxmox API → they work **even if the Proxmox endpoint is unreachable**.
- **Effective threshold** : for the sensor temperature, the applied threshold is the **effective threshold** (custom threshold ≤ firmware threshold, set in **Administration → Thresholds**) — the rule follows the admin tab (the threshold entered in the rule is only used if no threshold is defined for the sensor).
- **Unknown ≠ degraded** : if the target is unknown (unit not found, pool absent, disk without SMART), the rule does **not** alert (no false positive).
- **ZFS pool** : the pool state is provided by the Telegraf script `prox4u-telegraf-zpool.sh` (deployment `60-telegraf-nodes.sh`) — **the agent must be deployed on the node** for the ZFS pool rule to work.

> Example : a "SMART temperature" rule on node `proxmox`, disk `nvme0n1`, condition `> 45 °C`, severity WARNING → Centreon alarm if the disk goes above 45 °C, recovery when it drops back below.

---

## InfluxDB rules — "InfluxDB instance" target (INF-G, plan 56)

Target kind **"InfluxDB instance"**: **server-global** metrics (no endpointId
required — the display label suffices). Three metrics:

- **Age (h) of the last successful InfluxDB backup** (`influx_backup_age_hours`,
  plan 54) — weakest link (max over enabled groups); `null` = scheduler off or
  never succeeded (Unknown state, never a fake recovery);
- **Consolidation lag (min)** (`influx_consolidation_lag_min`) — lag of the
  5-min aggregation; `null` = never consolidated (cold start);
- **Minutes without a written point** (`influx_source_silent`) — write-source
  silence (Telegraf + poller) on the global raw database, 5-min cache;
  `null` = query failure.

Each metric: explicit **Unknown** state on `null` (never a fake OK), standard
frames + Nagios perfdata, action history via the detail panel. Lab rules kept
after recipe (plan 56 Q4 decision).

## Configuration drift (DRF, plans 50/52/57)

Two event metrics track configuration drift: **"Configuration drift"**
(`config_drift`) = total count of diffs vs baseline (node target = VM config
diffs attributed to the node); **"Critical configuration drifts"**
(`config_drift_critical`, plan 57) = **critical only** (security categories
firewall/ACL/HA/storage + datacenter options). **Accepted** diffs (admin
action) are applied to the baseline and thus excluded; **planned** diffs
(active maintenance window) are excluded from both.

## Engine health and coverage (ALM-G, plan 57)

The /alarms page shows an "Engine health (24 h)" card: NSCA send failures,
rule state changes (flaps), failed ticks, failed provisions, and fleet
**coverage** (share of VMs and nodes covered by at least one active rule).
Two alarm metrics expose these counters: `alarm_send_failures_24h` and
`alarm_flaps_24h` (cluster target, global values). Counters persisted per day
(`data/alarm-engine-health.json`, 48 h ring) — 24 h window = today + yesterday
(bounded approximation). Deferred V2: 24 h noData metric, per-rule samples,
Centreon consistency.

## Rule groups (ALM-F, plan 57)

A **group** aggregates existing rules ("Groups" panel, admin); a **"Rule group"**
rule watches the `group_alarm_count` counter (members in WARNING/CRIT — op ">"
threshold typically 0). Deleting a group does NOT delete its rules.

## Duplication and packs (ALM-F, plan 57)

Each rule can be **duplicated** (copy button — new name "X (copie)", same
definition, immediate provisioning). A **JSON pack** ("Pack ↓" and "Import a
pack" buttons, admin) exports/imports a rule set: import validates each rule
with the same validation as creation, counts in `dryRun`, reports name
collisions — never a silent overwrite.

## PBS servers (BKP-A, plan 57)

Target kind **"PBS server"**: supervised PBS servers (config `pbs` section,
15-min collection) — identity = server only (no endpointId). Three metrics:
**"Age (h) of the oldest PBS backup"** (`pbs_backup_age_hours`, weakest link
across datastores); **"Failed PBS jobs"** (`pbs_job_failures`, enabled jobs
whose last run is not OK); **"PBS datastores in maintenance"**
(`pbs_datastore_maintenance`). `null` = collection error or absent server
(Unknown state, never a fake OK).

**"Critical VMs exposed"** (`whatif_critical_exposed`, plan 57): number of
**critical** VMs (criticality factor ≥ 3 — `critical` tag or admin override)
that would be **down** or **protection-lost** if a node of the cluster failed
(node-failure what-if scenario, union per VM over all nodes). `null` =
topology unavailable (Unknown state, never a fake 0).

## What happens in the background

Prox4u runs an **alarm engine** that, every **15 seconds**, evaluates the active rules :

| Event | When | What is sent to Centreon |
|---|---|---|
| **Alert** | the condition holds for the whole confirmation window | frame with the severity code (WARNING=1, CRITICAL=2) |
| **Recovery** | the condition is no longer true | OK frame (code 0) |
| **No data** | no sample beyond the rule's delay (default 10 min) | **UNKNOWN (3)** frame with the justified reason — or CRITICAL (2) if the rule is set to "Critical" ; re-announced periodically while the gap lasts ; sample returns = normal evaluation (immediate recovery) |
| **Target replaced** | a VM rule's vmid now points at another VM (name ≠ memorised name) | **immediate** UNKNOWN (3) frame "TARGET REPLACED" — to be "Reattached" from the table |
| **OK heartbeat** | every `okHeartbeatSeconds` (default **300 s**) | OK frame (0) for each healthy rule |
| **State heartbeat** | every `stateHeartbeatSeconds` (default = `okHeartbeatSeconds`) | the **last alert frame** for each rule in alert — the Centreon service stays CRITICAL/WARNING even after a Centreon restart or a lost frame |
| **Host check** | every `hostCheckSeconds` (default **60 s**) | host state derived from Proxmox (VM running→UP, stopped→DOWN…) |

- **The alert is immediate** (as soon as the confirmation window is filled) ; the heartbeat and the host check are **periodic** and exist so that Centreon passive checks do not stay in the `Pending` state.
- The **OK heartbeat is never sent if the rule is in alert** (it does not mask an ongoing alert).
- The **host check** pulls the Centreon host out of `Pending` **without an active check command** (the state is inferred from Proxmox).
- `okHeartbeatSeconds` / `stateHeartbeatSeconds` / `hostCheckSeconds` = **0** → disabled.
- **v2 lifecycle (15 s tick)**: each rule has **hysteresis** (a distinct recovery threshold → **dead zone** against flapping), a **minimum firing duration** (suppression), an optional **ack** (marker, does not cut the frame) and **auto-resolution** (recovery removes the ack). Rules in a **maintenance window** emit no alert.
- **Nagios perfdata**: every **service** frame (alert, recovery, heartbeats) carries the measured value and the thresholds (`'metric'=value;warn;crit;;`) — Centreon feeds its **performance graphs** with it (see "Two-tier rules"). "No data" transitions (no value) do not carry it.
- **Reliability** : a frame whose delivery failed is **resent automatically** (growing delays : 15 s → 5 min max) until it succeeds — no alert is lost when the central is momentarily unreachable. If a Centreon destination fails 3 times in a row it is **paused for 60 s** (frames wait then go out) ; a single success reactivates it immediately. Frames of the same pass are sent with **bounded parallelism** (one per `send_nsca` invocation — the lab NSCA client rejects multi-frame batches per process).
- **NOC note** : with the state heartbeat, a service in alert emits its frame **every 5 minutes by default** (instead of once at the transition) — this is intended, so the state survives restarts.

**Flow** : Proxmox snapshot (poller) → alarm engine (in-memory ring buffer) → `send_nsca` → poller NSCA daemon → Centreon. For the **sensor rules**, the source is InfluxDB (Telegraf agent, 1 shared read/minute) instead of the Proxmox snapshot — the rest of the flow is identical.

---

## Configuration (summary)

| Parameter | Where | Default |
|---|---|---|
| Module enabled / not | Admin → Centreon (NSCA) | disabled |
| Provisioning transport | Admin → Centreon (NSCA) | CLAPI (SSH) |
| NSCA server + port + password | Admin → Centreon (NSCA) / `.env` | — |
| Pollers (name + IP) | Admin → Centreon (NSCA) | Linux / Windows / Infra |
| `okHeartbeatSeconds` | Admin → Centreon (NSCA) | 300 (0 = off) |
| `stateHeartbeatSeconds` | Admin → Centreon (NSCA) | = `okHeartbeatSeconds` (0 = off) |
| `nsca.timeoutSeconds` | Admin → Centreon (NSCA) | 10 (bounded 1–120) |
| `hostCheckSeconds` | Admin → Centreon (NSCA) | 60 (0 = off) |
| VM → host mapping | Admin → Centreon (NSCA) | auto-suggestion (hostname → VM) |
| Confirmation window | rule form | to be set per rule |
| WARNING threshold (two-tier rule) | rule form | empty (single-tier) |
| "No data" delay + behaviour | rule form | 10 min, "Unknown (reported)" (0 = disabled) |

---

## Known limitations

- **REST v1 transport** : targets the new Centreon API (`/api/latest/` + `X-AUTH-TOKEN`) — reworked in issue #13, validated in real conditions. CLAPI remains available as an alternative.
- **`send_nsca`** must be installed on the Prox4u server (`apt install nsca-client`), otherwise "send_nsca unavailable".
- **Service not deployed** : frames are rejected if the Centreon service has not been deployed (generation + `CFGMOVE`). Provisioning does this step automatically.
- **Quorum per endpoint** : the quorum rule is per Proxmox cluster (no vmid / node).
- **"Disk %" and the guest agent** : the percentage now uses the total seen by the **guest agent** when available (more reliable than the allocated size). QEMU VMs **without an agent** have no reliable measurement → they will go to "no data" (or choose "Keep state"). **Notify the NOC** : disk rules silent until now may start alerting.

---

## FAQ / troubleshooting

**The Centreon service stays in `Pending` ?**
Enable the host check (`hostCheckSeconds` > 0) and/or the OK heartbeat (`okHeartbeatSeconds` > 0) : a passive check has no active check to refresh it.

**No alarm is sent ?**
1. Is the module **enabled** (Admin → Centreon) ?
2. Is the **VM → host mapping** filled in ?
3. Is the Centreon service **provisioned + deployed** ("Centreon provisioning" column = OK) ?
4. Is `send_nsca` installed on the Prox4u server ?
5. Is the **NSCA password** correct (`.env` or Page 3) ?

**Is an alert in progress ?**
The rule displays its state (ok / alert) in the table. If a send fails, the "Transmission" status switches to **error** with a message — the rule stays saved, nothing crashes.

**How to test without waiting for a real alert ?**
The **Test** action on a rule : sends a test frame to Centreon.

**A sensor rule (SMART / temperature / systemd / ZFS) does not alert ?**
1. Is the **Telegraf agent** deployed on the node (`60-telegraf-nodes.sh`) ? The **ZFS pool** rule also requires the `zpool` script (deployed with the agent).
2. Does the **target** exactly match the identifier (disk `nvme0n1` without `/dev/`, chip + feature, unit name, pool name) ? An unknown target never triggers (no error, no false positive).
3. For the **sensor temperature**, is the **effective threshold** (Administration → Thresholds) actually below the current temperature ? It takes precedence over the threshold entered in the rule.
