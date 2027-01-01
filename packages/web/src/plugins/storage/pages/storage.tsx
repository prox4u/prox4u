import { useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { RefreshCw } from 'lucide-react';
import { fetchStorageInventory } from '../../../core/api/apiClient';
import type { StorageInventoryResponse } from '../../../core/api/types';
import { StorageInventory } from '../components/storage-inventory';
import { StorageVolumes } from '../components/storage-volumes';
import { useMulti } from '../../../core/data/use-endpoint';
import { cn } from '../../../lib/utils';

export function StoragePage() {
  const { t } = useTranslation();
  const multi = useMulti();
  const [data, setData] = useState<StorageInventoryResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  // Vue + recherche + type : synchronisées dans l'URL (deep-link partageable).
  const [searchParams, setSearchParams] = useSearchParams();
  const view = searchParams.get('view') ?? 'all';
  const query = searchParams.get('q') ?? '';
  const typeSel = searchParams.get('type') ?? '';
  /** Sélection « item exact » (recherche globale topbar) : `<endpointId>/<datastore>` = clé de ligne. */
  const sel = searchParams.get('sel') ?? '';
  const range = (searchParams.get('range') === 'month' ? 'month' : 'year') as 'year' | 'month';
  const setRange = (r: 'year' | 'month') =>
    setSearchParams((p) => {
      if (r === 'year') p.delete('range');
      else p.set('range', r);
      return p;
    }, { replace: true });
  const setView = (v: string) => {
    setSearchParams((p) => {
      if (v === 'all') p.delete('view');
      else p.set('view', v);
      p.delete('type'); // la sélection de type est propre à la vue
      p.delete('sel'); // ne pas conserver une sélection d'un autre endpoint
      return p;
    }, { replace: true });
  };
  const setQuery = (q: string) =>
    setSearchParams((p) => {
      if (q) p.set('q', q);
      else p.delete('q');
      return p;
    }, { replace: true });
  const setType = (ty: string) =>
    setSearchParams((p) => {
      if (ty) p.set('type', ty);
      else p.delete('type');
      return p;
    }, { replace: true });

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setData(await fetchStorageInventory());
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const endpoints = data?.endpoints ?? [];
  const endpointNames = useMemo(() => {
    const m: Record<string, string> = {};
    for (const e of multi?.endpoints ?? []) m[e.id] = e.name;
    return m;
  }, [multi]);

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-lg font-semibold tracking-tight">{t('storage.title')}</h1>
        <p className="mt-1 max-w-3xl text-xs leading-relaxed text-muted-foreground">{t('storage.hint')}</p>
      </div>

      {loading && !data ? (
        <div className="flex h-[400px] items-center justify-center rounded-xl border text-sm text-muted-foreground">
          {t('storage.loading')}
        </div>
      ) : error && !data ? (
        <div className="flex h-[400px] items-center justify-center rounded-xl border border-crit/40 bg-crit/10 px-4 text-sm text-crit">
          {t('storage.error', { error })}
        </div>
      ) : (
        <div className="space-y-4">
          <StorageVolumes endpoints={endpoints} multi={multi} view={view} endpointNames={endpointNames} />
          <div className="flex items-stretch gap-2">
            <div className="min-w-0 flex-1">
              <StorageInventory
              endpoints={endpoints}
              endpointNames={endpointNames}
              view={view}
              onViewChange={setView}
              query={query}
              onQueryChange={setQuery}
              typeSel={typeSel}
              onTypeChange={setType}
              sel={sel}
              range={range}
              onRangeChange={setRange}
            />
          </div>
          <button
            onClick={() => void load()}
            className="flex shrink-0 items-center gap-1.5 self-start rounded-md border bg-card px-2.5 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
          >
              <RefreshCw className={cn('h-3 w-3', loading && 'animate-spin')} />
              {t('storage.refresh')}
            </button>
          {/* 60 P2 S1 (plan 60) — fraîcheur : l'inventaire est en cache REST 5 min
              (les volumes restent live WS 5 s) — badge explicite, pas d'auto-refresh. */}
          <span className="self-start rounded-md border bg-card px-2 py-1.5 text-[11px] text-muted-foreground">
            {t('storage.fresh.cache')}
          </span>
          </div>
        </div>
      )}
    </div>
  );
}
