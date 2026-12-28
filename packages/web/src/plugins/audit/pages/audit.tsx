import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { BookOpen, Boxes, CheckCheck, CheckCircle2, ChevronDown, Cpu, HardDrive, History, RotateCcw, Server, ShieldCheck } from 'lucide-react';
import { auditAckKey, CHECKS_META, vmLink, type AuditAckFinding, type AuditFinding, type AuditSeverity, type AuditTarget } from '@prox4u/shared';
import { useMulti } from '../../../core/data/use-endpoint';
import { useAuth } from '../../../store/auth';
import { ackAuditFinding, unackAuditFinding } from '../lib/audit-api';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../../../components/ui/card';
import { Badge } from '../../../components/ui/badge';
import { CollapsibleSection } from '../../../components/ui/collapsible-section';
import { Progress } from '../../../components/ui/progress';
import { Skeleton } from '../../../components/ui/skeleton';

/** Sévérité → teinte du badge (info = neutre). */
const SEV_TONE: Record<AuditSeverity, 'crit' | 'warn' | 'default'> = {
  crit: 'crit',
  warn: 'warn',
  info: 'default',
};

/** Score → teinte (≥80 ok · 50–79 warn · <50 crit). */
function scoreTone(score: number): 'ok' | 'warn' | 'crit' {
  if (score >= 80) return 'ok';
  if (score >= 50) return 'warn';
  return 'crit';
}

/** Icône de la cible d'un constat. */
function TargetIcon({ target }: { target: AuditTarget }) {
  const cls = 'h-3.5 w-3.5 shrink-0';
  switch (target.kind) {
    case 'vm':
      return <Cpu className={cls} />;
    case 'node':
      return <Server className={cls} />;
    case 'storage':
      return <HardDrive className={cls} />;
    case 'cluster':
      return <Boxes className={cls} />;
  }
}

/** Une ligne de constat : sévérité + message + cible cliquable (+ Ack si admin). */
function FindingRow({
  finding,
  onNavigate,
  onAck,
  busy,
}: {
  finding: AuditFinding;
  onNavigate: (t: AuditTarget) => void;
  /** présent seulement pour les admins — bouton « Ack » (écart connu). */
  onAck?: (f: AuditFinding) => void;
  /** cet ack est en cours (API) → bouton désactivé. */
  busy?: boolean;
}) {
  const { t } = useTranslation();
  const msg = t(finding.messageKey, finding.params ?? {});
  return (
    <div className="flex items-center gap-3 rounded-lg border bg-card px-3 py-2">
      <Badge tone={SEV_TONE[finding.severity]} className="shrink-0">
        {t(`audit.severity.${finding.severity}`)}
      </Badge>
      <span className="min-w-0 flex-1 truncate text-sm" title={msg}>
        {msg}
      </span>
      <button
        type="button"
        onClick={() => onNavigate(finding.target)}
        className="flex shrink-0 items-center gap-1.5 rounded-md border bg-secondary/40 px-2 py-1 text-xs font-medium text-foreground transition-colors hover:border-primary/40 hover:bg-secondary"
        title={t('audit.openTarget')}
      >
        <TargetIcon target={finding.target} />
        <span className="max-w-[180px] truncate">{finding.target.label}</span>
      </button>
      {onAck && (
        <button
          type="button"
          onClick={() => onAck(finding)}
          disabled={busy}
          className="flex shrink-0 items-center gap-1 rounded-md border border-primary/30 bg-primary/10 px-2 py-1 text-xs font-medium text-primary transition-colors hover:bg-primary/20 disabled:opacity-50"
          title={t('audit.ack.buttonTitle')}
        >
          <CheckCheck className="h-3.5 w-3.5" />
          {t('audit.ack.button')}
        </button>
      )}
    </div>
  );
}

