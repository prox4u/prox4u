import { useTranslation } from 'react-i18next';

/**
 * En-tête de rapport IMPRIMABLE (piste G6, GitHub #59) — invisible à l'écran
 * (`hidden print:block`), rendu uniquement dans le PDF navigateur
 * (`window.print()`) : marque Prox4u, titre du rapport, périmètre (endpoint,
 * fenêtre) et date de génération. Mécanisme générique réutilisable par tous
 * les rapports analytiques (coûts, drift, audit…).
 */
export function PrintHeader({ title, meta }: { title: string; meta?: string }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language === 'en' ? 'en-GB' : 'fr-FR';
  const date = new Intl.DateTimeFormat(locale, { dateStyle: 'long', timeStyle: 'short' }).format(new Date());
  return (
    <div className="hidden print:mb-4 print:block print:border-b-2 print:border-neutral-800 print:pb-2">
      <div className="flex items-baseline justify-between">
        <span className="text-sm font-bold tracking-tight">Prox4u</span>
        <span className="text-[10px] text-neutral-600">{t('report.generatedAt', { date })}</span>
      </div>
      <h1 className="mt-1 text-base font-semibold">{title}</h1>
      {meta && <p className="mt-0.5 text-[11px] text-neutral-600">{meta}</p>}
    </div>
  );
}