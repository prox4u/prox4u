import { useTranslation } from 'react-i18next';
import * as echarts from 'echarts';
import { Download } from 'lucide-react';
import { useEChart } from '../../hooks/use-echart';

/**
 * Carte « graphique de rapport » (piste G6, GitHub #59) — graphique ECharts +
 * bouton **PNG natif** (`getDataURL()` : le canvas ECharts s'exporte sans
 * dépendance, fond blanc pour l'impression/partage).
 *
 * Utilisée par les rapports analytiques imprimables (/costs E1/E2/E3,
 * /drift D1). Le graphique s'imprime tel quel dans le PDF navigateur
 * (`break-inside: avoid` — une carte ne se coupe pas entre deux pages).
 */
export function ReportChart({
  title,
  option,
  height = 260,
}: {
  title: string;
  option: echarts.EChartsOption | null;
  height?: number;
}) {
  const { t } = useTranslation();
  const ref = useEChart(option);

  function downloadPng() {
    const el = ref.current;
    if (!el) return;
    const chart = echarts.getInstanceByDom(el);
    if (!chart) return;
    // Fond blanc forcé : le PNG se partage/imprime indépendamment du thème.
    const url = chart.getDataURL({ type: 'png', pixelRatio: 2, backgroundColor: '#ffffff' });
    const a = document.createElement('a');
    a.href = url;
    a.download = `${title
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^\p{L}\p{N}]+/gu, '-')
      .replace(/^-|-$/g, '')
      .toLowerCase()}.png`;
    a.click();
  }

  return (
    <div className="rounded-xl border bg-card p-3 print:break-inside-avoid">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{title}</h2>
        <button
          type="button"
          onClick={downloadPng}
          className="no-print inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[10px] text-muted-foreground hover:bg-secondary hover:text-foreground"
          title={t('report.pngHint')}
        >
          <Download className="h-3 w-3" />
          {t('report.png')}
        </button>
      </div>
      <div ref={ref} style={{ height }} className="w-full" />
    </div>
  );
}