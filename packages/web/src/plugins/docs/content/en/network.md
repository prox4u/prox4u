# Network topology

An **auto-discovered** wiring diagram from the Proxmox API (switches → nodes → bridges → VLAN segments → VMs) and an **inventory** of the networks and the VMs that use them.

- **Who it's for**: the manager / IT director doing **network hypervision** — what is connected where, what goes down if an element goes down, and the impact on VMs.
- **What it does**: Prox4u reads the network configuration of all your Proxmox nodes (NICs, bridges, VLANs, VM attachments) and draws it as an interactive diagram. You can simulate an incident there (switch, VLAN, bridge, NIC, node, site) and immediately see which VMs are lost or degraded.

---

## How to use it

### 1. Open the page and read the diagram

1. Open **Network topology** in the menu (route `/topology`).
2. At the top, choose the **view**: **All servers** (aggregated view, inventory only) or a specific **endpoint** (Proxmox cluster).
3. The diagram is displayed as a **physical vertical chain**: **external switch(es)** ↔ **Proxmox nodes** ↔ [**bonds**] / [**internal Proxmox switches**] ↔ **bridges** (Linux or Open vSwitch) ↔ [**VLAN segments**] ↔ **VMs / containers**. Each link reflects reality: the node's **NICs** plug into the external switch(es) it feeds (the switch→node edge is labelled with the NICs connected to that switch); bridges are hosted by the node (the node→bridge edge carries the bridge ports and is born from the **NIC chip** that carries it — name match: port `nic2` → chip `nic2`; the node→bond edge is born from the chip of its first NIC slave); bonds sit between the node and the bridge; networks without a NIC (e.g. `nfs`) are **internal Proxmox switches** — a dedicated row under the nodes, linked to the node that hosts them. **NICs** appear as chips with their **UP / DOWN / unknown** state.
4. The **legend** under the diagram explains the elements: external switch (inferred), node, bond (LACP), internal Proxmox switch (shield icon), bridge, segment, NIC state (UP / DOWN / unknown), running / stopped VM.
5. The **Refresh** button reloads the topology (the server caches it for 5 minutes per endpoint).
6. After moving elements with the mouse, **Reset layout** puts the diagram back in order.

![Network topology — auto-discovered diagram](/screenshots/network-topology.png)

### 2. Search and filter

- **Unified search** (field at the top): type a network, a VLAN, an IP, a VM, a `vmid`… — the inventory **and** the diagram are restricted to the results.
- **Network** (dropdown): select an exact segment (bridge + VLAN) — the diagram shows only that segment and the corresponding inventory row expands automatically.
- **Filter by…** (multi-select): **VLANs**, **Bridges**, **Physical NICs**.
- If several filters are active, the most specific one wins: selected network > search > multi-select. Within multi-select, values in the same dimension are combined with **OR**, while dimensions (VLAN/bridge/NIC) are combined with **AND**; search preserves exact **bridge + VLAN pairs**.
- A `net` parameter that is present but empty or invalid also means **no match** in both the diagram and inventory; only an absent parameter means “all networks”.
- Filters are shared in the URL as JSON (for example `filter=["v:10","b:vmbr0"]`). Legacy URLs such as `filter=v:10,b:vmbr0` remain readable. A filter that is present but empty or invalid does not show all VMs again: it means **no match**.
- If the requested endpoint is missing or unavailable, the page says so explicitly instead of displaying another topology. Collection errors appear in a banner; when stale cached data is served, it is labelled **stale cache**.

### 3. View the networks → VMs inventory

The table above the diagram lists **one row per network** (bridge + VLAN segment) with:

- **Type**: Proxmox internal or External;
- **Subnet**, the **Nodes** actually hosting the network's VMs (the **cluster name** is shown when the network spans all servers), **VMs** (running / stopped), **Traffic**;
- **State**: Nominal / Degraded / Down / Unknown;
- **Impact if it fails**: how many VMs would be lost or degraded.

Click a row to **expand** it and see the VMs that use the network (interface, `MAC`, `IP`) — expandable rows are also **keyboard accessible** (navigation + Enter/Space, state announced via `aria-expanded`). Clicking a **VM name** opens it directly in **VM view**. The **CSV export** button exports the current view: one row per VM interface on a network (server, network, VLAN, type, subnet, node, `vmid`, VM, interface, IP, `MAC`, state) — file `inventaire-reseaux-<date>.csv`.

