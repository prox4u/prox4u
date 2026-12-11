# Timeline

The Proxmox **flight recorder**: every notable event in your infrastructure, **merged into a single chronological list** — PVE tasks, alarms, node outages and administration actions.

- **Who uses it**: the operator answering « what happened on this scope, and when? » and the NOC piecing together the timeline after an incident.
- **What it does**: cross-references 4 sources in real time (already collected — nothing new to deploy) and displays them in chronological order, with a **correlation** badge to spot what happened « shortly before ».

---

## How to use it

### 1. Browse the timeline

Open **Timeline** from the menu. Available filters:

- **Endpoint** (or « All »), **node** (partial match), **VMID**;
- **Types** (chips): PVE tasks, alarms, nodes, admin — click to keep only some;
- **Range**: 24 h (default), 7 days, 30 days.

Each row shows: the time, an icon coloured by severity (green = recovered/OK, red = critical, amber = warning), the summary and, when applicable, the **« N » correlated** badge (see below).

### 2. Read the 4 event types

| Type | Example | Colour |
|---|---|---|
| **PVE task** | « Task vzdump — VM 101: OK » / « … : command failed: exit code 1 » | green if OK, red if failed, neutral if running |
| **Alarm** | « Alarm CPU pve1 — cpu_pct: ok → warn (95 / threshold 90) » | amber (warn) / red (crit) / green (recovery) |
| **Node** | « Node proxmox (proxmox) — OFFLINE » | red (down) / green (up) |
| **Admin** | « Admin jerome — user.create (test-user) » | neutral — **visible to admins only** |

### 3. The « shortly before » correlation

The **« N »** badge on a row counts the **other** events that occurred within a **±10 minute** window (capped at 120). Useful after an incident: « the node went offline at 03:10 — 14 events in the 10 minutes around it ». **This is correlation, not causation**: the timeline does not say *why*, only *what, alongside what*.

---

## What happens behind the scenes

Merging happens server-side on every load (zero extra collection):

1. **PVE tasks**: read live from `/cluster/tasks` (60 s poller cache shared with event rules) — retention is the PVE log's retention;
2. **Alarm transitions**: archived by the alarm engine **as they happen** (fire and clear — not heartbeats) into a bounded journal `data/timeline-events.jsonl`;
3. **Node up/down**: flips observed by the poller on every tick (5 s) are archived in the same journal — first tick at startup: no fictitious event; unreachable endpoint: no observation, no event;
4. **Admin audit**: read live from the signed journal (`data/admin-audit.jsonl`) — **admins only**.

**Rotation**: the stored-events journal is bounded (50,000 lines / 30 days — the most recent survive). PVE tasks and admin audit do not depend on this journal.

---

## Configuration (recap)

| Item | Where | Default |
|---|---|---|
| Default range | page | 24 h |
| Maximum range | page + server | 30 days |
| Correlation window | server (constant) | ±10 min (cap 120) |
| Admin visibility | server (role) | admins only |
| Journal retention | server (constants) | 50,000 lines / 30 days |

---

## Known limits

- **Bounded alarm/flip history**: the stored journal only covers 30 days (and 50,000 events) — beyond that, only the PVE task log and the admin audit remain.
- **No causation**: the ±10 min correlation is a reading aid, not a root-cause engine.
- **PVE tasks limited by log retention**: a vzdump from 60 days ago may have disappeared from the PVE log even if the job still runs.
- **Endpoint down = blind spot**: during an API outage, neither tasks nor flips are observed (conservative posture — no false event).

---

## FAQ / troubleshooting

**I don't see « Admin » rows?**
Normal if you are not an admin: administration actions (user creation, settings…) are visible to admins only.

**An alarm went to Centreon but doesn't appear in the timeline?**
The timeline archives **transitions** (ok → warning, warning → ok). Periodic OK heartbeats are not transitions — they have no reason to appear.

**Why did the node « come back » without a down event?**
If the node was already offline at **Prox4u startup**, the initial state is set without an event (no fictitious flip). Only changes observed **after** startup are archived.

**Does the list stop at 200 events?**
Pagination: the **« Load more »** button appends the next page (200 per page, total shown on the right of the filters).