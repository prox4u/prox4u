import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { AlertTriangle, Archive, RefreshCw, RotateCw, ServerCog, Stethoscope, Wrench } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '../../../components/ui/card';
import { Button } from '../../../components/ui/button';
import { Badge } from '../../../components/ui/badge';
import { Dialog } from '../../../components/ui/dialog';
import { fetchInfluxRepairStatus, postInfluxRepair, postInfluxRestart } from '../../../core/api/apiClient';
import type { InfluxRepairReport, InfluxRepairStatus, InfluxRestartReport } from '../../../core/api/types';

type Risk = 'caution' | 'critical';

/** Opération en cours de confirmation (étape avant exécution). */
interface PendingOp {
  op: 'restart' | 'repair';
  risk: Risk;
  what: string;
  impact: string;
}

/** Ton du badge de santé du conteneur (palette du design system). */
function healthTone(health: string | undefined): 'ok' | 'warn' | 'crit' | 'default' {
  if (health === 'healthy') return 'ok';
  if (health === 'unhealthy') return 'crit';
  if (health === 'starting') return 'warn';
  return 'default';
}

/** Chantier 31 — modes où la cible est hors de l'hôte Prox4u (D2 : auto + manuel). */
const REMOTE_MODES = new Set(['ssh-systemd', 'ssh-docker', 'k8s']);

/**
 * Chantier 31 — commandes du runbook manuel PAR mode de déploiement. Texte
 * technique universel (syntaxe docker/systemctl/ssh/kubectl) — pas d'i18n ;
 * les libellés d'étapes (s1…s5) restent i18n et neutres en mode.
 */
function runbookCmds(mode: string, target: string | undefined): string[] {
  const t = target ?? '<cible>';
  switch (mode) {
    case 'systemd':
      return [
        `systemctl status ${t}`,
        `journalctl -u ${t} --no-pager -n 100`,
        `systemctl restart ${t}`,
        `systemctl stop ${t} && mkdir -p data/influx-quarantine/ && mv <wal-corrompu> data/influx-quarantine/ && systemctl start ${t}`,
        'curl -s http://localhost:8181/health',
      ];
    case 'ssh-systemd':
      return [
        'ssh <cible> -- systemctl status <unité>',
        'ssh <cible> -- journalctl -u <unité> --no-pager -n 100',
        'ssh <cible> -- systemctl restart <unité>',
        'ssh <cible> -- systemctl stop <unité> && ssh <cible> -- mv <wal-corrompu> <quarantaine>/ && ssh <cible> -- systemctl start <unité>',
        'curl -s http://localhost:8181/health',
      ];
    case 'ssh-docker':
      return [
        'ssh <cible> -- docker ps -a --filter name=<conteneur>',
        'ssh <cible> -- docker logs --tail 100 <conteneur>',
        'ssh <cible> -- docker restart -t 60 <conteneur>',
        'ssh <cible> -- docker stop -t 60 <conteneur> && ssh <cible> -- mv <wal-corrompu> <quarantaine>/ && ssh <cible> -- docker start <conteneur>',
        'curl -s http://localhost:8181/health',
      ];
    case 'k8s':
      return [
        'kubectl get pod <pod>',
        'kubectl logs <pod> --tail 100',
        'kubectl delete pod <pod>',
        'kubectl exec <pod> -- mv <wal-corrompu> <quarantaine>/ && kubectl delete pod <pod>',
        'curl -s http://localhost:8181/health',
      ];
    case 'docker':
    default:
      return [
        `docker ps -a --filter name=${t}`,
        `docker logs --tail 100 ${t}`,
        `docker restart -t 60 ${t}`,
        `docker stop -t 60 ${t} && mv <wal-corrompu> data/influx-quarantine/ && docker start ${t}`,
        'curl -s http://localhost:8181/health',
      ];
  }
}

/**
 * Chantier 30 (module InfluxDB V2) — carte « Réparation & redémarrage » :
 * diagnostic du conteneur InfluxDB (sonde docker + état + WAL corrompus/0 octet
 * + quarantaine), redémarrage et réparation WAL (quarantaine RÉVERSIBLE, jamais
 * de suppression). Automatisation de la procédure de l'incident 2026-12-20/21.
 *
 * Droits (décision D1) : le diagnostic (GET /api/influxdb/repair-status) est
 * gated `canAct` (admin ou groupe INFLUX_ACTION_GROUPS) ; les boutons
 * Redémarrer/Réparer (POST /actions/restart|repair — ADMIN STRICT) ne sont
 * rendus que pour un admin. Dégradation gracieuse : docker CLI inaccessible →
 * bandeau + runbook manuel.
 */
