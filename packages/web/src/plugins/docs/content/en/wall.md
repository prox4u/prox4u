# The wall

**Full-screen screen wall**: renders your overview grid as a kiosk (no application chrome), across **multiple pages** that auto-rotate only over pages containing charts — designed for a control-room / NOC wall screen.

- **Who uses it**: the NOC and the IT team projecting the fleet on a dedicated screen (TV wall, control wall).
- **What it does**: renders the SAME widgets as your overview (your layout, your charts) full screen, page by page; automatic rotation only cycles pages containing at least one chart; everything is manipulable (move, resize, add/remove via the library).

---

## How to use it

### 1. Open the wall

- Left menu → **"The wall"** (right under "Overview"), or direct URL `/wall`.
- The wall opens full screen: no side menu, no application header.

### 2. Navigate between pages

- **Top bar**: "Exit the screen wall" button (back to the application), page tabs (click = manual navigation), "+ Add a page" button (duplicates the current page), "Chart library" button.
- **Keyboard**: `←` / `→` previous/next page (all pages), `Esc` exit.

### 3. Add / remove charts on a page

- "Chart library" button: list of the active wall page widgets (remove) and removed widgets (re-add) — same panel as the overview, bound to the active wall page.
- Every change is saved immediately to your account (per-user persistence).

### 4. Move / resize

- Drag handle in the card header, resize handle bottom-right — identical to the overview; the active page layout is preserved.

### 5. Automatic rotation

- Every 15 s the wall moves to the next page **containing a chart** (curve); a page without charts is never reached by rotation (it stays reachable manually).

---

### 6. Dashboard pages (General & Clusters)

On **first access** (wall config not yet present), three pages are created:
**Overview** (mirror of the overview grid), **General** and **Clusters**.
**General** shows the **fleet** curves (CPU / RAM / storage — weighted
aggregates across all clusters, no per-card selector); **Clusters** shows
**one CPU curve per cluster** (capped at 6 clusters; beyond that, added one by
one from the library). These widgets belong to the new **Dashboard** family in
the library — addable to any page.

## What happens behind the scenes

- Rendered widgets come from the **shared overview catalog** (same bodies, same real-time data via the host WebSocket) — no duplicated rendering.
- The wall layout is stored **separately** from the overview layout (user-config key `wall`): seeded once from your overview layout, then independent.
- A "chart page" = contains at least one widget with the catalog `chart` flag (today: 7-day CPU / RAM / Disk).

---

## Configuration (summary)

- **Access**: `wall` module in the catalogue (admin → Modules) — enabled by default.
- **Persistence**: user-config `wall` (pages[] with id/name/layout/library), bounded to 12 pages.
- **Rotation**: 15 s, chart pages only (not configurable in V2).

---

## Known limits

- No page-name editor in V2 (pages are named "Page 2", "Page 3"… at creation).
- Rotation not configurable (fixed 15 s) in V2.
- The wall shows the "all endpoints" grid (default scope); the overview cluster selector is not exposed on the wall.

---

## FAQ / troubleshooting

- **The wall is empty**: your overview must contain widgets; the first open seeds the wall from your overview layout.
- **A page never rotates in**: check that at least one OTHER page contains a chart; otherwise rotation stays on the current page (intended behaviour).
- **Layout lost after reinstall**: the layout lives in your account (user-config) — kept server-side.