import { useTranslation } from 'react-i18next';
import type { AuditScore } from '@prox4u/shared';
import { Badge } from '../../../components/ui/badge';

/**
 * 62 OVW-E (plan 62) — lot ② : carte « Audit / best-practices » de la Vue
 * d'ensemble — score de CONFIGURATION par cluster du périmètre (snapshot WS
 * `audit` — zéro API) + pire constat actif + lien `/audit`. Gâtée par le
 * module `audit` (spec `module: 'audit'` — filtre visibleWidgetSpecs).
 */

export interface AuditSummaryEp {
  id: string;
  name: string;
  audit: AuditScore | null;
}

/** Tonalité du score (miroir du seuil libellé : ≥80 Conforme, 50–79, <50). */
function scoreTone(score: number): 'ok' | 'warn' | 'crit' {
  return score >= 80 ? 'ok' : score >= 50 ? 'warn' : 'crit';
}

export function AuditSummaryBody({ eps }: { eps: AuditSummaryEp[] }) {
  const { t } = useTranslation();
  if (eps.length === 0) return <p className="p-3 text-sm text-muted-foreground">—</p>;
  return (
    <div className="space-y-1.5 p-1">
      {eps.map((ep) => {
        const a = ep.audit;
        const worst = a?.findings[0] ?? null;
        return (
          <div key={ep.id} className="flex items-center gap-2 rounded-lg border px-2.5 py-1.5">
            <a href={`/audit?ep=${encodeURIComponent(ep.id)}`} className="min-w-0 flex-1 truncate text-xs font-medium hover:underline">
              {ep.name}
            </a>
            {a == null ? (
              <span className="text-[11px] text-muted-foreground">—</span>
            ) : (
              <>
                <Badge tone={scoreTone(a.score)} className="shrink-0">
                  {a.score}/100
                </Badge>
                <span className="shrink-0 text-[11px] text-muted-foreground">{t(a.labelKey)}</span>
                {worst != null && (
                  <span className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground">
                    {t('audit.summary.counts', { crit: a.counts.crit, warn: a.counts.warn, info: a.counts.info })}
                    {worst.severity === 'crit' ? ` — ${t(worst.messageKey, worst.params ?? {})}` : ''}
                  </span>
                )}
              </>
            )}
          </div>
        );
      })}
      <p className="px-1 text-[11px] text-muted-foreground">{t('audit.summary.hint')}</p>
    </div>
  );
}