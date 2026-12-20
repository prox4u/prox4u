import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  fetchWhatIf,
  fetchWhatIfElements,
  fetchWhatIfSpof,
  type WhatIfElementsResponse,
  type WhatIfSimResponse,
  type WhatIfSpofResponse,
} from '../../../core/api/apiClient';
import { useMulti } from '../../../core/data/use-endpoint';
import { Button } from '../../../components/ui/button';
import { Card, CardContent } from '../../../components/ui/card';
import { VersionBadge } from '../../../components/ui/version-badge';
import { AlertTriangle, RefreshCw, ShieldAlert } from 'lucide-react';
import { whatIfElementId, type WhatIfScenario } from '@prox4u/shared';

// W2 (plan 29) : le scénario PBS est RETIRÉ de la page (le moteur le simulait
// comme un datastore de disques — « aucun impact » permanent) ; il sera réécrit
// au chantier D (perte des sauvegardes). `pbs_failure` reste exploitable en API.
const SCENARIOS: WhatIfScenario[] = ['storage_failure', 'network_failure'];

const KIND_CLASS: Record<string, string> = {
  down: 'text-crit border-crit/40 bg-crit/10',
  degraded: 'text-warn border-warn/40 bg-warn/10',
  restarted: 'text-warn border-warn/40 bg-warn/10',
  moved: 'text-ok border-ok/40 bg-ok/10',
  unknown: 'text-muted-foreground border-border bg-muted/20',
};

const ASSERTION_CLASS: Record<string, string> = {
  known: 'text-ok border-ok/40',
  calculated: 'text-primary border-primary/40',
  assumed: 'text-muted-foreground border-border',
};

/**
 * Simulateur What-if / SPOF (E5, GitHub #52) : sélecteur endpoint + scénario
 * (panne datastore / réseau / PBS) + élément en panne → outcomes typés par VM
 * (badge colorisé + raison + affirmation known/calculated/assumed + criticité
 * avec source) ; classement SPOF des éléments (clic → simulation) ; seuils
 * d'alerte actifs (plus bas des règles CPU/RAM) en contexte.
 */
