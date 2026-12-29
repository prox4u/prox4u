import { useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import {
  fetchWhatIf,
  fetchWhatIfCriticalityAdmin,
  fetchWhatIfElements,
  fetchWhatIfSpof,
  putWhatIfCriticalityAdmin,
  type WhatIfElementsResponse,
  type WhatIfSimResponse,
  type WhatIfSpofResponse,
} from '../../../core/api/apiClient';
import { useMulti } from '../../../core/data/use-endpoint';
import { useAuth } from '../../../store/auth';
import { Badge } from '../../../components/ui/badge';
import { Button } from '../../../components/ui/button';
import { Card, CardContent } from '../../../components/ui/card';
import { Input, Select } from '../../../components/ui/input';
import { SortableHead, toggleSort, type SortState } from '../../../components/ui/sortable-head';
import { VersionBadge } from '../../../components/ui/version-badge';
import { AlertTriangle, Download, RefreshCw, Search, ShieldAlert } from 'lucide-react';
import { vmLink, nodeLink, whatIfElementId, whatIfWhySteps, type WhatIfOutcome, type WhatIfOutcomeKind, type WhatIfScenario, vmExportToCsv, toSpreadsheetML, toPdfDocument } from '@prox4u/shared';
import { formatBytes } from '../../../lib/utils';
import { datedFilename, downloadText } from '../../../lib/download';
import { ResilienceSection } from './resilience-section';
// 61 WIF-F1 (plan 61) — hypothèses nommées (avant/après sans toucher PVE).
import { HypothesesSection } from './hypotheses-section';
// 61 WIF-F2 (plan 61) — évolution quotidienne de résilience (keep 90 j).
import { HistorySection } from './history-section';
// 61 WIF-F3 (plan 61) — vue Synthèse tous clusters.
import { SynthesisSection } from './synthesis-section';

// W2 (plan 29) : le scénario PBS est RETIRÉ de la page (le moteur le simulait
// comme un datastore de disques — « aucun impact » permanent) ; il sera réécrit
// au chantier D (perte des sauvegardes). `pbs_failure` reste exploitable en API.
const SCENARIOS: WhatIfScenario[] = ['storage_failure', 'network_failure', 'node_failure', 'physical_network', 'backup_failure'];

// WIF-E3 (plan 45) — groupes du sélecteur d'élément réseau physique (même
// ordre que le sélecteur d'incident de /topology).
const ELEMENT_GROUPS = ['sw', 'iswitch', 'bond', 'nic'] as const;

/** WIF-E1 (plan 45) — teinte du badge de verdict PRA (panne de nœud). */
const ABSORPTION_TONE = { absorbed: 'ok', partial: 'warn', no: 'crit', na: 'default' } as const;

const KIND_CLASS: Record<string, string> = {
  down: 'text-crit border-crit/40 bg-crit/10',
  degraded: 'text-warn border-warn/40 bg-warn/10',
  restarted: 'text-warn border-warn/40 bg-warn/10',
  moved: 'text-ok border-ok/40 bg-ok/10',
  unknown: 'text-muted-foreground border-border bg-muted/20',
  // WIF-D (plan 46) — perte de protection : la VM tourne, la gravité porte sur
  // le RPO/RTO (détail dans le bandeau verdict + la raison).
  'protection-lost': 'text-warn border-warn/40 bg-warn/10',
  // W4 (plan 63 lot 2) — bascule manuelle du réplica : la VM est injoignable
  // jusqu'à la promotion manuelle (gravité > protection perdue).
  'manual-recovery': 'text-warn border-warn/40 bg-warn/10',
};

const ASSERTION_CLASS: Record<string, string> = {
  known: 'text-ok border-ok/40',
  calculated: 'text-primary border-primary/40',
  assumed: 'text-muted-foreground border-border',
};

/** Ordre d'impact des outcomes pour le tri (le plus grave d'abord). */
const KIND_ORDER: Record<WhatIfOutcomeKind, number> = {
  down: 0,
  unknown: 1,
  'manual-recovery': 2, // W4 (plan 63 lot 2) — entre `unknown` et `protection-lost`.
  'protection-lost': 3, // WIF-D (plan 46) — entre `manual-recovery` et `degraded`.
  degraded: 4,
  restarted: 5,
  moved: 6,
};

/** Top N du classement avant « voir tout » (W9.5). */
const RANKING_TOP_N = 10;

type WhatIfSortKey = 'vm' | 'node' | 'kind' | 'criticality';
type RankingKind = '' | 'storage' | 'bridge' | 'network' | 'backup';
type RankingSort = 'score' | 'affected' | 'name';

function fmtDateTime(tms: number | null | undefined): string {
  if (tms == null) return '—';
  return new Date(tms).toLocaleString(undefined, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

/**
 * Simulateur What-if / SPOF v2 — WIF-B (plan 32, phase 4 ; spec plan 10 W8+W9).
 *
 * W9 : état dans l'URL (`?ep/scenario/element/vlan`), bug `loading` v1 corrigé
 * (jamais bloqué sans élément), tableau des outcomes triable (`SortableHead`,
 * en-têtes `scope`) + filtres outcome + recherche, liens VM (`vmLink`),
 * « pourquoi ce résultat » au survol (règles du moteur dans l'ordre —
 * `whatIfWhySteps`), classement avec filtre par type / VLAN / top N « voir
 * tout », scénarios `aria-pressed`, édition de la criticité depuis la page
 * (admin — clic sur le facteur, PUT shape complète + audit HMAC).
 *
 * W8 : vue **tous clusters** (`?ep=all` — classement fusionné, colonne
 * cluster, clic → ouvre le cluster + l'élément), criticité par cluster
 * (surcharges `endpoint/vmid` + joker + legacy migré, `poolWeights`,
 * `clusterTagWeights` — résolues serveur), `?refresh=1` (cache topologie
 * invalidé), date de collecte affichée (`collectedAt`).
 */
export function WhatIfPage() {
  const { t, i18n } = useTranslation();
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';
  // useMulti() + useMemo : la dérivation `?? []` DOIT vivre hors du sélecteur
  // zustand (nouvelle référence = boucle de rendu infinie — React #185).
  const multi = useMulti();
  const endpoints = useMemo(() => multi?.endpoints ?? [], [multi]);

  // --- État dans l'URL (W9.2 — vue partageable) --------------------------------
  const [sp, setSp] = useSearchParams();
  const epParam = sp.get('ep') ?? '';
  const scenarioParam = sp.get('scenario') ?? '';
  const elementParam = sp.get('element') ?? '';
  const vlanParam = sp.get('vlan') ?? '';
  const scenario: WhatIfScenario =
    scenarioParam === 'network_failure' ||
    scenarioParam === 'node_failure' ||
    scenarioParam === 'physical_network' ||
    scenarioParam === 'backup_failure'
      ? scenarioParam
      : 'storage_failure';
  const isAll = epParam === 'all';
  const target = isAll || endpoints.some((e) => e.id === epParam) ? epParam : endpoints[0]?.id ?? '';
  const vlan = vlanParam !== '' && Number.isFinite(Number(vlanParam)) ? Number(vlanParam) : null;

  const [elements, setElements] = useState<WhatIfElementsResponse | null>(null);
  const [sim, setSim] = useState<WhatIfSimResponse | null>(null);
  const [spof, setSpof] = useState<WhatIfSpofResponse | null>(null);
  // W9.1 : `simLoading` ne passe JAMAIS en bloqué sans requête en vol (le bug
  // v1 venait d'un `loading` initialisé à true jamais remis à false sans élément).
  const [simLoading, setSimLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [critMsg, setCritMsg] = useState<{ ok: boolean; text: string } | null>(null);

  // --- État local transitoire (recherche, tri, filtres, classement) ------------
  const [q, setQ] = useState('');
  const [kindFilter, setKindFilter] = useState<WhatIfOutcomeKind | ''>('');
  const [sort, setSort] = useState<SortState<WhatIfSortKey> | null>(null);
  // WIF-C (plan 45) — signal de rafraîchissement de la section Résilience
  // (incémenté par `refreshAll` ; la section rechargera en refresh=1).
  const [resRefreshKey, setResRefreshKey] = useState(0);
  const [rankingKind, setRankingKind] = useState<RankingKind>('');
  const [rankingSort, setRankingSort] = useState<RankingSort>('score');
  const [showAllRanking, setShowAllRanking] = useState(false);
  const [editing, setEditing] = useState<{ vmid: number; endpointId: string; value: string } | null>(null);

  /** Patche l'URL (replace — pas de spam d'historique). */
  const patch = useCallback(
    (p: Record<string, string>) => {
      const next = new URLSearchParams(sp);
      for (const [k, v] of Object.entries(p)) {
        if (v === '') next.delete(k);
        else next.set(k, v);
      }
      setSp(next, { replace: true });
    },
    [sp, setSp],
  );

  // --- Chargements (refresh = cache topologie invalidé — W8.4) ------------------
  const loadElements = useCallback(
    async (refresh = false) => {
      if (!target || isAll) {
        setElements(null);
        return;
      }
      try {
        setElements(await fetchWhatIfElements(target, scenario, refresh));
      } catch (e) {
        setError((e as Error).message);
        setElements(null);
      }
    },
    [target, isAll, scenario],
  );

  const loadSpof = useCallback(
    async (refresh = false) => {
      if (!target) {
        setSpof(null);
        return;
      }
      try {
        // W9.5 : la VLAN taguée restreint le CLASSEMENT réseau (comme la simulation).
        setSpof(await fetchWhatIfSpof(target, scenario, { ...(scenario === 'network_failure' && vlan != null ? { vlan } : {}), refresh }));
      } catch {
        setSpof(null);
      }
    },
    [target, scenario, vlan],
  );

  const loadSim = useCallback(
    async (refresh = false) => {
      if (!target || isAll || !elementParam) {
        setSim(null);
        return;
      }
      setSimLoading(true);
      setError(null);
      try {
        setSim(await fetchWhatIf(target, scenario, elementParam, scenario === 'network_failure' ? vlan : null, refresh));
      } catch (e) {
        setError((e as Error).message);
        setSim(null);
      } finally {
        setSimLoading(false);
      }
    },
    [target, isAll, scenario, elementParam, vlan],
  );

  useEffect(() => {
    void loadElements();
    void loadSpof();
  }, [loadElements, loadSpof]);

  useEffect(() => {
    void loadSim();
  }, [loadSim]);

  // Sélection d'un élément par défaut (miroir v1) — écrite dans l'URL une fois.
  useEffect(() => {
    if (isAll || elements == null) return;
    const ids = elements.elements.map((e) => whatIfElementId(e));
    if (elementParam === '' && ids.length > 0) patch({ element: ids[0]! });
    else if (elementParam !== '' && !ids.includes(elementParam)) patch({ element: '' });
  }, [elements, isAll, elementParam, patch]);

  const refreshAll = () => {
    setCritMsg(null);
    void loadElements(true);
    void loadSpof(true);
    void loadSim(true);
    // WIF-C (plan 45) — la section Résilience a son propre fetch : on lui
    // envoie un signal de rafraîchissement (elle rechargera en `refresh=1`).
    setResRefreshKey((k) => k + 1);
  };

  // WIF-D (plan 46) — groupes du sélecteur d'élément : familles connues (WIF-E3)
  // d'abord, puis groupes inconnus (nom de serveur PBS) dans l'ordre d'apparition.
  const elementGroups = useMemo(() => {
    const present = [...new Set((elements?.elements ?? []).map((el) => el.group).filter((g): g is string => g != null))];
    const known = ELEMENT_GROUPS.filter((g) => present.includes(g));
    const extra = present.filter((g) => !(ELEMENT_GROUPS as readonly string[]).includes(g));
    return [...known, ...extra];
  }, [elements]);

  // --- Outcomes : filtres + tri (W9.3) -------------------------------------------
  const outcomes = sim?.outcomes ?? [];
  const kindCounts = useMemo(() => {
    const c = {} as Record<WhatIfOutcomeKind, number>;
    for (const o of outcomes) c[o.kind] = (c[o.kind] ?? 0) + 1;
    return c;
  }, [outcomes]);

  const filteredOutcomes = useMemo(() => {
    const ql = q.trim().toLowerCase();
    return outcomes.filter(
      (o) =>
        (kindFilter === '' || o.kind === kindFilter) &&
        (ql === '' || o.name.toLowerCase().includes(ql) || String(o.vmid).includes(ql) || o.node.toLowerCase().includes(ql) || t(`whatif.reason.${o.reason}`).toLowerCase().includes(ql)),
    );
  }, [outcomes, kindFilter, q, t]);

  const sortedOutcomes = useMemo(() => {
    if (sort == null) return filteredOutcomes; // ordre du moteur (score décroissant)
    const cmp = (a: WhatIfOutcome, b: WhatIfOutcome): number => {
      if (sort.key === 'vm') return a.name.localeCompare(b.name) || a.vmid - b.vmid;
      if (sort.key === 'node') return a.node.localeCompare(b.node) || a.vmid - b.vmid;
      if (sort.key === 'kind') return KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.vmid - b.vmid;
      return b.criticality - a.criticality || a.vmid - b.vmid;
    };
    const r = [...filteredOutcomes].sort(cmp);
    return sort.dir === 'asc' ? r : r.reverse();
  }, [filteredOutcomes, sort]);

  const onSort = (key: WhatIfSortKey) => setSort((s) => toggleSort(s ?? { key: 'vm', dir: 'asc' }, key, 'asc'));

  // --- 61 WIF-F4 (plan 61) — export des résultats (CSV/XLS/PDF, Q4/F figés) -----
  // Grille = outcomes TRITÉS/FLTRÉS affichés + en-tête d'audit (périmètre,
  // scénario, élément, date des données). Writers réemploys : vmExportToCsv
  // (58), toSpreadsheetML (60), toPdfDocument (60, texte PUR).
  const exportResults = (fmt: 'csv' | 'xls' | 'pdf') => {
    if (sortedOutcomes.length === 0) return;
    const header = ['vmid', 'name', 'node', 'kind', 'reason', 'criticality', 'assertion'];
    const rows = sortedOutcomes.map((o) => [o.vmid, o.name, o.node, o.kind, o.reason, o.criticality, o.assertion]);
    const meta = [
      `${t('whatif.export.scope')} : ${target}`,
      `${t('whatif.scenario')} : ${scenario}`,
      elementParam !== '' ? `${t('whatif.element')} : ${elementParam}` : '',
      `${t('whatif.collectedAt')} : ${collectedAt != null ? new Date(collectedAt).toLocaleString() : '—'}`,
    ].filter((x) => x !== '');
    const base = `whatif-${target}${elementParam !== '' ? `-${elementParam.replace(/[^\w.-]/g, '_')}` : ''}`;
    if (fmt === 'csv') {
      downloadText(vmExportToCsv(header, rows, 'fr'), datedFilename(base, 'csv'), 'text/csv;charset=utf-8');
    } else if (fmt === 'xls') {
      downloadText(toSpreadsheetML(header, rows.map((r) => r.map(String)), 'What-if'), datedFilename(base, 'xls'), 'application/vnd.ms-excel;charset=utf-8');
    } else {
      const lines = [...meta, '', `${header.join('\t')}`, ...rows.map((r) => r.map(String).join('\t'))];
      downloadText(toPdfDocument(`What-if — ${target} — ${scenario}`, lines), datedFilename(base, 'pdf'), 'application/pdf');
    }
  };

  /** « Pourquoi ce résultat » — règles du moteur dans l'ordre (W9.4). */
  const whyOf = (o: WhatIfOutcome): string =>
    whatIfWhySteps(o.reason)
      .map((k) => t(k))
      .join(' → ');

  // --- Classement SPOF (W9.5) -----------------------------------------------------
  const rankingResults = useMemo(() => {
    let rs = spof?.results ?? [];
    if (rankingKind !== '') rs = rs.filter((r) => r.element.kind === rankingKind);
    if (rankingSort === 'affected') return [...rs].sort((a, b) => b.affectedCount - a.affectedCount || b.spofScore - a.spofScore);
    if (rankingSort === 'name') return [...rs].sort((a, b) => whatIfElementId(a.element).localeCompare(whatIfElementId(b.element)));
    return [...rs].sort((a, b) => b.spofScore - a.spofScore || whatIfElementId(a.element).localeCompare(whatIfElementId(b.element)));
  }, [spof, rankingKind, rankingSort]);
  const shownRanking = showAllRanking ? rankingResults : rankingResults.slice(0, RANKING_TOP_N);
  const maxScore = Math.max(1, ...(spof?.results ?? []).map((r) => r.spofScore));

  /** Clic classement : vue cluster → sélectionne l'élément ; vue all → ouvre le cluster. */
  const openRankingItem = (elementId: string, epId?: string) => {
    if (isAll && epId != null) patch({ ep: epId, element: elementId });
    else patch({ element: elementId });
  };

  // --- Édition de la criticité depuis la page (admin — W9.7) ----------------------
  const saveCrit = async (vmid: number, epId: string, raw: string) => {
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0 || n > 1000) {
      setCritMsg({ ok: false, text: t('whatif.crit.badNumber') });
      return;
    }
    try {
      // PUT remplace la shape complète → on relit le fichier courant et on
      // renvoie TOUS les champs (sinon les poids existants seraient perdus).
      const res = await fetchWhatIfCriticalityAdmin();
      const file = res.file;
      const vms = { ...(file.vms ?? {}), [`${epId}/${vmid}`]: n };
      await putWhatIfCriticalityAdmin({
        tagWeights: file.tagWeights ?? res.defaults.tagWeights,
        vms,
        outcomeWeights: file.outcomeWeights ?? res.defaults.outcomeWeights,
        ...(file.clusterTagWeights != null ? { clusterTagWeights: file.clusterTagWeights } : {}),
        ...(file.poolWeights != null ? { poolWeights: file.poolWeights } : {}),
      });
      setCritMsg({ ok: true, text: t('whatif.crit.saved') });
      setEditing(null);
      void loadSim();
      void loadSpof();
    } catch (e) {
      setCritMsg({ ok: false, text: (e as Error).message });
    }
  };

  const thresholds = sim?.thresholds ?? spof?.thresholds ?? elements?.thresholds ?? null;
  const collectedAt = sim?.collectedAt ?? spof?.collectedAt ?? elements?.collectedAt ?? null;
  const endpointNames = useMemo(() => Object.fromEntries(endpoints.map((e) => [e.id, e.name])), [endpoints]);
  const filtersActive = kindFilter !== '' || q.trim() !== '';

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-lg font-semibold tracking-tight">
            <ShieldAlert className="h-5 w-5" />
            {t('whatif.title')}
            <VersionBadge pluginId="whatif_v2" />
          </h1>
          <p className="mt-1 max-w-3xl text-xs leading-relaxed text-muted-foreground">{t('whatif.hint')}</p>
          {collectedAt != null && (
            <p className="mt-1 text-xs text-muted-foreground">
              {t('whatif.collectedAt')} : {fmtDateTime(collectedAt)}
            </p>
          )}
        </div>
        <div className="flex items-center gap-2">
          {/* 61 WIF-F4 (plan 61) — export des résultats affichés. */}
          <Button variant="outline" size="md" onClick={() => exportResults('csv')} disabled={sortedOutcomes.length === 0}>
            <Download className="h-3.5 w-3.5" />
            CSV
          </Button>
          <Button variant="outline" size="md" onClick={() => exportResults('xls')} disabled={sortedOutcomes.length === 0}>
            <Download className="h-3.5 w-3.5" />
            XLS
          </Button>
          <Button variant="outline" size="md" onClick={() => exportResults('pdf')} disabled={sortedOutcomes.length === 0}>
            <Download className="h-3.5 w-3.5" />
            PDF
          </Button>
          <Button variant="outline" size="md" onClick={refreshAll} disabled={simLoading || !target}>
            <RefreshCw className={`h-3.5 w-3.5 ${simLoading ? 'animate-spin' : ''}`} />
            {t('whatif.refresh')}
          </Button>
        </div>
      </div>

      <Card>
        <CardContent className="grid grid-cols-1 gap-3 pt-4 sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <span className="text-xs text-muted-foreground">{t('whatif.endpoint')}</span>
            <Select
              value={target}
              onChange={(e) => patch({ ep: e.target.value, element: '' })}
              className="mt-1"
              aria-label={t('whatif.endpoint')}
            >
              {endpoints.map((ep) => (
                <option key={ep.id} value={ep.id}>
                  {ep.name}
                </option>
              ))}
              <option value="all">{t('whatif.allClusters')}</option>
            </Select>
          </div>
          <div>
            <span className="text-xs text-muted-foreground">{t('whatif.scenario')}</span>
            <div className="mt-1 flex flex-wrap gap-1">
              {SCENARIOS.map((s) => (
                <button
                  key={s}
                  type="button"
                  aria-pressed={scenario === s}
                  onClick={() => patch({ scenario: s === 'storage_failure' ? '' : s })}
                  className={`h-8 rounded-lg border px-2 text-xs ${scenario === s ? 'border-primary/40 bg-primary/10' : 'bg-background'}`}
                >
                  {t(`whatif.scenario.${s}`)}
                </button>
              ))}
            </div>
          </div>
          {!isAll && (
            <div>
              <span className="text-xs text-muted-foreground">{t('whatif.element')}</span>
              <Select
                value={elementParam}
                onChange={(e) => patch({ element: e.target.value })}
                className="mt-1"
                aria-label={t('whatif.element')}
              >
                <option value="">—</option>
                {(elements?.elements ?? []).length > 0 && (elements?.elements ?? []).some((el) => el.group != null) ? (
                  // WIF-E3 (plan 45) — éléments GROUPÉS (optgroup par famille, comme
                  // le sélecteur d'incident topologie). WIF-D (plan 46) — groupes
                  // généralisés : familles connues d'abord, puis groupes inconnus
                  // (nom de serveur PBS) dans l'ordre d'apparition.
                  elementGroups.map((g) => (
                    <optgroup key={g} label={i18n.exists(`whatif.elementGroup.${g}`) ? t(`whatif.elementGroup.${g}`) : g}>
                      {(elements?.elements ?? [])
                        .filter((el) => el.group === g)
                        .map((el) => (
                          <option key={whatIfElementId(el)} value={whatIfElementId(el)}>
                            {el.label ?? el.id}
                          </option>
                        ))}
                    </optgroup>
                  ))
                ) : (
                  (elements?.elements ?? []).map((el) => (
                    <option key={whatIfElementId(el)} value={whatIfElementId(el)}>
                      {t(`whatif.elementKind.${el.kind}`)} · {el.id}
                      {el.node ? `@${el.node}` : ''}
                    </option>
                  ))
                )}
              </Select>
            </div>
          )}
          {scenario === 'network_failure' && (
            <div>
              <span className="text-xs text-muted-foreground">{t('whatif.vlan')}</span>
              <Input
                type="number"
                min="1"
                max="4094"
                value={vlanParam}
                onChange={(e) => patch({ vlan: e.target.value })}
                placeholder={t('whatif.vlanPlaceholder')}
                className="mt-1"
                aria-label={t('whatif.vlan')}
              />
            </div>
          )}
        </CardContent>
      </Card>

      {error && <div className="rounded-xl border border-crit/40 bg-crit/10 p-3 text-sm text-crit">{t('whatif.error', { msg: error })}</div>}
      {critMsg && (
        <div className={`rounded-xl border p-2 text-xs ${critMsg.ok ? 'border-ok/40 bg-ok/10 text-ok' : 'border-crit/40 bg-crit/10 text-crit'}`}>
          {critMsg.text}
        </div>
      )}

      {thresholds != null && (
        <div className="flex items-center gap-2 rounded-xl border bg-muted/20 p-2 text-xs text-muted-foreground">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          {t('whatif.thresholds', {
            cpu: thresholds.cpuPct != null ? `${thresholds.cpuPct} %` : '—',
            ram: thresholds.ramPct != null ? `${thresholds.ramPct} %` : '—',
          })}
        </div>
      )}

      {/* W6 (plan 29) : VMs dont la config PVE était illisible à la collecte */}
      {(elements?.mappingUnknownCount ?? 0) > 0 && (
        <div className="flex items-center gap-2 rounded-xl border border-warn/40 bg-warn/10 p-2 text-xs text-warn">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          {t('whatif.mappingUnknownCount', { n: elements?.mappingUnknownCount ?? 0 })}
        </div>
      )}

      {/* W8.3 : vue tous clusters — la simulation par élément est par cluster ;
          le classement fusionné ci-dessous donne le cluster (clic → ouvre). */}
      {isAll && (
        <div className="rounded-xl border bg-muted/20 p-2 text-xs text-muted-foreground">{t('whatif.allViewHint')}</div>
      )}

      {/* --- Simulation : outcomes par VM (W9.3) — masquée en vue all ------------ */}
      {!isAll && elementParam !== '' && (
        <div className="overflow-x-auto rounded-xl border bg-card">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b px-3 py-2">
            <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t('whatif.simTitle', { element: elementParam })}</h2>
            {sim && (
              <span className="text-xs text-muted-foreground">
                {t('whatif.score', { score: sim.spofScore, n: sim.affectedCount })}
              </span>
            )}
            {/* WIF-E3 (plan 45) — lien croisé vers la topologie (D3) : la clé
                d'élément EST la clé d'incident de /topology (?incident=). */}
            {scenario === 'physical_network' && elementParam !== '' && (
              <a
                href={`/topology?view=${encodeURIComponent(target)}&incident=${encodeURIComponent(elementParam)}`}
                className="text-xs text-primary hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              >
                {t('whatif.sim.openInTopology')}
              </a>
            )}
          </div>

          {/* WIF-E1 (plan 45) — verdict PRA de la panne de nœud (scénario
              node_failure uniquement) : la demande du nœud face à la capacité
              libre des AUTRES nœuds (moteur D3, seuils health.json). */}
          {sim?.absorption != null && (
            <div className="flex flex-wrap items-center gap-2 border-b bg-muted/20 px-3 py-2 text-xs">
              <span className="font-semibold uppercase tracking-wide text-muted-foreground">{t('whatif.absorption.title')}</span>
              <Badge tone={ABSORPTION_TONE[sim.absorption.verdict]}>
                {t(`whatif.absorption.verdict.${sim.absorption.verdict}`)}
                {sim.absorption.absorptionPct != null ? ` — ${t('whatif.absorption.pct', { pct: sim.absorption.absorptionPct })}` : ''}
              </Badge>
              <span className="text-muted-foreground">
                {t('whatif.absorption.demand', { cpu: sim.absorption.demand.cpu, ram: formatBytes(sim.absorption.demand.ramBytes) })}
              </span>
              <span className="text-muted-foreground">
                {t('whatif.absorption.free', { cpu: sim.absorption.freeElsewhere.cpu, ram: formatBytes(sim.absorption.freeElsewhere.ramBytes) })}
              </span>
            </div>
          )}

          {/* WIF-D (plan 46) — verdict de perte de protection (scénario
              backup_failure) : VMs affectées, sans reprise possible, repli
              réplication, backup plus vieux restant, RPO max après panne. */}
          {sim?.protection != null && (
            <div className="flex flex-wrap items-center gap-2 border-b bg-muted/20 px-3 py-2 text-xs">
              <span className="font-semibold uppercase tracking-wide text-muted-foreground">{t('whatif.protection.title')}</span>
              <Badge tone={sim.protection.affectedCount > 0 ? 'warn' : 'ok'}>
                {t('whatif.protection.affected', { n: sim.protection.affectedCount })}
              </Badge>
              {sim.protection.noSourceCount > 0 && (
                <Badge tone="crit">{t('whatif.protection.noSource', { n: sim.protection.noSourceCount })}</Badge>
              )}
              {sim.protection.replicationCount > 0 && (
                <Badge tone="warn">{t('whatif.protection.replication', { n: sim.protection.replicationCount })}</Badge>
              )}
              {sim.protection.olderCount > 0 && (
                <Badge tone="default">{t('whatif.protection.older', { n: sim.protection.olderCount })}</Badge>
              )}
              {sim.protection.maxRpoAfterHours != null && (
                <span className="text-muted-foreground">
                  {t('whatif.protection.maxRpo', {
                    rpo:
                      sim.protection.maxRpoAfterHours < 1
                        ? `${Math.max(1, Math.round(sim.protection.maxRpoAfterHours * 60))} min`
                        : sim.protection.maxRpoAfterHours < 48
                          ? `${sim.protection.maxRpoAfterHours < 10 ? sim.protection.maxRpoAfterHours.toFixed(1) : Math.round(sim.protection.maxRpoAfterHours)} h`
                          : `${(sim.protection.maxRpoAfterHours / 24).toFixed(1)} j`,
                  })}
                </span>
              )}
            </div>
          )}

          {/* Filtres outcome + recherche (W9.3). */}
          <div className="flex flex-wrap items-center gap-2 border-b px-3 py-2">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden />
              <Input
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder={t('whatif.search')}
                aria-label={t('whatif.search')}
                className="w-56 pl-8"
              />
            </div>
            {(['down', 'degraded', 'restarted', 'moved', 'unknown'] as WhatIfOutcomeKind[]).map(
              (k) =>
                (kindCounts[k] ?? 0) > 0 && (
                  <button
                    key={k}
                    type="button"
                    aria-pressed={kindFilter === k}
                    onClick={() => setKindFilter(kindFilter === k ? '' : k)}
                    className={`h-7 rounded-full border px-2 text-xs ${KIND_CLASS[k]} ${kindFilter === k || kindFilter === '' ? '' : 'opacity-50'}`}
                  >
                    {t(`whatif.kind.${k}`)} ({kindCounts[k]})
                  </button>
                ),
            )}
            <span aria-live="polite" className="ml-auto text-xs text-muted-foreground">
              {outcomes.length === 0
                ? t('whatif.noOutcomes')
                : filteredOutcomes.length === 0
                  ? t('whatif.filterNone')
                  : filtersActive
                    ? t('whatif.countFiltered', { n: filteredOutcomes.length, m: outcomes.length })
                    : t('whatif.score', { score: sim?.spofScore ?? 0, n: sim?.affectedCount ?? 0 })}
            </span>
          </div>

          <table className="w-full text-left text-xs">
            <thead className="border-b text-muted-foreground">
              <tr>
                <SortableHead scope="col" label={t('whatif.col.vm')} sortKey="vm" sort={sort} onSort={onSort} />
                <SortableHead scope="col" label={t('whatif.col.node')} sortKey="node" sort={sort} onSort={onSort} />
                <SortableHead scope="col" label={t('whatif.col.kind')} sortKey="kind" sort={sort} onSort={onSort} />
                <th scope="col" className="h-9 px-3 text-left align-middle text-xs font-medium uppercase tracking-wide text-muted-foreground">
                  {t('whatif.col.reason')}
                </th>
                <th scope="col" className="h-9 px-3 text-left align-middle text-xs font-medium uppercase tracking-wide text-muted-foreground">
                  {t('whatif.col.assertion')}
                </th>
                <SortableHead scope="col" label={t('whatif.col.criticality')} sortKey="criticality" sort={sort} onSort={onSort} initialDir="desc" className="text-right" />
              </tr>
            </thead>
            <tbody className="divide-y">
              {sortedOutcomes.map((o) => (
                <tr key={o.vmid} className="hover:bg-muted/20">
                  <td className="px-3 py-1.5 font-medium">
                    {/* W9.3 : lien vers la VM (vue détaillée) — endpoint d'origine
                        en vue all (tamponné serveur), sinon l'endpoint courant. */}
                    <a
                      href={vmLink({ endpointId: o.endpointId ?? target, vmid: o.vmid })}
                      className="text-primary hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                    >
                      {o.name} <span className="text-muted-foreground">({o.vmid})</span>
                    </a>
                  </td>
                  <td className="px-3 py-1.5">
                    {/* WIF-E1 (plan 45) — lien croisé vers la page nœud (D3). */}
                    <a
                      href={nodeLink(target, o.node)}
                      className="text-muted-foreground hover:text-primary hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                    >
                      {o.node}
                    </a>
                  </td>
                  <td className="px-3 py-1.5">
                    <span className={`inline-flex items-center rounded border px-1.5 py-0.5 text-[10px] ${KIND_CLASS[o.kind] ?? KIND_CLASS.unknown}`}>
                      {t(`whatif.kind.${o.kind}`)}
                    </span>
                  </td>
                  <td className="max-w-[320px] truncate px-3 py-1.5 text-muted-foreground" title={whyOf(o)}>
                    {t(`whatif.reason.${o.reason}`)}
                  </td>
                  <td className="px-3 py-1.5">
                    <span
                      className={`inline-flex items-center rounded border px-1.5 py-0.5 text-[10px] ${ASSERTION_CLASS[o.assertion] ?? ASSERTION_CLASS.assumed}`}
                      title={t(`whatif.assertionHint.${o.assertion}`)}
                    >
                      {t(`whatif.assertion.${o.assertion}`)}
                    </span>
                  </td>
                  <td className="px-3 py-1.5 text-right tabular-nums">
                    {isAdmin && editing?.vmid === o.vmid ? (
                      <span className="inline-flex items-center gap-1">
                        <Input
                          autoFocus
                          type="number"
                          step="any"
                          min="0"
                          max="1000"
                          value={editing.value}
                          onChange={(e) => setEditing((c) => (c == null ? c : { ...c, value: e.target.value }))}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') void saveCrit(o.vmid, editing.endpointId, editing.value);
                            if (e.key === 'Escape') setEditing(null);
                          }}
                          onBlur={() => setEditing(null)}
                          aria-label={t('whatif.crit.edit')}
                          className="h-7 w-20"
                        />
                      </span>
                    ) : (
                      <button
                        type="button"
                        disabled={!isAdmin}
                        onClick={() => setEditing({ vmid: o.vmid, endpointId: o.endpointId ?? target, value: String(o.criticality) })}
                        title={isAdmin ? t('whatif.crit.edit') : undefined}
                        className={`rounded px-1 ${isAdmin ? 'hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring' : 'cursor-default'}`}
                      >
                        ×{o.criticality}
                        <span className="ml-1 text-[10px] text-muted-foreground">({t(`whatif.critSource.${o.criticalitySource}`)})</span>
                      </button>
                    )}
                  </td>
                </tr>
              ))}
              {sim && sortedOutcomes.length === 0 && (
                <tr>
                  <td colSpan={6} className="px-3 py-3 text-center text-muted-foreground">
                    {filtersActive ? t('whatif.filterNone') : t('whatif.noOutcomes')}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}

      {/* --- Classement SPOF (W9.5 : filtre type + VLAN + tri + top N) ------------ */}
      {spof != null && spof.results.length > 0 && (
        <div className="rounded-xl border bg-card p-3">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t('whatif.ranking')}</h2>
            <div className="flex flex-wrap items-center gap-2">
              {scenario === 'network_failure' && vlan != null && (
                <span className="text-[10px] text-muted-foreground">{t('whatif.ranking.vlanHint', { vlan })}</span>
              )}
              {(['', 'storage', 'bridge', 'network', 'backup'] as RankingKind[]).map(
                (k) =>
                  (k === '' || spof.results.some((r) => r.element.kind === k)) && (
                    <button
                      key={k || 'all'}
                      type="button"
                      aria-pressed={rankingKind === k}
                      onClick={() => setRankingKind(k)}
                      className={`h-7 rounded-full border px-2 text-xs ${rankingKind === k || rankingKind === '' ? 'border-primary/40 bg-primary/10' : 'bg-background opacity-50'}`}
                    >
                      {k === '' ? t('whatif.allTypes') : t(`whatif.elementKind.${k}`)}
                    </button>
                  ),
              )}
              <label className="flex items-center gap-1 text-xs text-muted-foreground">
                {t('whatif.ranking.sort')}
                <Select value={rankingSort} onChange={(e) => setRankingSort(e.target.value as RankingSort)} className="h-7 w-36" aria-label={t('whatif.ranking.sort')}>
                  <option value="score">{t('whatif.ranking.sort.score')}</option>
                  <option value="affected">{t('whatif.ranking.sort.affected')}</option>
                  <option value="name">{t('whatif.ranking.sort.name')}</option>
                </Select>
              </label>
            </div>
          </div>
          <div className="space-y-1.5">
            {shownRanking.map((r) => {
              const elId = whatIfElementId(r.element);
              return (
                <button
                  key={elId}
                  type="button"
                  onClick={() => openRankingItem(elId, r.endpointId)}
                  className={`block w-full rounded-lg border p-2 text-left text-xs transition-colors hover:bg-muted/30 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring ${elementParam === elId && !isAll ? 'border-primary/40 bg-primary/5' : ''}`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-medium">
                      {/* W8.3 : colonne cluster en vue all (endpoint d'origine). */}
                      {isAll && r.endpointId != null && (
                        <Badge tone="default" className="mr-1.5">
                          {endpointNames[r.endpointId] ?? r.endpointId}
                        </Badge>
                      )}
                      {t(`whatif.elementKind.${r.element.kind}`)} · {r.element.id}
                      {r.element.node ? `@${r.element.node}` : ''}
                    </span>
                    <span className="shrink-0 tabular-nums text-muted-foreground">{t('whatif.rankItem', { score: r.spofScore, n: r.affectedCount })}</span>
                  </div>
                  <div className="mt-1 h-1.5 w-full rounded bg-muted">
                    <div
                      className={`h-1.5 rounded ${r.spofScore >= maxScore * 0.66 ? 'bg-crit' : r.spofScore >= maxScore * 0.33 ? 'bg-warn' : 'bg-ok'}`}
                      style={{ width: `${Math.max(2, (r.spofScore / maxScore) * 100)}%` }}
                    />
                  </div>
                </button>
              );
            })}
          </div>
          {rankingResults.length > RANKING_TOP_N && (
            <div className="mt-2 border-t pt-2">
              <button
                type="button"
                onClick={() => setShowAllRanking((v) => !v)}
                className="text-xs font-medium text-primary transition-colors hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              >
                {showAllRanking ? t('whatif.ranking.collapse') : t('whatif.ranking.showAll', { n: rankingResults.length - RANKING_TOP_N })}
              </button>
            </div>
          )}
        </div>
      )}

      {elements != null && elements.elements.length === 0 && !isAll && (
        <div className="rounded-xl border border-dashed p-4 text-center text-xs text-muted-foreground">{t('whatif.noElements')}</div>
      )}

      {/* 61 WIF-F1 (plan 61) — hypothèses nommées : simulation avant/après du
          patch sur l'élément/scénario COURANTS (même pipeline, zéro appel PVE
          supplémentaire — caches topologie). */}
      <HypothesesSection
        endpoint={isAll ? null : target}
        scenario={scenario}
        element={isAll || elementParam === '' ? null : elementParam}
        vlan={vlan}
        labels={{ expand: t('whatif.resilience.collapse.expand'), collapse: t('whatif.resilience.collapse.collapse') }}
      />

      {/* 61 WIF-F3 (plan 61) — vue Synthèse tous clusters (une ligne par
          endpoint ; visible en vue all — le drill-down passe par le cluster). */}
      {isAll && (
        <SynthesisSection
          onOpenCluster={(epId) => patch({ ep: epId })}
          labels={{ expand: t('whatif.resilience.collapse.expand'), collapse: t('whatif.resilience.collapse.collapse') }}
        />
      )}

      {/* 61 WIF-F2 (plan 61) — évolution quotidienne (worker K2, keep 90 j). */}
      <HistorySection
        endpoint={isAll ? null : target}
        labels={{ expand: t('whatif.resilience.collapse.expand'), collapse: t('whatif.resilience.collapse.collapse') }}
      />

      {/* WIF-C (plan 45) — RTO/RPO par VM + recommandations (section autonome,
          fetch propre ; masquée en vue tous-clusters comme les éléments). */}
      <ResilienceSection
        endpoint={isAll ? null : target}
        refreshSignal={resRefreshKey}
        labels={{ expand: t('whatif.resilience.collapse.expand'), collapse: t('whatif.resilience.collapse.collapse') }}
      />
    </div>
  );
}