The **Network**, **Type**, **VMs**, **Traffic**, **State** and **Impact if it fails** columns (plus **Cluster/Server** in the "All servers" view) are **sortable**: click the header (or Tab + Enter — state announced via `aria-sort`); click again to reverse. Sorting also applies to the CSV export (the displayed view is exported).

### 4. Simulate a network incident

1. In the **Network incident** dropdown, choose the element that "goes down": **Switch**, **VLAN**, **Bridge**, **Physical NIC**, **Bond** or **Node**.
2. The diagram highlights the element and its neighborhood, and a panel summarizes:
   - **Impacted VMs (down)** — they lose all their interfaces;
   - **Degraded VMs** — they lose one but keep others.
3. The **Export impact** button (analysis panel) downloads the "if X fails → these VMs" evidence as CSV: effect (impacted / degraded), `vmid`, VM, node, state and **lost interfaces** per VM — file `impact-reseau-<date>.csv`.
4. Clicking any element in the diagram also shows its details, including "VMs impacted if this fails".

Below the diagram, the **Single points of failure** panel ranks elements by **blast radius** — **running** VMs lost if the element fails (top 5) — and clicking one selects the matching incident. A link leads to the **What-if / SPOF** module for the full analysis (per-VM criticality, all elements).

### 5. Simulate a PRA N-1 (site failure)

1. In the **PRA N-1 simulation** dropdown, choose a **site** (disabled if the endpoint has only one site).
2. The nodes of the simulated site are highlighted in the diagram, and a banner indicates:
   - **failover impossible** — insufficient capacity elsewhere (red);
   - **X VMs to fail over — other sites' free capacity used at Y %** (orange).

### 6bis. Image export, daily diff and VM↔VM path (plan 61)

- **Diagram export**: **PNG / SVG** buttons overlaid on the graph (`fitView` before capture) — documentation/audit;
- **« What changed since yesterday »**: PURE diff between the last daily snapshot and yesterday (VLAN ±, bridge ±, VM moved between bridges, NIC DOWN/UP) — daily persistence bounded to **30 d** (`data/topology-history/`, server worker); silent without change or when history is insufficient (404), but other loading errors are displayed;
- **« VM ↔ VM path »**: **definitive L2** verdict (same bridge + VLAN + node) or **assumed L3** (same subnet — routing not visible from the PVE API, never over-promised); otherwise « no known path ».

### 6. View an element's details

Clicking an element in the diagram opens the **Details** panel:

- **Switch** (inferred): subnet, connected nodes, impact;
- **Node**: state, IP, physical NICs (with UP/DOWN/unknown state), bonds, bridges;
- **Bond**: state (UP/DOWN), slave NICs (with their state), bridges using it, concerned VMs, impact;
- **Bridge**: IP, subnet, gateway, ports, attached VMs, impact;
- **Segment**: bridge, VLAN (or native), VMs;
- **VM**: state, node, interfaces table — clicking an interface gives its details (bridge, VLAN, `MAC`, `IP`, traffic) and its impact: **VM down** if it's the only interface, **VM degraded** otherwise. Beyond 10 interfaces, the table starts **collapsed** (a counter button expands it). If the VM configuration or live IPs cannot be read completely, an **Incomplete network reading** warning accompanies the details instead of a false healthy state.

---

## What happens in the background

- **Source**: Proxmox API (read-only) — NICs, bridges, VLANs and VM attachments (parsing of `bridge=` from the VM configuration interfaces).
- **Internal vs external networks**: a network that rests on **no NIC** (on no node) is an **internal** network — rendered as an **internal Proxmox switch** (virtual switch box + shield icon) on a **dedicated row under the nodes**, linked to the node that hosts it, **no inferred switch**. A bridge carried by a NIC on at least one node keeps its inferred switch (mixed case: bridge without NIC on one node but NIC elsewhere = switch kept).
- **NIC state**: Proxmox's `active` field (UP/DOWN) is displayed as chips on the node and in its details; **unknown state = grey** (never a fake green/red).
- **Open vSwitch (OVS)**: nodes configured with OVS are supported — OVS bridges (`vmbr0`), OVS bonds and OVS internal ports are recognized and drawn in the diagram as well as the inventory. An OVS bridge's management IP lives on a child internal port: Prox4u reports it on the bridge automatically.
- **Server cache**: the topology is cached for **5 minutes per endpoint**; **Refresh** forces a reload. If a read fails, the error remains visible; stale cached data is labelled as such.
- **Live IPs (guest agent)**: for each running QEMU VM, Prox4u queries the **guest agent** (`network-get-interfaces`, **60 s** cache) and joins the result to the Proxmox configuration **by `MAC`** to display the real `IP` of each interface (IPv4 + IPv6). Stopped VM or LXC: static configuration IP.
- **Inferred switches**: the Proxmox API does not see physical switches — Prox4u **infers** them (same bridge name + same subnet = same switch) and flags them "inferred" in the details.
- **Incident analysis and PRA simulation**: computed **instantly in the browser** from the current topology and the sites' PRA snapshot (WebSocket) — no server call.

