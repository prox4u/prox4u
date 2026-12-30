import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Info } from 'lucide-react';
import type { CephPayload } from '@prox4u/shared';
import {
  cephHealthTone,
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

function toneBg(tone: 'ok' | 'warn' | 'crit' | 'unknown'): string {
  if (tone === 'ok') return 'bg-ok';
  if (tone === 'warn') return 'bg-warn';
  if (tone === 'crit') return 'bg-crit';
  return 'bg-muted-foreground';
}

/** Barre d'usage horizontale (pct → tonne ok/warn/crit). */
function UsageBar({ pct, wide }: { pct: number | null; wide?: boolean }) {
  if (pct == null) return <span className="text-[11px] text-muted-foreground">—</span>;
  const tone = cephUsageTone(pct);
  return (
    <span className="flex items-center gap-1.5">
      <span className={`h-2 overflow-hidden rounded bg-muted ${wide ? 'w-full' : 'w-16'}`}>
        <span className={`block h-full ${toneBg(tone)}`} style={{ width: `${Math.min(100, pct)}%` }} />
      </span>
      {!wide && <span className={`text-[11px] tabular-nums ${toneClass(tone)}`}>{pct.toFixed(0)} %</span>}
    </span>
  );
}

/**
 * Bouton « ⓘ » accessible : infobulle en PORTAL (fixed — jamais rognée par
 * l'overflow-hidden de la carte widget), ouvrable au survol, au focus clavier
 * ET au clic/tap (mobile). Un seul point d'entrée visuel, sémantique button.
 */
function InfoHint({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);

  const place = () => {
    const r = btnRef.current?.getBoundingClientRect();
    if (r) setPos({ top: r.top - 8, left: Math.min(Math.max(r.left + r.width / 2, 140), window.innerWidth - 140) });
  };
  const show = () => {
    place();
    setOpen(true);
  };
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
      {open &&
        pos &&
        createPortal(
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

/** Tuile KPI : libellé discret + valeur grande colorée selon le ton. */
function Kpi({ label, hint, children, sub }: { label: string; hint?: string; children: ReactNode; sub?: string }) {
  return (
    <div className="rounded-md border border-border px-2.5 py-2">
      <div className="text-[10px] uppercase tracking-wide text-muted-foreground">
        {label}
        {hint && <InfoHint text={hint} />}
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

/**
 * Panneau Ceph (issue GitHub #8) — santé du cluster de stockage.
 * Mise en page KPI (issue lisibilité 2026-12-30) : bandeau santé + tuiles
 * (usage, OSDs, PGs) + monitors, puis OSDs/pools/I-O en barres.
 * `node` = filtre « OSDs portés par cet hôte » (page nœud).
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
  const osdTone = health ? (health.osdOut > 0 || health.osdIn < health.osdTotal ? 'crit' : 'ok') : 'unknown';

  return (
    <div className="space-y-3 p-1 text-xs">
      {/* ── Bandeau santé : verdict + usage + compteurs ─────────────────── */}
      {health && (
        <div className="flex items-center gap-3 rounded-md border border-border px-3 py-2">
          <Badge tone={hTone === 'unknown' ? 'warn' : hTone}>{health.status || '—'}</Badge>
          <div className="min-w-0 flex-1">
            <div className="mb-1 flex items-baseline justify-between text-[11px]">
              <span className="text-muted-foreground">
                {t('ceph.usage')}
                <InfoHint text={t('ceph.hint.usage')} />
              </span>
              <span className={`font-semibold tabular-nums ${toneClass(cephUsageTone(health.usagePct ?? 0))}`}>
                {health.usagePct != null ? `${health.usagePct.toFixed(1)} %` : '—'}
              </span>
            </div>
            <UsageBar pct={health.usagePct} wide />
          </div>
          {health.flags.map((f) => (
            <Badge key={f} tone="warn">
              {f}
            </Badge>
          ))}
        </div>
      )}

      {/* ── Tuiles KPI ───────────────────────────────────────────────────── */}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Kpi
          label={t('ceph.osds')}
          hint={t('ceph.hint.osds')}
          sub={node && health ? `${t('ceph.osdsCluster')} : ${health.osdIn}/${health.osdTotal}` : undefined}
        >
          <span className={toneClass(osdTone)}>
            {node
              ? osds.length > 0
                ? `${osds.filter((o) => o.state === 'in' && o.up !== false).length}/${osds.length}`
                : '—'
              : health
                ? `${health.osdIn}/${health.osdTotal}`
                : '—'}
          </span>
          <span className="ml-1.5 inline-flex gap-0.5 align-middle">
            {osds.map((o) => (
              <span key={o.osd} className={`h-2 w-2 rounded-full ${o.up === false || o.state === 'out' ? 'bg-crit' : 'bg-ok'}`} />
            ))}
          </span>
        </Kpi>
        <Kpi label={t('ceph.pgs')} hint={t('ceph.hint.pgs')}>
          <span className="tabular-nums">{health?.pgTotal ?? '—'}</span>
          {data.pgs.length > 0 && (
            <span className="ml-1.5 align-middle">
              {data.pgs.slice(0, 1).map((p) => {
                const pt = cephPgTone(p.state);
                return (
                  <Badge key={p.state} tone={pt === 'unknown' ? 'warn' : pt}>
                    {p.state} ×{p.count}
                  </Badge>
                );
              })}
            </span>
          )}
        </Kpi>
        <Kpi label={t('ceph.monitors')} hint={t('ceph.hint.mons')} sub={data.mons.map((m) => m.mon).join(', ')}>
          <span className="inline-flex gap-0.5">
            {data.mons.map((m) => (
              <span key={m.mon} className={`h-2.5 w-2.5 rounded-full ${m.inQuorum ? 'bg-ok' : 'bg-crit'}`} />
            ))}
            {data.mons.length === 0 && <span className="text-muted-foreground">—</span>}
          </span>
        </Kpi>
        <Kpi label={t('ceph.versions')} hint={t('ceph.hint.versions')} sub={data.versions.map((v) => v.component).join(', ')}>
          <span className="tabular-nums">
            {data.versions.find((v) => v.component === 'mon')?.version.split(' ')[2] ??
              data.versions[0]?.version.split(' ')[0] ??
              '—'}
          </span>
        </Kpi>
      </div>

      {/* ── Checks de santé (si WARN/ERR) ────────────────────────────────── */}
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

      {/* ── OSDs (barres d'usage) ────────────────────────────────────────── */}
      {osds.length > 0 && (
        <div>
          <div className="mb-1 text-[11px] font-medium text-muted-foreground">
            {t('ceph.osds')}
            <InfoHint text={t('ceph.hint.osds')} />
          </div>
          <div className="space-y-1">
            {osds.map((o) => {
              return (
                <div key={`${o.host ?? ''}/${o.osd}`} className="flex items-center gap-2">
                  <span className="w-12 shrink-0 font-mono text-[11px]">osd.{o.osd}</span>
                  {o.host && (
                    <span className="w-20 shrink-0 truncate text-[11px] text-muted-foreground" title={o.host}>
                      {o.host}
                    </span>
                  )}
                  <span className="min-w-0 flex-1">
                    <UsageBar pct={o.usagePct} wide />
                  </span>
                  <Badge tone={o.state === 'in' && o.up !== false ? 'ok' : 'crit'}>
                    {o.state === 'in' ? t('ceph.in') : t('ceph.out')}
                  </Badge>
                  {o.commitMs != null && (
                    <span
                      className="w-24 shrink-0 text-right text-[10px] text-muted-foreground"
                      title={`${t('ceph.commit')} ${o.commitMs} ms · ${t('ceph.apply')} ${o.applyMs ?? '—'} ms`}
                    >
                      {o.commitMs}/{o.applyMs ?? '—'} ms
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* ── Pools (capacité/usage) ───────────────────────────────────────── */}
      {data.pools.length > 0 && (
        <div>
          <div className="mb-1 text-[11px] font-medium text-muted-foreground">
            {t('ceph.pools')}
            <InfoHint text={t('ceph.hint.pools')} />
          </div>
          <div className="space-y-1">
            {data.pools.map((p) => (
              <div key={p.pool} className="flex items-center gap-2">
                <span className="w-24 shrink-0 truncate font-mono text-[11px]" title={p.pool}>
                  {p.pool}
                </span>
                <span className="min-w-0 flex-1">
                  <UsageBar pct={p.usedPct} wide />
                </span>
                <span className="w-40 shrink-0 text-right text-[10px] tabular-nums text-muted-foreground">
                  {p.objects != null && (
                    <span className="mr-1.5">
                      {p.objects.toLocaleString('fr-FR')} {t('ceph.pools.objects')}
                    </span>
                  )}
                  {GiB(p.usedBytes)} / {GiB(p.totalBytes)} GiB
                  {p.quotaMaxBytes != null && p.quotaMaxBytes > 0 && (
                    <span className="ml-1.5" title={t('ceph.pools.quota')}>
                      ≤ {GiB(p.quotaMaxBytes)} GiB
                    </span>
                  )}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* ── I/O clients (échantillonné) ──────────────────────────────────── */}
      {data.io.length > 0 && (
        <div>
          <div className="mb-1 text-[11px] font-medium text-muted-foreground">
            {t('ceph.io')}
            <InfoHint text={t('ceph.hint.io')} />
          </div>
          <div className="space-y-0.5">
            {data.io.map((i) => (
              <div key={i.pool} className="flex items-center gap-2">
                <span className="w-24 shrink-0 truncate font-mono text-[11px]" title={i.pool}>
                  {i.pool}
                </span>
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

      {/* ── Pied : réseaux + CephFS/RGW ──────────────────────────────────── */}
      {(data.nets.length > 0 || data.fs.length > 0 || data.rgw.length > 0) && (
        <div className="flex flex-wrap items-center gap-1.5 border-t pt-1.5">
          {data.nets.map((n) => (
            <span key={`${n.node}/${n.scope}`} className="text-[10px] text-muted-foreground" title={t('ceph.nets')}>
              {n.scope} : <span className="font-mono">{n.network}</span>
            </span>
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