export function WhatIfPage() {
  const { t } = useTranslation();
  // useMulti() + useMemo : la dérivation `?? []` DOIT vivre hors du sélecteur
  // zustand (nouvelle référence = boucle de rendu infinie — React #185).
  const multi = useMulti();
  const endpoints = useMemo(() => multi?.endpoints ?? [], [multi]);
  const [endpointId, setEndpointId] = useState('');
  const [scenario, setScenario] = useState<WhatIfScenario>('storage_failure');
  const [elementId, setElementId] = useState('');
  const [vlan, setVlan] = useState('');
  const [elements, setElements] = useState<WhatIfElementsResponse | null>(null);
  const [sim, setSim] = useState<WhatIfSimResponse | null>(null);
  const [spof, setSpof] = useState<WhatIfSpofResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const target = endpointId || endpoints[0]?.id || '';

  // Élément candidates (datastores / bridges selon scénario).
  const loadElements = useCallback(async () => {
    if (!target) return;
    try {
      const res = await fetchWhatIfElements(target, scenario);
      setElements(res);
      // W3 (plan 29) : les éléments locaux sont PAR NŒUD → l'identifiant unique
      // est le composé `kind:id@node` (deux « vmbr0 » sur deux nœuds = deux
      // éléments distincts ; l'id seul serait ambigu).
      const ids = res.elements.map((e) => whatIfElementId(e));
      setElementId((cur) => (ids.includes(cur) ? cur : ids[0] ?? ''));
    } catch (e) {
      setError((e as Error).message);
      setElements(null);
    }
  }, [target, scenario]);

  // Classement SPOF (toujours affiché, même sans élément sélectionné).
  const loadSpof = useCallback(async () => {
    if (!target) return;
    try {
      setSpof(await fetchWhatIfSpof(target, scenario));
    } catch {
      setSpof(null);
    }
  }, [target, scenario]);

  const loadSim = useCallback(async () => {
    if (!target || !elementId) {
      setSim(null);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const vlanNum = vlan !== '' && Number.isFinite(Number(vlan)) ? Number(vlan) : null;
      setSim(await fetchWhatIf(target, scenario, elementId, scenario === 'network_failure' ? vlanNum : null));
    } catch (e) {
      setError((e as Error).message);
      setSim(null);
    } finally {
      setLoading(false);
    }
  }, [target, scenario, elementId, vlan]);

  useEffect(() => {
    void loadElements();
    void loadSpof();
  }, [loadElements, loadSpof]);

  useEffect(() => {
    void loadSim();
  }, [loadSim]);

  const thresholds = sim?.thresholds ?? spof?.thresholds ?? elements?.thresholds ?? null;
  const maxScore = Math.max(1, ...(spof?.results ?? []).map((r) => r.spofScore));

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-lg font-semibold tracking-tight">
            <ShieldAlert className="h-5 w-5" />
            {t('whatif.title')}
            <VersionBadge pluginId="whatif" />
          </h1>
          <p className="mt-1 max-w-3xl text-xs leading-relaxed text-muted-foreground">{t('whatif.hint')}</p>
        </div>
        <Button variant="outline" size="md" onClick={() => { void loadElements(); void loadSpof(); void loadSim(); }} disabled={loading || !target}>
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          {t('whatif.refresh')}
        </Button>
      </div>

      <Card>
        <CardContent className="grid grid-cols-1 gap-3 pt-4 sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <span className="text-xs text-muted-foreground">{t('whatif.endpoint')}</span>
            <select
              value={target}
              onChange={(e) => setEndpointId(e.target.value)}
              className="mt-1 h-8 w-full rounded-lg border bg-background px-2 text-xs"
              aria-label={t('whatif.endpoint')}
            >
              {endpoints.map((ep) => (
                <option key={ep.id} value={ep.id}>
                  {ep.name}
                </option>
              ))}
            </select>
          </div>
          <div>
            <span className="text-xs text-muted-foreground">{t('whatif.scenario')}</span>
            <div className="mt-1 flex flex-wrap gap-1">
              {SCENARIOS.map((s) => (
                <button
                  key={s}
                  onClick={() => setScenario(s)}
                  className={`h-8 rounded-lg border px-2 text-xs ${scenario === s ? 'border-primary/40 bg-primary/10' : 'bg-background'}`}
                >
                  {t(`whatif.scenario.${s}`)}
                </button>
              ))}
            </div>
          </div>
          <div>
            <span className="text-xs text-muted-foreground">{t('whatif.element')}</span>
            <select
              value={elementId}
              onChange={(e) => setElementId(e.target.value)}
              className="mt-1 h-8 w-full rounded-lg border bg-background px-2 text-xs"
              aria-label={t('whatif.element')}
            >
              {(elements?.elements ?? []).map((el) => (
                <option key={whatIfElementId(el)} value={whatIfElementId(el)}>
                  {t(`whatif.elementKind.${el.kind}`)} · {el.id}{el.node ? `@${el.node}` : ''}
                </option>
              ))}
            </select>
          </div>
          {scenario === 'network_failure' && (
            <div>
              <span className="text-xs text-muted-foreground">{t('whatif.vlan')}</span>
              <input
                type="number"
                min="1"
                max="4094"
                value={vlan}
                onChange={(e) => setVlan(e.target.value)}
                placeholder={t('whatif.vlanPlaceholder')}
                className="mt-1 h-8 w-full rounded-lg border bg-background px-2 text-xs"
                aria-label={t('whatif.vlan')}
              />
            </div>
          )}
        </CardContent>
      </Card>

      {error && <div className="rounded-xl border border-crit/40 bg-crit/10 p-3 text-sm text-crit">{t('whatif.error', { msg: error })}</div>}

      {thresholds && (
        <div className="flex items-center gap-2 rounded-xl border bg-muted/20 p-2 text-xs text-muted-foreground">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          {t('whatif.thresholds', {
            cpu: thresholds.cpuPct != null ? `${thresholds.cpuPct} %` : '—',
            ram: thresholds.ramPct != null ? `${thresholds.ramPct} %` : '—',
          })}
        </div>
      )}

      {/* W6 (plan 29) : VMs dont la config PVE était illisible à la collecte —
          toute panne qui POURRAIT les concerner donne un outcome « inconnu ». */}
      {(elements?.mappingUnknownCount ?? 0) > 0 && (
        <div className="flex items-center gap-2 rounded-xl border border-warn/40 bg-warn/10 p-2 text-xs text-warn">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          {t('whatif.mappingUnknownCount', { n: elements?.mappingUnknownCount ?? 0 })}
        </div>
      )}

      {/* Simulation : outcomes par VM */}
      {elementId && (
        <div className="overflow-x-auto rounded-xl border bg-card">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b px-3 py-2">
            <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              {t('whatif.simTitle', { element: elementId })}
            </h2>
            {sim && (
              <span className="text-xs text-muted-foreground">
                {t('whatif.score', { score: sim.spofScore, n: sim.affectedCount })}
              </span>
            )}
          </div>
          <table className="w-full text-left text-xs">
            <thead className="border-b text-muted-foreground">
              <tr>
                <th className="px-3 py-2 font-medium">VM</th>
                <th className="px-3 py-2 font-medium">{t('whatif.col.node')}</th>
                <th className="px-3 py-2 font-medium">{t('whatif.col.kind')}</th>
                <th className="px-3 py-2 font-medium">{t('whatif.col.reason')}</th>
                <th className="px-3 py-2 font-medium">{t('whatif.col.assertion')}</th>
                <th className="px-3 py-2 text-right font-medium">{t('whatif.col.criticality')}</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {(sim?.outcomes ?? []).map((o) => (
                <tr key={o.vmid}>
                  <td className="px-3 py-1.5 font-medium">
                    {o.name} <span className="text-muted-foreground">({o.vmid})</span>
                  </td>
                  <td className="px-3 py-1.5 text-muted-foreground">{o.node}</td>
                  <td className="px-3 py-1.5">
                    <span className={`inline-flex items-center rounded border px-1.5 py-0.5 text-[10px] ${KIND_CLASS[o.kind] ?? KIND_CLASS.unknown}`}>
                      {t(`whatif.kind.${o.kind}`)}
                    </span>
                  </td>
                  <td className="px-3 py-1.5 text-muted-foreground">{t(`whatif.reason.${o.reason}`)}</td>
                  <td className="px-3 py-1.5">
                    <span className={`inline-flex items-center rounded border px-1.5 py-0.5 text-[10px] ${ASSERTION_CLASS[o.assertion] ?? ASSERTION_CLASS.assumed}`} title={t(`whatif.assertionHint.${o.assertion}`)}>
                      {t(`whatif.assertion.${o.assertion}`)}
                    </span>
                  </td>
                  <td className="px-3 py-1.5 text-right tabular-nums">
                    ×{o.criticality}
                    <span className="ml-1 text-[10px] text-muted-foreground">({t(`whatif.critSource.${o.criticalitySource}`)})</span>
                  </td>
                </tr>
              ))}
              {sim && sim.outcomes.length === 0 && (
                <tr>
                  <td colSpan={6} className="px-3 py-3 text-center text-muted-foreground">
                    {t('whatif.noOutcomes')}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}

      {/* Classement SPOF */}
      {spof && spof.results.length > 0 && (
        <div className="rounded-xl border bg-card p-3">
          <h2 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t('whatif.ranking')}</h2>
          <div className="space-y-1.5">
            {spof.results.map((r) => (
              <button
                key={whatIfElementId(r.element)}
                onClick={() => setElementId(whatIfElementId(r.element))}
                className={`block w-full rounded-lg border p-2 text-left text-xs transition-colors hover:bg-muted/30 ${elementId === whatIfElementId(r.element) ? 'border-primary/40 bg-primary/5' : ''}`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate font-medium">
                    {t(`whatif.elementKind.${r.element.kind}`)} · {r.element.id}{r.element.node ? `@${r.element.node}` : ''}
                  </span>
                  <span className="shrink-0 tabular-nums text-muted-foreground">
                    {t('whatif.rankItem', { score: r.spofScore, n: r.affectedCount })}
                  </span>
                </div>
                <div className="mt-1 h-1.5 w-full rounded bg-muted">
                  <div
                    className={`h-1.5 rounded ${r.spofScore >= maxScore * 0.66 ? 'bg-crit' : r.spofScore >= maxScore * 0.33 ? 'bg-warn' : 'bg-ok'}`}
                    style={{ width: `${Math.max(2, (r.spofScore / maxScore) * 100)}%` }}
                  />
                </div>
              </button>
            ))}
          </div>
        </div>
      )}

      {elements && elements.elements.length === 0 && (
        <div className="rounded-xl border border-dashed p-4 text-center text-xs text-muted-foreground">{t('whatif.noElements')}</div>
      )}
    </div>
  );
}