| Event | When | Detail |
|---|---|---|
| Topology load | opening the page + **Refresh** button | `/api/network-topology`, server cache 5 min per endpoint |
| Live IP refresh | every time the topology is built | QEMU guest agent, 60 s cache per VM |
| Incident / PRA analysis | on selection in the dropdowns | instant, computed in the browser |

---

## Bonds in the topology

A **bond** (LACP/802.3ad aggregation, or OVS bond) groups several physical NICs into a
single logical port. Prox4u **collects** them from the Proxmox API (Linux `bond` and
Open vSwitch `OVSBond` types — slaves via `bond_slaves` / `ovs_bonds`, UP/DOWN state via the
`active` field) and models them in three places:

- **Diagram**: a **Bond** node (cable icon, UP/DOWN state dot, chips for the slave NICs with
  their state) is drawn **between the node and its bridges**: the node is linked to the
  bond, which is linked to every bridge using it (label = slave NICs). The node's slave
  NICs also appear in the switch→node edge label. Slave NICs are not diagram nodes (they
  are edge labels) — they are rendered inside the bond box. Bonds **unused** by any bridge
  are not drawn (visible in the node panel and the incident selector).
- **Incident analysis**: the **Network incident** dropdown offers a **Bond** group —
  "what happens if this bond fails?". Internal bridges (no NIC) form their own
  **Internal Proxmox switch** group — same failure encoding (`br:`) as the rest, only
  the grouping differs.
- **SPOF**: bonds enter the single point of failure ranking (an unused bond has a zero
  radius — honest data).

### Impact semantics

| Simulated failure | Result on the bridge carrying the bond |
|---|---|
| **One slave NIC** fails | **Degraded** — the bond holds (LACP), redundancy is broken but connectivity is kept. If it was the **last active slave**, the bond dies → bridge **down** (unless it has another port). |
| **The bond** fails | Bridge **down** — unless it has **another port** (redundancy) → degraded. |
| NIC plugged **directly** into the bridge | Unchanged behavior: multi-port bridge → degraded, single port → down. |

Counting rule: a slave NIC counts as **active** as long as its state is not confirmed
`DOWN` — an unknown state is not a DOWN (Proxmox often omits the `active` field).

---

## Live-migration symmetry (TOP-F2)

A bridge/VLAN used by a VM on node A must **exist on node B** for a live migration of that
VM from A → B to be safe. The **« Live-migration symmetry »** panel on /topology lists, for
each segment (bridge + VLAN), the **VM-hosting nodes where the bridge is missing** —
migration to those nodes is **risky** (the bridge must exist on the target side).

- The inventory also carries an **« asymmetry »** badge (tooltip: missing nodes + VMs
  concerned) on the concerned segment's rows.
- **Informational only** (no score, no Centreon alarm): a migration-preparation aid, not an
  incident.
- A VM net referencing a **bond** counts as present if the node carries that bond.
- Deterministic order (bridge, VLAN, origin node).

---

## Health & redundancy (TOP-F3)

The **« Health & redundancy »** panel on /topology aggregates three **display-only** signals
(no severity escalation, no Centreon alarm):

- **confirmed DOWN elements** — NIC, bridge or bond with `active === false` (DOWN badge + node +
  name). On the graph: state dot on bridges and bonds, red border on a DOWN bridge;
- **bonds without redundancy** — fewer than 2 **active** slaves (an unknown state is not a
  DOWN): marker on the bond node of the graph + node detail + panel;
- **single-NIC VMs** — VMs with a single network interface (no network redundancy): badge on the
  expanded VM chip of the inventory + panel (link to the VM).

The "healthy" state (✓) means: no DOWN, every bond has ≥ 2 active slaves, every VM has ≥ 2
interfaces.

---

## Configuration (summary)

| Parameter | Where | Default |
|---|---|---|
| View (All servers / endpoint) | top of page (encoded in the URL) | All servers |
| Search / network / filters | top of page (encoded in the URL) | none |
| Incident / N-1 PRA scenario | dropdowns (encoded in the URL — `incident`/`sim`) | none |
| Topology cache | server | 5 min per endpoint |
| Guest agent IP cache | server | 60 s |

---

