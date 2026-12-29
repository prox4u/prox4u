import { memo, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { ArrowDown, ArrowUp, ChevronDown, ChevronLeft, ChevronRight, Columns3, Download, Save, Search, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  applyVmPreset,
  DEFAULT_VM_FILTER,
  filterVmRowsWithEp,
  groupVmRowsWithEp,
  isVmPresetId,
  lastStopAtMs,
  sortVmRowsByBackup,
  sortVmRowsWithEp,
  vmExportToCsv,
  vmExportToJson,
  vmTableDefaultColumns,
  VM_PRESET_VIEWS,
  VM_TABLE_COLUMNS,
  VM_TABLE_COLUMN_IDS,
  type VmPresetId,
  type VmSortDir,
  type VmTableSortKey,
  type VmSummary,
  type VmTableView,
} from '@prox4u/shared';
import { Button } from '../../../components/ui/button';
import { Input } from '../../../components/ui/input';
import { AnchoredPanel } from '../../../components/ui/anchored-panel';
import { SortableHead } from '../../../components/ui/sortable-head';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../../components/ui/table';
import { cn } from '../../../lib/utils';
import { datedFilename, downloadText } from '../../../lib/download';
import { fetchBackups, fetchTimeline } from '../../../core/api/apiClient';
import { useVisibilityInterval } from '../lib/use-visibility-interval';
import { VM_RIGHT_ALIGNED_COLUMNS, renderVmCell, vmCellText, type VmCellCtx } from './vm-columns';

export interface VmRow {
  vm: VmSummary;
  endpointId: string;
}

interface Props {
  /** VMs du périmètre sélectionné dans l'arborescence. */
  rows: VmRow[];
  query: string;
  onQueryChange: (q: string) => void;
  statusSel: string;
  onStatusChange: (s: string) => void;
  typeSel: string;
  onTypeChange: (t: string) => void;
  /**
   * VMS-B (B1) — filtres cluster / nœud et regroupement optionnels. OPTIONNELS :
   * absents dans le tableau du détail nœud (parc d'un seul nœud — dropdowns
   * inutiles) ; la page /vms les passe tous.
   */
  clusterSel?: string;
  onClusterChange?: (v: string) => void;
  /** VMS-B (B1) — filtre nœud (`<epId>/<nœud>`, '' = tous) + options groupées par cluster. */
  nodefSel?: string;
  onNodefChange?: (v: string) => void;
  /** VMS-B (B1) — regroupement optionnel ('none' | 'cluster' | 'node'). */
  groupSel?: string;
  onGroupChange?: (v: string) => void;
  /** Clusters (id + nom) — dropdown, colonne Cluster, en-têtes de groupe. */
  clusters?: { id: string; name: string }[];
  /** Nœuds disponibles pour le dropdown (dédupliqués par cluster). */
  nodeOptions?: { epId: string; epName: string; node: string }[];
  sortKey: VmTableSortKey;
  sortDir: VmSortDir;
  onSortChange: (key: VmTableSortKey, dir: VmSortDir) => void;
  /**
   * Ligne surlignée (19.1) : identité COMPLÈTE (endpoint + vmid) — un vmid seul
   * surlignerait les deux lignes d'un doublon inter-clusters.
   */
  selectedVm: { endpointId: string; vmid: number } | null;
  onSelectVm: (row: VmRow) => void;
  /** 58a VMS-E E4 (plan 58) — cases à cocher pour la comparaison (2–4 VMs) ? */
  selectable?: boolean;
  /** Clés `endpointId/vmid` cochées. */
  selectedIds?: string[];
  onToggleSelect?: (key: string) => void;
  /**
   * VMS-D1 (plan 51) — ids de colonnes EFFECTIFS (ordre d'affichage), persistés
   * user-config (`vmTable.columns`). Absent = défauts (`vmTableDefaultColumns`).
   * `onColumnsChange` présent → sélecteur de colonnes affiché.
   */
  columns?: string[];
  onColumnsChange?: (ids: string[]) => void;
  /** VMS-D2 — vues sauvegardées (user-config `vmTable.views`) + vue active + callbacks. */
  views?: VmTableView[];
  activeView?: string;
  onApplyView?: (name: string) => void;
  onSaveView?: (name: string) => void;
  onDeleteView?: (name: string) => void;
  /** VMS-D2 — preset actif (résolu par la page depuis `?view=`) — filtre les lignes AVANT les filtres partagés. */
  preset?: VmPresetId | null;
  /** VMS-D3 — périmètre lisible pour les métadonnées de l'export JSON. */
  exportScope?: string;
}

/** Élément d'affichage du corps : en-tête de groupe ou ligne VM (index VM = pagination). */
type DisplayItem =
  | { kind: 'header'; gkey: string; label: string; running: number; total: number; collapsed: boolean; gStart: number; gEnd: number }
  | { kind: 'row'; row: VmRow; vmIdx: number };

/** Index catalogue (insertion d'une colonne à sa position « naturelle ») + defs. */
const COL_INDEX = new Map(VM_TABLE_COLUMNS.map((c, i) => [c.id, i]));
const COL_DEF = new Map(VM_TABLE_COLUMNS.map((c) => [c.id, c]));

/**
 * VMS-D1 — colonnes effectives : ids connus uniquement, dédoublonnés, `name`
 * TOUJOURS présent et en 1ʳᵉ position (ancre d'identité — jamais masquable).
 * Absent = défauts (cluster conditionnel au périmètre — comportement B1).
 */
function normalizeColumns(stored: string[] | undefined, showCluster: boolean): string[] {
  const valid = new Set(VM_TABLE_COLUMN_IDS);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const id of stored ?? vmTableDefaultColumns(showCluster)) {
    if (!valid.has(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return ['name', ...out.filter((id) => id !== 'name')];
}

/**
 * Ligne de tableau mémoïsée (VMS-B B2) : ne re-rend que si SA ligne change —
 * taper dans la recherche, paginer ou plier un groupe ne re-rend plus les
 * 2 000 lignes inchangées. `onSelect` doit être stable (useCallback côté page).
 * VMS-D1 — les cellules viennent du catalogue (`renderVmCell` — source unique
 * écran/export avec `vm-columns.tsx`).
 */
const VmRowItem = memo(function VmRowItem({
  row,
  selected,
  cols,
  clusterLabel,
  backupMap,
  rowRef,
  onSelect,
  selectable,
  checked,
  onToggle,
}: {
  row: VmRow;
  selected: boolean;
  cols: string[];
  clusterLabel: (epId: string) => string;
  backupMap: Map<string, number | null> | null;
  rowRef?: RefObject<HTMLTableRowElement>;
  onSelect: (row: VmRow) => void;
  /** 58a VMS-E E4 (plan 58) — case à cocher de comparaison. */
  selectable?: boolean;
  checked?: boolean;
  onToggle?: (key: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const v = row.vm;
  const ctx: VmCellCtx = {
    t: (key, opts) => t(key, opts),
    lang: i18n.language,
    clusterLabel: clusterLabel(row.endpointId),
    lastBackupAtSec: backupMap?.get(`${row.endpointId}/${v.vmid}`),
  };
  return (
    <TableRow
      ref={rowRef}
      onClick={() => onSelect(row)}
      className={cn('cursor-pointer', selected && 'bg-accent')}
    >
      {selectable && (
        <TableCell>
          <input
            type="checkbox"
            aria-label={t('vm.compare.action', { n: checked ? 1 : 0 })}
            checked={checked ?? false}
            onClick={(e) => e.stopPropagation()}
            onChange={() => onToggle?.(`${row.endpointId}/${v.vmid}`)}
            className="h-3.5 w-3.5 accent-primary"
          />
        </TableCell>
      )}
      {cols.map((colId) => (
        <TableCell
          key={colId}
          className={cn(
            colId === 'name' && 'font-medium',
            colId === 'vmid' && 'tabular-nums text-muted-foreground',
            VM_RIGHT_ALIGNED_COLUMNS.has(colId) && 'text-right tabular-nums',
          )}
        >
          {renderVmCell(colId, v, ctx)}
        </TableCell>
      ))}
    </TableRow>
  );
});

/**
 * Tableau des VMs — VMS-B (B1/B2/B3) + VMS-D (plan 51) :
 *  - B1 : colonne Cluster (dès que le périmètre couvre ≥ 2 endpoints), filtres
 *    cluster / nœud dans la barre d'outils, regroupement optionnel par cluster
 *    ou nœud (lignes d'en-tête repliables avec sous-totaux) ;
 *  - B2 : pagination 50/100/250/tout avec compteur « 1–100 sur N », lignes
 *    mémoïsées (pagination / recherche / repli ne re-rendent pas l'inchangé) ;
 *  - B3 : recherche étendue (shared `parseVmSearch` — nom, vmid, nœud, IP,
 *    tags, hostname, pool, statut + syntaxe tag:/node:/ip:/status:) ;
 *  - D1 : colonnes au choix (catalogue shared `VM_TABLE_COLUMNS`, sélecteur
 *    persisté user-config), tri `aria-sort` partout (`SortableHead`), 9
 *    nouvelles colonnes (IP, tags, pool, OS, cœurs, uptime, dernier backup —
 *    /api/backups 5 min suspendu onglet caché, plus vieux snapshot, PSI pire) ;
 *  - D2 : vues enregistrées (presets + vues perso, max 20) — la page résout
 *    `?view=` (URL partageable) ;
 *  - D3 : export CSV / JSON de la LISTE FILTRÉE avec les colonnes affichées
 *    (WYSIWYG — `vmExportToCsv`/`vmExportToJson` shared + `lib/download`).
 */
export function VmTable(props: Props) {
  const { t, i18n } = useTranslation();
  const {
    rows, query, onQueryChange, statusSel, onStatusChange, typeSel, onTypeChange,
    clusterSel = '', onClusterChange, nodefSel = '', onNodefChange, groupSel = '', onGroupChange,
    clusters = [], nodeOptions = [],
    sortKey, sortDir, onSortChange, selectedVm, onSelectVm,
    selectable, selectedIds, onToggleSelect,
    columns, onColumnsChange, views, activeView = '', onApplyView, onSaveView, onDeleteView,
    preset, exportScope,
  } = props;

  // V5 (19.3) — au retour du détail, faire défiler jusqu'à la ligne surlignée
  // (TableRow est forwardRef depuis 19.3).
  const selectedRowRef = useRef<HTMLTableRowElement>(null);
  useEffect(() => {
    if (!selectedVm) return;
    selectedRowRef.current?.scrollIntoView({ block: 'nearest' });
  }, [selectedVm?.endpointId, selectedVm?.vmid]);

  // Colonne Cluster : affichée par défaut dès que le périmètre (avant filtres)
  // couvre plusieurs endpoints — sinon elle est redondante (sélection = 1
  // cluster). Un choix de colonnes PERSISTÉ prime (VMS-D1).
  const showCluster = useMemo(() => new Set(rows.map((r) => r.endpointId)).size >= 2, [rows]);
  const clusterLabel = useMemo(() => {
    const m = new Map(clusters.map((c) => [c.id, c.name] as const));
    return (epId: string) => m.get(epId) ?? epId;
  }, [clusters]);

  // VMS-D1 — « Dernier backup » : /api/backups toutes les 5 min, minuteur
  // SUSPENDU onglet caché (useVisibilityInterval B5), échec SILENCIEUX (colonne
  // « — »). Templates EXCLUS du « sans backup » (isTemplate — même logique RPO
  // que le module backups). Map `endpointId/vmid` → lastBackupAtSec (null =
  // jamais connu ; absente = inconnu).
  const [backupMap, setBackupMap] = useState<Map<string, number | null> | null>(null);
  const loadBackups = useMemo(
    () => () => {
      fetchBackups()
        .then((res) => {
          const m = new Map<string, number | null>();
          for (const ep of res.endpoints) {
            if (!ep.available || !ep.vms) continue;
            for (const g of ep.vms) {
              if (g.isTemplate) continue;
              m.set(`${ep.endpointId}/${g.vmid}`, g.lastBackupAtSec);
            }
          }
          setBackupMap(m);
        })
        .catch(() => {
          /* échec silencieux — la colonne affiche « — » (jamais de 0 trompeur). */
        });
    },
    [],
  );
  useEffect(() => {
    loadBackups();
  }, [loadBackups]);
  useVisibilityInterval(loadBackups, 5 * 60 * 1000);

  /** Dernier backup d'une ligne — undefined = inconnu (absent de la réponse). */
  const backupAt = useMemo(
    () => (r: { endpointId: string; vm: VmSummary }) => backupMap?.get(`${r.endpointId}/${r.vm.vmid}`),
    [backupMap],
  );

  // 63 lot 1c — preset « arrêtées depuis longtemps » : instant du DERNIER arrêt
  // par ligne (tâches timeline qmstop/pctstop/qmshutdown, PUR lastStopAtMs) —
  // fetch SEULEMENT quand le preset est actif (N appels = VMs arrêtées, plafonné
  // 50), échec silencieux (inconnu = exclue du preset, jamais supposé).
  const [stopMap, setStopMap] = useState<Map<string, number | null> | null>(null);
  const stoppedKeysKey = useMemo(
    () =>
      rows
        .filter((r) => r.vm.status === 'stopped')
        .map((r) => `${r.endpointId}/${r.vm.vmid}`)
        .sort()
        .join(','),
    [rows],
  );
  useEffect(() => {
    if (preset !== 'stopped-long') {
      setStopMap(null);
      return;
    }
    let on = true;
    const capped = stoppedKeysKey ? stoppedKeysKey.split(',').slice(0, 50) : [];
    void Promise.allSettled(
      capped.map((key) => {
        const sep = key.indexOf('/');
        return fetchTimeline({ endpoint: key.slice(0, sep), vmid: key.slice(sep + 1), limit: 50 })
          .then((r) => lastStopAtMs(r.events))
          .catch(() => null);
      }),
    ).then((res) => {
      if (!on) return;
      const m = new Map<string, number | null>();
      capped.forEach((key, i) => {
        const r = res[i];
        m.set(key, r != null && r.status === 'fulfilled' ? r.value : null);
      });
      setStopMap(m);
    });
    return () => {
      on = false;
    };
  }, [preset, stoppedKeysKey]);

  /** Dernier arrêt connu d'une ligne (epoch MS) — undefined = inconnu. */
  const stopAtMs = useMemo(
    () => (r: { endpointId: string; vm: VmSummary }) => stopMap?.get(`${r.endpointId}/${r.vm.vmid}`),
    [stopMap],
  );

  // 19.1 (V2) : filtre + tri DIRECTEMENT sur les lignes `{ vm, endpointId }` —
  // plus de jointure par vmid (`byVmid`), qui écrasait les doublons inter-clusters.
  // VMS-B : pré-filtre nœud (identité COMPLÈTE endpoint/nœud — deux clusters
  // peuvent partager un nom de nœud) puis filtre shared (cluster + statut +
  // type + recherche étendue), puis tri.
  // VMS-D2 : le PRESET (le cas échéant) filtre AVANT les filtres partagés — un
  // preset est un périmètre, pas un filtre URL. Les presets backup n'agissent
  // QU'APRÈS la première réponse /api/backups (backupMap !== null) — sinon
  // liste vide trompeuse le temps d'une requête.
  const sorted = useMemo(() => {
    let base = rows;
    if (nodefSel) {
      const sep = nodefSel.indexOf('/');
      if (sep > 0) {
        const epId = nodefSel.slice(0, sep);
        const nodeName = nodefSel.slice(sep + 1);
        base = base.filter((r) => r.endpointId === epId && r.vm.node === nodeName);
      }
    }
    const backupPreset = preset === 'no-backup' || preset === 'backup-old';
    // 63 lot 1c — le preset « arrêtées depuis longtemps » n'agit qu'après la
    // première réponse timeline (stopMap !== null) — sinon liste vide trompeuse.
    if (preset && (backupMap !== null || !backupPreset) && (preset !== 'stopped-long' || stopMap !== null)) {
      const nowSec = Math.floor(Date.now() / 1000);
      base = applyVmPreset(base, preset, backupAt, nowSec, stopAtMs);
    }
    const filtered = filterVmRowsWithEp(
      base,
      query,
      {
        ...DEFAULT_VM_FILTER,
        cluster: clusterSel || 'all',
        status: (statusSel || 'all') as typeof DEFAULT_VM_FILTER.status,
        type: (typeSel || 'all') as typeof DEFAULT_VM_FILTER.type,
      },
    );
    // VMS-D1 — « lastBackup » n'est PAS une clé du snapshot (donnée /api/backups)
    // → tri dédié (nulls last) ; les autres clés passent par le cœur shared.
    return sortKey === 'lastBackup'
      ? sortVmRowsByBackup(filtered, sortDir, backupAt)
      : sortVmRowsWithEp(filtered, sortKey, sortDir);
  }, [rows, nodefSel, preset, backupMap, backupAt, stopMap, stopAtMs, query, clusterSel, statusSel, typeSel, sortKey, sortDir]);

  const running = sorted.filter((r) => r.vm.status === 'running').length;
  const stopped = sorted.length - running;

  // VMS-D1 — colonnes effectives (ordre d'affichage, `name` en 1ʳᵉ).
  const effectiveCols = useMemo(() => normalizeColumns(columns, showCluster), [columns, showCluster]);

  // VMS-B (B1) — regroupement optionnel + repli local par groupe (transitoire).
  const mode = groupSel === 'cluster' || groupSel === 'node' ? groupSel : 'none';
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const toggleGroup = (key: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  // Corps aplati : en-têtes de groupe (mode ≠ none) + lignes VM indexées (la
  // pagination compte les VMs, pas les en-têtes). Un groupe PLIÉ ne contribue
  // aucune ligne mais son en-tête reste visible (ré-ancre pour le déplier).
  const items = useMemo<DisplayItem[]>(() => {
    const groups = groupVmRowsWithEp(sorted, mode);
    const out: DisplayItem[] = [];
    let vmIdx = 0;
    for (const g of groups) {
      const isCollapsed = mode !== 'none' && collapsed.has(g.key);
      const gStart = vmIdx;
      const label =
        mode === 'cluster'
          ? clusterLabel(g.key)
          : mode === 'node'
            ? g.key.slice(g.key.indexOf('/') + 1)
            : '';
      if (mode !== 'none') {
        out.push({ kind: 'header', gkey: g.key, label, running: g.runningCount, total: g.rows.length, collapsed: isCollapsed, gStart, gEnd: gStart + (isCollapsed ? 0 : g.rows.length) });
      }
      if (!isCollapsed) {
        for (const row of g.rows) out.push({ kind: 'row', row, vmIdx: vmIdx++ });
      }
    }
    return out;
  }, [sorted, mode, collapsed, clusterLabel]);

  const totalVms = useMemo(() => items.reduce((s, it) => s + (it.kind === 'row' ? 1 : 0), 0), [items]);

  // VMS-B (B2) — pagination transitoire (50/100/250/tout) ; reset à page 1 à
  // chaque changement de filtre / tri / recherche ; clamp si le périmètre rétrécit.
  const [page, setPage] = useState(0);
  const [pageSizeStr, setPageSizeStr] = useState('100');
  useEffect(() => {
    setPage(0);
  }, [query, statusSel, typeSel, clusterSel, nodefSel, groupSel, sortKey, sortDir]);
  const count = pageSizeStr === '0' ? Math.max(totalVms, 1) : Number(pageSizeStr);
  const maxPage = count >= totalVms ? 0 : Math.ceil(totalVms / count) - 1;
  const curPage = Math.min(page, maxPage);
  const start = curPage * count;
  const end = start + count;

  // Fenêtre courante : lignes dans [start, end) + en-têtes — ceux des groupes
  // PLIÉS (toujours) et ceux des groupes ouverts dont des lignes tombent dans
  // la fenêtre (y compris quand la fenêtre commence en milieu de groupe).
  const visible = useMemo(
    () =>
      items.filter((it) =>
        it.kind === 'row'
          ? it.vmIdx >= start && it.vmIdx < end
          : it.collapsed || (it.gEnd > it.gStart && it.gStart < end && it.gEnd > start),
      ),
    [items, start, end],
  );

  const colCount = effectiveCols.length + (selectable ? 1 : 0);

  // --- VMS-D1 — sélecteur de colonnes (panneau ancré, persisté par la page) ---
  const [colsPanel, setColsPanel] = useState(false);
  const [colsBtn, setColsBtn] = useState<HTMLButtonElement | null>(null);
  const toggleColumn = (id: string, on: boolean) => {
    if (!onColumnsChange) return;
    let list = effectiveCols.filter((x) => x !== id);
    if (on) {
      // Réinsertion à la POSITION CATALOGUE (entre les colonnes voisines) —
      // l'ordre personnalisé existant n'est pas remodelé.
      const idx = COL_INDEX.get(id) ?? 0;
      let pos = list.length;
      for (let i = 0; i < list.length; i++) {
        if ((COL_INDEX.get(list[i]!) ?? 0) > idx) {
          pos = i;
          break;
        }
      }
      list.splice(pos, 0, id);
    }
    onColumnsChange(list);
  };
  const moveColumn = (id: string, dir: -1 | 1) => {
    if (!onColumnsChange) return;
    const list = [...effectiveCols];
    const i = list.indexOf(id);
    const j = i + dir;
    if (i < 1 || j < 1 || j >= list.length) return; // `name` (index 0) est fixe
    [list[i], list[j]] = [list[j]!, list[i]!];
    onColumnsChange(list);
  };

  // --- VMS-D2 — enregistrer une vue (panneau ancré) + supprimer (2 temps) ---
  const [savePanel, setSavePanel] = useState(false);
  const [saveBtn, setSaveBtn] = useState<HTMLButtonElement | null>(null);
  const [saveName, setSaveName] = useState('');
  const [confirmDel, setConfirmDel] = useState(false);
  useEffect(() => {
    setConfirmDel(false);
  }, [activeView]);
  const submitSave = () => {
    const name = saveName.trim();
    if (!name || !onSaveView) return;
    onSaveView(name);
    setSaveName('');
    setSavePanel(false);
  };

  // --- VMS-D3 — export CSV / JSON de la liste FILTRÉE (colonnes affichées) ---
  const doExport = (fmt: 'csv' | 'json') => {
    const cols = effectiveCols;
    const ctxFor = (r: VmRow): VmCellCtx => ({
      t: (key, opts) => t(key, opts),
      lang: i18n.language,
      clusterLabel: clusterLabel(r.endpointId),
      lastBackupAtSec: backupMap?.get(`${r.endpointId}/${r.vm.vmid}`),
    });
    if (fmt === 'csv') {
      const header = cols.map((id) => t(COL_DEF.get(id)!.labelKey));
      const body = sorted.map((r) => cols.map((id) => vmCellText(id, r.vm, ctxFor(r))));
      downloadText(
        vmExportToCsv(header, body, i18n.language === 'en' ? 'en' : 'fr'),
        datedFilename('vms', 'csv'),
        'text/csv;charset=utf-8',
      );
    } else {
      const body = sorted.map((r) => {
        const c = ctxFor(r);
        const o: Record<string, string | number | null> = {};
        for (const id of cols) o[id] = vmCellText(id, r.vm, c);
        return o;
      });
      const json = vmExportToJson(
        {
          exportedAt: new Date().toISOString(),
          scope: exportScope ?? '',
          filters: {
            q: query,
            status: statusSel || 'all',
            type: typeSel || 'all',
            cluster: clusterSel || 'all',
            nodef: nodefSel,
            group: mode,
            sort: sortKey,
            dir: sortDir,
            ...(activeView ? { view: activeView } : {}),
          },
        },
        cols,
        body,
      );
      downloadText(json, datedFilename('vms', 'json'), 'application/json');
    }
  };

  // En-tête de colonne — VMS-D1 : `SortableHead` (aria-sort + clavier) pour les
  // colonnes triables, `<th>` nu pour Cluster (pas de clé de tri snapshot).
  const headCell = (col: (typeof VM_TABLE_COLUMNS)[number]) => {
    const hint =
      col.id === 'lastBackup' ? t('vm.col.lastBackup.hint') : col.id === 'psiWorst' ? t('vm.col.psiWorst.hint') : undefined;
    if (!col.sortKey) {
      return (
        <TableHead key={col.id} title={hint} className="whitespace-nowrap">
          {t(col.labelKey)}
        </TableHead>
      );
    }
    return (
      <SortableHead
        key={col.id}
        label={t(col.labelKey)}
        title={hint}
        sortKey={col.sortKey}
        sort={{ key: sortKey, dir: sortDir }}
        onSort={(k) => onSortChange(k, sortKey === k && sortDir === 'asc' ? 'desc' : 'asc')}
        className={cn('whitespace-nowrap', VM_RIGHT_ALIGNED_COLUMNS.has(col.id) && 'text-right [&_button]:justify-end')}
      />
    );
  };

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <select
          value={statusSel}
          onChange={(e) => onStatusChange(e.target.value)}
          aria-label={t('vm.filter.status')}
          className="max-w-[160px] rounded-md border bg-card px-2 py-1.5 text-xs font-medium text-foreground"
        >
          <option value="">{t('vm.filter.status')} : {t('vm.all')}</option>
          <option value="running">{t('vm.status.running')}</option>
          <option value="paused">{t('vm.status.paused')}</option>
          <option value="stopped">{t('vm.status.stopped')}</option>
        </select>

        <select
          value={typeSel}
          onChange={(e) => onTypeChange(e.target.value)}
          aria-label={t('vm.filter.type')}
          className="max-w-[160px] rounded-md border bg-card px-2 py-1.5 text-xs font-medium text-foreground"
        >
          <option value="">{t('vm.filter.type')} : {t('vm.all')}</option>
          <option value="qemu">VM</option>
          <option value="lxc">LXC</option>
        </select>

        {/* VMS-B (B1) — filtres cluster / nœud (le nœud porte l'identité COMPLÈTE
            endpoint/nœud : deux clusters peuvent partager un nom de nœud).
            Dropdowns masqués quand le handler est absent (tableau détail nœud). */}
        {onClusterChange && clusters.length > 1 && (
          <select
            value={clusterSel}
            onChange={(e) => onClusterChange(e.target.value)}
            aria-label={t('vm.filter.cluster')}
            className="max-w-[160px] rounded-md border bg-card px-2 py-1.5 text-xs font-medium text-foreground"
          >
            <option value="">{t('vm.filter.cluster')} : {t('vm.all')}</option>
            {clusters.map((c) => (
              <option key={c.id} value={c.id}>{c.name}</option>
            ))}
          </select>
        )}

        {onNodefChange && nodeOptions.length > 0 && (
          <select
            value={nodefSel}
            onChange={(e) => onNodefChange(e.target.value)}
            aria-label={t('vm.filter.node')}
            className="max-w-[160px] rounded-md border bg-card px-2 py-1.5 text-xs font-medium text-foreground"
          >
            <option value="">{t('vm.filter.node')} : {t('vm.all')}</option>
            {clusters.length > 1 ? (
              clusters.map((c) => {
                const opts = nodeOptions.filter((o) => o.epId === c.id);
                if (opts.length === 0) return null;
                return (
                  <optgroup key={c.id} label={c.name}>
                    {opts.map((o) => (
                      <option key={`${o.epId}/${o.node}`} value={`${o.epId}/${o.node}`}>{o.node}</option>
                    ))}
                  </optgroup>
                );
              })
            ) : (
              nodeOptions.map((o) => (
                <option key={`${o.epId}/${o.node}`} value={`${o.epId}/${o.node}`}>{o.node}</option>
              ))
            )}
          </select>
        )}

        {/* VMS-B (B1) — regroupement optionnel du tableau. */}
        {onGroupChange && (
          <select
            value={mode}
            onChange={(e) => onGroupChange(e.target.value)}
            aria-label={t('vm.group.label')}
            className="max-w-[170px] rounded-md border bg-card px-2 py-1.5 text-xs font-medium text-foreground"
          >
            <option value="none">{t('vm.group.label')} : {t('vm.group.none')}</option>
            <option value="cluster">{t('vm.group.cluster')}</option>
            <option value="node">{t('vm.group.node')}</option>
          </select>
        )}

        {/* VMS-D2 — vues : presets + vues perso (l'URL ?view= reste la source —
            la page résout / écrit le paramètre). */}
        {onApplyView && (
          <select
            value={activeView}
            onChange={(e) => onApplyView(e.target.value)}
            aria-label={t('vm.views')}
            className="max-w-[180px] rounded-md border bg-card px-2 py-1.5 text-xs font-medium text-foreground"
          >
            <option value="">{t('vm.views.manual')}</option>
            <optgroup label={t('vm.views.presets')}>
              {VM_PRESET_VIEWS.map((p) => (
                <option key={p.id} value={p.id}>{t(p.labelKey)}</option>
              ))}
            </optgroup>
            {(views?.length ?? 0) > 0 && (
              <optgroup label={t('vm.views.mine')}>
                {views!.map((v) => (
                  <option key={v.name} value={v.name}>{v.name}</option>
                ))}
              </optgroup>
            )}
          </select>
        )}

        {/* VMS-D2 — supprimer la vue active (PAS un preset) : confirmation en
            2 temps (clic → « Confirmer ? »), réinitialisée au changement de vue. */}
        {onApplyView && activeView && !isVmPresetId(activeView) && onDeleteView && (
          <Button
            variant="outline"
            size="md"
            className={cn(confirmDel && 'border-crit text-crit')}
            onClick={() => {
              if (confirmDel) {
                onDeleteView(activeView);
                setConfirmDel(false);
              } else {
                setConfirmDel(true);
              }
            }}
            aria-label={t('vm.views.delete')}
            title={t('vm.views.delete')}
          >
            <Trash2 className="h-3.5 w-3.5" />
            {confirmDel && t('vm.views.confirmDelete')}
          </Button>
        )}

        {/* VMS-D2 — enregistrer la vue courante (filtres + colonnes + tri). */}
        {onSaveView && (
          <>
            <Button
              ref={setSaveBtn}
              variant={savePanel ? 'default' : 'outline'}
              size="md"
              aria-expanded={savePanel}
              onClick={() => setSavePanel((o) => !o)}
            >
              <Save className="h-3.5 w-3.5" />
              {t('vm.views.save')}
            </Button>
            <AnchoredPanel open={savePanel} anchorEl={saveBtn} onClose={() => setSavePanel(false)} width={300} label={t('vm.views.save')}>
              <div className="space-y-2 p-1">
                <div className="text-[11px] leading-relaxed text-muted-foreground">{t('vm.views.saveHint')}</div>
                <Input
                  value={saveName}
                  onChange={(e) => setSaveName(e.target.value)}
                  placeholder={t('vm.views.name')}
                  aria-label={t('vm.views.name')}
                  maxLength={64}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') submitSave();
                  }}
                />
                <div className="flex justify-end gap-2">
                  <Button variant="ghost" size="sm" onClick={() => setSavePanel(false)}>
                    {t('vm.views.cancel')}
                  </Button>
                  <Button size="sm" disabled={saveName.trim().length === 0} onClick={submitSave}>
                    {t('vm.views.save')}
                  </Button>
                </div>
              </div>
            </AnchoredPanel>
          </>
        )}

        {/* VMS-D1 — sélecteur de colonnes (masquer / réordonner — persisté). */}
        {onColumnsChange && (
          <>
            <Button
              ref={setColsBtn}
              variant={colsPanel ? 'default' : 'outline'}
              size="md"
              aria-expanded={colsPanel}
              onClick={() => setColsPanel((o) => !o)}
            >
              <Columns3 className="h-3.5 w-3.5" />
              {t('vm.columns')}
              <span className="tabular-nums">({effectiveCols.length})</span>
            </Button>
            <AnchoredPanel open={colsPanel} anchorEl={colsBtn} onClose={() => setColsPanel(false)} width={280} label={t('vm.columns')} align="end">
              <div className="max-h-[60vh] space-y-0.5 overflow-y-auto">
                {VM_TABLE_COLUMNS.filter((c) => !c.fixed).map((c) => {
                  const on = effectiveCols.includes(c.id);
                  const idx = effectiveCols.indexOf(c.id);
                  return (
                    <div key={c.id} className="flex items-center gap-1 rounded px-1 py-0.5 hover:bg-muted/50">
                      <label className="flex flex-1 cursor-pointer items-center gap-2 text-xs text-foreground">
                        <input type="checkbox" checked={on} onChange={(e) => toggleColumn(c.id, e.target.checked)} />
                        {t(c.labelKey)}
                      </label>
                      <button
                        type="button"
                        aria-label={t('vm.columns.moveUp')}
                        disabled={!on || idx <= 1}
                        onClick={() => moveColumn(c.id, -1)}
                        className="rounded p-0.5 text-muted-foreground hover:text-foreground disabled:opacity-30"
                      >
                        <ArrowUp className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        aria-label={t('vm.columns.moveDown')}
                        disabled={!on || idx < 0 || idx >= effectiveCols.length - 1}
                        onClick={() => moveColumn(c.id, 1)}
                        className="rounded p-0.5 text-muted-foreground hover:text-foreground disabled:opacity-30"
                      >
                        <ArrowDown className="h-3 w-3" />
                      </button>
                    </div>
                  );
                })}
                <div className="border-t pt-1">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      onColumnsChange(vmTableDefaultColumns(showCluster));
                      setColsPanel(false);
                    }}
                  >
                    {t('vm.columns.reset')}
                  </Button>
                </div>
              </div>
            </AnchoredPanel>
          </>
        )}

        {/* VMS-D3 — export CSV / JSON de la liste FILTRÉE (toutes pages),
            colonnes affichées, valeurs WYSIWYG (noms datés — lib/download). */}
        <Button variant="outline" size="md" onClick={() => doExport('csv')} aria-label={t('vm.export.csv')} title={t('vm.export.csv')}>
          <Download className="h-3.5 w-3.5" />
          {t('vm.export.csv')}
        </Button>
        <Button variant="outline" size="md" onClick={() => doExport('json')} aria-label={t('vm.export.json')} title={t('vm.export.json')}>
          <Download className="h-3.5 w-3.5" />
          {t('vm.export.json')}
        </Button>

        <div className="relative min-w-[200px] flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <input
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            placeholder={t('vm.search.placeholder')}
            title={t('vm.search.help')}
            aria-label={t('vm.search.placeholder')}
            className="w-full rounded-md border bg-background py-1.5 pl-8 pr-2.5 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
          />
        </div>

        <span className="text-[11px] tabular-nums text-muted-foreground">
          {t('vm.stats', { running, stopped, total: sorted.length })}
        </span>
      </div>

      <div className="overflow-x-auto rounded-xl border bg-card">
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              {selectable && <TableHead className="w-8" aria-label={t('vm.compare.column')} />}
              {effectiveCols.map((id) => headCell(COL_DEF.get(id)!))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {totalVms === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={colCount} className="py-10 text-center text-xs text-muted-foreground">
                  {t('vm.empty')}
                </TableCell>
              </TableRow>
            ) : (
              visible.map((it) =>
                it.kind === 'header' ? (
                  <TableRow key={`g:${it.gkey}`} className="bg-muted/30 hover:bg-muted/50">
                    <TableCell colSpan={colCount} className="py-1">
                      <button
                        type="button"
                        onClick={() => toggleGroup(it.gkey)}
                        aria-expanded={!it.collapsed}
                        className="flex w-full items-center gap-1.5 text-left text-xs font-semibold text-foreground"
                      >
                        {it.collapsed ? <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" /> : <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />}
                        <span className="min-w-0 flex-1 truncate">{it.label}</span>
                        <span className="shrink-0 font-normal text-muted-foreground">
                          {t('vm.group.subtotal', { running: it.running, total: it.total })}
                        </span>
                      </button>
                    </TableCell>
                  </TableRow>
                ) : (
                  <VmRowItem
                    key={`${it.row.endpointId}/${it.row.vm.vmid}`}
                    row={it.row}
                    selected={selectedVm != null && selectedVm.endpointId === it.row.endpointId && selectedVm.vmid === it.row.vm.vmid}
                    cols={effectiveCols}
                    clusterLabel={clusterLabel}
                    backupMap={backupMap}
                    rowRef={selectedVm != null && selectedVm.endpointId === it.row.endpointId && selectedVm.vmid === it.row.vm.vmid ? selectedRowRef : undefined}
                    onSelect={onSelectVm}
                    selectable={selectable}
                    checked={selectable ? selectedIds?.includes(`${it.row.endpointId}/${it.row.vm.vmid}`) ?? false : false}
                    onToggle={onToggleSelect}
                  />
                ),
              )
            )}
          </TableBody>
        </Table>
      </div>

      {/* VMS-B (B2) — pagination : compteur « 1–100 sur N » + taille + précédent/suivant. */}
      {totalVms > 0 && (
        <div className="flex flex-wrap items-center justify-end gap-2 text-xs text-muted-foreground">
          <label className="flex items-center gap-1.5">
            {t('vm.page.size')}
            <select
              value={pageSizeStr}
              onChange={(e) => {
                setPageSizeStr(e.target.value);
                setPage(0);
              }}
              aria-label={t('vm.page.size')}
              className="rounded-md border bg-card px-1.5 py-1 text-xs font-medium text-foreground"
            >
              <option value="50">50</option>
              <option value="100">100</option>
              <option value="250">250</option>
              <option value="0">{t('vm.page.all')}</option>
            </select>
          </label>
          <span className="tabular-nums">
            {t('vm.page.range', { from: start + 1, to: Math.min(end, totalVms), total: totalVms })}
          </span>
          <Button variant="outline" size="sm" disabled={curPage <= 0} onClick={() => setPage(curPage - 1)} aria-label={t('vm.page.prev')}>
            <ChevronLeft className="h-3.5 w-3.5" />
          </Button>
          <Button variant="outline" size="sm" disabled={curPage >= maxPage} onClick={() => setPage(curPage + 1)} aria-label={t('vm.page.next')}>
            <ChevronRight className="h-3.5 w-3.5" />
          </Button>
        </div>
      )}
    </div>
  );
}