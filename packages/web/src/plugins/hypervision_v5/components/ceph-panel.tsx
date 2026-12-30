import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { CephPayload } from '@prox4u/shared';
import {
  cephHealthTone,
  cephOsdTone,
  cephPgTone,
  cephUsageTone,
  emptyCephPayload,
} from '@prox4u/shared';
import { fetchCeph } from '../../../core/api/apiClient';
import { Badge } from '../../../components/ui/badge';

const POLL_MS = 60_000; // le script Telegraf échantillonne ~60 s

function toneClass(tone: 'ok' | 'warn' | 'crit' | 'unknown'): string {
  if (tone === 'ok') return 'text-ok';
  if (tone === 'warn') return 'text-warn';
  if (tone === 'crit') return 'text-crit';
  return 'text-muted-foreground';
}

function UsageBar({ pct }: { pct: number | null }) {
  if (pct == null) return <span className="text-[11px] text-muted-foreground">—</span>;
  const tone = cephUsageTone(pct);
  const color = tone === 'crit' ? 'bg-crit' : tone === 'warn' ? 'bg-warn' : 'bg-ok';
  return (
    <span className="flex items-center gap-1.5">
      <span className="h-1.5 w-16 overflow-hidden rounded bg-muted">
        <span className={`block h-full ${color}`} style={{ width: `${Math.min(100, pct)}%` }} />
      </span>
      <span className={`text-[11px] tabular-nums ${toneClass(tone)}`}>{pct.toFixed(0)} %</span>
    </span>
  );
}

/**
 * Panneau Ceph (issue GitHub #8) — santé du cluster de stockage : HEALTH +
 * checks + flags, monitors, grille OSDs (usage/état/latences), PGs par état,
 * pools (capacité/usage), I/O clients échantillonnés, réseaux configurés,
 * versions, CephFS/RGW si présents. `node` = filtre « OSDs portés par cet
 * hôte » (page nœud) ; les sections cluster restent visibles en compact.
 * Source : GET /api/ceph (tables Telegraf `ceph_*`, script prox4u-telegraf-ceph.sh).
 */
