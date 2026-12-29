import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Archive, Database, DatabaseBackup, Download, History, RotateCcw, Trash2, Zap } from 'lucide-react';
import { RESTORE_TARGETS, type RestoreReport, type RestoreTarget } from '@prox4u/shared';
import { influxShardsApi, type InfluxShard } from '../lib/influx-shards-api';
import { CollapsibleSection } from '../../../components/ui/collapsible-section';
import { Button } from '../../../components/ui/button';
import { Input, Select } from '../../../components/ui/input';
import { Dialog } from '../../../components/ui/dialog';
import {
  downloadInfluxExport,
  fetchInfluxBackups,
  fetchInfluxTables,
  influxDownloadUrl,
  postInfluxAction,
} from '../../../core/api/apiClient';

type Risk = 'safe' | 'caution' | 'critical';

/** Action en attente de validation (étape avant exécution). */
interface PendingAction {
  action: string;
  label: string;
  risk: Risk;
  what: string;
  impact: string;
  details?: Array<{ k: string; v: string }>;
  body?: Record<string, unknown>;
}

/** Métadonnées de validation par action (risque + clés i18n label/what/impact). */
const ACTION_META: Record<string, { risk: Risk; labelKey: string; whatKey: string; impactKey: string }> = {
  'flush': { risk: 'safe', labelKey: 'influxdb.actions.flush', whatKey: 'influxdb.actions.flush.what', impactKey: 'influxdb.actions.flush.impact' },
  'archive/run': { risk: 'safe', labelKey: 'influxdb.actions.archiveRun', whatKey: 'influxdb.actions.archiveRun.what', impactKey: 'influxdb.actions.archiveRun.impact' },
  'archive/reset': { risk: 'caution', labelKey: 'influxdb.actions.archiveReset', whatKey: 'influxdb.actions.archiveReset.what', impactKey: 'influxdb.actions.archiveReset.impact' },
  'export': { risk: 'safe', labelKey: 'influxdb.actions.export', whatKey: 'influxdb.actions.export.what', impactKey: 'influxdb.actions.export.impact' },
  'database/backup': { risk: 'safe', labelKey: 'influxdb.actions.backup', whatKey: 'influxdb.actions.backup.what', impactKey: 'influxdb.actions.backup.impact' },
  'database/restore': { risk: 'caution', labelKey: 'influxdb.actions.restore', whatKey: 'influxdb.actions.restore.what', impactKey: 'influxdb.actions.restore.impact' },
  'database/recreate': { risk: 'critical', labelKey: 'influxdb.actions.recreate', whatKey: 'influxdb.actions.recreate.what', impactKey: 'influxdb.actions.recreate.impact' },
  'database/drop': { risk: 'critical', labelKey: 'influxdb.actions.dropDb', whatKey: 'influxdb.actions.dropDb.what', impactKey: 'influxdb.actions.dropDb.impact' },
  'table/drop': { risk: 'critical', labelKey: 'influxdb.actions.dropTable', whatKey: 'influxdb.actions.dropTable.what', impactKey: 'influxdb.actions.dropTable.impact' },
};

/** Style du badge de risque (palette du design system). */
const RISK_BADGE: Record<Risk, string> = {
  safe: 'border-ok/30 bg-ok/10 text-ok',
  caution: 'border-warn/30 bg-warn/10 text-warn',
  critical: 'border-crit/30 bg-crit/10 text-crit',
};

/**
 * Panneau « Actions » InfluxDB — visible seulement si `canAct` (admin ou groupe
 * INFLUX_ACTION_GROUPS). Chaque action passe par une ÉTAPE DE VALIDATION avant
 * exécution : explication de la tâche + impact + niveau de risque (sûre /
 * attention / critique) + Annuler / Continuer. Chaque action est tracée côté
 * serveur dans l'audit admin.
 */
