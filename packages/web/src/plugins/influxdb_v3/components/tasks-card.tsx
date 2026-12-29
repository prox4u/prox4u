import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Download, ListChecks, X } from 'lucide-react';
import { Badge } from '../../../components/ui/badge';
import { Button } from '../../../components/ui/button';
import { CollapsibleSection } from '../../../components/ui/collapsible-section';
import { Progress } from '../../../components/ui/progress';
import { Skeleton } from '../../../components/ui/skeleton';
import {
  cancelInfluxTask,
  fetchInfluxTasks,
  influxArtifactUrl,
  influxDownloadUrl,
} from '../../../core/api/apiClient';
import type { InfluxTaskRow } from '../../../core/api/types';

/** Statuts « actifs » — refresh rapide 5 s (sinon 30 s, cadence de la page). */
const ACTIVE = new Set(['queued', 'running']);
/** Carte bornée : les 10 dernières tâches (l'historique complet = API/jobs). */
const LIMIT = 10;

function toneOf(status: string): 'default' | 'ok' | 'warn' | 'crit' {
  if (status === 'succeeded') return 'ok';
  if (status === 'failed') return 'crit';
  if (status === 'cancelled') return 'warn';
  return 'default';
}

/** `influxdb.archive.run` → `archiveRun` ; `influxdb.backup` → `backup`. */
function kindKey(kind: string): string {
  return kind === 'influxdb.archive.run' ? 'archiveRun' : kind.replace('influxdb.', '');
}

/** Résumé compact des paramètres : db / fichier / « n × dd/mm→dd/mm ». */
function summaryOf(task: InfluxTaskRow, lang: string): string {
  const p = (task.params ?? {}) as Record<string, unknown>;
  if (typeof p.db === 'string') return p.db;
  if (typeof p.file === 'string') return p.file;
  if (Array.isArray(p.tables)) {
    const day = (ts: unknown) =>
      typeof ts === 'number' && Number.isFinite(ts)
        ? new Date(ts * 1000).toLocaleDateString(lang, { day: '2-digit', month: '2-digit' })
        : '…';
    return `${p.tables.length} × ${day(p.from)}→${day(p.to)}`;
  }
  return '';
}

/** Durée en ms : terminée = finishedAt − createdAt ; active = maintenant (au poll). */
function durationMs(task: InfluxTaskRow, now: number): number | null {
  const start = Date.parse(task.createdAt);
  if (!Number.isFinite(start)) return null;
  const end = task.finishedAt ? Date.parse(task.finishedAt) : now;
  if (!Number.isFinite(end)) return null;
  return Math.max(0, end - start);
}

/** Format compact : « 8,9 s » (< 10 s, 1 décimale) / « 42 s » / « 1 min 24 s ». */
function formatDuration(ms: number, lang: string): string {
  const s = ms / 1000;
  if (s < 60) {
    const v = new Intl.NumberFormat(lang, { maximumFractionDigits: s < 10 ? 1 : 0 }).format(s);
    return `${v} s`;
  }
  const m = Math.floor(s / 60);
  const rest = String(Math.round(s % 60)).padStart(2, '0');
  return `${m} min ${rest} s`;
}

/**
 * Lien de téléchargement d'une tâche terminée :
 * - backup → `actions/download?file=…` (ZIP persistant dans backupDir) ;
 * - export → ARTEFACT K4 (`/api/jobs/:id/artifact`, conservé 7 j) si présent,
 *   sinon le temporaire (peut avoir été supprimé après envoi — au pire 404) ;
 * - restore / archive.run → rien.
 */
function downloadOf(task: InfluxTaskRow): string | null {
  const r = (task.result ?? {}) as Record<string, unknown>;
  if (task.kind === 'influxdb.export') {
    if (r.artifactId) return influxArtifactUrl(task.id);
    if (typeof r.file === 'string') return influxDownloadUrl(r.file.split('/').pop() ?? r.file);
    return null;
  }
  if (task.kind === 'influxdb.backup' && typeof r.file === 'string') return influxDownloadUrl(r.file);
  return null;
}

/**
 * Carte « Tâches système » (lot 20.5, INF-A/I2 — plan `20d`) : les 10 dernières
 * tâches InfluxDB (GET /api/influxdb/tasks, socle K3) avec statut, progression
 * par table, durée, téléchargement et annulation (si canAct). Refresh 5 s tant
 * qu'une tâche est active, sinon 30 s (cadence de la page). ADD-ONLY : la page
 * /influxdb gagne une carte sous le panneau Actions — rien d'existant n'est modifié.
 *
 * 70 W3 (G4 plan 70) — prop ADD-ONLY `onTasksSettled` : appelé une fois quand
 * le refresh rapide passe true→false (dernière tâche active terminée OU action
 * du panneau terminée) → la page recharge ses données (KPIs, bases…).
 */
