import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Trash2, Play } from 'lucide-react';
import type { WhatIfHypothesis, WhatIfHypothesisPatch, WhatIfScenario } from '@prox4u/shared';
import {
  createWhatIfHypothesis,
  deleteWhatIfHypothesis,
  fetchWhatIfHypotheses,
  runWhatIfHypothesis,
  type WhatIfHypothesisRunResponse,
} from '../../../core/api/apiClient';
import { Badge } from '../../../components/ui/badge';
import { CollapsibleSection } from '../../../components/ui/collapsible-section';
import { useAuth } from '../../../store/auth';

/**
 * 61 WIF-F1 (plan 61) — section « Hypothèses » de la page What-if : scénarios de
 * modification SIMULÉS sans toucher PVE (choix A validé : mutation PURE de
 * l'entrée du moteur via `applyWhatIfPatch` + rejeu du pipeline partagé — une
 * seule source de vérité). Hypothèses partagées (création authentifiée,
 * suppression admin) ; exécution AVANT/APRÈS sur l'élément/scénario courants
 * avec le GAIN (deltas d'outcomes + score SPOF).
 *
 * Périmètre du patch = ce que le modèle porte (Q analysée — « +RAM » du spec 10
 * est HORS modèle, `WhatIfVm` ne porte pas la RAM) : HA ±, réplication, partages.
 */

/** Parse « 101, 102 » → number[] (entrées vides ignorées, borné 64). */
function parseVmids(raw: string): number[] {
  return raw
    .split(/[\s,;]+/)
    .map((x) => x.trim())
    .filter((x) => x !== '')
    .map(Number)
    .filter((n) => Number.isInteger(n) && n > 0)
    .slice(0, 64);
}

/** Parse « local-lvm, vmdisk » → string[] (borné 32). */
function parseNames(raw: string): string[] {
  return raw
    .split(/[\s,;]+/)
    .map((x) => x.trim())
    .filter((x) => x !== '')
    .slice(0, 32);
}

/** Résumé lisible d'un patch (ligne de la table). */
function patchSummary(h: WhatIfHypothesis, t: (k: string, o?: Record<string, unknown>) => string): string {
  const parts: string[] = [];
  const p = h.patch;
  if (p.addHaVmids?.length) parts.push(`${t('whatif.hyp.addHa')} : ${p.addHaVmids.join(', ')}`);
  if (p.removeHaVmids?.length) parts.push(`${t('whatif.hyp.removeHa')} : ${p.removeHaVmids.join(', ')}`);
  if (p.addReplicatedVmids?.length) parts.push(`${t('whatif.hyp.addReplicated')} : ${p.addReplicatedVmids.join(', ')}`);
  if (p.sharedStorages?.length) parts.push(`${t('whatif.hyp.sharedStorages')} : ${p.sharedStorages.join(', ')}`);
  return parts.length > 0 ? parts.join(' · ') : t('whatif.hyp.emptyPatch');
}