## Known limitations

- **Inferred switches, not discovered**: the Proxmox API does not expose physical switches. The inference (same bridge + same subnet) may merge two physical switches or split one.
- **Aggregated view without diagram**: "All servers" shows only the inventory (intentional) — choose an endpoint to see the diagram.
- **VLAN volume**: with many VLANs (~200), the diagram relies on search and filters — not everything is rendered at once.
- **Live IPs**: only for **running** QEMU VMs with the guest agent installed. LXC = static configuration IP; stopped VM = no live IP.
- **Incomplete readings**: if a VM configuration or its agent cannot be read, the VM is marked **Incomplete network reading**; missing interfaces/IPs are never invented.
- **Read-only**: the module never modifies the network (no actions).
- **PRA simulation**: requires at least **2 sites** on the endpoint, otherwise disabled.
- **Bond redundancy**: the active-slave count treats a NIC with **unknown** state as active
  ("unknown is not DOWN") — the real loss may be more severe than the analysis.
- **Unknown bonds**: a bond name referenced as a bridge port but absent from the node's bond
  list (stale data) is handled **conservatively** (direct-NIC heuristic: single port → down).
- **Unused bonds**: a bond that is not a port of any bridge is not drawn in the diagram (it
  stays visible in the node panel and the incident selector).
- **NIC state**: depends on Proxmox's `active` field — often absent, the state is then
  **unknown** (grey chip); Prox4u never infers a state.
- **Migration symmetry (TOP-F2)**: only the bridge **presence** is checked — VLAN
  "allowances" on the bridge (PVE) are not collected: a bridge that exists but does not
  allow the VLAN is not flagged. **Stopped** VMs also count (their config remains migrable).
  No Centreon alarm (informational).
- **Health & redundancy (TOP-F3)**: **display-only** signals — no Centreon alarm (assumed
  choice); depends on Proxmox's `active` field (often absent → "unknown", never reported as
  DOWN); "single-NIC" = a single interface **as configured** (the guest agent changes nothing).

---

## Network v2 — IPv4/IPv6

The **`network_v2`** plugin adds IPv6 CIDR support and keeps all known IPv4/IPv6 addresses in the inventory and search. Its additive API is `/api/network-topology/v2`; `network` v1 and `/api/network-topology` remain available for rollback.

IPv6 subnets are canonicalized before being used as switch keys. The v2 details also show the host IPv6 address (`ip6`) and all subnets. Guest loopback and link-local addresses (`fe80::/10`) are excluded. The parser reads `cidr` and `cidr6` and creates one switch per canonical subnet, including on dual-stack bridges. The v2 inventory also includes interfaces with a known IP but no attached VM (for example `ens19` / `192.168.100.0/24`), and expandable rows are qualified by endpoint to prevent cross-endpoint expansion. It does not yet enumerate all additional addresses beyond those fields, or provide a v2-specific diff history. The daily diff panel and legacy What-if analysis remain available in `network` v1; they are not enabled in `network_v2`.

---

## FAQ / troubleshooting

**Why are my switches "inferred"?**
The Proxmox API does not see physical switches. Prox4u groups by bridge name + subnet: same bridge + same subnet = same switch. The details panel indicates this ("inferred").

**Does it work with Open vSwitch (OVS)?**
Yes — OVS nodes are supported: OVS bridges, bonds and internal ports are recognized and displayed in the diagram as well as in the inventory. An OVS bridge's management IP being carried by a child internal port, Prox4u reports it on the bridge automatically.

**Why is there no diagram in the "All servers" view?**
Intentional: the aggregated view is an inventory only (all endpoints). Choose a specific endpoint to display the diagram.

**Why does my VM not show an IP?**
Live IPs come from the **guest agent** (QEMU only, running VM). Without an installed agent or a stopped VM, only the Proxmox configuration IP is displayed (LXC: static IP).

**The diagram is messy after moving elements?**
The **Reset layout** button restarts the original hierarchical layout.

**How do I share a view with a colleague?**
The URL is shareable: the view (endpoint / all servers), the search, the selected network, the filters **and the current scenario** are encoded in the URL — `view`, `q`, `net`, `filter`, **`incident`** (a highlighted element: `sw:`/`vlan:`/`br:`/`nic:`/`bond:`/`nd:`) and **`sim`** (N-1 PRA simulation). A colleague opening the link finds exactly the same state.

**What does "Impact if it fails" mean?**
The number of VMs that would be **lost** (all their interfaces cut) or **degraded** (at least one interface remaining) if this network or this element went down — computed instantly from the current topology.
