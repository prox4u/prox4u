import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Info } from 'lucide-react';
import type { CephClusterPayload, CephPayloadV2, CephTone } from '@prox4u/shared';
import {
  cephHealthTone,
  cephOsdTone,
  cephPgTone,
  cephUsageTone,
  emptyCephPayloadV2,
} from '@prox4u/shared';
import { fetchCephV2 } from '../../../core/api/apiClient';
import { Badge } from '../../../components/ui/badge';
import { Select } from '../../../components/ui/input';

const POLL_MS = 60_000;

function toneClass(tone: CephTone): string {
  if (tone === 'ok') return 'text-ok';
  if (tone === 'warn') return 'text-warn';
  if (tone === 'crit') return 'text-crit';
  return 'text-muted-foreground';
}

function toneBg(tone: CephTone): string {
  if (tone === 'ok') return 'bg-ok';
  if (tone === 'warn') return 'bg-warn';
  if (tone === 'crit') return 'bg-crit';
  return 'bg-muted-foreground';
}

function badgeTone(tone: CephTone): 'default' | 'ok' | 'warn' | 'crit' {
  return tone === 'unknown' ? 'default' : tone;
}

/** Une valeur absente reste inconnue : jamais de faux 0 % vert. */
function UsageBar({ pct, wide }: { pct: number | null; wide?: boolean }) {
  if (pct == null) return <span className="text-[11px] text-muted-foreground">—</span>;
  const tone = cephUsageTone(pct);
  return (
    <span className="flex items-center gap-1.5">
      <span className={`h-2 overflow-hidden rounded bg-muted ${wide ? 'w-full' : 'w-16'}`}>
        <span className={`block h-full ${toneBg(tone)}`} style={{ width: `${Math.min(100, Math.max(0, pct))}%` }} />
      </span>
      {!wide && <span className={`text-[11px] tabular-nums ${toneClass(tone)}`}>{pct.toFixed(0)} %</span>}
    </span>
  );
}

