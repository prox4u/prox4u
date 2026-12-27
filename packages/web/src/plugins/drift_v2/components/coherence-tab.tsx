import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { DRIFT_COMPARE_CATEGORIES, DRIFT_SEVERITY_ORDER, driftSeverity, type DriftCategory, type DriftDiff, type DriftSeverity } from '@prox4u/shared';
import {
  deleteConfigDriftTemplate,
  fetchConfigDriftCompare,
  fetchConfigDriftTemplates,
  postConfigDriftTemplate,
  type ConfigDriftCompareResult,
  type ConfigDriftTemplate,
} from '../../../core/api/apiClient';
import { Badge } from '../../../components/ui/badge';
import { Button } from '../../../components/ui/button';
import { Input, Select } from '../../../components/ui/input';
import { Skeleton } from '../../../components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../../components/ui/table';
import { Plus, Trash2, Wrench } from 'lucide-react';

/**
 * DRF-D3 (plan 52 — spec 11 §D-3) — onglet « Cohérence » de la page /drift :
 * matrice catégorie × cluster comparant les POLIITIQUES d'un cluster modèle
 * (endpoint OU modèle `tpl:<nom>`) aux autres clusters.
 *
 * - Catégories comparables (liste blanche D4, imposée côté serveur) :
 *   dc / firewall / backup / acl / storage — `vm` / `network` / `ha` JAMAIS
 *   comparés (vmids, noms de nœuds et identifiants propres à chaque cluster).
 * - Cellule : « Conforme » (0 écart) / N écarts (ton = pire gravité) /
 *   « — » (catégorie non lue à la collecte — `partial` — ou comparaison en
 *   échec). Clic → détail des diffs (avant = valeur modèle, après = valeur
 *   du cluster comparé).
 * - Modèles (admin) : `POST /api/admin/config-drift/templates` — snapshot
 *   courant d'un endpoint, réutilisable comme référence de comparaison ;
 *   liste + suppression (admin).
 * - `ignore` (avancé, replié) : motifs regex CUMULÉS aux motifs par défaut
 *   (IP/MAC) — pour exclure les noms de nœuds / identifiants propres.
 *
 * La comparaison est calculée CÔTÉ SERVEUR (les snapshots bruts ne sortent
 * pas de l'API — seuls les diffs sont renvoyés). Le cluster modèle vit dans
 * l'URL (`?model=` — vue partageable, même pattern que le reste de la page).
 */

/** Ton du badge de cellule = pire gravité des diffs de la catégorie. */
const SEV_TONE: Record<DriftSeverity, 'crit' | 'warn' | 'default'> = { crit: 'crit', medium: 'warn', low: 'default' };
const OP_GLYPH: Record<string, string> = { added: '+', removed: '−', changed: '~', moved: '⇄' };

type CellState =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'unknown' }
  | { kind: 'ok' }
  | { kind: 'diffs'; count: number; worst: DriftSeverity; diffs: DriftDiff[] };