export function InfluxRepairCard({
  canAct,
  isAdmin,
  onBusyChange,
}: {
  canAct: boolean;
  isAdmin: boolean;
  /** Remonte l'état d'exécution → la carte « Tâches système » passe en refresh 5 s. */
  onBusyChange?: (busy: boolean) => void;
}) {
  const { t } = useTranslation();
  const [status, setStatus] = useState<InfluxRepairStatus | null>(null);
  const [statusLoading, setStatusLoading] = useState(false);
  const [busy, setBusy] = useState<'restart' | 'repair' | null>(null);
  const [report, setReport] = useState<InfluxRestartReport | null>(null);
  const [isRepairReport, setIsRepairReport] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingOp | null>(null);

  useEffect(() => {
    onBusyChange?.(busy != null);
  }, [busy, onBusyChange]);

  const load = useCallback(async () => {
    setStatusLoading(true);
    try {
      setStatus(await fetchInfluxRepairStatus());
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setStatusLoading(false);
    }
  }, []);

  useEffect(() => {
    if (canAct) void load();
  }, [canAct, load]);

  if (!canAct) return null;

  /** « Continuer » dans l'étape de validation → exécution. */
  const runPending = async () => {
    if (!pending) return;
    const op = pending.op;
    setPending(null);
    setBusy(op);
    setError(null);
    setReport(null);
    try {
      if (op === 'restart') {
        setReport(await postInfluxRestart());
        setIsRepairReport(false);
      } else {
        setReport(await postInfluxRepair());
        setIsRepairReport(true);
      }
      await load(); // rafraîchit l'état du conteneur / WAL après l'opération
    } catch (err) {
      const e = err as Error & { code?: string; status?: number };
      if (e.code === 'busy') setError(t('influxdb.repair.error.busy'));
      else if (e.code === 'admin-required' || e.status === 403) setError(t('influxdb.repair.error.forbidden'));
      else setError(t('influxdb.repair.error', { detail: e.message }));
    } finally {
      setBusy(null);
    }
  };

  const requestOp = (op: 'restart' | 'repair') => {
    setError(null);
    setReport(null);
    setPending({
      op,
      risk: op === 'restart' ? 'caution' : 'critical',
      what: t(`influxdb.repair.confirm.${op}.what`),
      impact: t(`influxdb.repair.confirm.${op}.impact`),
    });
  };

  const dockerDown = status != null && !status.docker.available;
  const isRemoteMode = status != null && REMOTE_MODES.has(status.mode);
  const corrupt = (status?.corruptWals.length ?? 0) + (status?.zeroByteWals.length ?? 0);

  return (
    <Card className="border">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <ServerCog className="h-4 w-4 text-muted-foreground" />
          {t('influxdb.repair.title')}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="text-xs text-muted-foreground">{t('influxdb.repair.hint')}</p>

        {statusLoading && !status ? (
          <p className="text-sm text-muted-foreground">{t('influxdb.repair.loading')}</p>
        ) : status ? (
          <>
            {/* Dégradation : docker CLI inaccessible → runbook manuel. */}
            {dockerDown && (
              <div className="flex items-start gap-2 rounded-md border border-warn/30 bg-warn/10 p-2 text-xs text-warn">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>
                  {t('influxdb.repair.dockerDown')}
                  {status.docker.reason ? ` (${status.docker.reason})` : ''}
                </span>
              </div>
            )}

            {/* État du conteneur + sondes docker. */}
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <Badge tone={status.docker.available ? 'ok' : 'crit'}>
                {status.docker.available
                  ? status.mode === 'docker'
                    ? t('influxdb.repair.docker', { version: status.docker.version ?? '' })
                    : t(`influxdb.repair.mode.${status.mode}`)
                  : t('influxdb.repair.dockerKo')}
              </Badge>
              {status.container ? (
                <>
                  <Badge tone="default">
                    {t(`influxdb.repair.target.${status.mode}`, { name: status.target })} : {status.container.status}
                  </Badge>
                  {status.container.health != null && (
                    <Badge tone={healthTone(status.container.health)}>{t(`influxdb.repair.health.${status.container.health}`)}</Badge>
                  )}
                  {typeof status.container.restartCount === 'number' && (
                    <span className="text-muted-foreground">
                      {t('influxdb.repair.restarts')} : <span className="font-mono">{status.container.restartCount}</span>
                    </span>
                  )}
                </>
              ) : (
                <Badge tone="crit">{t('influxdb.repair.containerAbsent')}</Badge>
              )}
            </div>

            {/* WAL corrompus / 0 octet + quarantaine. */}
            <div className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-3">
              <div className="rounded-md border p-2">
                <div className="text-muted-foreground">{t('influxdb.repair.corruptWals')}</div>
                <div className={`font-mono text-base ${status.corruptWals.length > 0 ? 'text-crit' : ''}`}>{status.corruptWals.length}</div>
              </div>
              <div className="rounded-md border p-2">
                <div className="text-muted-foreground">{t('influxdb.repair.zeroByteWals')}</div>
                <div className={`font-mono text-base ${status.zeroByteWals.length > 0 ? 'text-warn' : ''}`}>{status.zeroByteWals.length}</div>
              </div>
              <div className="rounded-md border p-2">
                <div className="text-muted-foreground">{t('influxdb.repair.quarantine')}</div>
                <div className="font-mono text-base">{status.quarantined.length}</div>
              </div>
            </div>

            {status.quarantined.length > 0 && (
              <div className="space-y-0.5 rounded-md border p-2 text-xs">
                {status.quarantined.map((q) => (
                  <div key={q.dir} className="flex items-center gap-1.5">
                    <Archive className="h-3 w-3 shrink-0 text-muted-foreground" />
                    <span className="font-mono">{q.dir}</span>
                    <span className="text-muted-foreground">— {t('influxdb.repair.quarantineFiles', { n: q.files })}</span>
                  </div>
                ))}
              </div>
            )}

            {/* Alerte si WAL corrompus détectés (invitation à réparer). */}
            {corrupt > 0 && (
              <div className="flex items-center gap-2 rounded-md border border-crit/30 bg-crit/10 p-2 text-xs text-crit">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                <span>{t('influxdb.repair.corruptAlert', { n: corrupt })}</span>
              </div>
            )}
          </>
        ) : (
          <p className="text-sm text-muted-foreground">{t('common.error')}</p>
        )}

        {/* Actions : Diagnostiquer (canAct) + Redémarrer/Réparer (admin strict). */}
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" disabled={statusLoading || busy !== null} onClick={() => void load()}>
            <Stethoscope className="mr-1 h-3.5 w-3.5" />
            {t('influxdb.repair.diagnose')}
          </Button>
          {isAdmin ? (
            <>
              <Button variant="outline" size="sm" disabled={busy !== null || dockerDown || status?.container == null} onClick={() => requestOp('restart')}>
                <RotateCw className="mr-1 h-3.5 w-3.5" />
                {busy === 'restart' ? t('influxdb.actions.running') : t('influxdb.repair.restart')}
              </Button>
              <Button variant="outline" size="sm" disabled={busy !== null || dockerDown || status?.container == null} onClick={() => requestOp('repair')}>
                <Wrench className="mr-1 h-3.5 w-3.5" />
                {busy === 'repair' ? t('influxdb.actions.running') : t('influxdb.repair.repair')}
              </Button>
            </>
          ) : (
            <span className="text-xs text-muted-foreground">{t('influxdb.repair.adminOnly')}</span>
          )}
          <Button variant="ghost" size="sm" className="ml-auto" disabled={statusLoading || busy !== null} onClick={() => void load()}>
            <RefreshCw className={`mr-1 h-3.5 w-3.5 ${statusLoading ? 'animate-spin' : ''}`} />
          </Button>
        </div>

        {/* Bannière de résultat (rapport serveur — message FR, couleur ok/ko). */}
        {report && (
          <div
            className={`space-y-1 rounded-md border p-2 text-xs ${report.ok ? 'border-ok/30 bg-ok/10 text-ok' : 'border-crit/30 bg-crit/10 text-crit'}`}
          >
            <div className="flex items-start gap-1.5">
              {report.ok ? <RefreshCw className="mt-0.5 h-3.5 w-3.5 shrink-0" /> : <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />}
              <span className="font-medium">{report.message}</span>
            </div>
            <div className="flex flex-wrap gap-x-3 gap-y-0.5 pl-5 text-[11px] opacity-90">
              <span>{t('influxdb.repair.report.duration', { ms: report.durationMs })}</span>
              {report.healthy != null && (
                <span>{t('influxdb.repair.report.healthy', { state: t(report.healthy ? 'influxdb.repair.health.healthy' : 'influxdb.repair.report.unreachable') })}</span>
              )}
              {isRepairReport && (
                <span>
                  {t('influxdb.repair.report.quarantined', { n: (report as InfluxRepairReport).quarantined.length })}
                  {(report as InfluxRepairReport).failed.length > 0 &&
                    ` — ${t('influxdb.repair.report.failed', { n: (report as InfluxRepairReport).failed.length })}`}
                </span>
              )}
            </div>
            {report.logExcerpt && report.logExcerpt.length > 0 && (
              <details className="pl-5">
                <summary className="cursor-pointer text-[11px] underline">{t('influxdb.repair.report.logs')}</summary>
                <pre className="mt-1 max-h-40 overflow-auto rounded bg-background/60 p-2 text-[10px] leading-snug">{report.logExcerpt.join('\n')}</pre>
              </details>
            )}
          </div>
        )}

        {/* Erreur (busy/forbidden/technique). */}
        {error && (
          <div className="flex items-start gap-2 rounded-md border border-crit/30 bg-crit/10 p-2 text-xs text-crit">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        {/* Cadre & limites (chantier 31 lot 4b) — périmètre, ce que la carte ne
            fait PAS, et lien vers la procédure complète (notice /docs/influxdb). */}
        <details className="rounded-md border p-2 text-xs">
          <summary className="cursor-pointer font-medium">{t('influxdb.repair.scope.title')}</summary>
          <div className="mt-2 space-y-2 text-muted-foreground">
            <p className="whitespace-pre-line">{t('influxdb.repair.scope.cadre')}</p>
            <p className="whitespace-pre-line">{t('influxdb.repair.scope.limites')}</p>
            <p>
              <Link to="/docs/influxdb" className="underline">
                {t('influxdb.repair.scope.docsLink')}
              </Link>
            </p>
          </div>
        </details>

        {/* Runbook manuel (toujours visible — docker KO ou procédure de secours). */}
        <details className="rounded-md border p-2 text-xs">
          <summary className="cursor-pointer font-medium">{t('influxdb.repair.runbook.title')}</summary>
          <div className="mt-2 space-y-2 text-muted-foreground">
            <p>{t('influxdb.repair.runbook.intro')}</p>
            {isRemoteMode && <p className="text-warn">{t('influxdb.repair.runbook.remoteNote')}</p>}
            <p>
              <Link to="/docs/influxdb" className="underline">
                {t('influxdb.repair.scope.docsLink')}
              </Link>
            </p>
            {runbookCmds(status?.mode ?? 'docker', status?.target).map((cmd, i) => (
              <RunbookStep key={i} label={t(`influxdb.repair.runbook.s${i + 1}`)} cmd={cmd} />
            ))}
          </div>
        </details>

        {/* Étape de validation avant exécution (restart/repair — admin). */}
        <Dialog
          open={pending !== null}
          onClose={() => setPending(null)}
          title={
            pending ? (
              <span className="flex items-center gap-2">
                <span className="truncate">{t(pending.op === 'restart' ? 'influxdb.repair.restart' : 'influxdb.repair.repair')}</span>
                <span
                  className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${
                    pending.risk === 'critical' ? 'border-crit/30 bg-crit/10 text-crit' : 'border-warn/30 bg-warn/10 text-warn'
                  }`}
                >
                  {t(`influxdb.actions.risk.${pending.risk}`)}
                </span>
              </span>
            ) : (
              ''
            )
          }
        >
          {pending && (
            <div className="space-y-3">
              <div>
                <span className="text-sm font-medium">{t('influxdb.actions.whatHappens')}</span>
                <p className="mt-1 text-sm text-muted-foreground">{pending.what}</p>
              </div>
              <div>
                <span className="text-sm font-medium">{t('influxdb.actions.impact')}</span>
                <p className="mt-1 text-sm text-muted-foreground">{pending.impact}</p>
              </div>
              <div className="flex justify-end gap-2">
                <Button variant="outline" size="sm" onClick={() => setPending(null)}>
                  {t('common.cancel')}
                </Button>
                <Button
                  size="sm"
                  className={pending.risk === 'critical' ? 'border border-crit/50 bg-crit/10 text-crit hover:bg-crit/20' : undefined}
                  onClick={() => void runPending()}
                >
                  {t('influxdb.actions.continue')}
                </Button>
              </div>
            </div>
          )}
        </Dialog>
      </CardContent>
    </Card>
  );
}

/** Étape du runbook : libellé + commande docker (mono, copiable). */
function RunbookStep({ label, cmd }: { label: string; cmd: string }) {
  return (
    <div>
      <div>{label}</div>
      <code className="mt-0.5 block overflow-x-auto rounded bg-background/60 p-1.5 font-mono text-[11px] text-foreground">{cmd}</code>
    </div>
  );
}