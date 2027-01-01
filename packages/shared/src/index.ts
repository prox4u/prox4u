export * from './types.js';
export { doubleWindow, timeframeWindowSec, alignPrevSeries } from './metrics-compare.js';
export { computeHealthScore } from './health.js';
export { computeInfluxSizing, SIZING_CONSTANTS } from './influx-sizing.js';
export type { InfluxSizingInput, InfluxSizingResult } from './influx-sizing.js';
export { buildFreshnessModel, INFLUX_FRESHNESS_SOURCES, FRESHNESS_THRESHOLD_FACTOR } from './influx-freshness.js';
export type { FreshnessState, FreshnessWriter, FreshnessSource, FreshnessDatum, FreshnessRow, ExpectedNode, FreshnessModel, InfluxFreshnessResponse } from './influx-freshness.js';
// INF-B/B2 — pertes fenêtrées depuis influxdb_self (compteurs cumulés + remises à zéro).
export { computeWindowLoss, emptyLossWindow } from './influx-losses.js';
export type { InfluxCounterSample, InfluxLossWindow, InfluxLossWindowKey, InfluxSinceStartupCounters, InfluxLossesResponse } from './influx-losses.js';
// INF-B/B6 — ressources du serveur InfluxDB (/metrics Prometheus : pool DataFusion, cache Parquet, écritures).
export { parseInfluxResources, buildInfluxResources } from './influx-resources.js';
export type { InfluxResourcesSnapshot, InfluxResourcesResponse } from './influx-resources.js';
// INF-D (plan 53) — restauration maîtrisée : types + normalisation d'options (purs).
export {
  RESTORE_TARGETS,
  RESTORE_IGNORED_REASONS,
  RESTORE_TARGET_DB_RE,
  normalizeRestoreOptions, type RestoreNsMode, type RestoreTableRange,
} from './influx-restore.js';
export type {
  RestoreTarget,
  RestoreIgnoredReason,
  RestoreTableReport,
  RestoreReport,
  RestoreOptionsInput,
  NormalizedRestoreOptions,
  RestoreOptionsResult,
} from './influx-restore.js';
// INF-E (plan 54) — politique de sauvegarde : types + helpers purs
// (normalisation D2, échéances D13, rétention D3b, état du groupe D7).
export {
  BACKUP_POLICY_SCHEDULES,
  BACKUP_POLICY_DB_RE,
  BACKUP_POLICY_TABLE_RE,
  BACKUP_POLICY_TIME_RE,
  BACKUP_KEEP_MAX_COUNT,
  BACKUP_KEEP_MAX_DAYS,
  BACKUP_POLICY_MAX_ENTRIES,
  normalizeBackupPolicy,
  parseCron,
  parseCronField,
  nextCronAfter,
  copyRetryDue,
  COPY_RETRY_MAX,
  COPY_RETRY_THROTTLE_MS,
  resolvePolicyForInstance,
  HOUR_MS,
  DAY_MS,
  policyWindowMs,
  backupStatusMarginMs,
  nextPolicyRun,
  retentionPruneCount,
  resolveKeep,
  BACKUP_GROUP_STATUSES,
  deriveBackupStatus,
} from './influx-backup-policy.js';
export type {
  BackupPolicySchedule,
  BackupKeepPolicy,
  BackupPolicyEntry,
  BackupPolicyEntryInput,
  BackupPolicyResult,
  BackupPolicyRange,
  CronFields,
  BackupGroupStatus,
  BackupStatusInput,
  BackupGroupState,
  InfluxBackupStatusResponse,
} from './influx-backup-policy.js';
export { deriveQuorumState, deriveQdeviceState, qdeviceStateFromCorosync } from './quorum.js';
export { extractNodeHaStates, extractHaProbe, isNodeInMaintenance, resolveNodeHa, HA_PROBE_UNAVAILABLE } from './node-ha.js';
export { computePra, sitesFromTopology } from './pra.js';
// Plan 21 — périmètre global (OVW-C/C1), situation physique, backup partagé.
export { resolveScopeEndpoints, parseScopeParam, serializeScopeParam } from './overview-scope.js';
export type { ScopeResolution } from './overview-scope.js';
export { topologySituation } from './topology-situation.js';
export type { SituationHealth, SituationNode, SituationRoom, SituationBuilding, SituationSite, SituationEndpoint, SituationModel } from './topology-situation.js';
export { sharedBackupRisk, sharedSitesByTopology } from './backup-shares.js';
export type { SharedBackupFlag, SharedSiteFlag } from './backup-shares.js';
// S3 — briques shared (plan 01c) : identité VM (D5), nœud par cluster (§3),
// moteur placement N-1 extrait de computePra (D3 — « capacity.ts » étant déjà
// pris par le forecast ci-dessus).
export { vmKey, parseVmRef, vmLink } from './vm-ref.js';
export type { VmRef } from './vm-ref.js';
export { nodeKey, parseNodeRef, matchNodeRef } from './node-ref.js';
export type { NodeRef } from './node-ref.js';
export { nodeAllocations, freeCapacityElsewhere, nodeFailureAbsorption } from './placement.js';
export type { NodeAllocation, FreeCapacity, AbsorptionNodeCapacity, NodeAbsorptionResult } from './placement.js';
export { buildSitesMap, buildSitesMapAligned } from './sites-map.js';
// Plan 23 — OVW-C C2 : matrice des nœuds (groupes repliables par cluster).
export { buildNodeMatrixModel } from './node-matrix.js';
export type { NodeMatrixSortKey, NodeMatrixRow, NodeMatrixGroup, NodeMatrixModel, NodeMatrixOpts } from './node-matrix.js';
// Plan 25 — OVW-C C4 : alertes groupées par cluster (overview).
export { buildAlertGroups } from './alert-groups.js';
export type { AlertSeverityFilter, AlertGroup, AlertGroupsModel, AlertGroupsOpts } from './alert-groups.js';
// Plan 26 — OVW-C C5 : table des endpoints (tri par colonne + ligne d'agrégat).
export { buildEndpointTableModel } from './endpoint-table.js';
export type {
  EndpointTableSortKey,
  EndpointTableState,
  EndpointTableRow,
  EndpointTableAgg,
  EndpointTableModel,
  EndpointTableOpts,
} from './endpoint-table.js';
export type { SitesMapHealth, SitesMapNode, SitesMapSite, SitesMapModel, SitesMapRoom, SitesMapBuilding, SitesMapSiteAligned, SitesMapModelAligned } from './sites-map.js';
export { buildPrometheusPayload, escapePromLabelValue } from './prometheus.js';
export { linearRegression, buildForecast, forecastReliable, FORECAST_MIN_R2, FORECAST_MIN_SLOPE_RATIO } from './capacity.js';
// Rétention des backups (BKP-F, plan 33 vague 3) — parse/prune simulé/régime stable.
export { EMPTY_PRUNE_POLICY, hasPrunePolicy, parsePrunePolicy, retainedCount, simulatePrune, simulateRetentionFootprint, steadyStateFootprintBytes } from './retention.js';
export type { PrunePolicy, RetentionFootprintPoint, RetentionFootprintResult, RetentionVerdict } from './retention.js';
export type { RegressionResult } from './capacity.js';
export { parseVmPressure, psiSeverity } from './psi.js';
export {
  THIN_STORAGE_TYPES,
  isThinStorage,
  DEFAULT_OVERCOMMIT_CONFIG,
  overcommitTone,
  usageSeverity,
  computeOvercommit,
  riskSeverity,
} from './overcommit.js';
export type { OvercommitMetric, OvercommitReport } from './overcommit.js';
export {
  AUDIT_PENALTIES,
  DEFAULT_AUDIT_CONFIG,
  CHECKS_META,
  auditLabelKey,
  runAudit,
  checkQemuWithoutAgent,
  checkPrivilegedContainers,
  checkCpuHostType,
  checkBridgeWithoutPorts,
  checkThinPoolOverprovisioning,
  checkMemoryOvercommit,
  checkNodeVersionMismatch,
  checkAutostart,
  checkStuckSnapshots,
  checkReplicationState,
  checkBondMembers,
  checkZfsArcMax,
  checkDiskErrors,
  checkDiskServiceLife,
  checkFailedUnits,
  checkPendingReboot,
  checkSecurityUpdates,
  checkCertificateExpiry,
  checkTimeSynchronisation,
  auditAckKey,
} from './audit.js';
export type {
  AuditSeverity,
  AuditTargetKind,
  AuditTarget,
  AuditFinding,
  AuditCounts,
  AuditAck,
  AuditAckFinding,
  AuditScore,
  AuditBridge,
  AuditBond,
  AuditReplication,
  AuditZfsArc,
  AuditSmartDisk,
  AuditFailedUnit,
  AuditRebootPending,
  AuditSecurityUpdates,
  AuditCert,
  AuditNtpDrift,
  AuditInput,
  AuditConfig,
  AuditCheckMeta,
  AuditEndpointResult,
  AuditAllResponse,
  AuditWeightsResponse,
} from './audit.js';
export { subnetOf, parseVmNets, buildTopology, segmentKey, impactAnalysis, networkSpofRanking, ipInSubnet, internalNetworkSegments, matchAgentNetsByMac, primaryAgentIp, networkFailureKey, parseNetworkFailureKey, migrationNetworkGaps, networkRedundancyGaps } from './network.js';
export { canonicalIp, subnetOfV2, ipInSubnetV2, isIgnoredGuestIpV2, networkSwitchIdV2 } from './network-ip.js';
export { buildTopologyV2 } from './network-topology-v2.js';
export type { IpFamily } from './network-ip.js';
export type { NetworkKind } from './network.js';
export { segmentImpact, buildNetworkInventory, buildNetworkInventoryAll, filterNetworkRows, encodeNetSel, decodeNetSel, networkRowKey, encodeNetworkFilter, decodeNetworkFilter } from './network-inventory.js';
export { buildNetworkInventoryV2, buildNetworkInventoryAllV2 } from './network-inventory-v2.js';
export type { NetworkRow, NetworkRowAll, NetworkVmRef, NetworkSeverity, InventoryFilter } from './network-inventory.js';
export { buildStorageInventory, buildStorageInventoryAll, filterStorageRows, groupMatches, groupStorageHierarchy, storageSeverity, sortStorageRows, buildDatastoreForecast } from './storage-inventory.js';
export { buildStorageVolumes } from './storage-volumes.js';
export type { StorageVolumesResult, LunSizes } from './storage-volumes.js';
export type { StorageRow, StorageRowAll, StorageVmRef, StorageKind, StorageInventoryFilter, StorageInventoryEndpoint, StorageInventoryResponse, StorageHierarchyGroup, StorageSortKey, StorageSortDir, StorageSort, DatastorePoint, DatastoreForecastPolicy, DatastoreHistoryEntry, DatastoreHistoryResponse, DatastoreRange } from './storage-inventory.js';
export { applyVmPreset, buildVmTree, buildVmTreeByPool, buildVmTreeByTag, DEFAULT_VM_FILTER, filterVmRows, filterVmRowsWithEp, findVmMatches, groupVmRowsWithEp, isVmPresetId, lastStopAtMs, parseVmSearch, poolTagBranchVms, psiWorstOf, sortVmRows, sortVmRowsByBackup, sortVmRowsWithEp, vmExportToCsv, vmExportToJson, vmTreeFingerprint, vmTreeMatches, vmTableDefaultColumns, VM_BACKUP_STALE_HOURS, VM_PRESET_VIEWS, VM_SNAPSHOT_STALE_DAYS, VM_STOPPED_LONG_DAYS, VM_TABLE_COLUMNS, VM_TABLE_COLUMN_IDS } from './vm-view.js';
// 58e VMS-F F1 (plan 58) — dimensionnement VM (pur).
export { vmRightsizing, type VmRightsizingAlloc, type VmRightsizingResult } from './vm-rightsizing.js';
// 60 SIM V2 (plan 60) — fenêtre PBS + coût marginal + comparaison (pur).
export { backupWindowBusySec, backupWindowDays, marginalCostBreakdown, diffScenarioMetrics, type MarginalCostBreakdown, type ScenarioMetricKey } from './backup-sim.js';
// 60 SIM V2 (plan 60) — SpreadsheetML générique + writer PDF texte PUR.
export { toSpreadsheetML, xmlEsc } from './spreadsheet.js';
export { toPdfDocument, pdfAscii } from './pdf-text.js';
// 61 WIF-F1 (plan 61) — hypothèses what-if (mutation PURE de WhatIfInput).
export { applyWhatIfPatch, whatIfOutcomeCounts, type WhatIfHypothesis, type WhatIfHypothesisPatch } from './whatif-hypothesis.js';
// 61 WIF-F2 (plan 61) — suivi quotidien de résilience (pur, keep 90 j).
export {
  whatIfHistoryDayKey,
  whatIfHistoryDue,
  pruneWhatIfHistory,
  whatIfProtectionLoss,
  WHATIF_HISTORY_KEEP_DAYS,
  type WhatIfHistoryPoint,
} from './whatif-history.js';
// 61 WIF-F3 (plan 61) — vue Synthèse tous clusters (pur).
export { whatIfSynthesisRow, sortWhatIfSynthesis, type WhatIfSynthesisRow } from './whatif-synthesis.js';
// 61 DRF-G (plan 61) — aide au retour arrière (hint PUR, whitelist stricte).
export { driftRevertHint, shQuote, type DriftRevertHint } from './drift-revert.js';
// 61 TOP-F5 (plan 61) — diff de topologie dans le temps (PUR).
export { diffTopology, type TopologyChange } from './topology-diff.js';
// 61 TOP-F6 (plan 61) — chemin VM↔VM : verdict L2 définitif / L3 assumed (PUR).
export { vmPathVerdict, type VmPathResult } from './topology-path.js';
// 62 OVW-E (plan 62) — filtrage des cartes par droits de module (PUR).
export { visibleWidgetSpecs, type WidgetSpecLike } from './widget-visibility.js';
// 62 OVW-E (plan 62) — homogénéité des versions PVE par cluster (PUR).
export { pveVersionSummary, type PveVersionSummary, type PveVersionNode } from './pve-versions.js';
// 62 OVW-E (plan 62) — dispositions prêtes à l'emploi DSI / Exploitation (PUR).
export { OVERVIEW_PRESETS, packPresetLayout, type OverviewPreset, type PackedWidget, type PresetWidgetDef } from './overview-presets.js';
// 63 lot 0 — HA + réplication par VM : parsing/predicats PUR (pré-requis lots 1/2).
export { parseHaResources, matchReplicationJob, replicationWithoutHa, type HaVmState, type ReplicationJobLike } from './vm-ha-replication.js';
// 63 lot 1a — format disque par VM : parsing content=images + repli Q4 (PUR).
export { parseStorageImages, deriveDiskFormatFromStorageType, deriveDiskFormats, mergeDiskFormats, type PveVolumeFormat } from './disk-format.js';
// 63 lot 3a — banc de mesure : parc synthétique déterministe (PUR).
export { lcg, syntheticEndpoints, type SyntheticParcOptions } from './synthetic-parc.js';
export type { ParsedVmSearch, VmTreeNode, VmGroup, VmGroupMode, VmViewFilter, VmSortKey, VmSortDir, VmRowEntry, VmTableSortKey, VmTableColumnDef, VmPresetId, VmExportLocale, VmExportMeta } from './vm-view.js';
export { pveConsoleUrl } from './pve-console.js';
export type { PveConsoleVmType } from './pve-console.js';
export { DEFAULT_INV_FILTER, filterInvRows, invSearchHay, sortInvRows, invSummary, invTotalDiskMb, fmtSize, fmtUptime, invFilterSummary, INV_COLUMNS, invToTxt, invToCsv, invToSpreadsheetML, invToJson, invToFormat, invCompliance, invWorstSeverity, groupInvRows, osFamilyFromId, ostypeFamily, osPrettyFromOstype, osDisplay, archLabel } from './proxmox-inventory.js';
// 58d INV-F5 (plan 58) — historique d'inventaire (diff pur + KPIs).
export { inventoryDiff, invHistoryKpis, type InvHistoryMachine, type InvHistorySnapshot, type InvHistoryDiff, type InvHistoryChange, type InvHistoryKpis } from './inventory-history.js';
export type { InvDisk, InvInterface, InvVm, ProxmoxInventoryEndpoint, ProxmoxInventoryResponse, InvFilter, InvSortKey, InvSortDir, InvSummary, InvExportOpts, InvColumnDef, InvExportCtx, InvLocale, InvFinding, InvFindingCode, InvComplianceResult, InvGroupBy, InvGroup, InvGroupTotals } from './proxmox-inventory.js';
export { osEolInfo, OS_EOL_TABLE } from './os-eol.js';
export type { OsEolInfo, OsEolStatus } from './os-eol.js';
export {
  authorizedModuleIds,
  authorizedModuleEntries,
  computeVisibleVersionIds,
  computeVisibleModuleIds,
  isAuthorizedModuleSelection,
  toPublicUser,
  validatePassword,
  DEFAULT_MODULES,
} from './auth.js';
export type {
  Role,
  ProviderId,
  User,
  Group,
  ModuleDef,
  UserGroup,
  UserModule,
  GroupModule,
  AuthFile,
  PublicUser,
  AuthPayload,
  PasswordIssue,
} from './auth.js';
export { PLUGIN_ID_RE, parsePluginVersion, defaultPluginVersion, groupPluginFamilies } from './module-versions.js';
export type { PluginVersionRef } from './module-versions.js';
export { ADMIN_AUDIT_ACTIONS, AUDIT_GENESIS, canonicalAuditLine, pageAuditEntries } from './admin-audit.js';
export type { AdminAuditActor, AdminAuditAction, AdminAuditAnchorStatus, AdminAuditEntry, AdminAuditPage, AdminAuditPageOptions, AdminAuditTamperReason, AdminAuditTamperedLine, AdminAuditVerifyReport } from './admin-audit.js';
export { mergeBackupBundle, parseBackupBundle } from './admin-backup.js';
export type { BackupBundle, BackupMergeOptions, BackupMergeResult, BackupMergeStats } from './admin-backup.js';
export {
  METRIC_IDS,
  metricUnit,
  NSCA_OK,
  NSCA_WARNING,
  NSCA_CRITICAL,
  NSCA_UNKNOWN,
  nscaReturnCode,
  escapeNscaField,
  buildNscaFrame,
  buildNscaHostFrame,
  renderOutput,
  defaultServiceName,
  suggestCenteronHost,
  conditionMet,
  evaluateAlarm,
  evaluateAlarmHysteresis,
  twoTierSeverity,
  nscaPerfdata,
  nscaCfgContent,
  shellQuote,
  clapiProvisionCommands,
  clapiDeleteCommand,
  clapiDeleteCommands,
  clapiDeleteHostCommand,
  clapiDeleteHostCommands,
  DEFAULT_POLLERS,
  defaultCenteronConfig,
  SENSOR_METRICS,
  isSensorMetric,
  sensorTargetFields,
  sensorMetricValue,
  resolveSensorThresholds,
  CEPH_METRICS,
  isCephMetric,
  cephTargetFields,
  cephMetricValue,
  EVENT_METRICS,
  isEventMetric,
  REPLICATION_STALE_SENTINEL_HOURS,
  ALARM_RUNTIME_KEYS,
  NO_DATA_SECONDS_DEFAULT,
  clampNoDataSeconds,
  noDataReasonLabel,
  filterFailedTasks,
  failedTaskCount,
  replicationStaleValue,
  clockDriftValue,
  snapshotAgeValue,
  RestartTracker,
  RESTART_LOOP_LOOKBACK_MS,
  RESTART_LOOP_MIN_RESETS,
} from './centreon-nsca.js';
export {
  BACKUP_AGE_SENTINEL_HOURS,
  BACKUP_STALE_HOURS,
  parseBackupVmid,
  jobCoversGuest,
  pbsGuestsToBackupFiles,
  pbsServerForStorage,
  backupGuestStates,
  backupAgeValue,
  backupCoverageValue,
} from './backups.js';
export type { BackupGuestState, BackupSummary, BackupsEndpointData, BackupsResponse } from './backups.js';
// Plan 27 — OVW-B : modèles purs du volet Backup de la vue d'ensemble (widgets v5).
// Plan 28 — + compteurs « santé backup » (pénalité Health Score, désactivée par défaut).
export { backupFleetSummary, backupByCluster, backupByNode, pbsDatastoreRows, backupHealthCounts } from './backup-overview.js';
export type {
  BackupFleetOpts,
  BackupFleetSummary,
  BackupClusterRow,
  BackupNodeCoverage,
  BackupNodeMap,
  PbsDatastoreRow,
  BackupHealthCounts,
} from './backup-overview.js';
export {
  pbsUsagePct,
  pbsGuestAgeHours,
  pbsStateTone,
  pbsJobFailed,
  pbsForecastDays,
  pbsForecastRegime,
  PBS_STEADY_SLOPE_PCT_PER_DAY,
  pbsSummary,
  PBS_TASK_WINDOW_DAYS,
  pbsTaskTone,
  pbsTaskCountsOf,
  pbsWorkerIdGuestKey,
  pbsBackupCountsByGuest,
  pbsTaskSummary,
} from './pbs.js';
export type {
  PbsBackupType,
  PbsGuestBackup,
  PbsSnapshot,
  PbsDatastore,
  PbsJobKind,
  PbsJobTone,
  PbsJob,
  PbsTask,
  PbsTaskCounts,
  PbsTaskSummaryRow,
  PbsUsageForecast,
  PbsForecastRegime,
  PbsServerData,
  PbsSummary,
  PbsResponse,
} from './pbs.js';
export {
  TIMELINE_DEFAULT_RANGE_MS,
  TIMELINE_MAX_RANGE_MS,
  TIMELINE_CORRELATION_WINDOW_MS,
  TIMELINE_CORRELATION_MAX,
  TIMELINE_DEFAULT_LIMIT,
  TIMELINE_MAX_LIMIT,
  timelineTaskEvent,
  timelineAdminEvent,
  timelineFilterEvents,
  timelineSortDesc,
  timelineNearby,
  timelineGroupBursts,
  TIMELINE_BURST_WINDOW_MS,
} from './timeline.js';
export type { TimelineKind, TimelineEvent, TimelineStoredEvent, TimelineFilter, TimelineResponse, TimelineDailyCounters } from './timeline.js';
// Agrégation KPIs vue d'ensemble (socle S6.1 / OVW-A2 — fonction pure + périmètres).
export { aggregateKpis } from './overview-kpis.js';
export type { AggregateKpisResult, AggregateKpisOptions, StaleEndpointRef } from './overview-kpis.js';
export {
  STATUS_INCIDENT_WINDOW_MS,
  STATUS_INCIDENT_MAX,
  computeUptimePct,
  deriveGlobalStatus,
  aggregateStatusIncidents,
} from './status-page.js';
export type {
  StatusUptimeDay,
  StatusMaintenance,
  StatusGlobal,
  StatusEndpointRow,
  StatusIncident,
  StatusPayload,
} from './status-page.js';
export {
  topSpendersChartData,
  energyChartData,
  rightSizeScatterData,
  driftCategoryChartData,
} from './report-charts.js';
export type {
  TopSpendersChartData,
  EnergyChartData,
  RightSizePoint,
  DriftCategoryChartData,
} from './report-charts.js';
export {
  DRIFT_CATEGORIES,
  DRIFT_MAX_DIFFS,
  DRIFT_MAX_AGE_MS,
  DRIFT_MAX_SNAPSHOTS,
  DRIFT_SNAPSHOT_INTERVAL_MS,
  DRIFT_MIN_INTERVAL_MS,
  DRIFT_SEVERITY_ORDER,
  // DRF-D3 (plan 52) — cohérence inter-clusters (add-only).
  DRIFT_COMPARE_CATEGORIES,
  DRIFT_COMPARE_DEFAULT_IGNORE,
  DRIFT_MAX_COMPARE_IGNORE,
  driftCompareClusters,
  // DRF-E1 (plan 52) — journal d'événements + attribution « Probablement » (add-only).
  TASK_TYPES_BY_CATEGORY,
  DRIFT_ATTRIBUTION_TOLERANCE_MS,
  driftUpidUser,
  attributeDriftTask,
  // DRF-E2 (plan 52) — fenêtres de maintenance « planifié » (add-only).
  markPlannedDiffs,
  driftNormalize,
  driftNormalizeSnapshot,
  driftDiffSnapshots,
  driftMergeDiffs,
  driftResolveIntervalMs,
  driftCountByCategory,
  driftEmptyState,
  driftSeverity,
  driftObjectOf,
  driftPathExcluded,
  driftFilterExcluded,
  driftApplyToBaseline,
} from './config-drift.js';
export type { DriftCategory, DriftDiff, DriftSnapshot, DriftState, DriftSeverity, DriftObject, DriftAcceptOutcome, DriftEvent, DriftEventType, DriftAttributionTask, DriftTaskAttribution } from './config-drift.js';
export {
  DEFAULT_CHARGEBACK_RATES,
  COST_RANGES_MS,
  LOW_DATA_MIN_SAMPLES,
  RIGHTSIZE_MIN_SAMPLES,
  costRangeMs,
  computeVmCost,
  rightSize,
  nodeAvgWatts,
  computeNodeEnergy,
  csvCell,
  buildCsv,
} from './chargeback.js';
export type { ChargebackRates, VmWindowStats, VmCost, NodeEnergy, RightSizingVerdict, RightSizingKind, CostRange } from './chargeback.js';
export {
  WHATIF_DEFAULT_CRITICALITY,
  SPOF_WEIGHTS,
  whatIfCriticality,
  mergeWhatIfCriticality,
  migrateWhatIfVmsKeys,
  simulateWhatIf,
  rankWhatIfSpof,
  whatIfElementId,
  parseWhatIfElementId,
  whatIfWhySteps,
} from './whatif.js';
export type {
  WhatIfScenario,
  WhatIfOutcomeKind,
  WhatIfAssertion,
  WhatIfReasonCode,
  WhatIfNetIf,
  WhatIfVm,
  WhatIfStorage,
  WhatIfElement,
  WhatIfCriticalityConfig,
  WhatIfOutcome,
  WhatIfResult,
  WhatIfInput,
  WhatIfSpofCandidate,
  WhatIfHaRule,
  // WIF-D (plan 46) — perte de protection (panne PBS).
  WhatIfRtoAfter,
  WhatIfBackupInput,
  BackupFailureSummary,
} from './whatif.js';
// WIF-C (plan 45) — RTO/RPO par VM + recommandations (lecture seule).
// OVW-D (plan 49) — + verdict capacitaire N+1 `nodeLossCapacityCheck` (carte Résilience).
export { buildResilienceRows, resilienceSiteSummary, nodeLossCapacityCheck } from './resilience.js';
export type {
  ResilienceRtoCategory,
  ResilienceRpoSource,
  ResilienceFlag,
  VmResilienceRow,
  ResilienceSiteRow,
  ResilienceResponse,
  NodeLossCapacityCheck,
} from './resilience.js';
export type {
  AlarmSeverity,
  AlarmOperator,
  TargetKind,
  AlarmTarget,
  MetricId,
  CentreonPoller,
  NscaConfig,
  ProvisionTransport,
  ClapiMode,
  CentreonConfig,
  VmMapping,
  ManagedHost,
  AlarmGroup,
  ProvisionStatus,
  NscaSendState,
  PendingResend,
  AlarmRuntimeState,
  AlarmRuntimeFile,
  AlarmRule,
  CentreonNscaFile,
  AlarmStats,
  MetricSample,
  AlarmEvalResult,
  AlarmHysteresisResult,
  NoDataReason,
  NoDataState,
  AlarmLiveRule,
  AlarmsLivePayload,
} from './centreon-nsca.js';
// 58a VMS-E E1 (plan 58) — état de protection VM (pur).
export { vmProtectionSummary, type VmProtectionData, type VmProtectionSummary } from './vm-protection.js';
// 6.6 ALM-G (plan 57) — couverture de l'alarmes (pur).
export { alarmCoverage, type AlarmCoverage } from './alarm-coverage.js';
// Contrat des cibles d'alarme (socle S10 — conception + types, engine inchangé).
export { TARGET_KIND_SPECS, isKnownTargetKind, assertTargetKindHandled } from './alarm-target.js';
export type { AlarmTargetKindV2, TargetKindSpec } from './alarm-target.js';
// Fenêtres de maintenance (socle S7 — store côté serveur, prédiscats purs ici).
export { parseMaintenanceWindow, activeWindows, windowCoversTarget, isAlarmMuted, driftStateFor } from './maintenance.js';
export type { MaintenanceScope, MaintenanceWindow, MaintenanceTarget } from './maintenance.js';
export {
  SEVERITY_META,
  notifyEventTitle,
  buildSlackPayload,
  buildDiscordPayload,
  buildTeamsPayload,
  buildNtfyPublish,
  buildGenericPayload,
  buildSmtpSubject,
  buildSmtpBody,
  maskWebhookUrl,
  maskSecret,
  isPrivateIp,
} from './notify.js';
export type {
  NotifyChannelType,
  NotifyChannelStats,
  NotifyChannel,
  NotifySmtpSettings,
  NotifyEventKind,
  NotifyEvent,
} from './notify.js';
export type {
  NodeNic,
  NodeBridge,
  NodeBond,
  ParsedVmNet,
  VmAgentNetIf,
  NetworkSegment,
  TopologySwitch,
  TopologyNode,
  TopologyVm,
  NetworkTopology,
  NetworkFailure,
  ImpactResult,
  ImpactVmDetail,
  SpofEntry,
  MigrationGap,
  RedundancyGaps,
} from './network.js';
export {
  SEARCH_CATEGORIES,
  SEARCH_MAX_PER_CATEGORY,
  SEARCH_MAX_TOTAL,
  SEARCH_FUZZY_MIN_LEN,
  normalizeSearch,
  isSubsequence,
  buildSearchIndex,
  searchGlobal,
  // ex-`vmLink` (renommé en S3/D5 : le générateur canonique est vm-ref.vmLink)
  searchVmLink,
  nodeLink,
  clusterLink,
  storageLink,
  networkLink,
} from './global-search.js';
export type { SearchCategory, SearchItem } from './global-search.js';
export { resources, DEFAULT_LANG } from './i18n/index.js';
export type { Lang } from './i18n/index.js';
export {
  USER_CONFIG_SCHEMA_VERSION,
  USER_CONFIG_GRID_COLS,
  MAX_LAYOUT_ITEMS,
  MAX_LIBRARY_ITEMS,
  MAX_WIDGET_ID_LEN,
  MAX_SCOPE_LEN,
  MAX_Y,
  MAX_H,
  MAX_MENU_ITEMS,
  MAX_MENU_ID_LEN,
  MAX_FAVORITES_ITEMS,
  VM_TREE_MAX_EXPANDED,
  MAX_VM_TREE_ID_LEN,
  MAX_VM_VIEWS,
  MAX_VM_VIEW_NAME_LEN,
  MAX_VM_VIEW_QUERY_LEN,
  MAX_VM_COLUMNS,
  MAX_VM_COLUMN_ID_LEN,
  MAX_SETTINGS_KEYS_PER_WIDGET,
  MAX_SETTING_VALUE_LEN,
  clampWidgetItem,
  defaultStackLayout,
  mergePageConfig,
  removeWidget,
  addWidget,
  getScopePage,
  setScopePage,
  clearScopePage,
  setMenuOrder,
  applyMenuOrder,
  toggleFavorite,
  setVmTreeExpanded,
  parseVmColumnList,
  setVmTableColumns, setWallConfig,
  setVmTableViews,
  resolveFavorites,
  favoriteKey,
  parseUserConfig,
  parseWidgetSettings,
} from './user-config.js';
export type { UserConfigPage, WidgetItem, PageConfig, UserConfig, WallConfig, WallPageConfig, WidgetDef, FavoriteRef, FavoriteEntry, WidgetSettingValue, VmTableView, VmTableConfig } from './user-config.js';
export type { SmartDevice, SensorReading, ZfsStatus, FailedUnit, NodeSensorsResponse, SensorAlarmData, SensorThresholds, SensorThresholdEntry, SensorThresholdsResponse, SensorHistoryPoint, SensorHistoryResponse, SmartHistoryResponse } from './node-sensors.js';
export { sensorKey, effectiveSensorThreshold, tempTone, smartHealthTone, smartTempDisplay } from './node-sensors.js';
export type { CephSource, CephTone, CephDataSection, CephHealthCheck, CephHealth, CephMonRow, CephOsdRow, CephPgRow, CephPoolRow, CephIoRow, CephNetRow, CephVerRow, CephFsRow, CephRgwRow, CephPayload, CephClusterHealth, CephClusterPayload, CephPayloadMode, CephPayloadV2, CephPayloadV2Options, CephHistoryPoint, CephPoolHistorySeries, CephHistoryResponse, CephClusterHistoryResponse, CephHistoryResponseV2 } from './ceph.js';
export { CEPH_STALE_AFTER_MS, emptyCephPayload, emptyCephClusterPayload, emptyCephPayloadV2, buildCephPayloadV2, cephClusterStale, cephHealthCountersComplete, cephClusterHealthToLegacy, cephHealthTone, cephUsageTone, cephPgTone, cephOsdTone } from './ceph.js';
export type { NodeCpuCore, NodeSystemRow, NodeSystemResponse, NodeHardwareRow, NodeHardwareResponse, NodeDiskioRow, NodeDiskioResponse, NodeScopeInfo, VmDiskioPoint, VmDiskioSeries, VmDiskioResponse, PveMapperParse, NodeNetRow, NodeNetResponse, NodeNetIface, NodeNetFwInfo, VmNetPoint, VmNetSeries, VmNetResponse, NodeTempPoint, NodeTempSeries, NodeTempsResponse, SmartTempPoint, SmartTempSeries, SmartTempsResponse, ZfsArcPoint, ZfsArcResponse, NodeHostHistoryPoint, NodeHostHistoryResponse } from './system-metrics.js';
export { parsePveMapperName, mapperLabel, isPhysicalDevice, zfsHitRatePct, swapPct } from './system-metrics.js';
export type { NodeTrendMetric, NodeTrendPoint, NodeTrendRow, NodeTrendsResponse, NodeTrendRawRow } from './node-trends.js';
export { NODE_TREND_DAYS, NODE_TREND_BIN_MS, NODE_TREND_SLOTS, nodeTrendsFromRows, lastTrendValue } from './node-trends.js';