export function CoherenceBody({ endpoints, isAdmin }: { endpoints: Array<{ id: string; name: string }>; isAdmin: boolean }) {
  const { t } = useTranslation();
  const [sp, setSp] = useSearchParams();

  // --- Modèle (URL ?model= — endpoint id OU tpl:<nom>) ----------------------
  const [templates, setTemplates] = useState<ConfigDriftTemplate[]>([]);
  const modelParam = sp.get('model') ?? '';
  const modelValid = useMemo(() => {
    if (modelParam.startsWith('tpl:')) return templates.some((tp) => tp.name === modelParam.slice(4)) ? modelParam : '';
    return endpoints.some((e) => e.id === modelParam) ? modelParam : '';
  }, [modelParam, templates, endpoints]);
  const model = modelValid || endpoints[0]?.id || '';

  const loadTemplates = useMemo(
    () => () => {
      fetchConfigDriftTemplates()
        .then((r) => setTemplates(r.templates))
        .catch((err) => console.warn('chargement des modèles de cohérence en échec', err));
    },
    [],
  );
  useEffect(() => {
    loadTemplates();
  }, [loadTemplates]);

  const nameOf = (id: string) => endpoints.find((e) => e.id === id)?.name ?? id;
  const others = useMemo(() => endpoints.filter((e) => e.id !== model), [endpoints, model]);

  const setModel = (v: string) => {
    const next = new URLSearchParams(sp);
    if (v === '') next.delete('model');
    else next.set('model', v);
    setSp(next, { replace: true });
    setOpenCell(null);
  };

  // --- ignore (avancé) : appliqué sur « Appliquer » / Entrée, pas à chaque frappe.
  const [ignoreText, setIgnoreText] = useState('');
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [appliedIgnore, setAppliedIgnore] = useState<string[]>([]);
  const applyIgnore = () => {
    setAppliedIgnore(
      ignoreText
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s !== '')
        .slice(0, 50),
    );
  };

  // --- Comparaisons : une par colonne, en parallèle, échec silencieux PAR cellule.
  const [results, setResults] = useState<Record<string, ConfigDriftCompareResult | 'error'>>({});
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    if (model === '' || others.length === 0) {
      setResults({});
      return;
    }
    let cancelled = false;
    setLoading(true);
    void Promise.allSettled(others.map((e) => fetchConfigDriftCompare(model, e.id, appliedIgnore))).then((settled) => {
      if (cancelled) return;
      const next: Record<string, ConfigDriftCompareResult | 'error'> = {};
      settled.forEach((r, i) => {
        const ep = others[i]!;
        next[ep.id] = r.status === 'fulfilled' ? r.value : 'error';
        if (r.status === 'rejected') console.warn('comparaison inter-clusters en échec', ep.id, r.reason);
      });
      setResults(next);
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [model, others, appliedIgnore]);

  const [openCell, setOpenCell] = useState<string | null>(null);

  /** État d'une cellule matrice (catégorie × cluster comparé). */
  const cellState = (cat: DriftCategory, epId: string): CellState => {
    const r = results[epId];
    if (r === 'error') return { kind: 'error' };
    if (r == null) return { kind: 'loading' };
    if (r.partial.other.includes(cat)) return { kind: 'unknown' };
    const ds = r.diffs.filter((d) => d.category === cat);
    if (ds.length === 0) return { kind: 'ok' };
    const worst = ds.reduce<DriftSeverity>(
      (acc, d) => (DRIFT_SEVERITY_ORDER[driftSeverity(d.path, d.category)] < DRIFT_SEVERITY_ORDER[acc] ? driftSeverity(d.path, d.category) : acc),
      'low',
    );
    return { kind: 'diffs', count: ds.length, worst, diffs: ds };
  };

  // --- Modèles (admin) : création + suppression.
  const [createOpen, setCreateOpen] = useState(false);
  const [createName, setCreateName] = useState('');
  const [createEndpoint, setCreateEndpoint] = useState('');
  const [createMsg, setCreateMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const submitCreate = async () => {
    const name = createName.trim();
    const ep = createEndpoint || (model.startsWith('tpl:') ? '' : model);
    if (name === '' || ep === '') return;
    setBusy(true);
    setCreateMsg(null);
    try {
      const r = await postConfigDriftTemplate(name, ep);
      setCreateMsg({ ok: true, text: r.message });
      setCreateName('');
      setCreateOpen(false);
      loadTemplates();
    } catch (err) {
      setCreateMsg({ ok: false, text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };

  const submitDelete = async (name: string) => {
    setBusy(true);
    setCreateMsg(null);
    try {
      const r = await deleteConfigDriftTemplate(name);
      setCreateMsg({ ok: true, text: r.message });
      if (model === `tpl:${name}`) setModel('');
      loadTemplates();
    } catch (err) {
      setCreateMsg({ ok: false, text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };

  if (endpoints.length === 0) {
    return <div className="rounded-xl border p-3 text-xs text-muted-foreground">{t('drift.clusters.noEndpoint')}</div>;
  }
  if (others.length === 0) {
    return <div className="rounded-xl border p-3 text-xs text-muted-foreground">{t('drift.coherence.needTwo')}</div>;
  }

  const openDiffs = openCell != null ? results[openCell.split('|')[1] ?? ''] : undefined;
  const openCellDiffs = openDiffs !== undefined && openDiffs !== 'error' ? openDiffs.diffs.filter((d) => d.category === (openCell?.split('|')[0] ?? '')) : [];

  return (
    <div className="space-y-3">
      {/* Sélecteurs : cluster modèle + avancé ignore (replié). */}
      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-56">
          <label className="mb-1 block text-[11px] font-medium text-muted-foreground" htmlFor="coherence-model">
            {t('drift.coherence.model')}
          </label>
          <Select id="coherence-model" value={model} onChange={(e) => setModel(e.target.value)}>
            <optgroup label={t('drift.coherence.groups.clusters')}>
              {endpoints.map((e) => (
                <option key={e.id} value={e.id}>
                  {e.name}
                </option>
              ))}
            </optgroup>
            {templates.length > 0 && (
              <optgroup label={t('drift.coherence.groups.templates')}>
                {templates.map((tp) => (
                  <option key={tp.name} value={`tpl:${tp.name}`}>
                    {tp.name}
                  </option>
                ))}
              </optgroup>
            )}
          </Select>
        </div>
        {isAdmin && (
          <Button variant="outline" size="sm" onClick={() => setCreateOpen((v) => !v)} disabled={busy} aria-expanded={createOpen}>
            <Plus className="h-3.5 w-3.5" />
            {t('drift.coherence.createModel')}
          </Button>
        )}
        <button
          type="button"
          className="flex items-center gap-1 text-[11px] text-muted-foreground underline decoration-dotted underline-offset-2"
          onClick={() => setAdvancedOpen((v) => !v)}
          aria-expanded={advancedOpen}
        >
          <Wrench className="h-3 w-3" />
          {t('drift.coherence.advanced')}
        </button>
      </div>

      {advancedOpen && (
        <div className="rounded-xl border p-3">
          <label className="mb-1 block text-[11px] font-medium text-muted-foreground" htmlFor="coherence-ignore">
            {t('drift.coherence.ignore.label')}
          </label>
          <div className="flex gap-2">
            <Input
              id="coherence-ignore"
              value={ignoreText}
              onChange={(e) => setIgnoreText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') applyIgnore();
              }}
              placeholder={t('drift.coherence.ignore.placeholder')}
              className="font-mono text-xs"
            />
            <Button variant="outline" size="sm" onClick={applyIgnore}>
              {t('drift.coherence.ignore.apply')}
            </Button>
          </div>
          <p className="mt-1.5 text-[11px] leading-relaxed text-muted-foreground">{t('drift.coherence.ignore.hint')}</p>
          {appliedIgnore.length > 0 && (
            <p className="mt-1 text-[11px] text-muted-foreground">
              {t('drift.coherence.ignore.active', { n: appliedIgnore.length })} : <span className="font-mono">{appliedIgnore.join(', ')}</span>
            </p>
          )}
        </div>
      )}

      {isAdmin && createOpen && (
        <div className="rounded-xl border p-3">
          <div className="flex flex-wrap items-end gap-2">
            <div className="min-w-40">
              <label className="mb-1 block text-[11px] font-medium text-muted-foreground" htmlFor="coherence-tpl-name">
                {t('drift.coherence.createName')}
              </label>
              <Input id="coherence-tpl-name" value={createName} onChange={(e) => setCreateName(e.target.value)} placeholder="ref-2026" className="h-8 font-mono text-xs" />
            </div>
            <div className="min-w-40">
              <label className="mb-1 block text-[11px] font-medium text-muted-foreground" htmlFor="coherence-tpl-ep">
                {t('drift.coherence.createFrom')}
              </label>
              <Select id="coherence-tpl-ep" value={createEndpoint || (model.startsWith('tpl:') ? '' : model)} onChange={(e) => setCreateEndpoint(e.target.value)} className="h-8">
                {endpoints.map((e) => (
                  <option key={e.id} value={e.id}>
                    {e.name}
                  </option>
                ))}
              </Select>
            </div>
            <Button size="sm" onClick={() => void submitCreate()} disabled={busy || createName.trim() === ''} >
              {t('drift.coherence.createSubmit')}
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setCreateOpen(false)} disabled={busy}>
              {t('common.cancel')}
            </Button>
          </div>
          <p className="mt-1.5 text-[11px] text-muted-foreground">{t('drift.coherence.createHint')}</p>
        </div>
      )}

      {createMsg && (
        <div className={`rounded-xl border p-2 text-xs ${createMsg.ok ? 'border-ok/40 bg-ok/10 text-ok' : 'border-crit/40 bg-crit/10 text-crit'}`}>{createMsg.text}</div>
      )}

      {/* Liste des modèles (admin — suppression) + chip d'info pour tous. */}
      {templates.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] text-muted-foreground">{t('drift.coherence.groups.templates')} :</span>
          {templates.map((tp) => (
            <Badge key={tp.name} tone="default" className="gap-1 font-mono text-[10px]">
              {tp.name}
              {isAdmin && (
                <button
                  type="button"
                  className="text-muted-foreground hover:text-crit"
                  title={t('drift.coherence.deleteTemplate', { name: tp.name })}
                  onClick={() => void submitDelete(tp.name)}
                  disabled={busy}
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              )}
            </Badge>
          ))}
        </div>
      )}

      {/* Matrice catégorie × cluster. */}
      <div className="overflow-x-auto rounded-xl border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="font-medium">{t('drift.col.category')}</TableHead>
              {others.map((e) => (
                <TableHead key={e.id} className="text-center font-medium">
                  {e.name}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {DRIFT_COMPARE_CATEGORIES.map((cat) => (
              <TableRow key={cat}>
                <TableCell className="whitespace-nowrap text-xs font-medium">{t(`drift.cat.${cat}`)}</TableCell>
                {others.map((e) => {
                  const cs = cellState(cat, e.id);
                  const key = `${cat}|${e.id}`;
                  const open = openCell === key;
                  return (
                    <TableCell key={e.id} className="text-center">
                      {cs.kind === 'loading' && <span className="text-muted-foreground">…</span>}
                      {cs.kind === 'error' && (
                        <span className="text-crit" title={t('drift.coherence.cell.error')}>
                          —
                        </span>
                      )}
                      {cs.kind === 'unknown' && (
                        <span className="text-muted-foreground" title={t('drift.coherence.cell.partial')}>
                          —
                        </span>
                      )}
                      {cs.kind === 'ok' && (
                        <button type="button" onClick={() => setOpenCell(open ? null : key)} title={t('drift.coherence.cell.conform')}>
                          <Badge tone="ok" className="text-[10px]">
                            {t('drift.coherence.conform')}
                          </Badge>
                        </button>
                      )}
                      {cs.kind === 'diffs' && (
                        <button type="button" onClick={() => setOpenCell(open ? null : key)} title={t('drift.coherence.cell.diffs', { n: cs.count })}>
                          <Badge tone={SEV_TONE[cs.worst]} className="text-[10px] tabular-nums">
                            {OP_GLYPH.changed} {cs.count}
                          </Badge>
                        </button>
                      )}
                    </TableCell>
                  );
                })}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>

      <p className="text-[11px] leading-relaxed text-muted-foreground">{t('drift.coherence.hint')}</p>
      {loading && <Skeleton className="h-1 w-full" />}

      {/* Détail de la cellule ouverte (catégorie × cluster). */}
      {openCell != null && openCellDiffs.length > 0 && (
        <div className="rounded-xl border">
          <div className="border-b px-3 py-2 text-xs font-semibold">
            {t('drift.coherence.detail.title', { cat: t(`drift.cat.${openCell.split('|')[0]}`), cluster: nameOf(openCell.split('|')[1] ?? '') })}
          </div>
          <div className="max-h-72 overflow-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="font-medium">{t('drift.col.path')}</TableHead>
                  <TableHead className="font-medium">{t('drift.coherence.detail.before')}</TableHead>
                  <TableHead className="font-medium">{t('drift.coherence.detail.after')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {openCellDiffs.map((d) => (
                  <TableRow key={`${d.path}|${d.after}`}>
                    <TableCell className="max-w-72 truncate font-mono text-[11px]" title={d.path}>
                      <span className="mr-1 text-muted-foreground">{OP_GLYPH[d.op] ?? ''}</span>
                      {d.path}
                    </TableCell>
                    <TableCell className="max-w-56 truncate font-mono text-[11px] text-muted-foreground" title={d.before}>
                      {d.before === '' ? '—' : d.before}
                    </TableCell>
                    <TableCell className="max-w-56 truncate font-mono text-[11px]" title={d.after}>
                      {d.after === '' ? '—' : d.after}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </div>
      )}
    </div>
  );
}