export function InfluxActionsPanel({
  canAct,
  enabled,
  databases,
  onAction,
  onBusyChange,
}: {
  canAct: boolean;
  enabled: boolean;
  databases: Array<{ name: string; retention: string | null }>;
  onAction: () => void;
  /**
   * Lot 20.5 (add-only, optionnel) : remonte l'état d'exécution d'une action —
   * la carte « Tâches système » passe alors en refresh 5 s pour suivre la tâche
   * créée par l'action (sinon 30 s : une tâche courte pourrait se terminer
   * entre deux polls et son état « en cours » ne serait jamais vu).
   */
  onBusyChange?: (busy: boolean) => void;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState<string | null>(null);
  const [result, setResult] = useState<{ ok: boolean; msg: string; downloadFile?: string } | null>(null);
  // dialog ouvert (destructifs + export + sauvegarde/restauration) + champs
  const [dialog, setDialog] = useState<null | 'recreate' | 'drop-db' | 'drop-table' | 'export' | 'backup' | 'restore'>(null);
  const [db, setDb] = useState('');
  const [table, setTable] = useState('');
  const [retention, setRetention] = useState('');
  // drop-db : sauvegarde préalable (checkbox)
  const [dropBackup, setDropBackup] = useState(false);
  /** 69 W3 (INF-F D3) — instance cible des actions (globale par défaut). */
  const [actionShard, setActionShard] = useState('global');
  // INF-C (plan 29) : retape du nom (base ou table) — débloque « Continuer » des
  // actions destructives ; réinitialisée à l'ouverture de chaque dialog.
  const [retype, setRetype] = useState('');
  // restauration : liste des sauvegardes (GET /api/influxdb/backups) + sélection
  // INF-F (plan 55) : type élargi au contrat API (auto?/endpointId? — sélecteur
  // « Cible de la restauration » D2).
  const [backups, setBackups] = useState<Awaited<ReturnType<typeof fetchInfluxBackups>>['backups']>([]);
  const [backupsLoading, setBackupsLoading] = useState(false);
  const [restoreFile, setRestoreFile] = useState('');
  // INF-D (plan 53) — restauration maîtrisée : cible, tables, plage, essai à blanc.
  const [restoreTarget, setRestoreTarget] = useState<RestoreTarget>('original');
  const [restoreTargetDb, setRestoreTargetDb] = useState('');
  const [restoreTables, setRestoreTables] = useState<Set<string>>(new Set());
  const [restoreFrom, setRestoreFrom] = useState('');
  const [restoreTo, setRestoreTo] = useState('');
  /** 65 W2 (INF-D V2) — précision d'horodatage : 'preserve' (défaut) | 'seconds'. */
  const [restoreNs, setRestoreNs] = useState<'preserve' | 'seconds'>('preserve');
  /** 65 W2 — plages PAR table (datetime-local ; vide = plage globale). */
  const [restoreRanges, setRestoreRanges] = useState<Record<string, { from: string; to: string }>>({});
  const [restoreReport, setRestoreReport] = useState<RestoreReport | null>(null);
  /** INF-F (plan 55 — D2) — override d'instance : '' = manifeste (défaut), 'global', ou endpointId. */
  const [restoreInstanceSel, setRestoreInstanceSel] = useState('');
  /** INF-F — shards configurés (liste du sélecteur ; vide = sharding dormant). */
  const [restoreShards, setRestoreShards] = useState<InfluxShard[]>([]);
  const [expFrom, setExpFrom] = useState('');
  const [expTo, setExpTo] = useState('');
  // Export multi-tables : liste dynamique (GET /api/influxdb/tables) + sélection.
  const [expTables, setExpTables] = useState<string[]>([]);
  const [expTablesLoading, setExpTablesLoading] = useState(false);
  const [expSelected, setExpSelected] = useState<Set<string>>(new Set());
  // Format d'export (GitHub #15) : CSV (défaut) ou Parquet (1 fichier/tranche de 30 j).
  const [expFormat, setExpFormat] = useState<'csv' | 'parquet'>('csv');
  // Étape de validation avant exécution (toutes les actions).
  const [pending, setPending] = useState<PendingAction | null>(null);

  // Lot 20.5 : remonte busy → carte « Tâches système » (refresh 5 s pendant
  // l'exécution). Avant le `return null` conditionnel (règles des hooks).
  useEffect(() => {
    onBusyChange?.(busy != null);
  }, [busy, onBusyChange]);

  // 70 W3 (G4) — accessibilité du dialogue de confirmation : focus initial sur
  // « Continuer » à l'ouverture de l'étape de validation (le composant Dialog
  // n'a pas de focus trap — on s'y limite, pas de réécriture). Avant le
  // `return null` conditionnel (règles des hooks).
  const pendingContinueRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (pending !== null) pendingContinueRef.current?.focus();
  }, [pending]);

  if (!canAct) return null;

  const dbNames = databases.map((d) => d.name);
  if (dbNames.length > 0 && !dbNames.includes(db)) setDb(dbNames[0]);

  const run = async (action: string, body?: Record<string, unknown>) => {
    setBusy(action);
    setResult(null);
    try {
      if (action === 'export') {
        // Téléchargement direct : depuis 20.3/20.4 le ZIP est construit sur
        // DISQUE en flux via une tâche `influxdb.export`, streamé puis supprimé
        // à l'envoi (artefact conservé 7 j — cf. carte « Tâches système »).
        const s = await downloadInfluxExport(body as { tables: string[]; from: number; to: number; format?: 'csv' | 'parquet' });
        // Parquet : le nb de lignes n'est pas compté (binaire, pas de lib de lecture)
        // → message dédié (honnête) au lieu de « 0 ligne(s) ».
        setResult({
          ok: true,
          msg:
            s.format === 'parquet'
              ? t('influxdb.actions.export.result.parquet', { tables: s.tables, file: s.file })
              : t('influxdb.actions.export.result', { tables: s.tables, rows: s.rows, file: s.file }),
        });
      } else {
        const r = await postInfluxAction(action, body);
        if (action === 'database/backup') {
          // Sauvegarde persistante : lien de téléchargement (optionnel) dans le banner.
          setResult({
            ok: true,
            msg: t('influxdb.actions.backup.result', {
              file: r.file,
              tables: Array.isArray(r.tables) ? r.tables.length : 0,
              rows: r.totalRows ?? 0,
            }),
            downloadFile: typeof r.file === 'string' ? r.file : undefined,
          });
        } else if (action === 'database/restore') {
          const rows = Array.isArray(r.tables)
            ? (r.tables as Array<{ written?: number }>).reduce((s, x) => s + (x.written ?? 0), 0)
            : 0;
          setResult({ ok: true, msg: t('influxdb.actions.restore.result', { db: r.db, rows }) });
        } else if (typeof r.backup === 'string') {
          // Action destructive AVEC sauvegarde préalable (drop-db / recreate /
          // table-drop) : la copie de sécurité est téléchargeable.
          setResult({
            ok: true,
            msg: t('influxdb.actions.done', { action }) + ` — ${JSON.stringify(r)}`,
            downloadFile: r.backup,
          });
        } else {
          setResult({ ok: true, msg: t('influxdb.actions.done', { action }) + (r && Object.keys(r).length ? ` — ${JSON.stringify(r)}` : '') });
        }
      }
      onAction();
    } catch (err) {
      const e = err as Error & { code?: string; status?: number };
      setResult({ ok: false, msg: t('influxdb.actions.error', { action, detail: e.message }) });
    } finally {
      setBusy(null);
    }
  };

  /**
   * Ouvre l'étape de validation avant exécution (explication + impact + risque).
   * `whatKey`/`impactKey` : overrides des clés i18n (ex. drop-db avec sauvegarde).
   */
  const requestAction = (
    action: string,
    body?: Record<string, unknown>,
    details?: Array<{ k: string; v: string }>,
    whatParams?: Record<string, unknown>,
    whatKey?: string,
    impactKey?: string,
  ) => {
    const meta = ACTION_META[action];
    if (!meta) return;
    setResult(null);
    setPending({
      action,
      label: t(meta.labelKey),
      risk: meta.risk,
      what: t(whatKey ?? meta.whatKey, whatParams ?? {}),
      impact: t(impactKey ?? meta.impactKey, whatParams ?? {}),
      details,
      body,
    });
  };

  /** « Continuer » dans l'étape de validation → exécution. */
  const confirmPending = () => {
    if (!pending) return;
    const { action, body } = pending;
    setPending(null);
    void run(action, body);
  };

  const openDialog = (d: 'recreate' | 'drop-db' | 'drop-table' | 'backup' | 'restore') => {
    setResult(null);
    setRetype('');
    // INF-C : sauvegarde préalable — cochée par défaut pour recreate/drop-table,
    // décochée pour drop-db (geste explicite, spec C.2).
    if (d === 'recreate' || d === 'drop-table') setDropBackup(true);
    if (d === 'drop-db') setDropBackup(false);
    if (d === 'restore') {
      // INF-D : réinitialise la restauration maîtrisée (cible/tables/plage/rapport).
      void loadBackups();
      setRestoreFile('');
      setRestoreTarget('original');
      setRestoreTargetDb('');
      setRestoreTables(new Set());
      setRestoreFrom('');
      setRestoreTo('');
      setRestoreNs('preserve'); // 65 W2 — add-only
      setRestoreRanges({}); // 65 W2 — add-only
      setRestoreReport(null);
      setRestoreInstanceSel('');
      void loadShards();
    }
    setDialog(d);
  };

  /** INF-F (plan 55 — D2) : shards configurés pour le sélecteur « Cible ». */
  const loadShards = async () => {
    try {
      const r = await influxShardsApi.list();
      setRestoreShards(r.shards);
    } catch {
      setRestoreShards([]);
    }
  };

  const loadBackups = async () => {
    setBackupsLoading(true);
    try {
      const r = await fetchInfluxBackups();
      setBackups(r.backups);
    } catch {
      setBackups([]);
    } finally {
      setBackupsLoading(false);
    }
  };

  /** INF-D : sélection d'une sauvegarde → pré-sélectionne TOUTES ses tables. */
  const selectRestoreFile = (file: string) => {
    setRestoreFile(file);
    setRestoreReport(null);
    const b = backups.find((x) => x.file === file);
    setRestoreTables(new Set((b?.tableList ?? []).map((t) => t.name)));
  };

  /**
   * INF-D : construit le corps de la restauration (options ADD-ONLY). Une
   * sous-sélection de tables n'est envoyée que si elle est PROPRE (sinon le
   * serveur restaure toutes les tables — défaut add-only). `force` n'est ajouté
   * que pour un `replace` RÉEL (le dialog web EST la confirmation explicite —
   * pattern INF-C) ; un essai à blanc n'écrit rien → pas de force.
   */
  const buildRestoreBody = (
    b: { file: string; tableList?: Array<{ name: string; rows: number }> },
    dryRun: boolean,
  ): Record<string, unknown> => {
    const body: Record<string, unknown> = { file: b.file };
    if (dryRun) body.dryRun = true;
    if (restoreTarget !== 'original') body.target = restoreTarget;
    if (restoreTarget === 'new-db' && restoreTargetDb) body.targetDb = restoreTargetDb;
    const names = (b.tableList ?? []).map((t) => t.name);
    if (names.length > 0 && restoreTables.size > 0 && restoreTables.size < names.length) {
      body.tables = [...restoreTables];
    }
    if (restoreFrom) {
      const f = Math.floor(new Date(restoreFrom).getTime() / 1000);
      if (Number.isFinite(f)) body.from = f;
    }
    if (restoreTo) {
      const t2 = Math.floor(new Date(restoreTo).getTime() / 1000);
      if (Number.isFinite(t2)) body.to = t2;
    }
    if (!dryRun && restoreTarget === 'replace') body.force = true;
    // 65 W2 (INF-D V2) — add-only : ns (défaut preserve = champ absent) +
    // plages par table (datetime-local → epoch s ; vide = non borné).
    if (restoreNs !== 'preserve') body.ns = restoreNs;
    const ranges: Record<string, { from: number | null; to: number | null }> = {};
    for (const [tbl, r] of Object.entries(restoreRanges)) {
      const rf = r.from !== '' ? Math.floor(new Date(r.from).getTime() / 1000) : null;
      const rt = r.to !== '' ? Math.floor(new Date(r.to).getTime() / 1000) : null;
      if (rf === null && rt === null) continue;
      ranges[tbl] = {
        from: rf !== null && Number.isFinite(rf) ? rf : null,
        to: rt !== null && Number.isFinite(rt) ? rt : null,
      };
    }
    if (Object.keys(ranges).length > 0) body.ranges = ranges;
    // INF-F (plan 55 — D2) : override d'instance add-only — '' = instance du
    // manifeste (pas de champ), 'global' = null explicite, sinon shard nommé.
    if (restoreInstanceSel === 'global') body.instance = null;
    else if (restoreInstanceSel !== '') body.instance = restoreInstanceSel;
    return body;
  };

  /** INF-D : « Essai à blanc » — dry-run (aucune écriture), affiche le rapport. */
  const runDryRun = async () => {
    const b = backups.find((x) => x.file === restoreFile);
    if (!b) return;
    setBusy('restore');
    setResult(null);
    setRestoreReport(null);
    try {
      const r = await postInfluxAction('database/restore', buildRestoreBody(b, true));
      setRestoreReport(r as unknown as RestoreReport);
    } catch (err) {
      setResult({ ok: false, msg: (err as Error).message });
    } finally {
      setBusy(null);
    }
  };

  /** « Continuer » du dialog paramètres → étape de validation (avec les valeurs saisies). */
  const confirm = async () => {
    // INF-C : impact minimal — nombre de tables de la base cible (comptage serveur
    // caché). Lignes + plage de dates reportées (dépendent de l'explorateur B5).
    // Best effort : un échec de comptage ne bloque pas la validation.
    const countTables = async (dbName: string): Promise<string | null> => {
      try {
        return String((await fetchInfluxTables(dbName)).tables.length);
      } catch {
        return null;
      }
    };
    if (dialog === 'recreate') {
      const ret = retention || t('influxdb.actions.retention.infinite');
      const details: Array<{ k: string; v: string }> = [
        { k: t('influxdb.actions.db'), v: db },
        { k: t('influxdb.actions.retention'), v: ret },
      ];
      if (dropBackup) details.push({ k: t('influxdb.actions.dropDb.backupCheckbox'), v: '✓' });
      if (actionShard !== 'global') details.push({ k: t('influxdb.actions.instance'), v: actionShard });
      const n = await countTables(db);
      if (n !== null) details.push({ k: t('influxdb.actions.tables'), v: n });
      requestAction(
        'database/recreate',
        // `force: true` : le dialog web EST la confirmation explicite (retape du nom
        // + étape de validation) ; le garde-fou serveur cible les appels API directs.
        { db, ...(retention ? { retention } : {}), backup: dropBackup, force: true, ...(actionShard !== 'global' ? { shard: actionShard } : {}) },
        details,
        { db, retention: ret },
        dropBackup ? 'influxdb.actions.recreate.whatBackup' : undefined,
        dropBackup ? 'influxdb.actions.recreate.impactBackup' : undefined,
      );
    } else if (dialog === 'drop-db') {
      const details: Array<{ k: string; v: string }> = [{ k: t('influxdb.actions.db'), v: db }];
      if (dropBackup) details.push({ k: t('influxdb.actions.dropDb.backupCheckbox'), v: '✓' });
      if (actionShard !== 'global') details.push({ k: t('influxdb.actions.instance'), v: actionShard });
      const n = await countTables(db);
      if (n !== null) details.push({ k: t('influxdb.actions.tables'), v: n });
      requestAction(
        'database/drop',
        { db, backup: dropBackup, force: true, ...(actionShard !== 'global' ? { shard: actionShard } : {}) },
        details,
        { db },
        dropBackup ? 'influxdb.actions.dropDb.whatBackup' : undefined,
        dropBackup ? 'influxdb.actions.dropDb.impactBackup' : undefined,
      );
    } else if (dialog === 'backup') {
      requestAction(
        'database/backup',
        { db, ...(actionShard !== 'global' ? { shard: actionShard } : {}) },
        [{ k: t('influxdb.actions.db'), v: db }, ...(actionShard !== 'global' ? [{ k: t('influxdb.actions.instance'), v: actionShard }] : [])],
        { db },
      );
    } else if (dialog === 'restore') {
      const b = backups.find((x) => x.file === restoreFile);
      if (b) {
        const body = buildRestoreBody(b, false);
        const targetDbLabel = restoreTarget === 'new-db' && restoreTargetDb ? restoreTargetDb : b.db;
        const names = (b.tableList ?? []).map((x) => x.name);
        const isSubset = names.length > 0 && restoreTables.size > 0 && restoreTables.size < names.length;
        const tablesLabel = isSubset ? String(restoreTables.size) : String(b.tables);
        // Lignes = somme des tables SÉLECTIONNÉES (pas le total du backup) — le
        // message de confirmation doit refléter ce qui est réellement restauré.
        const rowsLabel = isSubset
          ? String((b.tableList ?? []).filter((x) => restoreTables.has(x.name)).reduce((s, x) => s + x.rows, 0))
          : String(b.rows);
        const details: Array<{ k: string; v: string }> = [
          { k: t('influxdb.actions.backupFile'), v: b.file },
          { k: t('influxdb.restore.target'), v: t(`influxdb.restore.target.${restoreTarget}`) },
        ];
        if (restoreTarget === 'new-db' && restoreTargetDb) {
          details.push({ k: t('influxdb.restore.targetDb'), v: restoreTargetDb });
        }
        // INF-F (plan 55 — D2) : override d'instance tracé dans la confirmation.
        const instanceLabel = restoreInstanceSel === 'global' ? t('influxdb.restore.instance.global') : restoreInstanceSel;
        if (restoreInstanceSel !== '') {
          details.push({ k: t('influxdb.restore.instance'), v: instanceLabel });
        }
        details.push({ k: t('influxdb.actions.tables'), v: tablesLabel });
        if (restoreFrom || restoreTo) {
          details.push({ k: t('influxdb.restore.range'), v: `${restoreFrom || '…'} → ${restoreTo || '…'}` });
        }
        // 65 W2 (INF-D V2) — add-only : ns + plages par table tracés dans la confirmation.
        if (restoreNs !== 'preserve') {
          details.push({ k: t('influxdb.restore.ns'), v: t('influxdb.restore.ns.seconds') });
        }
        const nRanges = Object.values(restoreRanges).filter((r) => r.from !== '' || r.to !== '').length;
        if (nRanges > 0) {
          details.push({ k: t('influxdb.restore.ranges.count'), v: String(nRanges) });
        }
        requestAction(
          'database/restore',
          body,
          details,
          { file: b.file, db: targetDbLabel, tables: tablesLabel, rows: rowsLabel, instance: instanceLabel },
          undefined,
          // replace = destructif : impact dédié (sauvegarde de sécurité + drop) ;
          // sinon override d'instance (INF-F D2) : confirmation source→cible.
          restoreTarget === 'replace'
            ? 'influxdb.restore.replace.confirm'
            : restoreInstanceSel !== ''
              ? 'influxdb.restore.instance.confirm'
              : undefined,
        );
      }
    } else if (dialog === 'drop-table') {
      const details: Array<{ k: string; v: string }> = [
        { k: t('influxdb.actions.db'), v: db },
        { k: t('influxdb.actions.table'), v: table },
      ];
      if (dropBackup) details.push({ k: t('influxdb.actions.dropDb.backupCheckbox'), v: '✓' });
      if (actionShard !== 'global') details.push({ k: t('influxdb.actions.instance'), v: actionShard });
      const n = await countTables(db);
      if (n !== null) details.push({ k: t('influxdb.actions.tables'), v: n });
      requestAction(
        'table/drop',
        { db, table, backup: dropBackup, ...(actionShard !== 'global' ? { shard: actionShard } : {}) },
        details,
        { db, table },
        dropBackup ? 'influxdb.actions.dropTable.whatBackup' : undefined,
        dropBackup ? 'influxdb.actions.dropTable.impactBackup' : undefined,
      );
    } else if (dialog === 'export') {
      const from = Math.floor(new Date(expFrom).getTime() / 1000);
      const to = Math.floor(new Date(expTo).getTime() / 1000);
      if (Number.isFinite(from) && Number.isFinite(to) && from < to && expSelected.size > 0) {
        requestAction(
          'export',
          { tables: [...expSelected], from, to, format: expFormat },
          [
            { k: t('influxdb.actions.tables'), v: String(expSelected.size) },
            { k: t('influxdb.actions.period'), v: `${expFrom} → ${expTo}` },
            { k: t('influxdb.actions.export.format'), v: t(`influxdb.actions.export.format.${expFormat}`) },
          ],
          { tables: expSelected.size, from: expFrom, to: expTo, format: expFormat },
        );
      }
    }
    setDialog(null);
  };

  const openExport = () => {
    // par défaut : les 7 derniers jours (format local YYYY-MM-DDTHH:mm pour datetime-local)
    const pad = (n: number) => String(n).padStart(2, '0');
    const local = (d: Date) =>
      `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
    setExpFrom(local(new Date(Date.now() - 7 * 86_400_000)));
    setExpTo(local(new Date()));
    setExpSelected(new Set());
    setExpFormat('csv');
    setResult(null);
    setDialog('export');
    void loadExpTables();
  };

  const loadExpTables = async () => {
    setExpTablesLoading(true);
    try {
      const r = await fetchInfluxTables();
      setExpTables(r.tables);
    } catch {
      setExpTables([]);
    } finally {
      setExpTablesLoading(false);
    }
  };

  const toggleTable = (tbl: string) => {
    setExpSelected((prev) => {
      const next = new Set(prev);
      if (next.has(tbl)) next.delete(tbl);
      else next.add(tbl);
      return next;
    });
  };

  const allSelected = expTables.length > 0 && expSelected.size === expTables.length;
  const someSelected = expSelected.size > 0 && !allSelected;
  const toggleAll = () => setExpSelected(allSelected ? new Set() : new Set(expTables));

  // INF-D — valeurs dérivées de la sélection de tables (restauration).
  const restoreAllNames = (backups.find((x) => x.file === restoreFile)?.tableList ?? []).map((t) => t.name);
  const restoreAllSelected = restoreAllNames.length > 0 && restoreTables.size === restoreAllNames.length;
  const restoreSomeSelected = restoreTables.size > 0 && !restoreAllSelected;
  const toggleRestoreTable = (tbl: string) => {
    setRestoreTables((prev) => {
      const next = new Set(prev);
      if (next.has(tbl)) next.delete(tbl);
      else next.add(tbl);
      return next;
    });
  };
  const toggleRestoreAll = () => setRestoreTables(restoreAllSelected ? new Set() : new Set(restoreAllNames));
  /** 65 W2 — mutation d'une borne d'une plage par table. */
  const setRestoreRange = (tbl: string, side: 'from' | 'to', v: string) => {
    setRestoreRanges((prev) => {
      const cur = prev[tbl] ?? { from: '', to: '' };
      return { ...prev, [tbl]: { ...cur, [side]: v } };
    });
  };
  // INF-D — le formulaire de restauration est-il complet (fichier + tables + cible) ?
  const restoreFormValid =
    restoreFile !== '' &&
    busy === null &&
    !backupsLoading &&
    !(restoreAllNames.length > 0 && restoreTables.size === 0) &&
    !(restoreTarget === 'new-db' && restoreTargetDb.trim() === '');

  return (
    // Repliable (demande utilisateur 2026-12-28 — pattern Tâches système) :
    // seule l'enveloppe change, contenus/dialogues intacts.
    <CollapsibleSection
      title={
        <span className="flex items-center gap-2">
          <Zap className="h-4 w-4 text-muted-foreground" aria-hidden />
          {t('influxdb.actions.title')}
        </span>
      }
      defaultOpen
    >
      <div className="p-4 pt-2">
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" disabled={!enabled || busy !== null} onClick={() => requestAction('flush')}>
            <Zap className="mr-1 h-3.5 w-3.5" />
            {busy === 'flush' ? t('influxdb.actions.running') : t('influxdb.actions.flush')}
          </Button>
          <Button variant="outline" size="sm" disabled={busy !== null} onClick={() => requestAction('archive/run')}>
            <Archive className="mr-1 h-3.5 w-3.5" />
            {busy === 'archive/run' ? t('influxdb.actions.running') : t('influxdb.actions.archiveRun')}
          </Button>
          <Button variant="outline" size="sm" disabled={busy !== null} onClick={() => requestAction('archive/reset')}>
            <RotateCcw className="mr-1 h-3.5 w-3.5" />
            {busy === 'archive/reset' ? t('influxdb.actions.running') : t('influxdb.actions.archiveReset')}
          </Button>
          <Button variant="outline" size="sm" disabled={!enabled || busy !== null} onClick={openExport}>
            <Download className="mr-1 h-3.5 w-3.5" />
            {t('influxdb.actions.export')}
          </Button>
          <Button variant="outline" size="sm" disabled={!enabled || busy !== null} onClick={() => openDialog('backup')}>
            <DatabaseBackup className="mr-1 h-3.5 w-3.5" />
            {t('influxdb.actions.backup')}
          </Button>
          <Button variant="outline" size="sm" disabled={!enabled || busy !== null} onClick={() => openDialog('restore')}>
            <History className="mr-1 h-3.5 w-3.5" />
            {t('influxdb.actions.restore')}
          </Button>
          <Button variant="outline" size="sm" disabled={!enabled || busy !== null} onClick={() => openDialog('recreate')}>
            <Database className="mr-1 h-3.5 w-3.5" />
            {t('influxdb.actions.recreate')}
          </Button>
          <Button variant="outline" size="sm" disabled={!enabled || busy !== null} onClick={() => openDialog('drop-db')}>
            <Trash2 className="mr-1 h-3.5 w-3.5" />
            {t('influxdb.actions.dropDb')}
          </Button>
          <Button variant="outline" size="sm" disabled={!enabled || busy !== null} onClick={() => openDialog('drop-table')}>
            <Trash2 className="mr-1 h-3.5 w-3.5" />
            {t('influxdb.actions.dropTable')}
          </Button>
        </div>

        {result && (
          <div
            className={`mt-3 flex flex-wrap items-center gap-x-2 rounded-md border p-2 text-xs ${result.ok ? 'border-ok/30 bg-ok/10 text-ok' : 'border-crit/30 bg-crit/10 text-crit'}`}
          >
            <span>{result.msg}</span>
            {result.downloadFile && (
              <a href={influxDownloadUrl(result.downloadFile)} download className="underline hover:no-underline">
                {t('influxdb.actions.download')}
              </a>
            )}
          </div>
        )}

        {/* Dialog recréer une base (destructif) */}
        <Dialog open={dialog === 'recreate'} onClose={() => setDialog(null)} title={t('influxdb.actions.recreate')}>
          <div className="space-y-3">
            <p className="text-sm text-muted-foreground">{t('influxdb.actions.recreate.confirm')}</p>
            <label className="block space-y-1 text-sm">
              <span className="text-muted-foreground">{t('influxdb.actions.db')}</span>
              <Select value={db} onChange={(e) => setDb(e.target.value)} className="w-full">
                {dbNames.map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </Select>
            </label>
            {restoreShards.length > 0 && (
              <label className="block space-y-1 text-sm">
                <span className="text-muted-foreground">{t('influxdb.actions.instance')}</span>
                <Select value={actionShard} onChange={(e) => setActionShard(e.target.value)} className="w-full">
                  <option value="global">{t('influxdb.restore.instance.global')}</option>
                  {restoreShards.map((x) => (
                    <option key={x.endpointId} value={x.endpointId}>
                      {x.endpointId}
                    </option>
                  ))}
                </Select>
                <span className="text-xs text-muted-foreground">{t('influxdb.actions.instance.hint')}</span>
              </label>
            )}
            <label className="block space-y-1 text-sm">
              <span className="text-muted-foreground">{t('influxdb.actions.retention')}</span>
              <Input value={retention} onChange={(e) => setRetention(e.target.value)} placeholder="2y" />
              <span className="text-xs text-muted-foreground">{t('influxdb.actions.retention.hint')}</span>
            </label>
            {/* INF-C : sauvegarde préalable (cochée par défaut) + retape du nom. */}
            <label className="flex cursor-pointer items-center gap-2 rounded px-1 py-0.5 text-sm hover:bg-secondary/50">
              <input
                type="checkbox"
                checked={dropBackup}
                onChange={(e) => setDropBackup(e.target.checked)}
                className="h-3.5 w-3.5"
              />
              <span>{t('influxdb.actions.dropDb.backupCheckbox')}</span>
            </label>
            <label className="block space-y-1 text-sm">
              <span className="text-muted-foreground">{t('influxdb.actions.retype.label', { name: db })}</span>
              <Input value={retype} onChange={(e) => setRetype(e.target.value)} autoComplete="off" />
            </label>
            <div className="flex justify-end gap-2">
              <Button variant="outline" size="sm" onClick={() => setDialog(null)}>
                {t('common.cancel')}
              </Button>
              <Button size="sm" disabled={!db || retype !== db || busy !== null} onClick={confirm}>
                {t('influxdb.actions.continue')}
              </Button>
            </div>
          </div>
        </Dialog>

        {/* Dialog supprimer une base (destructif) */}
        <Dialog open={dialog === 'drop-db'} onClose={() => setDialog(null)} title={t('influxdb.actions.dropDb')}>
          <div className="space-y-3">
            <p className="text-sm text-muted-foreground">{t('influxdb.actions.dropDb.confirm')}</p>
            <label className="block space-y-1 text-sm">
              <span className="text-muted-foreground">{t('influxdb.actions.db')}</span>
              <Select value={db} onChange={(e) => setDb(e.target.value)} className="w-full">
                {dbNames.map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </Select>
            </label>
            {restoreShards.length > 0 && (
              <label className="block space-y-1 text-sm">
                <span className="text-muted-foreground">{t('influxdb.actions.instance')}</span>
                <Select value={actionShard} onChange={(e) => setActionShard(e.target.value)} className="w-full">
                  <option value="global">{t('influxdb.restore.instance.global')}</option>
                  {restoreShards.map((x) => (
                    <option key={x.endpointId} value={x.endpointId}>
                      {x.endpointId}
                    </option>
                  ))}
                </Select>
                <span className="text-xs text-muted-foreground">{t('influxdb.actions.instance.hint')}</span>
              </label>
            )}
            <label className="flex cursor-pointer items-center gap-2 rounded px-1 py-0.5 text-sm hover:bg-secondary/50">
              <input
                type="checkbox"
                checked={dropBackup}
                onChange={(e) => setDropBackup(e.target.checked)}
                className="h-3.5 w-3.5"
              />
              <span>{t('influxdb.actions.dropDb.backupCheckbox')}</span>
            </label>
            {/* INF-C : retape du nom de la base — débloque « Continuer ». */}
            <label className="block space-y-1 text-sm">
              <span className="text-muted-foreground">{t('influxdb.actions.retype.label', { name: db })}</span>
              <Input value={retype} onChange={(e) => setRetype(e.target.value)} autoComplete="off" />
            </label>
            <div className="flex justify-end gap-2">
              <Button variant="outline" size="sm" onClick={() => setDialog(null)}>
                {t('common.cancel')}
              </Button>
              <Button size="sm" disabled={!db || retype !== db || busy !== null} onClick={confirm}>
                {t('influxdb.actions.continue')}
              </Button>
            </div>
          </div>
        </Dialog>

        {/* Dialog sauvegarder une base (non destructif) — ZIP persistant sur le serveur */}
        <Dialog open={dialog === 'backup'} onClose={() => setDialog(null)} title={t('influxdb.actions.backup')}>
          <div className="space-y-3">
            <p className="text-sm text-muted-foreground">{t('influxdb.actions.backup.confirm')}</p>
            <label className="block space-y-1 text-sm">
              <span className="text-muted-foreground">{t('influxdb.actions.db')}</span>
              <Select value={db} onChange={(e) => setDb(e.target.value)} className="w-full">
                {dbNames.map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </Select>
            </label>
            {restoreShards.length > 0 && (
              <label className="block space-y-1 text-sm">
                <span className="text-muted-foreground">{t('influxdb.actions.instance')}</span>
                <Select value={actionShard} onChange={(e) => setActionShard(e.target.value)} className="w-full">
                  <option value="global">{t('influxdb.restore.instance.global')}</option>
                  {restoreShards.map((x) => (
                    <option key={x.endpointId} value={x.endpointId}>
                      {x.endpointId}
                    </option>
                  ))}
                </Select>
                <span className="text-xs text-muted-foreground">{t('influxdb.actions.instance.hint')}</span>
              </label>
            )}
            <div className="flex justify-end gap-2">
              <Button variant="outline" size="sm" onClick={() => setDialog(null)}>
                {t('common.cancel')}
              </Button>
              <Button size="sm" disabled={!db || busy !== null} onClick={confirm}>
                {t('influxdb.actions.continue')}
              </Button>
            </div>
          </div>
        </Dialog>

        {/* Dialog restaurer une base (attention) — réinjection line-protocol.
            INF-D (plan 53) — restauration maîtrisée : cible (origine/nouvelle base/
            remplacement), tables (manifeste + nb de lignes), plage, essai à blanc
            + rapport, confirmation renforcée pour replace. */}
        <Dialog open={dialog === 'restore'} onClose={() => setDialog(null)} title={t('influxdb.actions.restore')}>
          <div className="space-y-3">
            <p className="text-sm text-muted-foreground">{t('influxdb.actions.restore.confirm')}</p>
            <label className="block space-y-1 text-sm">
              <span className="text-muted-foreground">{t('influxdb.actions.backupFile')}</span>
              {backupsLoading ? (
                <p className="text-xs text-muted-foreground">{t('influxdb.actions.tablesLoading')}</p>
              ) : backups.length === 0 ? (
                <p className="text-xs text-muted-foreground">{t('influxdb.actions.backupsEmpty')}</p>
              ) : (
                <Select value={restoreFile} onChange={(e) => selectRestoreFile(e.target.value)} className="w-full">
                  {backups.map((b) => (
                    <option key={b.file} value={b.file}>
                      {b.file} — {b.db} ({b.createdAt.slice(0, 16).replace('T', ' ')})
                    </option>
                  ))}
                </Select>
              )}
            </label>

            {restoreFile !== '' && (
              <>
                {/* Cible de la restauration (D1). */}
                <div className="space-y-1">
                  <span className="text-sm text-muted-foreground">{t('influxdb.restore.target')}</span>
                  <div className="flex flex-wrap gap-2">
                    {RESTORE_TARGETS.map((tg) => (
                      <label
                        key={tg}
                        className={`flex cursor-pointer items-center gap-2 rounded-md border px-3 py-1.5 text-sm transition-colors ${
                          restoreTarget === tg ? 'border-primary bg-primary/10' : 'hover:bg-secondary/50'
                        }`}
                      >
                        <input
                          type="radio"
                          name="restoreTarget"
                          checked={restoreTarget === tg}
                          onChange={() => setRestoreTarget(tg)}
                          className="h-3.5 w-3.5"
                        />
                        <span className="font-medium">{t(`influxdb.restore.target.${tg}`)}</span>
                      </label>
                    ))}
                  </div>
                </div>

                {/* INF-F (plan 55 — D2) — override d'instance (cible d'écriture) :
                    manifeste (défaut) / global / chaque shard configuré. */}
                <label className="block space-y-1 text-sm">
                  <span className="text-muted-foreground">{t('influxdb.restore.instance')}</span>
                  <Select
                    value={restoreInstanceSel}
                    onChange={(e) => setRestoreInstanceSel(e.target.value)}
                    className="w-full"
                  >
                    <option value="">
                      {t('influxdb.restore.instance.manifest')}
                      {backups.find((x) => x.file === restoreFile)?.endpointId
                        ? ` — ${backups.find((x) => x.file === restoreFile)?.endpointId}`
                        : ''}
                    </option>
                    <option value="global">{t('influxdb.restore.instance.global')}</option>
                    {restoreShards.map((s) => (
                      <option key={s.endpointId} value={s.endpointId}>
                        {s.endpointId}
                      </option>
                    ))}
                  </Select>
                  <span className="text-xs text-muted-foreground">{t('influxdb.restore.instance.hint')}</span>
                </label>

                {restoreTarget === 'new-db' && (
                  <label className="block space-y-1 text-sm">
                    <span className="text-muted-foreground">{t('influxdb.restore.targetDb')}</span>
                    <Input value={restoreTargetDb} onChange={(e) => setRestoreTargetDb(e.target.value)} placeholder="restore_20261227" />
                  </label>
                )}

                {restoreTarget === 'replace' && (
                  <p className="rounded-md border border-crit/30 bg-crit/10 p-2 text-xs text-crit">
                    {t('influxdb.restore.replace.confirm')}
                  </p>
                )}

                {/* Tables à restaurer (cases depuis le manifeste + nb de lignes — D2). */}
                {restoreAllNames.length > 0 && (
                  <div className="space-y-1">
                    <span className="text-sm text-muted-foreground">{t('influxdb.restore.tables')}</span>
                    <div className="max-h-40 space-y-0.5 overflow-y-auto rounded-md border p-2">
                      <label className="flex cursor-pointer items-center gap-2 rounded px-1 py-0.5 text-sm hover:bg-secondary/50">
                        <input
                          type="checkbox"
                          checked={restoreAllSelected}
                          ref={(el) => {
                            if (el) el.indeterminate = restoreSomeSelected;
                          }}
                          onChange={toggleRestoreAll}
                          className="h-3.5 w-3.5"
                        />
                        <span className="font-medium">{t('influxdb.restore.tables.all', { count: restoreAllNames.length })}</span>
                      </label>
                      <div className="my-1 border-t" />
                      {restoreAllNames.map((name) => {
                        const rows = backups.find((x) => x.file === restoreFile)?.tableList?.find((t2) => t2.name === name)?.rows;
                        return (
                          <label
                            key={name}
                            className="flex cursor-pointer items-center gap-2 rounded px-1 py-0.5 text-sm hover:bg-secondary/50"
                          >
                            <input
                              type="checkbox"
                              checked={restoreTables.has(name)}
                              onChange={() => toggleRestoreTable(name)}
                              className="h-3.5 w-3.5"
                            />
                            <span className="font-mono text-xs">{name}</span>
                            {rows !== undefined && <span className="text-xs text-muted-foreground">({rows})</span>}
                          </label>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* Plage de dates optionnelle [from, to) — epoch secondes (D3). */}
                <div className="grid grid-cols-2 gap-2">
                  <label className="block space-y-1 text-sm">
                    <span className="text-muted-foreground">{t('influxdb.restore.from')}</span>
                    <Input type="datetime-local" value={restoreFrom} onChange={(e) => setRestoreFrom(e.target.value)} />
                  </label>
                  <label className="block space-y-1 text-sm">
                    <span className="text-muted-foreground">{t('influxdb.restore.to')}</span>
                    <Input type="datetime-local" value={restoreTo} onChange={(e) => setRestoreTo(e.target.value)} />
                  </label>
                </div>

                {/* 65 W2 (INF-D V2) — précision d'horodatage (défaut : ns préservés). */}
                <div className="space-y-1">
                  <label className="flex cursor-pointer items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={restoreNs === 'seconds'}
                      onChange={(e) => setRestoreNs(e.target.checked ? 'seconds' : 'preserve')}
                      className="h-3.5 w-3.5"
                    />
                    <span className="text-muted-foreground">{t('influxdb.restore.ns.seconds')}</span>
                  </label>
                  <p className="text-xs text-muted-foreground">{t('influxdb.restore.ns.hint')}</p>
                </div>

                {/* 65 W2 — plages PAR table (repliable ; vide = plage globale). */}
                {restoreAllNames.length > 0 && (
                  <details className="rounded-md border p-2">
                    <summary className="cursor-pointer text-sm text-muted-foreground">
                      {t('influxdb.restore.ranges.title')}
                    </summary>
                    <p className="mt-1 text-xs text-muted-foreground">{t('influxdb.restore.ranges.hint')}</p>
                    <div className="mt-2 max-h-48 space-y-1.5 overflow-y-auto">
                      {restoreAllNames.map((name) => {
                        const r = restoreRanges[name] ?? { from: '', to: '' };
                        return (
                          <div key={name} className="grid grid-cols-[8rem_1fr_1fr] items-center gap-2">
                            <span className="truncate font-mono text-xs" title={name}>{name}</span>
                            <Input
                              type="datetime-local"
                              value={r.from}
                              onChange={(e) => setRestoreRange(name, 'from', e.target.value)}
                            />
                            <Input
                              type="datetime-local"
                              value={r.to}
                              onChange={(e) => setRestoreRange(name, 'to', e.target.value)}
                            />
                          </div>
                        );
                      })}
                    </div>
                  </details>
                )}

                {/* Rapport d'essai à blanc (D4/D5/D6). */}
                {restoreReport && (
                  <div className="space-y-1.5 rounded-md border p-2 text-xs">
                    <p className="font-medium">{t('influxdb.restore.report.title')}</p>
                    {/* INF-F (plan 55 — D1) : instance d'écriture effective. */}
                    <p className="text-muted-foreground">
                      {t('influxdb.restore.report.instance')} :{' '}
                      {restoreReport.instance == null ? t('influxdb.restore.instance.global') : restoreReport.instance}
                    </p>
                    {restoreReport.tables.map((tb) => {
                      const ignoredTotal = Object.values(tb.ignored).reduce((s, n) => s + (n ?? 0), 0);
                      return (
                        <div key={tb.table} className="space-y-0.5">
                          <p className="font-mono">
                            {tb.table}{' '}
                            <span className={tb.schemaOk ? 'text-ok' : 'text-warn'}>
                              {tb.schemaOk ? t('influxdb.restore.schemaOk') : t('influxdb.restore.schemaKo')}
                            </span>
                          </p>
                          <p className="text-muted-foreground">
                            {restoreReport.dryRun
                              ? t('influxdb.restore.report.valid', { count: tb.valid })
                              : t('influxdb.restore.report.written', { count: tb.written })}
                            {' · '}
                            {t('influxdb.restore.report.ignored', { count: ignoredTotal })}
                            {tb.subSecondRows > 0 && <> · {t('influxdb.restore.subSecond', { count: tb.subSecondRows })}</>}
                            {/* 65 W2 — ns du CSV réécrits tels quels (mode preserve). */}
                            {tb.nsPreserved && <> · {t('influxdb.restore.nsPreserved')}</>}
                            {tb.emptyTagOmitted > 0 && <> · {t('influxdb.restore.emptyTagOmitted', { count: tb.emptyTagOmitted })}</>}
                          </p>
                          {Object.entries(tb.ignored)
                            .filter(([, n]) => (n ?? 0) > 0)
                            .map(([reason, n]) => (
                              <p key={reason} className="pl-3 text-muted-foreground">
                                — {t(`influxdb.restore.reason.${reason}`)} : {n}
                              </p>
                            ))}
                        </div>
                      );
                    })}
                    {restoreReport.warnings.length > 0 && (
                      <div className="space-y-0.5 border-t pt-1 text-muted-foreground">
                        {restoreReport.warnings.map((w, i) => (
                          <p key={i}>⚠ {w}</p>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </>
            )}

            <div className="flex justify-end gap-2">
              <Button variant="outline" size="sm" onClick={() => setDialog(null)}>
                {t('common.cancel')}
              </Button>
              {restoreFile !== '' && (
                <Button variant="outline" size="sm" disabled={!restoreFormValid} onClick={runDryRun}>
                  {busy === 'restore' ? t('influxdb.actions.running') : t('influxdb.restore.dryRun')}
                </Button>
              )}
              <Button size="sm" disabled={!restoreFormValid} onClick={confirm}>
                {t('influxdb.actions.continue')}
              </Button>
            </div>
          </div>
        </Dialog>

        {/* Dialog supprimer une table (destructif) */}
        <Dialog open={dialog === 'drop-table'} onClose={() => setDialog(null)} title={t('influxdb.actions.dropTable')}>
          <div className="space-y-3">
            <p className="text-sm text-muted-foreground">{t('influxdb.actions.dropTable.confirm')}</p>
            <label className="block space-y-1 text-sm">
              <span className="text-muted-foreground">{t('influxdb.actions.db')}</span>
              <Select value={db} onChange={(e) => setDb(e.target.value)} className="w-full">
                {dbNames.map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </Select>
            </label>
            {restoreShards.length > 0 && (
              <label className="block space-y-1 text-sm">
                <span className="text-muted-foreground">{t('influxdb.actions.instance')}</span>
                <Select value={actionShard} onChange={(e) => setActionShard(e.target.value)} className="w-full">
                  <option value="global">{t('influxdb.restore.instance.global')}</option>
                  {restoreShards.map((x) => (
                    <option key={x.endpointId} value={x.endpointId}>
                      {x.endpointId}
                    </option>
                  ))}
                </Select>
                <span className="text-xs text-muted-foreground">{t('influxdb.actions.instance.hint')}</span>
              </label>
            )}
            <label className="block space-y-1 text-sm">
              <span className="text-muted-foreground">{t('influxdb.actions.table')}</span>
              <Input value={table} onChange={(e) => setTable(e.target.value)} placeholder="influxdb_self" />
            </label>
            {/* INF-C : sauvegarde préalable (cochée par défaut) + retape du nom de table. */}
            <label className="flex cursor-pointer items-center gap-2 rounded px-1 py-0.5 text-sm hover:bg-secondary/50">
              <input
                type="checkbox"
                checked={dropBackup}
                onChange={(e) => setDropBackup(e.target.checked)}
                className="h-3.5 w-3.5"
              />
              <span>{t('influxdb.actions.dropDb.backupCheckbox')}</span>
            </label>
            <label className="block space-y-1 text-sm">
              <span className="text-muted-foreground">{t('influxdb.actions.retype.label', { name: table })}</span>
              <Input value={retype} onChange={(e) => setRetype(e.target.value)} autoComplete="off" />
            </label>
            <div className="flex justify-end gap-2">
              <Button variant="outline" size="sm" onClick={() => setDialog(null)}>
                {t('common.cancel')}
              </Button>
              <Button size="sm" disabled={!db || !table || retype !== table || busy !== null} onClick={confirm}>
                {t('influxdb.actions.continue')}
              </Button>
            </div>
          </div>
        </Dialog>

        {/* Dialog export CSV ad-hoc multi-tables (non destructif) — 1 CSV/table → ZIP */}
        <Dialog open={dialog === 'export'} onClose={() => setDialog(null)} title={t('influxdb.actions.export')}>
          <div className="space-y-3">
            <p className="text-sm text-muted-foreground">{t('influxdb.actions.export.confirm')}</p>
            <div className="space-y-1">
              <span className="text-sm text-muted-foreground">{t('influxdb.actions.tables')}</span>
              {expTablesLoading ? (
                <p className="text-xs text-muted-foreground">{t('influxdb.actions.tablesLoading')}</p>
              ) : expTables.length === 0 ? (
                <p className="text-xs text-muted-foreground">{t('influxdb.actions.tablesEmpty')}</p>
              ) : (
                <div className="max-h-48 space-y-0.5 overflow-y-auto rounded-md border p-2">
                  <label className="flex cursor-pointer items-center gap-2 rounded px-1 py-0.5 text-sm hover:bg-secondary/50">
                    <input
                      type="checkbox"
                      checked={allSelected}
                      ref={(el) => {
                        if (el) el.indeterminate = someSelected;
                      }}
                      onChange={toggleAll}
                      className="h-3.5 w-3.5"
                    />
                    <span className="font-medium">{t('influxdb.actions.tablesAll')}</span>
                  </label>
                  <div className="my-1 border-t" />
                  {expTables.map((tbl) => (
                    <label key={tbl} className="flex cursor-pointer items-center gap-2 rounded px-1 py-0.5 text-sm hover:bg-secondary/50">
                      <input
                        type="checkbox"
                        checked={expSelected.has(tbl)}
                        onChange={() => toggleTable(tbl)}
                        className="h-3.5 w-3.5"
                      />
                      <span className="font-mono text-xs">{tbl}</span>
                    </label>
                  ))}
                </div>
              )}
              <span className="text-xs text-muted-foreground">{t('influxdb.actions.tablesHint')}</span>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <label className="block space-y-1 text-sm">
                <span className="text-muted-foreground">{t('influxdb.actions.from')}</span>
                <Input type="datetime-local" value={expFrom} onChange={(e) => setExpFrom(e.target.value)} />
              </label>
              <label className="block space-y-1 text-sm">
                <span className="text-muted-foreground">{t('influxdb.actions.to')}</span>
                <Input type="datetime-local" value={expTo} onChange={(e) => setExpTo(e.target.value)} />
              </label>
            </div>
            {/* Format d'export (GitHub #15) : CSV (défaut) ou Parquet. */}
            <div className="space-y-1">
              <span className="text-sm text-muted-foreground">{t('influxdb.actions.export.format')}</span>
              <div className="flex gap-2">
                {(['csv', 'parquet'] as const).map((f) => (
                  <label
                    key={f}
                    className={`flex cursor-pointer items-center gap-2 rounded-md border px-3 py-1.5 text-sm transition-colors ${
                      expFormat === f ? 'border-primary bg-primary/10' : 'hover:bg-secondary/50'
                    }`}
                  >
                    <input
                      type="radio"
                      name="expFormat"
                      checked={expFormat === f}
                      onChange={() => setExpFormat(f)}
                      className="h-3.5 w-3.5"
                    />
                    <span className="font-medium">{t(`influxdb.actions.export.format.${f}`)}</span>
                  </label>
                ))}
              </div>
              <span className="text-xs text-muted-foreground">{t('influxdb.actions.export.format.hint')}</span>
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="outline" size="sm" onClick={() => setDialog(null)}>
                {t('common.cancel')}
              </Button>
              <Button size="sm" disabled={expSelected.size === 0 || !expFrom || !expTo || busy !== null || expTablesLoading} onClick={confirm}>
                {t('influxdb.actions.continue')}
              </Button>
            </div>
          </div>
        </Dialog>

        {/* Étape de validation avant exécution (toutes les actions) */}
        <Dialog
          open={pending !== null}
          onClose={() => setPending(null)}
          title={
            pending ? (
              <span className="flex items-center gap-2">
                <span className="truncate">{pending.label}</span>
                <span className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${RISK_BADGE[pending.risk]}`}>
                  {t(`influxdb.actions.risk.${pending.risk}`)}
                </span>
              </span>
            ) : ''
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
                {/* 70 W3 (G4) — id stable référencé par aria-describedby de « Continuer ». */}
                <p id="influx-pending-impact" className="mt-1 text-sm text-muted-foreground">{pending.impact}</p>
              </div>
              {pending.details && pending.details.length > 0 && (
                <div className="space-y-1 rounded-md border p-2 text-xs">
                  {pending.details.map((d) => (
                    <div key={d.k}>
                      <span className="text-muted-foreground">{d.k} : </span>
                      <span className="font-mono">{d.v}</span>
                    </div>
                  ))}
                </div>
              )}
              <div className="flex justify-end gap-2">
                <Button variant="outline" size="sm" onClick={() => setPending(null)}>
                  {t('common.cancel')}
                </Button>
                <Button
                  ref={pendingContinueRef}
                  size="sm"
                  aria-describedby="influx-pending-impact"
                  className={pending.risk === 'critical' ? 'border border-crit/50 bg-crit/10 text-crit hover:bg-crit/20' : undefined}
                  onClick={confirmPending}
                >
                  {t('influxdb.actions.continue')}
                </Button>
              </div>
            </div>
          )}
        </Dialog>
      </div>
    </CollapsibleSection>
  );
}