export function InfluxTasksCard({
  canAct,
  externalBusy = false,
  onTasksSettled,
}: {
  canAct: boolean;
  externalBusy?: boolean;
  /** 70 W3 — fin de la dernière tâche active → rechargement léger de la page. */
  onTasksSettled?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const [tasks, setTasks] = useState<InfluxTaskRow[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const load = useCallback(() => {
    fetchInfluxTasks({ limit: LIMIT })
      .then((r) => {
        setTasks(r.tasks);
        setFailed(false);
        setNow(Date.now());
      })
      .catch((err) => {
        console.warn('chargement /api/influxdb/tasks en échec', err);
        setFailed(true);
      });
  }, []);

  // Chargement initial.
  useEffect(() => {
    load();
  }, [load]);

  // Rafraîchissement adaptatif : 5 s si une tâche est active OU qu'une action
  // du panneau est en cours (externalBusy — lot 20.5), sinon 30 s (cadence
  // de la page). L'effet ne dépend que du BOOLÉEN `fast` — recréer l'intervalle
  // à chaque réponse bouclerait (setTasks → nouvelle identité → effet → load…).
  const hasActive = (tasks ?? []).some((task) => ACTIVE.has(task.status));
  const fast = hasActive || externalBusy;
  useEffect(() => {
    const id = setInterval(load, fast ? 5_000 : 30_000);
    return () => clearInterval(id);
  }, [load, fast]);

  // 70 W3 (G4) — rechargement léger après fin de tâche : transition true→false
  // du refresh rapide (dernière tâche active terminée / action terminée) → la
  // page est notifiée UNE fois (prevFast garde la transition, pas le montage).
  const prevFast = useRef(false);
  useEffect(() => {
    if (prevFast.current && !fast) onTasksSettled?.();
    prevFast.current = fast;
  }, [fast, onTasksSettled]);

  const cancel = useCallback(
    (id: string) => {
      setCancellingId(id);
      // Échec (dont 409 task-finished : la tâche vient de se terminer) →
      // message console + refresh : l'état réel arrive au prochain poll.
      cancelInfluxTask(id)
        .catch((err) => console.warn('annulation de tâche en échec', err))
        .finally(() => {
          setCancellingId(null);
          load();
        });
    },
    [load],
  );

  const activeCount = (tasks ?? []).filter((task) => ACTIVE.has(task.status)).length;

  return (
    <CollapsibleSection
      title={
        <span className="flex items-center gap-2">
          <ListChecks className="h-4 w-4 text-muted-foreground" aria-hidden />
          {t('influxdb.tasks.title')}
        </span>
      }
      count={tasks?.length ?? 0}
      defaultOpen
      badge={activeCount > 0 ? <Badge tone="primary">{activeCount}</Badge> : undefined}
    >
      {failed && tasks == null ? (
        <p className="px-4 py-3 text-sm text-muted-foreground">{t('common.error')}</p>
      ) : tasks == null ? (
        <div className="space-y-2 p-4">
          {Array.from({ length: 3 }).map((_, i) => (
            <Skeleton key={i} className="h-8 w-full" />
          ))}
        </div>
      ) : tasks.length === 0 ? (
        <p className="px-4 py-3 text-sm text-muted-foreground">{t('influxdb.tasks.empty')}</p>
      ) : (
        <ul className="divide-y">
          {tasks.map((task) => {
            const active = ACTIVE.has(task.status);
            const summary = summaryOf(task, lang);
            const ms = durationMs(task, now);
            const href = active ? null : downloadOf(task);
            return (
              <li key={task.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2 text-sm">
                <span className="min-w-0 font-medium">
                  {t(`influxdb.tasks.kind.${kindKey(task.kind)}`)}
                  {summary && (
                    <span className="ml-1.5 text-xs font-normal text-muted-foreground">— {summary}</span>
                  )}
                </span>
                <Badge tone={toneOf(task.status)}>{t(`influxdb.tasks.status.${task.status}`)}</Badge>
                {active && task.progress && task.progress.total > 0 && (
                  <span
                    className="flex min-w-40 flex-1 items-center gap-2"
                    title={t('influxdb.tasks.progress')}
                  >
                    <Progress
                      value={(task.progress.current / task.progress.total) * 100}
                      className="max-w-44"
                      aria-label={t('influxdb.tasks.progress')}
                    />
                    <span className="text-xs whitespace-nowrap text-muted-foreground">
                      {task.progress.current}/{task.progress.total}
                      {task.progress.label ? ` — ${task.progress.label}` : ''}
                    </span>
                  </span>
                )}
                <span className="flex items-center gap-3 text-xs text-muted-foreground">
                  {ms != null && <span title={t('influxdb.tasks.duration')}>{formatDuration(ms, lang)}</span>}
                  <span title={t('influxdb.tasks.created')}>
                    {new Date(task.createdAt).toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit' })}
                  </span>
                </span>
                {task.status === 'failed' && task.error && (
                  <span className="w-full text-xs text-crit">{task.error}</span>
                )}
                <span className="ml-auto flex items-center gap-2">
                  {href && (
                    <a href={href} className="flex items-center gap-1 text-xs text-primary hover:underline">
                      <Download className="h-3.5 w-3.5" aria-hidden />
                      {t('influxdb.tasks.download')}
                    </a>
                  )}
                  {canAct && active && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={cancellingId === task.id}
                      onClick={() => cancel(task.id)}
                    >
                      <X className="h-3.5 w-3.5" aria-hidden />
                      {cancellingId === task.id ? t('influxdb.tasks.cancelling') : t('influxdb.tasks.cancel')}
                    </Button>
                  )}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </CollapsibleSection>
  );
}