export function CephPanelBody({ endpointId, node }: { endpointId: string; node?: string }) {
  const { t } = useTranslation();
  const [data, setData] = useState<CephPayload>(emptyCephPayload());

  useEffect(() => {
    let alive = true;
    const load = () => {
      fetchCeph(endpointId)
        .then((d) => {
          if (alive) setData(d);
        })
        .catch(() => {
          if (alive) setData(emptyCephPayload());
        });
    };
    load();
    const id = setInterval(load, POLL_MS);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [endpointId]);

  if (data.source === 'empty') {
    return <p className="p-3 text-sm text-muted-foreground">{t('ceph.empty')}</p>;
  }

  const osds = node ? data.osds.filter((o) => o.host === node) : data.osds;
  const health = data.health;
  const hTone = cephHealthTone(health?.status);

  return (
    <div className="space-y-2.5 p-1 text-xs">
      {/* Santé globale + flags + usage */}
      {health && (
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={hTone === 'unknown' ? 'warn' : hTone}>{health.status || '—'}</Badge>
          <span className="text-[11px] text-muted-foreground">
            {t('ceph.usage')} <UsageBar pct={health.usagePct} />
          </span>
          <span className="text-[11px] text-muted-foreground">
            OSD {health.osdIn}/{health.osdTotal} · PG {health.pgTotal}
          </span>
          {health.flags.map((f) => (
            <Badge key={f} tone="warn">
              {f}
            </Badge>
          ))}
        </div>
      )}

      {/* Checks de santé */}
      {health && health.checks.length > 0 && (
        <div className="space-y-0.5">
          {health.checks.slice(0, 6).map((c) => (
            <div key={c.code} className="flex items-start gap-1.5">
              <span className={`mt-1 h-1.5 w-1.5 shrink-0 rounded-full ${c.severity === 'err' ? 'bg-crit' : 'bg-warn'}`} />
              <span className="min-w-0 flex-1 truncate text-[11px]" title={c.summary}>
                <span className="font-mono">{c.code}</span> — {c.summary}
              </span>
            </div>
          ))}
        </div>
      )}

      {/* Monitors */}
      {data.mons.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] text-muted-foreground">{t('ceph.monitors')} :</span>
          {data.mons.map((m) => (
            <Badge key={m.mon} tone={m.inQuorum ? 'ok' : 'warn'}>
              {m.mon}
            </Badge>
          ))}
        </div>
      )}

      {/* OSDs */}
      {osds.length > 0 && (
        <div>
          <div className="mb-1 text-[11px] font-medium text-muted-foreground">{t('ceph.osds')}</div>
          <div className="space-y-0.5">
            {osds.map((o) => {
              const tone = cephOsdTone(o);
              return (
                <div key={o.osd} className="flex items-center gap-2">
                  <span className="w-10 shrink-0 font-mono text-[11px]">osd.{o.osd}</span>
                  {o.host && <span className="w-20 shrink-0 truncate text-[11px] text-muted-foreground">{o.host}</span>}
                  <UsageBar pct={o.usagePct} />
                  <Badge tone={o.state === 'in' ? 'ok' : 'crit'}>{o.state === 'in' ? t('ceph.in') : t('ceph.out')}</Badge>
                  {o.up === false && <Badge tone="crit">down</Badge>}
                  {o.commitMs != null && (
                    <span className="text-[10px] text-muted-foreground">
                      {t('ceph.commit')} {o.commitMs} ms · {t('ceph.apply')} {o.applyMs ?? '—'} ms
                    </span>
                  )}
                  {tone === 'crit' && <span className="sr-only">crit</span>}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* PGs par état */}
      {data.pgs.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] text-muted-foreground">{t('ceph.pgs')} :</span>
          {data.pgs.map((p) => {
            const tone = cephPgTone(p.state);
            return (
              <Badge key={p.state} tone={tone === 'unknown' ? 'warn' : tone}>
                {p.state} ×{p.count}
              </Badge>
            );
          })}
        </div>
      )}

      {/* Pools (capacité/usage) */}
      {data.pools.length > 0 && (
        <div>
          <div className="mb-1 text-[11px] font-medium text-muted-foreground">{t('ceph.pools')}</div>
          <div className="space-y-0.5">
            {data.pools.map((p) => (
              <div key={p.pool} className="flex items-center gap-2">
                <span className="w-24 shrink-0 truncate font-mono text-[11px]">{p.pool}</span>
                <UsageBar pct={p.usedPct} />
                {p.usedBytes != null && p.totalBytes != null && (
                  <span className="text-[10px] text-muted-foreground">
                    {(p.usedBytes / 2 ** 30).toFixed(0)} / {(p.totalBytes / 2 ** 30).toFixed(0)} GiB
                  </span>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* I/O clients (échantillonné) */}
      {data.io.length > 0 && (
        <div>
          <div className="mb-1 text-[11px] font-medium text-muted-foreground">{t('ceph.io')}</div>
          <div className="space-y-0.5">
            {data.io.map((i) => (
              <div key={i.pool} className="flex items-center gap-2">
                <span className="w-24 shrink-0 truncate font-mono text-[11px]">{i.pool}</span>
                <span className="text-[11px] tabular-nums text-ok">
                  {t('ceph.read')} {i.readBps != null ? `${(i.readBps / 2 ** 20).toFixed(1)} MiB/s` : '—'}
                </span>
                <span className="text-[11px] tabular-nums text-muted-foreground">
                  {t('ceph.write')} {i.writeBps != null ? `${(i.writeBps / 2 ** 20).toFixed(1)} MiB/s` : '—'}
                </span>
                <span className="text-[11px] tabular-nums text-muted-foreground">
                  {i.opsPerSec != null ? `${i.opsPerSec.toFixed(0)} ${t('ceph.ops')}` : ''}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Réseaux configurés + versions + CephFS/RGW */}
      {(data.nets.length > 0 || data.versions.length > 0 || data.fs.length > 0 || data.rgw.length > 0) && (
        <div className="flex flex-wrap items-center gap-1.5 border-t pt-1.5">
          {data.nets.map((n) => (
            <span key={`${n.node}/${n.scope}`} className="text-[10px] text-muted-foreground" title={t('ceph.nets')}>
              {n.scope} : <span className="font-mono">{n.network}</span>
            </span>
          ))}
          {data.versions.map((v) => (
            <Badge key={v.component} tone="ok" className="shrink-0">
              {v.component} {v.version}
            </Badge>
          ))}
          {data.fs.map((f) => (
            <Badge key={f.fs} tone="ok">
              {t('ceph.fs')} : {f.fs}
            </Badge>
          ))}
          {data.rgw.length > 0 && <Badge tone="ok">{t('ceph.rgw')}</Badge>}
        </div>
      )}
    </div>
  );
}