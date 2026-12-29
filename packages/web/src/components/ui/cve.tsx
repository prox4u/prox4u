import { useTranslation } from 'react-i18next';
import { ExternalLink } from 'lucide-react';
import type { DebsecanUrgency, NodeCvePackage } from '@prox4u/shared';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from './table';

/**
 * Éléments CVE partagés (piste F2, GitHub #65) — carte overview
 * (hypervision_v5 `cve-nodes-card`, ex-v4) + widget Résumé nœud (ex-vm-view_v4
 * `cve-card`) : badge d'urgence, lien Debian Security Tracker par
 * identifiant, table CVE × paquets installés et ligne d'explication.
 *
 * Lien tracker : `https://security-tracker.debian.org/tracker/<bug>` —
 * valable pour les `CVE-*` ET les `DSA-*` (debsecan peut rapporter des
 * DSA). Debsecan ne fournit PAS de descriptions : le tracker est la
 * source officielle (description, paquets corrigés, affectations).
 */

export const URGENCY_CLS: Record<DebsecanUrgency, string> = {
  high: 'bg-crit/15 text-crit',
  medium: 'bg-warn/15 text-warn',
  low: 'bg-secondary text-muted-foreground',
  none: 'bg-secondary text-muted-foreground',
};

/** URL du Debian Security Tracker pour un identifiant (CVE-* ou DSA-*). */
export function cveTrackerUrl(bug: string): string {
  return `https://security-tracker.debian.org/tracker/${encodeURIComponent(bug)}`;
}

/** Badge d'urgence — teinte par niveau (aucun palier critique côté debsecan). */
export function CveUrgencyBadge({ urgency, count }: { urgency: DebsecanUrgency; count?: number }) {
  const { t } = useTranslation();
  if (count !== undefined && count <= 0) return null;
  return (
    <span className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium tabular-nums ${URGENCY_CLS[urgency]}`}>
      {count !== undefined ? `${count} ` : ''}
      {t(`cve.urgency.${urgency}`)}
    </span>
  );
}

/**
 * Identifiant de vulnérabilité cliquable → Debian Security Tracker
 * (nouvel onglet, rel=noopener). Title = explication du lien.
 */
export function CveBugLink({ bug }: { bug: string }) {
  const { t } = useTranslation();
  return (
    <a
      href={cveTrackerUrl(bug)}
      target="_blank"
      rel="noopener noreferrer"
      title={t('cve.tracker')}
      className="inline-flex items-center gap-0.5 font-mono text-[11px] text-primary underline decoration-dotted underline-offset-2 hover:decoration-solid"
    >
      {bug}
      <ExternalLink className="h-2.5 w-2.5 shrink-0 opacity-60" aria-hidden />
    </a>
  );
}

/**
 * Table CVE × paquets installés — tri FOURNI par le serveur (urgence desc,
 * puis bug). Bug ID = lien tracker (#65). Version installée → première
 * version corrigée annoncée par debsecan.
 */
export function CvePackagesTable({ packages }: { packages: NodeCvePackage[] }) {
  const { t } = useTranslation();
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>{t('cve.col.bug')}</TableHead>
          <TableHead>{t('cve.col.package')}</TableHead>
          <TableHead>{t('cve.col.version')}</TableHead>
          <TableHead>{t('cve.col.urgency')}</TableHead>
          <TableHead>{t('cve.col.flags')}</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {packages.map((p) => (
          <TableRow key={`${p.bug}/${p.pkg}`}>
            <TableCell>
              <CveBugLink bug={p.bug} />
            </TableCell>
            <TableCell className="text-xs">{p.pkg}</TableCell>
            <TableCell
              className="font-mono text-[11px] text-muted-foreground"
              title={p.fixed.length > 0 ? t('cve.fixedHint') : undefined}
            >
              {p.version ?? '—'}
              {p.fixed.length > 0 && <span className="ml-1 text-[10px] text-ok">→ {p.fixed[0]}</span>}
            </TableCell>
            <TableCell>
              <span className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium ${URGENCY_CLS[p.urgency]}`}>
                {t(`cve.urgency.${p.urgency}`)}
              </span>
            </TableCell>
            <TableCell className="text-[10px]">
              <span className="flex flex-wrap gap-1">
                {p.fixable && <span className="rounded bg-ok/15 px-1 py-0.5 text-ok">{t('cve.flag.fixable')}</span>}
                {p.remote && <span className="rounded bg-crit/15 px-1 py-0.5 text-crit">{t('cve.flag.remote')}</span>}
                {p.obsolete && (
                  <span className="rounded bg-secondary px-1 py-0.5 text-muted-foreground">{t('cve.flag.obsolete')}</span>
                )}
              </span>
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

/**
 * Ligne d'explication (pied de carte / sous la table) — #65 : le widget
 * seul ne dit pas CEQU'IL FAIT ENCORE. Rappelle : urgence Debian ≠ CVSS,
 * « corrigeable » = dépôt corrigé disponible, lien tracker.
 */
export function CveExplainHint({ className }: { className?: string }) {
  const { t } = useTranslation();
  return (
    <p className={`text-[10px] leading-snug text-muted-foreground ${className ?? ''}`}>
      {t('cve.explain')}{' '}
      <a
        href="https://security-tracker.debian.org/tracker/"
        target="_blank"
        rel="noopener noreferrer"
        className="text-primary underline decoration-dotted underline-offset-2 hover:decoration-solid"
      >
        security-tracker.debian.org
      </a>
    </p>
  );
}