/** Une ligne de constat ACKNOWLEDGED : sévérité + message + qui/quand + Rétablir. */
function AckedRow({
  finding,
  onRestore,
  busy,
}: {
  finding: AuditAckFinding;
  /** absent pour les non-admins (lecture seule — l'ack est une action admin). */
  onRestore?: (f: AuditAckFinding) => void;
  busy?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const msg = t(finding.messageKey, finding.params ?? {});
  const when = new Date(finding.ackedAt).toLocaleString(i18n.language === 'en' ? 'en-GB' : 'fr-FR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
  return (
    <div className="flex items-center gap-3 rounded-lg border border-dashed bg-card px-3 py-2">
      <Badge tone={SEV_TONE[finding.severity]} className="shrink-0">
        {t(`audit.severity.${finding.severity}`)}
      </Badge>
      <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground" title={msg}>
        {msg}
      </span>
      <span className="shrink-0 text-[11px] text-muted-foreground">
        {t('audit.ack.by', { who: finding.ackedBy, when })}
      </span>
      {onRestore && (
        <button
          type="button"
          onClick={() => onRestore(finding)}
          disabled={busy}
          className="flex shrink-0 items-center gap-1 rounded-md border bg-secondary/40 px-2 py-1 text-xs font-medium text-foreground transition-colors hover:border-primary/40 hover:bg-secondary disabled:opacity-50"
          title={t('audit.ack.restoreTitle')}
        >
          <RotateCcw className="h-3.5 w-3.5" />
          {t('audit.ack.restore')}
        </button>
      )}
    </div>
  );
}

/** Section de constats d'une sévérité (masquée si vide). */
function SeveritySection({
  severity,
  findings,
  onNavigate,
  onAck,
  busyKey,
}: {
  severity: AuditSeverity;
  findings: AuditFinding[];
  onNavigate: (t: AuditTarget) => void;
  onAck?: (f: AuditFinding) => void;
  /** clé (auditAckKey) de l'ack en cours — désactive le bouton correspondant. */
  busyKey?: string | null;
}) {
  const { t } = useTranslation();
  if (findings.length === 0) return null;
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <Badge tone={SEV_TONE[severity]}>{t(`audit.severity.${severity}`)}</Badge>
        <span className="text-xs text-muted-foreground">
          {findings.length} {findings.length > 1 ? t('audit.findings.plural') : t('audit.findings.singular')}
        </span>
      </div>
      <div className="space-y-1.5">
        {findings.map((f, i) => (
          <FindingRow
            key={`${f.check}-${f.target.label}-${i}`}
            finding={f}
            onNavigate={onNavigate}
            onAck={onAck}
            busy={busyKey === auditAckKey(f)}
          />
        ))}
      </div>
    </div>
  );
}

/** Catalogue des checks (pourquoi / comment) — repliable, alimenté par CHECKS_META.
 *  Déplié par défaut : c'est la doc « pourquoi c'est une bonne pratique / comment
 *  corriger » que l'utilisateur vient chercher sur cette page. */
function CheckCatalog() {
  const { t } = useTranslation();
  const [open, setOpen] = useState(true);
  return (
    <Card>
      <CardHeader className="cursor-pointer select-none" onClick={() => setOpen((o) => !o)}>
        <CardTitle className="flex items-center gap-2">
          <BookOpen className="h-4 w-4 text-primary" />
          {t('audit.checks.title')}
          <ChevronDown className={`ml-auto h-4 w-4 text-muted-foreground transition-transform ${open ? 'rotate-180' : ''}`} />
        </CardTitle>
        <CardDescription>{t('audit.checks.desc')}</CardDescription>
      </CardHeader>
      {open && (
        <CardContent className="space-y-2.5">
          {CHECKS_META.map((m) => (
            <div key={m.id} className="rounded-lg border bg-card p-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-medium">{t(m.titleKey)}</span>
                <Badge tone="default" className="font-mono text-[10px]">
                  {t('audit.checks.phase', { phase: m.phase })}
                </Badge>
                <Badge tone={SEV_TONE[m.severity]}>{t(`audit.severity.${m.severity}`)}</Badge>
              </div>
              <div className="mt-2 space-y-1 text-xs leading-relaxed text-muted-foreground">
                <p>
                  <span className="font-semibold text-foreground">{t('audit.checks.why')} — </span>
                  {t(m.whyKey)}
                </p>
                <p>
                  <span className="font-semibold text-foreground">{t('audit.checks.how')} — </span>
                  {t(m.howKey)}
                </p>
                {m.thresholdKey && (
                  <p>
                    <span className="font-semibold text-foreground">{t('audit.checks.threshold')} — </span>
                    {t(m.thresholdKey)}
                  </p>
                )}
              </div>
            </div>
          ))}
        </CardContent>
      )}
    </Card>
  );
}

export function AuditPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const multi = useMulti();
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';
  const eps = multi?.endpoints ?? [];
  const [endpointId, setEndpointId] = useState<string | null>(null);

  // Endpoint sélectionné (défaut : endpoint par défaut, repli premier).
  const ep =
    (endpointId ? eps.find((e) => e.id === endpointId) : undefined) ??
    eps.find((e) => e.id === multi?.defaultEndpointId) ??
    eps[0];
  const audit = ep?.snapshot?.audit ?? null;

  // Acknowledged — état local OPTIMISTE (réconcilié par le snapshot WS ≤ 5 s) :
  //  - ackedLocal   : constats ackés à l'instant (toujours dans snapshot.findings
  //    jusqu'au tick suivant) → masqués de la liste, montrés en section ackée ;
  //  - unackedLocal : constats rétablis à l'instant (toujours dans
  //    snapshot.acknowledged) → sortis de la section, montrés dans la liste.
  const [ackedLocal, setAckedLocal] = useState<Set<string>>(new Set());
  const [unackedLocal, setUnackedLocal] = useState<Set<string>>(new Set());
  const [showAcked, setShowAcked] = useState(false);
  const [ackBusy, setAckBusy] = useState<string | null>(null);
  const [ackError, setAckError] = useState<string | null>(null);

  // Nouveau snapshot → l'état optimiste est déjà reflété (le poller relit le
  // store à chaque tick) → on le vide.
  useEffect(() => {
    setAckedLocal(new Set());
    setUnackedLocal(new Set());
  }, [audit]);

  // Erreur auto-épurée après 6 s.
  useEffect(() => {
    if (!ackError) return;
    const id = setTimeout(() => setAckError(null), 6000);
    return () => clearTimeout(id);
  }, [ackError]);

  // Cible cliquable → navigation vers le détail concerné.
  function go(target: AuditTarget) {
    switch (target.kind) {
      case 'vm':
        // vmid toujours présent pour kind=vm (vmTarget) — le garde-fou satisfait le type.
        if (target.vmid != null) navigate(vmLink({ endpointId: target.endpointId, vmid: target.vmid }));
        break;
      case 'node':
        navigate(`/e/${target.endpointId}/n/${target.node}`);
        break;
      case 'storage':
        navigate('/storage');
        break;
      case 'cluster':
        navigate(`/e/${target.endpointId}`);
        break;
    }
  }

  // Constats ACTIFS = snapshot.findings − ackés à l'instant + rétablis à l'instant.
  const mainFindings = useMemo(() => {
    const base = (audit?.findings ?? []).filter((f) => !ackedLocal.has(auditAckKey(f)));
    const restored = (audit?.acknowledged ?? []).filter((a) => unackedLocal.has(auditAckKey(a)));
    return [...base, ...restored];
  }, [audit, ackedLocal, unackedLocal]);

  // Constats ACKNOWLEDGED = snapshot.acknowledged − rétablis à l'instant +
  // ackés à l'instant (qui/quand approximatifs jusqu'au snapshot suivant).
  const ackedFindings = useMemo(() => {
    const base = (audit?.acknowledged ?? []).filter((a) => !unackedLocal.has(auditAckKey(a)));
    const justAcked = (audit?.findings ?? [])
      .filter((f) => ackedLocal.has(auditAckKey(f)))
      .map((f): AuditAckFinding => ({ ...f, ackedBy: user?.username ?? '—', ackedAt: new Date().toISOString() }));
    return [...base, ...justAcked];
  }, [audit, ackedLocal, unackedLocal, user]);

  // Constats actifs groupés par sévérité (l'ordre est déjà crit → warn → info).
  const grouped = useMemo(() => {
    const g: Record<AuditSeverity, AuditFinding[]> = { crit: [], warn: [], info: [] };
    for (const f of mainFindings) g[f.severity].push(f);
    return g;
  }, [mainFindings]);

  // Ack un constat (admin) — optimiste, rollback si l'API échoue.
  async function ack(f: AuditFinding) {
    const k = auditAckKey(f);
    setAckBusy(k);
    setAckError(null);
    setAckedLocal((s) => new Set(s).add(k));
    try {
      await ackAuditFinding(k);
    } catch (e) {
      setAckedLocal((s) => {
        const n = new Set(s);
        n.delete(k);
        return n;
      });
      setAckError(e instanceof Error ? e.message : t('audit.ack.error'));
    } finally {
      setAckBusy(null);
    }
  }

  // Rétablir un constat acké (admin) — optimiste, rollback si l'API échoue.
  async function unack(f: AuditAckFinding) {
    const k = auditAckKey(f);
    setAckBusy(k);
    setAckError(null);
    setUnackedLocal((s) => new Set(s).add(k));
    try {
      await unackAuditFinding(k);
    } catch (e) {
      setUnackedLocal((s) => {
        const n = new Set(s);
        n.delete(k);
        return n;
      });
      setAckError(e instanceof Error ? e.message : t('audit.ack.error'));
    } finally {
      setAckBusy(null);
    }
  }

  // Chargement : pas encore de snapshot WS.
  if (!multi) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-8 w-64" />
        <Skeleton className="h-40 w-full" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* En-tête + sélecteur d'endpoint (multi-endpoints seulement). */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <ShieldCheck className="h-5 w-5 text-primary" />
          <h1 className="text-lg font-semibold tracking-tight">{t('audit.title')}</h1>
        </div>
        {eps.length > 1 && (
          <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
            {t('audit.endpoint')}
            <select
              value={ep?.id ?? ''}
              onChange={(e) => setEndpointId(e.target.value)}
              className="max-w-[240px] rounded-md border bg-card px-2 py-1.5 text-xs font-medium text-foreground"
            >
              {eps.map((e) => (
                <option key={e.id} value={e.id}>
                  {e.name}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>

      {/* Score de configuration. */}
      {audit ? (
        <CollapsibleSection
          title={
            <span className="flex flex-col items-start gap-0.5">
              <span>{t('audit.score')}</span>
              <span className="text-xs font-normal text-muted-foreground">{t('audit.scoreDesc')}</span>
            </span>
          }
          defaultOpen
        >
          <div className="p-4 pt-2">
            <div className="flex flex-wrap items-center gap-6">
              <div className="flex flex-col items-center">
                <span className={`text-5xl font-bold tabular-nums ${scoreTone(audit.score) === 'ok' ? 'text-ok' : scoreTone(audit.score) === 'warn' ? 'text-warn' : 'text-crit'}`}>
                  {audit.score}
                </span>
                <Badge tone={scoreTone(audit.score)} className="mt-2">
                  {t(audit.labelKey)}
                </Badge>
                {audit.acknowledged.length > 0 && (
                  <Badge tone="default" className="mt-2" title={t('audit.ack.sectionDesc')}>
                    {t('audit.ack.scoreBadge', { count: audit.acknowledged.length })}
                  </Badge>
                )}
              </div>
              <div className="min-w-[240px] flex-1 space-y-3">
                <Progress value={audit.score} tone={scoreTone(audit.score)} />
                <div className="flex flex-wrap gap-2">
                  <Badge tone="crit">
                    {audit.counts.crit} {t('audit.severity.crit')}
                  </Badge>
                  <Badge tone="warn">
                    {audit.counts.warn} {t('audit.severity.warn')}
                  </Badge>
                  <Badge tone="default">
                    {audit.counts.info} {t('audit.severity.info')}
                  </Badge>
                </div>
                <p className="text-xs text-muted-foreground">
                  {audit.checksPassed}/{audit.checksTotal} {t('audit.checksPassed')}
                </p>
              </div>
            </div>
          </div>
        </CollapsibleSection>
      ) : (
        <Card>
          <CardContent className="py-8 text-center text-sm text-muted-foreground">
            {t('audit.noData')}
          </CardContent>
        </Card>
      )}

      {/* Constats par sévérité. */}
      {audit && (
        <Card>
          <CardHeader>
            <CardTitle className="flex flex-wrap items-center gap-2">
              {t('audit.findings.title')}
              {ackedFindings.length > 0 && (
                <button
                  type="button"
                  onClick={() => setShowAcked((o) => !o)}
                  className="flex items-center gap-1.5 rounded-md border bg-secondary/40 px-2 py-1 text-xs font-medium text-foreground transition-colors hover:border-primary/40 hover:bg-secondary"
                  title={t('audit.ack.sectionDesc')}
                >
                  <History className="h-3.5 w-3.5" />
                  {t('audit.ack.section')} ({ackedFindings.length})
                  <ChevronDown className={`h-3 w-3 transition-transform ${showAcked ? 'rotate-180' : ''}`} />
                </button>
              )}
            </CardTitle>
            <CardDescription>{t('audit.findings.desc')}</CardDescription>
            {ackError && <p className="text-xs text-crit">{ackError}</p>}
          </CardHeader>
          <CardContent className="space-y-5">
            {/* Acknowledged en HAUT (près du bouton) — avant les constats actifs. */}
            {showAcked && ackedFindings.length > 0 && (
              <div className="space-y-2">
                <div className="flex items-center gap-2">
                  <Badge tone="default">
                    {t('audit.ack.section')} ({ackedFindings.length})
                  </Badge>
                  <span className="text-xs text-muted-foreground">{t('audit.ack.sectionDesc')}</span>
                </div>
                <div className="space-y-1.5">
                  {ackedFindings.map((f, i) => (
                    <AckedRow
                      key={`${f.check}-${f.target.label}-${i}`}
                      finding={f}
                      onRestore={isAdmin ? unack : undefined}
                      busy={ackBusy === auditAckKey(f)}
                    />
                  ))}
                </div>
              </div>
            )}
            {mainFindings.length === 0 ? (
              <div className="flex items-center gap-2 rounded-lg border border-ok/30 bg-ok/10 px-4 py-3 text-sm text-ok">
                <CheckCircle2 className="h-4 w-4" />
                {t('audit.empty')}
              </div>
            ) : (
              <>
                <SeveritySection severity="crit" findings={grouped.crit} onNavigate={go} onAck={isAdmin ? ack : undefined} busyKey={ackBusy} />
                <SeveritySection severity="warn" findings={grouped.warn} onNavigate={go} onAck={isAdmin ? ack : undefined} busyKey={ackBusy} />
                <SeveritySection severity="info" findings={grouped.info} onNavigate={go} onAck={isAdmin ? ack : undefined} busyKey={ackBusy} />
              </>
            )}
          </CardContent>
        </Card>
      )}

      {/* Catalogue des checks (pourquoi / comment). */}
      <CheckCatalog />
    </div>
  );
}
