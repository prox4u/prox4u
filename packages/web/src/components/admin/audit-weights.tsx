import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { RotateCcw, Save, Scale, Trash2 } from 'lucide-react';
import { CHECKS_META, type AuditSeverity, type AuditWeightsResponse } from '@prox4u/shared';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../ui/table';
import { auditWeightsApi } from '../../plugins/audit/lib/audit-api';

/** Sévérité → teinte du badge (miroir de la page /audit). */
const SEV_TONE: Record<AuditSeverity, 'crit' | 'warn' | 'default'> = {
  crit: 'crit',
  warn: 'warn',
  info: 'default',
};

/**
 * Onglet Administration « Poids d'audit » (module audit).
 *
 * Le poids d'un check = points retirés au score de configuration par CHACUN de
 * ses constats (toutes sévérités confondues). Laisser vide = pénalité par
 * défaut de la sévérité (audit.json ou défauts codés). Un poids à 0 affiche les
 * constats sans pénaliser le score.
 *
 * Persistance data/audit-weights.json (serveur) ; le poller recalcule le score
 * au tick suivant (≤ 5 s) — la jauge « Score de configuration » et la page
 * /audit suivent sans rechargement.
 */
export function AuditWeights() {
  const { t } = useTranslation();
  const [penalties, setPenalties] = useState<Record<AuditSeverity, number> | null>(null);
  const [weights, setWeights] = useState<Record<string, number>>({});
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  /** Synchronise l'état local depuis une réponse serveur. */
  const apply = useCallback((res: AuditWeightsResponse) => {
    setPenalties(res.penalties);
    setWeights(res.weights);
    const next: Record<string, string> = {};
    for (const m of CHECKS_META) {
      next[m.id] = res.weights[m.id] !== undefined ? String(res.weights[m.id]) : '';
    }
    setDraft(next);
  }, []);

  const load = useCallback(async () => {
    try {
      apply(await auditWeightsApi.list());
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [apply]);

  useEffect(() => {
    void load();
  }, [load]);

  function setDraftValue(check: string, val: string) {
    setSaved(false);
    setDraft((d) => ({ ...d, [check]: val }));
  }

  async function save() {
    // Ne remonter que les valeurs saisies (non vides) et numériques. Le serveur
    // re-vide les clés inconnues et borne [0, 100] (400 sinon).
    const next: Record<string, number> = {};
    for (const [check, raw] of Object.entries(draft)) {
      if (raw.trim() === '') continue;
      const v = Number(raw);
      if (Number.isFinite(v)) next[check] = v;
    }
    setBusy(true);
    setError(null);
    try {
      apply(await auditWeightsApi.save(next));
      setSaved(true);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function resetOne(check: string) {
    setBusy(true);
    setError(null);
    try {
      apply(await auditWeightsApi.resetOne(check));
      setSaved(true);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function resetAll() {
    if (!window.confirm(t('auditWeights.resetAll.confirm'))) return;
    setBusy(true);
    setError(null);
    try {
      apply(await auditWeightsApi.resetAll());
      setSaved(true);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const anyCustom = Object.keys(weights).length > 0;

  return (
    <div className="flex max-w-4xl flex-col gap-4">
      {error && (
        <p role="alert" className="rounded-lg border border-crit/30 bg-crit/10 px-3 py-2 text-xs text-crit">
          {t('auditWeights.error', { msg: error })}
        </p>
      )}
      {saved && (
        <p role="status" className="rounded-lg border border-ok/30 bg-ok/10 px-3 py-2 text-xs text-ok">
          {t('auditWeights.saved')}
        </p>
      )}

      <section className="space-y-1">
        <div className="flex items-center gap-2">
          <Scale className="h-4 w-4" />
          <h3 className="text-sm font-semibold">{t('auditWeights.title')}</h3>
        </div>
        <p className="text-xs text-muted-foreground">{t('auditWeights.hint')}</p>
      </section>

      {!penalties ? (
        <p className="rounded-lg border border-dashed px-4 py-10 text-center text-xs text-muted-foreground">…</p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t('auditWeights.check')}</TableHead>
              <TableHead className="w-28">{t('auditWeights.severity')}</TableHead>
              <TableHead className="w-24">{t('auditWeights.default')}</TableHead>
              <TableHead className="w-36">{t('auditWeights.custom')}</TableHead>
              <TableHead className="w-10" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {CHECKS_META.map((m) => {
              const def = penalties[m.severity];
              const custom = weights[m.id];
              return (
                <TableRow key={m.id}>
                  <TableCell>
                    <div className="font-medium">{t(m.titleKey)}</div>
                    <div className="font-mono text-[10px] text-muted-foreground">{m.id}</div>
                  </TableCell>
                  <TableCell>
                    <Badge tone={SEV_TONE[m.severity]}>{t(`audit.severity.${m.severity}`)}</Badge>
                  </TableCell>
                  <TableCell className="text-muted-foreground">−{def}</TableCell>
                  <TableCell>
                    <Input
                      type="number"
                      value={draft[m.id] ?? ''}
                      min={0}
                      max={100}
                      step="any"
                      placeholder={`−${def}`}
                      onChange={(e) => setDraftValue(m.id, e.target.value)}
                      className="w-28"
                    />
                  </TableCell>
                  <TableCell>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => void resetOne(m.id)}
                      disabled={busy || custom === undefined}
                      title={t('auditWeights.reset')}
                    >
                      <RotateCcw className="h-3.5 w-3.5 text-muted-foreground" />
                    </Button>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}

      <p className="text-xs text-muted-foreground">{t('auditWeights.footnote')}</p>

      {!anyCustom && penalties !== null && (
        <p className="text-xs text-muted-foreground">{t('auditWeights.noneDefined')}</p>
      )}

      <div className="flex items-center gap-2">
        <Button variant="outline" size="md" onClick={() => void save()} disabled={busy || penalties === null}>
          <Save className="h-3.5 w-3.5" /> {busy ? '…' : t('auditWeights.save')}
        </Button>
        <Button variant="ghost" size="md" onClick={() => void resetAll()} disabled={busy || !anyCustom}>
          <Trash2 className="mr-1 h-3.5 w-3.5 text-crit" /> {t('auditWeights.resetAll')}
        </Button>
      </div>
    </div>
  );
}