export function HypothesesSection({
  endpoint,
  scenario,
  element,
  vlan,
  labels,
}: {
  endpoint: string | null;
  scenario: WhatIfScenario;
  element: string | null;
  vlan: number | null;
  labels: { expand: string; collapse: string };
}) {
  const { t } = useTranslation();
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';
  const [list, setList] = useState<WhatIfHypothesis[]>([]);
  const [name, setName] = useState('');
  const [addHa, setAddHa] = useState('');
  const [removeHa, setRemoveHa] = useState('');
  const [addRep, setAddRep] = useState('');
  const [shared, setShared] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [runs, setRuns] = useState<Record<string, WhatIfHypothesisRunResponse>>({});

  const load = useCallback(async () => {
    try {
      setList((await fetchWhatIfHypotheses()).hypotheses);
    } catch {
      setList([]);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const canRun = endpoint != null && endpoint !== '' && element != null && element !== '';

  const create = async () => {
    const trimmed = name.trim();
    if (trimmed === '') return;
    const patch: WhatIfHypothesisPatch = {};
    const a = parseVmids(addHa);
    const r = parseVmids(removeHa);
    const rep = parseVmids(addRep);
    const sh = parseNames(shared);
    if (a.length > 0) patch.addHaVmids = a;
    if (r.length > 0) patch.removeHaVmids = r;
    if (rep.length > 0) patch.addReplicatedVmids = rep;
    if (sh.length > 0) patch.sharedStorages = sh;
    setBusy(true);
    setMsg(null);
    try {
      await createWhatIfHypothesis(trimmed, patch);
      setName('');
      setAddHa('');
      setRemoveHa('');
      setAddRep('');
      setShared('');
      await load();
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const run = async (h: WhatIfHypothesis) => {
    if (!canRun || endpoint == null || element == null) return;
    setBusy(true);
    setMsg(null);
    try {
      const out = await runWhatIfHypothesis(h.id, { endpoint, scenario, element, vlan: scenario === 'network_failure' ? vlan : null });
      setRuns((prev) => ({ ...prev, [h.id]: out }));
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (h: WhatIfHypothesis) => {
    setBusy(true);
    try {
      await deleteWhatIfHypothesis(h.id);
      setRuns((prev) => {
        const next = { ...prev };
        delete next[h.id];
        return next;
      });
      await load();
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const runOf = useMemo(() => (id: string) => runs[id] ?? null, [runs]);

  return (
    <CollapsibleSection title={t('whatif.hyp.title')} count={list.length} labels={labels} defaultOpen={false}>
      {!canRun && <p className="text-xs text-muted-foreground">{t('whatif.hyp.needElement')}</p>}

      {/* Création (authentifiée — le serveur refuse sans session). */}
      <div className="mt-2 flex flex-wrap items-end gap-2">
        <label className="flex flex-col gap-0.5 text-[11px] text-muted-foreground">
          {t('whatif.hyp.name')}
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} className="w-44 rounded-md border bg-card px-2 py-1 text-xs text-foreground" />
        </label>
        <label className="flex flex-col gap-0.5 text-[11px] text-muted-foreground">
          {t('whatif.hyp.addHa')}
          <input value={addHa} onChange={(e) => setAddHa(e.target.value)} placeholder="101, 102" className="w-24 rounded-md border bg-card px-2 py-1 text-xs text-foreground" />
        </label>
        <label className="flex flex-col gap-0.5 text-[11px] text-muted-foreground">
          {t('whatif.hyp.removeHa')}
          <input value={removeHa} onChange={(e) => setRemoveHa(e.target.value)} placeholder="103" className="w-24 rounded-md border bg-card px-2 py-1 text-xs text-foreground" />
        </label>
        <label className="flex flex-col gap-0.5 text-[11px] text-muted-foreground">
          {t('whatif.hyp.addReplicated')}
          <input value={addRep} onChange={(e) => setAddRep(e.target.value)} placeholder="105" className="w-24 rounded-md border bg-card px-2 py-1 text-xs text-foreground" />
        </label>
        <label className="flex flex-col gap-0.5 text-[11px] text-muted-foreground">
          {t('whatif.hyp.sharedStorages')}
          <input value={shared} onChange={(e) => setShared(e.target.value)} placeholder="datastore" className="w-28 rounded-md border bg-card px-2 py-1 text-xs text-foreground" />
        </label>
        <button type="button" disabled={busy || name.trim() === ''} onClick={() => void create()} className="rounded-md border px-2 py-1 text-[11px] font-medium hover:bg-accent disabled:opacity-50">
          {t('whatif.hyp.create')}
        </button>
      </div>
      {msg != null && <p className="mt-1 text-[11px] text-crit">{msg}</p>}

      {list.length > 0 && (
        <table className="mt-2 w-full text-xs">
          <thead>
            <tr className="text-left text-[11px] text-muted-foreground">
              <th className="py-1 pr-2 font-medium">{t('whatif.hyp.col.name')}</th>
              <th className="py-1 pr-2 font-medium">{t('whatif.hyp.col.patch')}</th>
              <th className="py-1 pr-2 font-medium">{t('whatif.hyp.col.author')}</th>
              <th className="py-1 font-medium">{t('whatif.hyp.col.gain')}</th>
            </tr>
          </thead>
          <tbody>
            {list.map((h) => {
              const out = runOf(h.id);
              return (
                <tr key={h.id} className="border-t align-top">
                  <td className="py-1.5 pr-2 font-medium">{h.name}</td>
                  <td className="py-1.5 pr-2 text-[11px] text-muted-foreground">{patchSummary(h, t)}</td>
                  <td className="py-1.5 pr-2 text-[11px] text-muted-foreground">
                    {h.author} · {new Date(h.dateMs).toLocaleDateString()}
                  </td>
                  <td className="py-1.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button type="button" disabled={busy || !canRun} onClick={() => void run(h)} className="flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium hover:bg-accent disabled:opacity-50">
                        <Play className="h-3 w-3" />
                        {t('whatif.hyp.run')}
                      </button>
                      {isAdmin && (
                        <button type="button" disabled={busy} onClick={() => void remove(h)} className="rounded-md border px-1.5 py-0.5 text-crit hover:bg-crit/10" title={t('whatif.hyp.delete')}>
                          <Trash2 className="h-3 w-3" />
                        </button>
                      )}
                      {out != null && (
                        <span className="flex flex-wrap items-center gap-1">
                          {out.gain.down < 0 && <Badge tone="ok">{t('whatif.hyp.gain.down')} {out.gain.down}</Badge>}
                          {out.gain.down > 0 && <Badge tone="crit">{t('whatif.hyp.gain.down')} +{out.gain.down}</Badge>}
                          {out.gain.protectionLost < 0 && <Badge tone="ok">{t('whatif.hyp.gain.protectionLost')} {out.gain.protectionLost}</Badge>}
                          {out.gain.protectionLost > 0 && <Badge tone="crit">{t('whatif.hyp.gain.protectionLost')} +{out.gain.protectionLost}</Badge>}
                          {out.gain.criticalExposed !== 0 && (
                            <Badge tone={out.gain.criticalExposed < 0 ? 'ok' : 'crit'}>
                              {t('whatif.hyp.gain.criticalExposed')} {out.gain.criticalExposed > 0 ? `+${out.gain.criticalExposed}` : out.gain.criticalExposed}
                            </Badge>
                          )}
                          {out.gain.spofScore !== 0 && (
                            <Badge tone={out.gain.spofScore < 0 ? 'ok' : 'crit'}>
                              SPOF {out.gain.spofScore > 0 ? `+${out.gain.spofScore.toFixed(1)}` : out.gain.spofScore.toFixed(1)}
                            </Badge>
                          )}
                          {out.gain.down === 0 && out.gain.protectionLost === 0 && out.gain.criticalExposed === 0 && out.gain.spofScore === 0 && (
                            <Badge tone="default">{t('whatif.hyp.gain.none')}</Badge>
                          )}
                        </span>
                      )}
                    </div>
                    {out != null && (
                      <div className="mt-1 text-[11px] text-muted-foreground">
                        {t('whatif.hyp.before')}: {out.countsBefore.down} down · {out.countsBefore.protectionLost} prot. ·{' '}
                        {out.countsBefore.criticalExposed} crit. exposés · score {out.before.spofScore.toFixed(1)} → {t('whatif.hyp.after')}: {out.countsAfter.down} down ·{' '}
                        {out.countsAfter.protectionLost} prot. · {out.countsAfter.criticalExposed} crit. exposés · score {out.after.spofScore.toFixed(1)}
                      </div>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      <p className="mt-2 text-[11px] text-muted-foreground">{t('whatif.hyp.hint')}</p>
    </CollapsibleSection>
  );
}