function InfoHint({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const place = () => {
    const r = btnRef.current?.getBoundingClientRect();
    if (r) setPos({ top: r.top - 8, left: Math.min(Math.max(r.left + r.width / 2, 140), window.innerWidth - 140) });
  };
  const show = () => { place(); setOpen(true); };
  const hide = () => setOpen(false);
  return (
    <>
      <button
        ref={btnRef}
        type="button"
        aria-label={text}
        aria-expanded={open}
        className="ml-1 inline-flex cursor-help align-middle text-muted-foreground transition-colors hover:text-foreground focus-visible:text-foreground focus-visible:outline-none"
        onMouseEnter={show}
        onMouseLeave={hide}
        onFocus={show}
        onBlur={hide}
        onClick={() => (open ? hide() : show())}
      >
        <Info className="h-3.5 w-3.5" aria-hidden />
      </button>
      {open && pos && createPortal(
        <span
          role="tooltip"
          style={{ top: pos.top, left: pos.left, transform: 'translate(-50%, -100%)' }}
          className="pointer-events-none fixed z-[100] w-72 rounded-md border border-border bg-card px-2.5 py-2 text-[10px] font-normal leading-snug text-card-foreground shadow-lg"
        >
          {text}
        </span>,
        document.body,
      )}
    </>
  );
}

function Kpi({ label, hint, children, sub }: { label: string; hint?: string; children: ReactNode; sub?: string }) {
  return (
    <div className="rounded-md border border-border px-2.5 py-2">
      <div className="text-[10px] uppercase tracking-wide text-muted-foreground">
        {label}{hint && <InfoHint text={hint} />}
      </div>
      <div className="mt-0.5 text-base font-semibold leading-tight">{children}</div>
      {sub && <div className="mt-0.5 text-[10px] text-muted-foreground">{sub}</div>}
    </div>
  );
}

function GiB(bytes: number | null): string {
  if (bytes == null) return '—';
  const g = bytes / 2 ** 30;
  return g >= 100 ? `${g.toFixed(0)}` : g.toFixed(1);
}

/** Le host v2 peut porter osdHost sur la ligne ; host reste le repli legacy. */
function osdRowHost(cluster: CephClusterPayload, row: CephClusterPayload['osds'][number]): string | null {
  const v2Host = 'osdHost' in row ? row.osdHost : undefined;
  const host = typeof v2Host === 'string' ? v2Host : row.host;
  const hosts = cluster.osdHosts ?? [];
  // Avec un seul host connu, osdHost peut compléter une ligne legacy sans host.
  return host ?? (hosts.length === 1 ? cluster.osdHost : null);
}

function osdRowTone(row: CephClusterPayload['osds'][number]): CephTone {
  if (row.state === 'unknown') return 'unknown';
  // out/down reste critique même si up est absent ; in sans up est inconnu.
  if (row.up == null && row.state !== 'out') return 'unknown';
  return cephOsdTone(row);
}

/** Statut propre d'un service ; ne jamais hériter du HEALTH global du cluster. */
function serviceTone(status: string | null | undefined): CephTone {
  const value = (status ?? '').trim().toLowerCase();
  if (!value || value === 'unknown') return 'unknown';
  if (value.includes('down') || value.includes('err') || value.includes('fail')) return 'crit';
  if (value.includes('degraded') || value.includes('warn')) return 'warn';
  if (value.includes('up') || value.includes('active') || value.includes('ok')) return 'ok';
  return 'unknown';
}

/**
 * Panneau Ceph v6 : une vue CephClusterPayload à la fois. En cas d'ambiguïté,
 * aucun cluster top-level n'est utilisé : le choix doit être explicite.
 */
export function CephPanelBody({ endpointId, node }: { endpointId: string; node?: string }) {
  const { t } = useTranslation();
  const [data, setData] = useState<CephPayloadV2>(() => emptyCephPayloadV2());
  const [selectedCluster, setSelectedCluster] = useState('');

  useEffect(() => {
    let alive = true;
    setSelectedCluster('');
    const load = () => {
      fetchCephV2(endpointId)
        .then((d) => { if (alive) setData(d); })
        .catch(() => { if (alive) setData(emptyCephPayloadV2()); });
    };
    load();
    const id = setInterval(load, POLL_MS);
    return () => { alive = false; clearInterval(id); };
  }, [endpointId]);

  const clusters = data.clusters ?? [];
  const explicit = selectedCluster ? clusters.find((c) => c.clusterId === selectedCluster) ?? null : null;
  const single = !selectedCluster && clusters.length === 1 && !data.ambiguous && clusters[0]?.clusterId !== 'unknown'
    ? clusters[0]
    : null;
  const cluster = data.source === 'empty' ? null : explicit ?? single;
  const needsSelection = !cluster && (clusters.length > 1 || data.ambiguous);
  const health = cluster?.health ?? null;
  const hTone = cephHealthTone(health?.status);
  const osds = node && cluster
    ? cluster.osds.filter((o) => osdRowHost(cluster, o) === node)
    : cluster?.osds ?? [];
  const osdTone: CephTone = !health || health.osdOut == null || health.osdIn == null || health.osdTotal == null
    ? 'unknown'
    : health.osdOut > 0 || health.osdIn < health.osdTotal ? 'crit' : 'ok';
  const errors = [...new Set([...(data.errors ?? []), ...(cluster?.errors ?? [])])];
  const showStale = cluster
    ? cluster.stale && cluster.source !== 'empty'
    : clusters.some((c) => c.stale && c.source !== 'empty');

  return (
    <div className="space-y-3 p-1 text-xs">
      {(clusters.length > 1 || data.ambiguous) && (
        <label className="flex items-center gap-2 text-[11px] text-muted-foreground">
          <span>{t('ceph.cluster')}</span>
          <Select
            aria-label={t('ceph.cluster')}
            value={selectedCluster}
            onChange={(e) => setSelectedCluster(e.target.value)}
            className="h-7 max-w-xs"
          >
            <option value="">{t('ceph.cluster.select')}</option>
            {clusters.map((c) => <option key={c.clusterId} value={c.clusterId}>{c.clusterId}</option>)}
          </Select>
        </label>
      )}
      {needsSelection && (
        <div className="rounded-md border border-warn/40 bg-warn/5 px-2.5 py-2 text-warn">
          {selectedCluster ? t('ceph.cluster.unavailable') : t('ceph.cluster.required')}
        </div>
      )}
      {showStale && (
        <div className="rounded-md border border-warn/40 bg-warn/5 px-2.5 py-2 text-warn">{t('ceph.stale')}</div>
      )}
      {errors.length > 0 && (
        <div className="rounded-md border border-crit/40 bg-crit/5 px-2.5 py-2 text-crit" title={errors.join('\n')}>
          {t('ceph.errors')} {errors.join(' · ')}
        </div>
      )}
      {data.source === 'empty' && <p className="p-3 text-sm text-muted-foreground">{t('ceph.empty')}</p>}
      {!cluster && !needsSelection && data.source !== 'empty' && (
        <p className="p-3 text-sm text-muted-foreground">{t('ceph.empty')}</p>
      )}
      {cluster && health && (
        <div className="flex flex-wrap items-center gap-3 rounded-md border border-border px-3 py-2">
          <Badge tone={badgeTone(hTone)}>{health.status || t('ceph.unknown')}</Badge>
          <div className="min-w-0 flex-1">
            <div className="mb-1 flex items-baseline justify-between text-[11px]">
              <span className="text-muted-foreground">
                {t('ceph.usage')}<InfoHint text={t('ceph.hint.usage')} />
              </span>
              <span className={`font-semibold tabular-nums ${toneClass(cephUsageTone(health.usagePct))}`}>
                {health.usagePct != null ? `${health.usagePct.toFixed(1)} %` : '—'}
              </span>
            </div>
            <UsageBar pct={health.usagePct} wide />
          </div>
          {health.flags.map((f) => <Badge key={f} tone="warn">{f}</Badge>)}
        </div>
      )}

      {cluster && (
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          <Kpi
            label={t('ceph.osds')}
            hint={t('ceph.hint.osds')}
            sub={node && health ? `${t('ceph.osdsCluster')} : ${health.osdIn ?? '—'}/${health.osdTotal ?? '—'}` : undefined}
          >
            <span className={toneClass(osdTone)}>
              {node
                ? osds.length > 0 ? `${osds.filter((o) => o.state === 'in' && o.up === true).length}/${osds.length}` : '—'
                : health ? `${health.osdIn ?? '—'}/${health.osdTotal ?? '—'}` : '—'}
            </span>
            <span className="ml-1.5 inline-flex gap-0.5 align-middle">
              {osds.map((o) => {
                const tone = osdRowTone(o);
                return <span key={o.osd} title={o.state} className={`h-2 w-2 rounded-full ${toneBg(tone)}`} />;
              })}
            </span>
          </Kpi>
          <Kpi label={t('ceph.pgs')} hint={t('ceph.hint.pgs')}>
            <span className="tabular-nums">{health?.pgTotal ?? '—'}</span>
            {cluster.pgs.length > 0 && (
              <span className="ml-1.5 inline-flex max-w-full flex-wrap gap-1 align-middle">
                {cluster.pgs.map((p) => {
                  const pt = cephPgTone(p.state);
                  return (
                    <Badge key={p.state} tone={badgeTone(pt)}>
                      {p.state} ×{p.count ?? '—'}
                    </Badge>
                  );
                })}
              </span>
            )}
          </Kpi>
          <Kpi label={t('ceph.monitors')} hint={t('ceph.hint.mons')} sub={cluster.mons.map((m) => m.mon).join(', ')}>
            <span className="inline-flex gap-0.5">
              {cluster.mons.map((m) => (
                <span key={m.mon} title={m.inQuorum == null ? t('ceph.unknown') : String(m.inQuorum)} className={`h-2.5 w-2.5 rounded-full ${m.inQuorum == null ? 'bg-muted-foreground' : m.inQuorum ? 'bg-ok' : 'bg-crit'}`} />
              ))}
              {cluster.mons.length === 0 && <span className="text-muted-foreground">—</span>}
            </span>
          </Kpi>
          <Kpi label={t('ceph.versions')} hint={t('ceph.hint.versions')} sub={cluster.versions.map((v) => v.component).join(', ')}>
            <span className="tabular-nums">
              {cluster.versions.find((v) => v.component === 'mon')?.version.split(' ')[2]
                ?? cluster.versions[0]?.version.split(' ')[0] ?? '—'}
            </span>
          </Kpi>
        </div>
      )}

      {health && health.checks.length > 0 && (
        <div className="space-y-0.5 rounded-md border border-warn/40 bg-warn/5 px-2.5 py-1.5">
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
      {cluster && osds.length > 0 && (
        <div>
          <div className="mb-1 text-[11px] font-medium text-muted-foreground">
            {t('ceph.osds')}<InfoHint text={t('ceph.hint.osds')} />
          </div>
          <div className="space-y-1">
            {osds.map((o) => {
              const host = osdRowHost(cluster, o);
              const tone = osdRowTone(o);
              const label = o.state === 'in'
                ? o.up === false ? t('ceph.down') : o.up == null ? t('ceph.unknown') : t('ceph.in')
                : o.state === 'out' ? t('ceph.out') : t('ceph.unknown');
              return (
                <div key={`${host ?? ''}/${o.osd}`} className="flex items-center gap-2">
                  <span className="w-12 shrink-0 font-mono text-[11px]">osd.{o.osd}</span>
                  {host && <span className="w-20 shrink-0 truncate text-[11px] text-muted-foreground" title={host}>{host}</span>}
                  <span className="min-w-0 flex-1"><UsageBar pct={o.usagePct} wide /></span>
                  <Badge tone={badgeTone(tone)}>{label}</Badge>
                  {o.commitMs != null && (
                    <span className="w-24 shrink-0 text-right text-[10px] text-muted-foreground" title={`${t('ceph.commit')} ${o.commitMs} ms · ${t('ceph.apply')} ${o.applyMs ?? '—'} ms`}>
                      {o.commitMs}/{o.applyMs ?? '—'} ms
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {cluster && cluster.pools.length > 0 && (
        <div>
          <div className="mb-1 text-[11px] font-medium text-muted-foreground">
            {t('ceph.pools')}<InfoHint text={t('ceph.hint.pools')} />
          </div>
          <div className="space-y-1">
            {cluster.pools.map((p) => (
              <div key={p.pool} className="flex items-center gap-2">
                <span className="w-24 shrink-0 truncate font-mono text-[11px]" title={p.pool}>{p.pool}</span>
                <span className="min-w-0 flex-1"><UsageBar pct={p.usedPct} wide /></span>
                <span className="w-40 shrink-0 text-right text-[10px] tabular-nums text-muted-foreground">
                  {p.objects != null && <span className="mr-1.5">{p.objects.toLocaleString('fr-FR')} {t('ceph.pools.objects')}</span>}
                  {GiB(p.usedBytes)} / {GiB(p.totalBytes)} GiB
                  {p.quotaMaxBytes != null && p.quotaMaxBytes > 0 && (
                    <span className="ml-1.5" title={t('ceph.pools.quota')}>≤ {GiB(p.quotaMaxBytes)} GiB</span>
                  )}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {cluster && cluster.io.length > 0 && (
        <div>
          <div className="mb-1 text-[11px] font-medium text-muted-foreground">
            {t('ceph.io')}<InfoHint text={t('ceph.hint.io')} />
          </div>
          <div className="space-y-0.5">
            {cluster.io.map((i) => (
              <div key={i.pool} className="flex items-center gap-2">
                <span className="w-24 shrink-0 truncate font-mono text-[11px]" title={i.pool}>{i.pool}</span>
                <span className={`text-[11px] tabular-nums ${i.readBps == null ? 'text-muted-foreground' : 'text-ok'}`}>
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

      {cluster && (cluster.nets.length > 0 || cluster.fs.length > 0 || cluster.rgw.length > 0) && (
        <div className="flex flex-wrap items-center gap-1.5 border-t pt-1.5">
          {cluster.nets.map((n) => (
            <span key={`${n.node}/${n.scope}`} className="text-[10px] text-muted-foreground" title={t('ceph.nets')}>
              {n.scope} : <span className="font-mono">{n.network}</span>
            </span>
          ))}
          {cluster.fs.map((f) => {
            const tone = serviceTone(f.status);
            return (
              <Badge key={f.fs} tone={badgeTone(tone)}>
                {t('ceph.fs')} : {f.fs}{tone === 'unknown' ? ` · ${t('ceph.unknown')}` : ''}
              </Badge>
            );
          })}
          {cluster.rgw.map((r) => {
            const tone = serviceTone(r.status ?? r.health);
            return (
              <Badge key={`${r.endpoint ?? 'rgw'}`} tone={badgeTone(tone)}>
                {t('ceph.rgw')}{tone === 'unknown' ? ` · ${t('ceph.unknown')}` : ''}
              </Badge>
            );
          })}
        </div>
      )}
    </div>
  );
}
