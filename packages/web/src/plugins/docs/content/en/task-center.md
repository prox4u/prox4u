# Task center

The **task center** for Proxmox: all recent, running and **failed** PVE **tasks** (live migrations, vzdump backups, clones, APT updates…), with the VM name joined, over an adjustable window of **1 h / 24 h / 7 d / 30 d**. Track failures without opening the PVE UI node by node.

- **Who uses it**: the operator tracking their operations (did a clone fail? did a migration fail?), the admin checking job health.
- **What it does**: aggregates `GET /cluster/tasks` from all endpoints (60 s server-side cache — **zero new collection**, the same source as the `task_failed` A3 alarms and the C1 timeline). **100 % read-only** — no PVE action is ever triggered.

---

## How to use it

### 1. Read the tasks

Open **Task center** in the menu. Pick the endpoint (**all** by default) and the **window** (1 h / 24 h / 7 d / 30 d, default 24 h). The page shows:

- the **KPIs**: tasks in the window, **running**, **failures 24 h** (fixed window — independent of the displayed window), **migrations**;
- the **table**: start time, type (FR/EN label for common types), **status** (OK / Running / Failed with the raw PVE error message on hover), node, VM (name + vmid), endpoint.

The **search** filters locally by type, VM, node or vmid.

### 2. The overview widgets

The overview (hypervision v4) contains two draggable widgets: **« Recent tasks »** (last 12 tasks, 24 h window) and **« Last migrations »** (tasks whose type contains `migrate`). The full detail lives on the /tasks page.

### 3. Understand the statuses

- **OK**: task finished successfully;
- **Running**: `endtime` absent (task still active);
- **Failed**: task **finished** with an error message — PVE 9.1 puts the **raw message** in the status (e.g. « command … failed: exit code 100 »), not the literal « FAILED ». Same criterion as the `task_failed` alarms.

---

## The model (documented)

- **Source**: `GET /cluster/tasks` per endpoint — **PVE 9.1 accepts NO parameter** on this route (`?start=` → silent failure): full fetch + filtering server-side (cap of the 500 most recent tasks).
- **Reference instant**: `starttime` for the list (descending sort), `endtime` for failures (fixed 24 h window of the KPI and of the alarm metric).
- **VM join**: the PVE `id` field is a **string** (vmid for guest tasks, job id otherwise) — joined with the snapshot for the name; unknown VM → raw id displayed.
- **Migrations**: any type containing `migrate` (`qmigrate`, `qmigrateall`, …).
- **Alarm**: the event metric **`task_failed_window`** (A3 engine) counts failures over 24 h — node target (tasks of the node) or cluster target (all). Complement of `task_failed` (1 h, per VM/node). Fire-once/clear-once, hysteresis/ack/webhook unchanged.

---

## Configuration (recap)

| Element | Where | Default |
|---|---|---|
| Window | page | 24 h |
| Endpoint | page | all |
| Server cache | constant | 60 s (shared with A3) |
| List cap | constant | 500 tasks |
| `task_failed_window` alarm window | fixed | 24 h |

---

## Known limits

- **No history beyond the PVE log**: `/cluster/tasks` only keeps the node log (bounded by PVE) — for durable history, the C1 timeline archives alarm transitions.
- **No task details**: the raw status is truncated in the table (full message on hover) — detailed logs live in the PVE UI (decision 2026-12-10: Prox4u stays read-only).
- **vmid as string**: job tasks (non-numeric id) have no VM name — the raw id is displayed.

---

## FAQ / troubleshooting

**Why is the « Failures 24 h » KPI different from the number of failed rows?**
The KPI counts on a **fixed 24 h window** (all tasks of the endpoint), regardless of the displayed window — with a 1 h window, a failure from 2 h ago does not appear in the list but counts in the KPI.

**A task « Running » for hours?**
Either it is genuinely running (large backup), or it got stuck on the PVE side — check in the PVE UI. Prox4u can neither stop nor restart it (read-only).

**Does the `task_failed_window` metric fire for anything?**
No: like every rule, it only fires when the rule's **threshold** is exceeded (typical: op « > » threshold 0 = the first failure of the 24 h window alarms).

**Do tasks of down endpoints appear?**
No — the poller cache cannot fetch an unreachable endpoint; the list fills up when it comes back (no false alarm recovery, same posture as A3).