import { describe, expect, it } from 'vitest';
import {
  ALARM_RUNTIME_KEYS,
  buildNscaFrame,
  buildNscaHostFrame,
  CEPH_METRICS,
  cephMetricValue,
  cephTargetFields,
  clapiDeleteCommand,
  clapiDeleteCommands,
  clapiDeleteHostCommand,
  clapiDeleteHostCommands,
  clapiProvisionCommands,
  conditionMet,
  twoTierSeverity,
  nscaPerfdata,
  defaultCenteronConfig,
  defaultServiceName,
  escapeNscaField,
  evaluateAlarm,
  evaluateAlarmHysteresis,
  isCephMetric,
  isSensorMetric,
  EVENT_METRICS,
  METRIC_IDS,
  metricUnit,
  nscaCfgContent,
  nscaReturnCode,
  renderOutput,
  RestartTracker,
  resolveSensorThresholds,
  snapshotAgeValue,
  SENSOR_METRICS,
  sensorMetricValue,
  sensorTargetFields,
  shellQuote,
  suggestCenteronHost,
  type AlarmTarget,
  type MetricSample,
} from './centreon-nsca.js';
import { clampNoDataSeconds, noDataReasonLabel } from './centreon-nsca.js';
import type { FailedUnit, SensorAlarmData, SensorReading, SmartDevice, ZfsStatus } from './node-sensors.js';
import { emptyCephClusterPayload, emptyCephPayload, type CephClusterPayload, type CephPayload } from './ceph.js';

describe('nscaReturnCode', () => {
  it('mappe sévérité → return code NSCA', () => {
    expect(nscaReturnCode('ok')).toBe(0);
    expect(nscaReturnCode('warn')).toBe(1);
    expect(nscaReturnCode('crit')).toBe(2);
    expect(nscaReturnCode('unknown')).toBe(3);
  });
});

describe('escapeNscaField', () => {
  it('échappe les points-virgules (séparateur Centreon)', () => {
    expect(escapeNscaField('host;service')).toBe('host\\;service');
  });
  it('échappe les retours à la ligne (fin de trame)', () => {
    expect(escapeNscaField('ligne1\nligne2')).toBe('ligne1\\nligne2');
    expect(escapeNscaField('ligne1\r\nligne2')).toBe('ligne1\\nligne2');
  });
  it('remplace les tabulations par des espaces', () => {
    expect(escapeNscaField('a\tb')).toBe('a b');
  });
  it("n'altère pas un champ propre", () => {
    expect(escapeNscaField('vm-web-01')).toBe('vm-web-01');
  });
});

describe('buildNscaFrame', () => {
  it('construit host\tservice\tcode\toutput\n', () => {
    expect(buildNscaFrame('vm-web-01', 'Prox4u-Alarm-CPU', 2, 'CPU > 90% (94%)')).toBe(
      'vm-web-01\tProx4u-Alarm-CPU\t2\tCPU > 90% (94%)\n',
    );
  });
  it('échappe les champs host/service contre l\'injection', () => {
    // Un `;` dans le nom d'hôte ne doit pas créer un champ parasite.
    expect(buildNscaFrame('h;ost', 'svc', 0, 'ok')).toBe('h\\;ost\tsvc\t0\tok\n');
  });
});

describe('buildNscaHostFrame', () => {
  it('construit host\tcode\toutput\n (3 champs, sans service — check hôte)', () => {
    expect(buildNscaHostFrame('ia-u24-01', 0, 'UP — VM running (Proxmox)')).toBe(
      'ia-u24-01\t0\tUP — VM running (Proxmox)\n',
    );
  });
  it('échappe le nom d\'hôte et l\'output contre l\'injection', () => {
    expect(buildNscaHostFrame('h;ost', 1, 'DOWN; arrêtée')).toBe('h\\;ost\t1\tDOWN\\; arrêtée\n');
  });
});

describe('renderOutput', () => {
  it('remplace les variables {{…}}', () => {
    expect(
      renderOutput('{{vm}} CPU {{value}}% (seuil {{threshold}}%)', {
        vm: 'vm-1',
        value: 94,
        threshold: 90,
      }),
    ).toBe('vm-1 CPU 94% (seuil 90%)');
  });
  it('garde les variables absentes (débogage)', () => {
    expect(renderOutput('{{vm}} {{missing}}', { vm: 'a' })).toBe('a {{missing}}');
  });
});

describe('defaultServiceName', () => {
  it('génère Prox4u-Alarm-<METRIQUE>', () => {
    expect(defaultServiceName('cpu_pct', '')).toBe('Prox4u-Alarm-CPU');
    expect(defaultServiceName('ram_pct', '')).toBe('Prox4u-Alarm-RAM');
    expect(defaultServiceName('disk_pct', '')).toBe('Prox4u-Alarm-DISK');
  });
  it("suffit le nom de règle (sanitised) en cas de collision de métrique", () => {
    expect(defaultServiceName('cpu_pct', 'CPU prod')).toBe('Prox4u-Alarm-CPU-CPU_prod');
  });
  it('cluster_quorum → Prox4u-Alarm-CLUSTER-QUORUM', () => {
    expect(defaultServiceName('cluster_quorum', '')).toBe('Prox4u-Alarm-CLUSTER-QUORUM');
  });
  it('cluster_qdevice → Prox4u-Alarm-CLUSTER-QDEVICE', () => {
    expect(defaultServiceName('cluster_qdevice', '')).toBe('Prox4u-Alarm-CLUSTER-QDEVICE');
  });
});

describe('METRIC_IDS', () => {
  it('inclut cluster_quorum (cible cluster)', () => {
    expect(METRIC_IDS).toContain('cluster_quorum');
  });
  it('inclut cluster_qdevice (cible cluster)', () => {
    expect(METRIC_IDS).toContain('cluster_qdevice');
  });
  it('inclut les 5 métriques capteurs (GitHub #4)', () => {
    for (const m of SENSOR_METRICS) expect(METRIC_IDS).toContain(m);
  });
  it('inclut influx_backup_age_hours en métrique ÉVÉNEMENT (INF-E plan 54 — D9)', () => {
    expect(METRIC_IDS).toContain('influx_backup_age_hours');
    expect(EVENT_METRICS).toContain('influx_backup_age_hours');
  });
});

describe('metricUnit (ALM-D — unité d\'affichage par métrique)', () => {
  it('pourcentages → %', () => {
    for (const m of ['cpu_pct', 'ram_pct', 'disk_pct', 'node_cpu_pct', 'node_ram_pct', 'node_disk_pct'] as const) {
      expect(metricUnit(m)).toBe('%');
    }
  });
  it('températures → °C', () => {
    expect(metricUnit('smart_temp_c')).toBe('°C');
    expect(metricUnit('sensor_temp_c')).toBe('°C');
  });
  it('secondes → s ; millisecondes → ms ; heures → h', () => {
    expect(metricUnit('uptime_sec')).toBe('s');
    expect(metricUnit('clock_drift')).toBe('s');
    expect(metricUnit('snapshot_age')).toBe('s');
    expect(metricUnit('api_latency_ms')).toBe('ms');
    expect(metricUnit('backup_age')).toBe('h');
    expect(metricUnit('replication_stale')).toBe('h');
    expect(metricUnit('influx_backup_age_hours')).toBe('h'); // INF-E plan 54 — D9
  });
  it('réseau → B/s (octets/seconde, convention PVE netin/netout)', () => {
    expect(metricUnit('net_in_bps')).toBe('B/s');
    expect(metricUnit('net_out_bps')).toBe('B/s');
  });
  it('statuts numérisés et comptages → "" (pas d\'unité)', () => {
    for (const m of [
      'vm_status', 'ip_reachable', 'node_online', 'cluster_quorum', 'cluster_qdevice',
      'smart_health', 'systemd_unit_failed', 'zfs_pool_state',
      'task_failed', 'task_failed_window', 'backup_coverage', 'config_drift', 'restart_loop',
    ] as const) {
      expect(metricUnit(m)).toBe('');
    }
  });
  it('toutes les METRIC_IDS ont une unité définie (exhaustivité)', () => {
    for (const m of METRIC_IDS) expect(typeof metricUnit(m)).toBe('string');
  });
});

describe('ALARM_RUNTIME_KEYS (ALM-D — état vivant add-only)', () => {
  it('inclut les 3 clés ALM-D (lastValue / stateChangedAt / lastSendAt)', () => {
    expect(ALARM_RUNTIME_KEYS).toContain('lastValue');
    expect(ALARM_RUNTIME_KEYS).toContain('stateChangedAt');
    expect(ALARM_RUNTIME_KEYS).toContain('lastSendAt');
  });
  it('conserve les clés historiques (currentState … lastUnknownReason)', () => {
    for (const k of ['currentState', 'lastAlarmAt', 'lastOkSendAt', 'lastOutput', 'lastSendState', 'lastSendMessage', 'pendingResend', 'lastSampleAt', 'lastUnknownReason']) {
      expect(ALARM_RUNTIME_KEYS).toContain(k);
    }
  });
});

describe('suggestCenteronHost', () => {
  it("utilise le hostname s'il existe, sinon le nom de la VM", () => {
    expect(suggestCenteronHost('VM-Web-01', 'web-01.local')).toBe('web-01.local');
    expect(suggestCenteronHost('VM Web 01')).toBe('vm-web-01');
  });
  it('retombe sur vm si vide', () => {
    expect(suggestCenteronHost('   ')).toBe('vm');
  });
});

describe('conditionMet', () => {
  it('compare selon l\'opérateur', () => {
    expect(conditionMet('>', 90, 94)).toBe(true);
    expect(conditionMet('>', 90, 90)).toBe(false);
    expect(conditionMet('<', 5, 3)).toBe(true);
    expect(conditionMet('=', 5, 5)).toBe(true);
    expect(conditionMet('!=', 5, 5)).toBe(false);
    expect(conditionMet('!=', 5, 6)).toBe(true);
  });
});

describe('evaluateAlarm', () => {
  const t0 = 1_000_000_000;
  it('ne déclenche pas sans échantillon', () => {
    const r = evaluateAlarm('>', 90, 300, [], t0);
    expect(r.firing).toBe(false);
    expect(r.value).toBeNull();
  });
  it('déclenche si toute la fenêtre dépasse le seuil', () => {
    const samples: MetricSample[] = [
      { t: t0 - 60_000, value: 95 },
      { t: t0 - 30_000, value: 96 },
      { t: t0, value: 94 },
    ];
    const r = evaluateAlarm('>', 90, 300, samples, t0);
    expect(r.firing).toBe(true);
    expect(r.value).toBe(94);
  });
  it('ne déclenche PAS si un échantillon de la fenêtre est sous le seuil', () => {
    const samples: MetricSample[] = [
      { t: t0 - 60_000, value: 95 },
      { t: t0 - 30_000, value: 50 }, // retour au nomimal dans la fenêtre
      { t: t0, value: 94 },
    ];
    const r = evaluateAlarm('>', 90, 300, samples, t0);
    expect(r.firing).toBe(false);
    expect(r.value).toBe(94);
  });
  it('ignore les échantillons hors fenêtre', () => {
    // Un seul échantillon récent sous le seuil, un ancien au-dessus :
    // fenêtre = 60 s, l'ancien (120 s) est hors fenêtre → pas de firing.
    const samples: MetricSample[] = [
      { t: t0 - 120_000, value: 99 },
      { t: t0, value: 10 },
    ];
    const r = evaluateAlarm('>', 90, 60, samples, t0);
    expect(r.firing).toBe(false);
  });
  it('valeur null si aucun échantillon dans la fenêtre', () => {
    const samples: MetricSample[] = [{ t: t0 - 600_000, value: 99 }];
    const r = evaluateAlarm('>', 90, 60, samples, t0);
    expect(r.firing).toBe(false);
    expect(r.value).toBe(99); // dernière valeur connue
  });
});

describe('evaluateAlarmHysteresis (moteur v2 — GitHub #5)', () => {
  const t0 = 1_000_000_000;
  it('aucun échantillon → trigger/recover false, value null', () => {
    const r = evaluateAlarmHysteresis('>', 90, 80, 300, [], t0);
    expect(r).toEqual({ trigger: false, recover: false, value: null });
  });
  it('aucun échantillon dans la fenêtre → trigger/recover false, value = dernière connue', () => {
    const r = evaluateAlarmHysteresis('>', 90, 80, 60, [{ t: t0 - 600_000, value: 99 }], t0);
    expect(r.trigger).toBe(false);
    expect(r.recover).toBe(false);
    expect(r.value).toBe(99);
  });
  it('trigger : toute la fenêtre au-dessus du seuil de déclenchement', () => {
    const samples: MetricSample[] = [
      { t: t0 - 60_000, value: 95 },
      { t: t0, value: 94 },
    ];
    const r = evaluateAlarmHysteresis('>', 90, 80, 300, samples, t0);
    expect(r.trigger).toBe(true);
    expect(r.recover).toBe(false);
  });
  it('pas de trigger si un échantillon de la fenêtre est sous le seuil', () => {
    const samples: MetricSample[] = [
      { t: t0 - 60_000, value: 95 },
      { t: t0, value: 85 },
    ];
    const r = evaluateAlarmHysteresis('>', 90, 80, 300, samples, t0);
    expect(r.trigger).toBe(false);
  });
  it('zone morte : valeur entre récupération et déclenchement → ni trigger ni recover', () => {
    const r = evaluateAlarmHysteresis('>', 90, 80, 0, [{ t: t0, value: 85 }], t0);
    expect(r.trigger).toBe(false); // 85 n'est pas > 90
    expect(r.recover).toBe(false); // 85 n'est pas ≤ 80
  });
  it('recover : valeur repassée du côté sûr du seuil de récupération', () => {
    const r = evaluateAlarmHysteresis('>', 90, 80, 0, [{ t: t0, value: 75 }], t0);
    expect(r.trigger).toBe(false);
    expect(r.recover).toBe(true); // 75 ≤ 80
  });
  it('recoveryThreshold null → comportement d\'origine (récupère dès que le seuil de déclenchement n\'est plus dépassé)', () => {
    // 85 < 90 → récupère (sans hystérésis), alors qu'avec récupération 80 ce serait zone morte.
    const r = evaluateAlarmHysteresis('>', 90, null, 0, [{ t: t0, value: 85 }], t0);
    expect(r.trigger).toBe(false);
    expect(r.recover).toBe(true);
  });
  it('opérateur « < » symétrique : déclenche <10, récupère ≥20', () => {
    expect(evaluateAlarmHysteresis('<', 10, 20, 0, [{ t: t0, value: 5 }], t0).trigger).toBe(true);
    expect(evaluateAlarmHysteresis('<', 10, 20, 0, [{ t: t0, value: 15 }], t0).recover).toBe(false); // zone morte
    expect(evaluateAlarmHysteresis('<', 10, 20, 0, [{ t: t0, value: 25 }], t0).recover).toBe(true);
  });
  it('anti-flapping : oscillation autour du seuil → 1 trigger, 0 recover (zone morte tient)', () => {
    // Oscillation 92/88 autour du seuil 90, récupération 80 : ni trigger ni recover
    // sur les creux (88 > 80) → la machine à états ne bascule qu'UNE fois.
    const seq = [95, 88, 93, 87, 96, 85];
    let triggers = 0;
    let recovers = 0;
    let firing = false;
    seq.forEach((v, i) => {
      const r = evaluateAlarmHysteresis('>', 90, 80, 0, [{ t: t0 + i * 15_000, value: v }], t0 + i * 15_000);
      if (r.trigger && !firing) { triggers += 1; firing = true; }
      else if (r.recover && firing) { recovers += 1; firing = false; }
    });
    expect(triggers).toBe(1);
    expect(recovers).toBe(0);
  });
  it('sans hystérésis, la même oscillation fait boucler (trigger/recover alternés)', () => {
    const seq = [95, 88, 93, 87, 96, 85];
    let transitions = 0;
    let firing = false;
    seq.forEach((v, i) => {
      const r = evaluateAlarmHysteresis('>', 90, null, 0, [{ t: t0 + i * 15_000, value: v }], t0 + i * 15_000);
      if (r.trigger && !firing) { transitions += 1; firing = true; }
      else if (r.recover && firing) { transitions += 1; firing = false; }
    });
    expect(transitions).toBeGreaterThan(2); // boucle alarme/récup
  });
});

describe('nscaCfgContent', () => {
  it('génère le fichier send_nsca.cfg (format NSCA : séparateur « = »)', () => {
    const cfg = nscaCfgContent({ server: 'central.example', port: 5668, encrypt: true, password: 'secret' });
    expect(cfg).toContain('server = central.example');
    expect(cfg).toContain('port = 5668');
    expect(cfg).toContain('encrypt = 1');
    expect(cfg).toContain('password = secret');
    expect(cfg).toContain('timeout = 15');
  });
});

describe('shellQuote', () => {
  it('entoure d\'un guillemet simple (tout est littéral)', () => {
    expect(shellQuote('vm-web-01')).toBe("'vm-web-01'");
    expect(shellQuote('a b c')).toBe("'a b c'");
    // métacaractères shell : restés littéraux, aucune interprétation possible
    expect(shellQuote('x";$(id)`rm`|&')).toBe("'x\";$(id)`rm`|&'");
  });
  it('échappe le guillemet simple interne', () => {
    expect(shellQuote("h'ost")).toBe("'h'\\''ost'");
  });
});

describe('clapiProvisionCommands', () => {
  it('produit la séquence add + setparam + génération + déploiement (args shell-quotés)', () => {
    const cmds = clapiProvisionCommands('vm-web-01', 'Prox4u-Alarm-CPU', 'Linux');
    expect(cmds).toEqual([
      "SERVICE -a add -v 'vm-web-01;Prox4u-Alarm-CPU'",
      "SERVICE -a setparam -v 'vm-web-01;Prox4u-Alarm-CPU;passive_checks_enabled;1'",
      "SERVICE -a setparam -v 'vm-web-01;Prox4u-Alarm-CPU;active_checks_enabled;0'",
      "SERVICE -a setparam -v 'vm-web-01;Prox4u-Alarm-CPU;is_volatile;1'",
      "SERVICE -a setparam -v 'vm-web-01;Prox4u-Alarm-CPU;max_check_attempts;1'",
      "SERVICE -a setparam -v 'vm-web-01;Prox4u-Alarm-CPU;check_command;check_dummy!0'",
      "POLLERGENERATE -v 'Linux'",
      "CFGMOVE -v 'Linux'",
    ]);
  });
  it('échappe les `;` dans les noms (convention Centreon \\;)', () => {
    const cmds = clapiProvisionCommands('h;ost', 'svc', 'Linux');
    expect(cmds[0]).toBe("SERVICE -a add -v 'h\\;ost;svc'");
  });
  it('neutralise l\'injection shell dans les noms (guillemet + $())', () => {
    const cmds = clapiProvisionCommands('x"$(id)"', 'svc', 'Linux');
    // tout le `-v` est un argument littéral : `$(id)` n'est pas interprété par le shell
    expect(cmds[0]).toBe("SERVICE -a add -v 'x\"$(id)\";svc'");
  });
});

describe('clapiDeleteCommand', () => {
  it('produit la commande de suppression (arg shell-quoté)', () => {
    expect(clapiDeleteCommand('vm-1', 'Prox4u-Alarm-CPU')).toBe(
      "SERVICE -a del -v 'vm-1;Prox4u-Alarm-CPU'",
    );
  });
});

describe('clapiDeleteCommands (GitHub #20)', () => {
  it('produit la séquence del + génération + déploiement (même fin que provision)', () => {
    const cmds = clapiDeleteCommands('vm-web-01', 'Prox4u-Alarm-CPU', 'Linux');
    expect(cmds).toEqual([
      "SERVICE -a del -v 'vm-web-01;Prox4u-Alarm-CPU'",
      "POLLERGENERATE -v 'Linux'",
      "CFGMOVE -v 'Linux'",
    ]);
  });
  it('échappe les `;` dans les noms (convention Centreon \\;)', () => {
    const cmds = clapiDeleteCommands('h;ost', 'svc', 'Linux');
    expect(cmds[0]).toBe("SERVICE -a del -v 'h\\;ost;svc'");
  });
});

describe('clapiDeleteHostCommand (GitHub #21)', () => {
  it('produit la commande de suppression d\'hôte (arg shell-quoté)', () => {
    expect(clapiDeleteHostCommand('vm-1')).toBe("HOST -a del -v 'vm-1'");
  });
  it('échappe les `;` dans le nom d\'hôte', () => {
    expect(clapiDeleteHostCommand('h;ost')).toBe("HOST -a del -v 'h\\;ost'");
  });
});

describe('clapiDeleteHostCommands (GitHub #21)', () => {
  it('produit la séquence del + génération + déploiement', () => {
    const cmds = clapiDeleteHostCommands('vm-web-01', 'Linux');
    expect(cmds).toEqual([
      "HOST -a del -v 'vm-web-01'",
      "POLLERGENERATE -v 'Linux'",
      "CFGMOVE -v 'Linux'",
    ]);
  });
});

describe('defaultCenteronConfig (GitHub #21)', () => {
  it('balayage orphelin activé par défaut (30 min)', () => {
    expect(defaultCenteronConfig().orphanSweepMinutes).toBe(30);
  });
});

// ---------------------------------------------------------------------------
// Métriques capteurs (source InfluxDB raw — module node-sensors, GitHub #4)
// ---------------------------------------------------------------------------

function smartDevice(over: Partial<SmartDevice> = {}): SmartDevice {
  return {
    node: 'proxmox1',
    device: '/dev/sda',
    model: 'WDC WDS500G2B0A',
    serialNo: 'SN123',
    healthOk: true,
    tempC: 35,
    powerOnHours: 1000,
    powerCycleCount: 10,
    reallocatedSectors: 0,
    pendingSectors: 0,
    uncorrectableSectors: 0,
    udmaCrcErrors: 0,
    percentageUsed: null,
    availableSpare: null,
    criticalWarning: null,
    lastSeen: 1_700_000_000,
    ...over,
  };
}

function sensorReading(over: Partial<SensorReading> = {}): SensorReading {
  return {
    node: 'proxmox1',
    chip: 'amdgpu-pci-2300',
    feature: 'mem',
    tempInput: 70,
    tempCrit: 110,
    fanInput: null,
    inInput: null,
    lastSeen: 1_700_000_000,
    ...over,
  };
}

function failedUnit(over: Partial<FailedUnit> = {}): FailedUnit {
  return {
    node: 'proxmox1',
    name: 'pve-firewall.service',
    active: 'failed',
    sub: 'failed',
    load: 'loaded',
    lastSeen: 1_700_000_000,
    ...over,
  };
}

function zfsPool(over: Partial<ZfsStatus> = {}): ZfsStatus {
  return {
    node: 'proxmox1',
    arcHits: null,
    arcMisses: null,
    arcSize: null,
    arcCacheSize: null,
    poolName: 'rpool',
    poolState: 'ONLINE',
    poolSize: null,
    poolAllocated: null,
    poolFree: null,
    lastSeen: 1_700_000_000,
    ...over,
  };
}

function sensorData(over: Partial<SensorAlarmData> = {}): SensorAlarmData {
  return {
    smart: [smartDevice()],
    sensors: [sensorReading()],
    zfs: [],
    zfsPools: [zfsPool()],
    failedUnits: [],
    units: [failedUnit({ active: 'active', sub: 'running' })],
    ...over,
  };
}

const nodeTarget = (over: Partial<AlarmTarget> = {}): AlarmTarget => ({
  kind: 'node',
  endpointId: 'e1',
  node: 'proxmox1',
  label: 'proxmox1',
  ...over,
});

describe('isSensorMetric / sensorTargetFields', () => {
  it('identifie les 5 métriques capteurs', () => {
    for (const m of SENSOR_METRICS) expect(isSensorMetric(m)).toBe(true);
    expect(isSensorMetric('cpu_pct')).toBe(false);
    expect(isSensorMetric('node_cpu_pct')).toBe(false);
    expect(isSensorMetric('cluster_quorum')).toBe(false);
  });
  it('liste les champs de cible requis par métrique', () => {
    expect(sensorTargetFields('smart_temp_c')).toEqual(['device']);
    expect(sensorTargetFields('smart_health')).toEqual(['device']);
    expect(sensorTargetFields('sensor_temp_c')).toEqual(['chip', 'feature']);
    expect(sensorTargetFields('systemd_unit_failed')).toEqual(['unit']);
    expect(sensorTargetFields('zfs_pool_state')).toEqual(['pool']);
    expect(sensorTargetFields('cpu_pct')).toEqual([]);
    expect(sensorTargetFields('node_online')).toEqual([]);
  });
});

describe('sensorMetricValue', () => {
  it('smart_temp_c : température du disque ciblé', () => {
    expect(sensorMetricValue('smart_temp_c', nodeTarget({ device: '/dev/sda' }), sensorData())).toBe(35);
  });
  it('smart_temp_c : 0 °C = pas de capteur → null (pas d\'échantillon)', () => {
    expect(sensorMetricValue('smart_temp_c', nodeTarget({ device: '/dev/sda' }), sensorData({ smart: [smartDevice({ tempC: 0 })] }))).toBeNull();
  });
  it('smart_temp_c : disque inconnu → null', () => {
    expect(sensorMetricValue('smart_temp_c', nodeTarget({ device: '/dev/sdb' }), sensorData())).toBeNull();
  });
  it('smart_health : 1 = PASSED, 0 = FAILED, null = inconnue (pas un échec)', () => {
    expect(sensorMetricValue('smart_health', nodeTarget({ device: '/dev/sda' }), sensorData())).toBe(1);
    expect(sensorMetricValue('smart_health', nodeTarget({ device: '/dev/sda' }), sensorData({ smart: [smartDevice({ healthOk: false })] }))).toBe(0);
    expect(sensorMetricValue('smart_health', nodeTarget({ device: '/dev/sda' }), sensorData({ smart: [smartDevice({ healthOk: null })] }))).toBeNull();
  });
  it('sensor_temp_c : température du capteur ciblé', () => {
    expect(sensorMetricValue('sensor_temp_c', nodeTarget({ chip: 'amdgpu-pci-2300', feature: 'mem' }), sensorData())).toBe(70);
  });
  it('sensor_temp_c : capteur inconnu ou sans lecture → null', () => {
    expect(sensorMetricValue('sensor_temp_c', nodeTarget({ chip: 'cpu-vid', feature: 'edge' }), sensorData())).toBeNull();
    expect(sensorMetricValue('sensor_temp_c', nodeTarget({ chip: 'amdgpu-pci-2300', feature: 'mem' }), sensorData({ sensors: [sensorReading({ tempInput: null })] }))).toBeNull();
  });
  it('systemd_unit_failed : 1 = saine (connue, non échouée)', () => {
    expect(sensorMetricValue('systemd_unit_failed', nodeTarget({ unit: 'pve-firewall.service' }), sensorData())).toBe(1);
  });
  it('systemd_unit_failed : 0 = échouée (présente dans failedUnits)', () => {
    const data = sensorData({ failedUnits: [failedUnit()] });
    expect(sensorMetricValue('systemd_unit_failed', nodeTarget({ unit: 'pve-firewall.service' }), data)).toBe(0);
  });
  it('systemd_unit_failed : unité inconnue → null (pas de faux OK — agent down / mauvais nom)', () => {
    expect(sensorMetricValue('systemd_unit_failed', nodeTarget({ unit: 'inconnue.service' }), sensorData())).toBeNull();
    // agent down : aucune unité connue
    expect(sensorMetricValue('systemd_unit_failed', nodeTarget({ unit: 'pve-firewall.service' }), sensorData({ units: [] }))).toBeNull();
  });
  it('zfs_pool_state : 1 = ONLINE, 0 = DEGRADED/OFFLINE, null = pool inconnue', () => {
    expect(sensorMetricValue('zfs_pool_state', nodeTarget({ pool: 'rpool' }), sensorData())).toBe(1);
    expect(sensorMetricValue('zfs_pool_state', nodeTarget({ pool: 'rpool' }), sensorData({ zfsPools: [zfsPool({ poolState: 'DEGRADED' })] }))).toBe(0);
    expect(sensorMetricValue('zfs_pool_state', nodeTarget({ pool: 'rpool' }), sensorData({ zfsPools: [zfsPool({ poolState: 'OFFLINE' })] }))).toBe(0);
    expect(sensorMetricValue('zfs_pool_state', nodeTarget({ pool: 'tank' }), sensorData())).toBeNull();
  });
  it('métrique non capteur → null (source snapshot, pas node-sensors)', () => {
    expect(sensorMetricValue('cpu_pct', nodeTarget({ device: '/dev/sda' }), sensorData())).toBeNull();
  });
});

describe('resolveSensorThresholds', () => {
  const target = nodeTarget({ chip: 'amdgpu-pci-2300', feature: 'mem' });
  it('sensor_temp_c : le seuil perso (≤ firmware) prime sur le seuil de la règle', () => {
    const data = sensorData(); // firmware 110
    const r = resolveSensorThresholds('sensor_temp_c', target, data, { 'proxmox1/amdgpu-pci-2300/mem': 85 }, { threshold: 100, recoveryThreshold: null, operator: '>' });
    expect(r.threshold).toBe(85);
  });
  it('sensor_temp_c : sans seuil perso → seuil firmware', () => {
    const data = sensorData(); // firmware 110
    const r = resolveSensorThresholds('sensor_temp_c', target, data, {}, { threshold: 100, recoveryThreshold: null, operator: '>' });
    expect(r.threshold).toBe(110);
  });
  it('sensor_temp_c : ni perso ni firmware (ni données) → seuil de la règle (repli)', () => {
    expect(resolveSensorThresholds('sensor_temp_c', target, null, {}, { threshold: 80, recoveryThreshold: null, operator: '>' }).threshold).toBe(80);
    expect(resolveSensorThresholds('sensor_temp_c', target, sensorData({ sensors: [] }), {}, { threshold: 80, recoveryThreshold: null, operator: '>' }).threshold).toBe(80);
    expect(resolveSensorThresholds('sensor_temp_c', target, sensorData({ sensors: [sensorReading({ tempCrit: null })] }), {}, { threshold: 80, recoveryThreshold: null, operator: '>' }).threshold).toBe(80);
  });
  it('les autres métriques capteurs : seuil de la règle inchangé', () => {
    const data = sensorData();
    expect(resolveSensorThresholds('smart_temp_c', nodeTarget({ device: '/dev/sda' }), data, { 'proxmox1/amdgpu-pci-2300/mem': 85 }, { threshold: 50, recoveryThreshold: null, operator: '>' }).threshold).toBe(50);
    expect(resolveSensorThresholds('systemd_unit_failed', nodeTarget({ unit: 'x.service' }), data, {}, { threshold: 0, recoveryThreshold: null, operator: '=' }).threshold).toBe(0);
  });
  it('cohérence hystérésis : récupération du mauvais côté du seuil effectif → repli sur le seuil de déclenchement', () => {
    // règle créée avec seuil 100 / récup 90 ; le seuil perso passe à 85 →
    // 90 ≥ 85 : la zone morte s\'inverserait → repli (pas de zone morte).
    const data = sensorData();
    const r = resolveSensorThresholds('sensor_temp_c', target, data, { 'proxmox1/amdgpu-pci-2300/mem': 85 }, { threshold: 100, recoveryThreshold: 90, operator: '>' });
    expect(r).toEqual({ threshold: 85, recoveryThreshold: 85 });
  });
  it('cohérence hystérésis : récupération cohérente → conservée (op « > »)', () => {
    const data = sensorData();
    const r = resolveSensorThresholds('sensor_temp_c', target, data, { 'proxmox1/amdgpu-pci-2300/mem': 85 }, { threshold: 100, recoveryThreshold: 75, operator: '>' });
    expect(r).toEqual({ threshold: 85, recoveryThreshold: 75 });
  });
  it('cohérence hystérésis : op « < » symétrique (récup doit être > seuil)', () => {
    // déclenche <1, récupère ≥2 → cohérent → conservée
    const ok = resolveSensorThresholds('smart_health', nodeTarget({ device: '/dev/sda' }), null, {}, { threshold: 1, recoveryThreshold: 2, operator: '<' });
    expect(ok.recoveryThreshold).toBe(2);
    // 0 ≤ 1 → du mauvais côté → repli sur le seuil de déclenchement
    const bad = resolveSensorThresholds('smart_health', nodeTarget({ device: '/dev/sda' }), null, {}, { threshold: 1, recoveryThreshold: 0, operator: '<' });
    expect(bad.recoveryThreshold).toBe(1);
  });
});

// --- A3 lot 2 (GitHub #66) : snapshot_age + restart_loop ------------------------

describe('snapshotAgeValue (A3 lot 2, GitHub #66)', () => {
  it('âge en secondes du dernier snapshot réussi', () => {
    expect(snapshotAgeValue(1_000_000, 1_010_000)).toBe(10);
  });
  it('borné ≥ 0 (horloge inversée → 0, jamais négatif)', () => {
    expect(snapshotAgeValue(2_000_000, 1_000_000)).toBe(0);
  });
  it('generatedAt null/undefined/NaN → null (jamais mesuré ≠ trop vieux)', () => {
    expect(snapshotAgeValue(null, 1_000)).toBeNull();
    expect(snapshotAgeValue(undefined, 1_000)).toBeNull();
    expect(snapshotAgeValue(Number.NaN, 1_000)).toBeNull();
  });
});

describe('RestartTracker (A3 lot 2, GitHub #66)', () => {
  it('premier échantillon = référence, jamais un reset', () => {
    const tr = new RestartTracker();
    expect(tr.observe('ep1|vm|101', 3600, 1_000)).toBe(0);
  });
  it('uptime croissant = 0 reset', () => {
    const tr = new RestartTracker();
    tr.observe('k', 100, 0);
    tr.observe('k', 200, 1_000);
    tr.observe('k', 300, 2_000);
    expect(tr.resetsFor('k', 2_000)).toBe(0);
  });
  it('uptime en diminution = reset (redémarrage)', () => {
    const tr = new RestartTracker();
    tr.observe('k', 5_000, 0);
    tr.observe('k', 10, 1_000); // reboot
    expect(tr.resetsFor('k', 1_000)).toBe(1);
  });
  it('≥ 2 resets dans la fenêtre = boucle (seuil RESTART_LOOP_MIN_RESETS)', () => {
    const tr = new RestartTracker();
    tr.observe('k', 5_000, 0);
    tr.observe('k', 10, 1_000); // reset 1
    tr.observe('k', 4_000, 60_000);
    tr.observe('k', 5, 61_000); // reset 2
    expect(tr.resetsFor('k', 61_000)).toBe(2);
  });
  it('fenêtre glissante 1 h : resets anciens évacués', () => {
    const tr = new RestartTracker();
    tr.observe('k', 5_000, 0);
    tr.observe('k', 10, 1_000); // reset 1 (t=1 s)
    tr.observe('k', 4_000, 2_000);
    tr.observe('k', 5, 3_000); // reset 2 (t=3 s)
    // à t = 1 h + 4 s : début de fenêtre = 4 s → les DEUX resets sont hors
    // fenêtre (evacués par countInWindow — now doit être monotone en prod).
    expect(tr.resetsFor('k', 3_604_000)).toBe(0);
  });
  it('cibles indépendantes (vm vs nœud vs endpoints)', () => {
    const tr = new RestartTracker();
    tr.observe('ep1|vm|101', 5_000, 0);
    tr.observe('ep1|node|pve1', 5_000, 0);
    tr.observe('ep1|vm|101', 10, 1_000);
    tr.observe('ep1|node|pve1', 10, 1_000);
    tr.observe('ep2|vm|101', 5_000, 0);
    tr.observe('ep2|vm|101', 10, 1_000);
    expect(tr.resetsFor('ep1|vm|101', 1_000)).toBe(1);
    expect(tr.resetsFor('ep1|node|pve1', 1_000)).toBe(1);
    expect(tr.resetsFor('ep2|vm|101', 1_000)).toBe(1); // même vmid, autre endpoint
  });
  it('uptime non fini ignoré (pas de reset fantôme)', () => {
    const tr = new RestartTracker();
    tr.observe('k', 5_000, 0);
    tr.observe('k', Number.NaN, 1_000);
    expect(tr.resetsFor('k', 1_000)).toBe(0);
  });
  it('lookback personnalisable (now monotone : fenêtre courte d’abord)', () => {
    const tr = new RestartTracker();
    tr.observe('k', 5_000, 0);
    tr.observe('k', 10, 1_000); // reset @1 s
    expect(tr.resetsFor('k', 5_000, 10_000)).toBe(1); // début fenêtre -5 s → conservé
    expect(tr.resetsFor('k', 70_000, 10_000)).toBe(0); // début fenêtre 60 s → évacué
  });
});

// --- R4 (ALM-B.1, plan 17) : bornes « pas de donnée » + libellés des raisons ---
describe('clampNoDataSeconds (R4)', () => {
  it('0 et négatif → 0 (désactivé)', () => {
    expect(clampNoDataSeconds(0)).toBe(0);
    expect(clampNoDataSeconds(-5)).toBe(0);
  });
  it('borné à [60, 86400] et arrondi', () => {
    expect(clampNoDataSeconds(30)).toBe(60);
    expect(clampNoDataSeconds(600)).toBe(600);
    expect(clampNoDataSeconds(99_999)).toBe(86_400);
    expect(clampNoDataSeconds(120.6)).toBe(121);
  });
  it('valeurs non finies → 0 (défensif)', () => {
    expect(clampNoDataSeconds(Number.NaN)).toBe(0);
    expect(clampNoDataSeconds(Number.POSITIVE_INFINITY)).toBe(0);
  });
});

describe('noDataReasonLabel (R4)', () => {
  it('chaîne chaque raison connue', () => {
    expect(noDataReasonLabel('target-missing')).toContain('cible absente');
    expect(noDataReasonLabel('endpoint-down')).toContain('injoignable');
    expect(noDataReasonLabel('source-silent')).toContain('silencieuse');
    expect(noDataReasonLabel('metric-unavailable')).toContain('indisponible');
    expect(noDataReasonLabel('target-replaced')).toContain('remplacée');
  });
  it('raison inconnue → texte brut (défensif)', () => {
    expect(noDataReasonLabel('autre-chose')).toBe('autre-chose');
  });
});

// --- ALM-E (plan 47) — deux paliers WARN/CRIT + perfdata ------------------------

describe('twoTierSeverity (ALM-E, plan 47)', () => {
  it('op « > » : crit franchi → crit ; warn franchi seul → warn ; sous les deux → null', () => {
    expect(twoTierSeverity('>', 90, 70, 95)).toBe('crit');
    expect(twoTierSeverity('>', 90, 70, 91)).toBe('crit');
    expect(twoTierSeverity('>', 90, 70, 90)).toBe('warn'); // == crit : crit NON franchi (>), warn oui
    expect(twoTierSeverity('>', 90, 70, 75)).toBe('warn');
    expect(twoTierSeverity('>', 90, 70, 70)).toBeNull(); // == warn : warn NON franchi
    expect(twoTierSeverity('>', 90, 70, 65)).toBeNull();
  });

  it('op « < » : symétrique (crit < warn numériquement)', () => {
    expect(twoTierSeverity('<', 20, 40, 10)).toBe('crit');
    expect(twoTierSeverity('<', 20, 40, 30)).toBe('warn');
    expect(twoTierSeverity('<', 20, 40, 50)).toBeNull();
  });

  it('warnThreshold null → mono-palier défensif (crit seul)', () => {
    expect(twoTierSeverity('>', 90, null, 95)).toBe('crit');
    expect(twoTierSeverity('>', 90, null, 75)).toBeNull();
  });

  it('op « = » / « != » : pas de sémantique deux paliers (warn ignoré)', () => {
    expect(twoTierSeverity('=', 90, 70, 90)).toBe('crit');
    expect(twoTierSeverity('=', 90, 70, 70)).toBeNull(); // warn ignoré même franchi
    expect(twoTierSeverity('!=', 90, 70, 70)).toBe('crit'); // != crit franchi (70 ≠ 90)
  });
});

describe('nscaPerfdata (ALM-E, plan 47, D3)', () => {
  it('deux limites : format Nagios avec `;` BRUTS', () => {
    expect(nscaPerfdata('cpu_pct', 95, 70, 90)).toBe(`'cpu_pct'=95;70;90;;`);
  });

  it('limites absentes = champ vide ; value null/NaN → chaîne vide', () => {
    expect(nscaPerfdata('cpu_pct', 95, null, 90)).toBe(`'cpu_pct'=95;;90;;`);
    expect(nscaPerfdata('cpu_pct', 95, 70, null)).toBe(`'cpu_pct'=95;70;;;`);
    expect(nscaPerfdata('cpu_pct', null, 70, 90)).toBe('');
    expect(nscaPerfdata('cpu_pct', Number.NaN, 70, 90)).toBe('');
  });

  it('valeur arrondie au centième', () => {
    expect(nscaPerfdata('temp', 72.567, null, 80)).toBe(`'temp'=72.57;;80;;`);
  });
});

describe('buildNscaFrame + perfdata (ALM-E, plan 47, D3)', () => {
  it('sans perfdata : trame historique INTACTE', () => {
    expect(buildNscaFrame('h', 's', 2, 'out')).toBe('h\ts\t2\tout\n');
  });

  it('avec perfdata : suffixe BRUT après l’output échappé (`;` non échappées)', () => {
    const frame = buildNscaFrame('h', 's', 1, 'warn out', `'cpu_pct'=75;70;90;;`);
    expect(frame).toBe(`h\ts\t1\twarn out|'cpu_pct'=75;70;90;;\n`);
    // Les `;` de l'OUTPUT restent échappées (contrat ALM-A) ; celles de la
    // perfdata (ajoutées après échappement) restent brutes.
    const frame2 = buildNscaFrame('h', 's', 2, 'a;b', `'m'=1;;2;;`);
    expect(frame2).toContain(`a\\;b|'m'=1;;2;;`);
  });

  it('perfdata vide/absente → pas de suffixe `|`', () => {
    expect(buildNscaFrame('h', 's', 0, 'ok', '')).toBe('h\ts\t0\tok\n');
    expect(buildNscaFrame('h', 's', 0, 'ok', null)).toBe('h\ts\t0\tok\n');
  });
});

// --- Point B (issue GitHub #8) — métriques Ceph --------------------------------

type CephAlarmTestPayload = CephPayload & {
  clusters?: CephClusterPayload[];
  ambiguous?: boolean;
};

function cephData(over: Partial<CephAlarmTestPayload> = {}): CephAlarmTestPayload {
  return {
    ...emptyCephPayload(),
    health: {
      status: 'HEALTH_OK',
      checks: [],
      flags: [],
      osdTotal: 2,
      osdIn: 2,
      osdOut: 0,
      pgTotal: 33,
      usagePct: 1.8,
      time: 0,
    },
    osds: [
      { osd: 0, host: 'pve1', usagePct: 2, weight: 1, state: 'in', up: true, commitMs: 5, applyMs: 6 },
      { osd: 1, host: 'pve2', usagePct: 2, weight: 1, state: 'in', up: true, commitMs: 5, applyMs: 6 },
    ],
    pgs: [{ state: 'active+clean', count: 33 }],
    pools: [{ pool: 'lab-rbd', usedPct: 2.8, usedBytes: 1, totalBytes: 10, objects: 401, quotaMaxObjects: null, quotaMaxBytes: null }],
    ...over,
  };
}

function cephCluster(clusterId: string, over: Partial<CephClusterPayload> = {}): CephClusterPayload {
  const base = cephData();
  return {
    ...emptyCephClusterPayload(clusterId),
    stale: false,
    health: base.health,
    osds: base.osds,
    pgs: base.pgs,
    pools: base.pools,
    ...over,
  };
}

const clusterTarget = (over: Partial<AlarmTarget> = {}): AlarmTarget => ({
  kind: 'cluster',
  endpointId: 'e1',
  label: 'e1',
  ...over,
});

describe('isCephMetric / cephTargetFields (point B — issue #8)', () => {
  it('identifie les 4 métriques Ceph', () => {
    for (const m of CEPH_METRICS) expect(isCephMetric(m)).toBe(true);
    expect(isCephMetric('cpu_pct')).toBe(false);
    expect(isCephMetric('cluster_quorum')).toBe(false);
    expect(isCephMetric('zfs_pool_state')).toBe(false);
  });
  it('champs de cible requis : pool seulement pour ceph_pool_usage', () => {
    expect(cephTargetFields('ceph_pool_usage')).toEqual(['pool']);
    expect(cephTargetFields('ceph_health')).toEqual([]);
    expect(cephTargetFields('ceph_osd_out')).toEqual([]);
    expect(cephTargetFields('ceph_pg_degraded')).toEqual([]);
  });
});

describe('cephMetricValue (point B — issue #8)', () => {
  it('ceph_health : 1 = HEALTH_OK, 0 = WARN/ERR, null = pas de donnée', () => {
    expect(cephMetricValue('ceph_health', clusterTarget(), cephData())).toBe(1);
    expect(cephMetricValue('ceph_health', clusterTarget(), cephData({ health: { ...cephData().health!, status: 'HEALTH_WARN' } }))).toBe(0);
    expect(cephMetricValue('ceph_health', clusterTarget(), cephData({ health: { ...cephData().health!, status: 'HEALTH_ERR' } }))).toBe(0);
    expect(cephMetricValue('ceph_health', clusterTarget(), cephData({ health: null }))).toBeNull();
  });
  it('ceph_osd_out : 1 = tous in/up, 0 = au moins un out/down, null = aucun OSD', () => {
    expect(cephMetricValue('ceph_osd_out', clusterTarget(), cephData())).toBe(1);
    const out = cephData();
    out.osds[1] = { ...out.osds[1]!, state: 'out', up: false };
    expect(cephMetricValue('ceph_osd_out', clusterTarget(), out)).toBe(0);
    expect(cephMetricValue('ceph_osd_out', clusterTarget(), cephData({ osds: [] }))).toBeNull();
  });
  it('ceph_pg_degraded : 1 = tous active+clean, 0 = au moins un dégradé, null = aucun PG', () => {
    expect(cephMetricValue('ceph_pg_degraded', clusterTarget(), cephData())).toBe(1);
    expect(cephMetricValue('ceph_pg_degraded', clusterTarget(), cephData({ pgs: [{ state: 'active+remapped', count: 2 }] }))).toBe(0);
    expect(cephMetricValue('ceph_pg_degraded', clusterTarget(), cephData({ pgs: [{ state: 'ACTIVE+CLEAN', count: 2 }] }))).toBe(1);
    expect(cephMetricValue('ceph_pg_degraded', clusterTarget(), cephData({ pgs: [] }))).toBeNull();
    expect(cephMetricValue('ceph_pg_degraded', clusterTarget(), cephData({ pgs: [{ state: 'active+clean', count: null }] }))).toBeNull();
    expect(cephMetricValue('ceph_pg_degraded', clusterTarget(), cephData({ pgs: [{ state: 'active+clean', count: 0 }] }))).toBeNull();
    expect(cephMetricValue('ceph_pg_degraded', clusterTarget(), cephData({ pgs: [{ state: 'active+cleanish', count: 2 }] }))).toBeNull();
  });
  it('ceph_pool_usage : % du pool ciblé, null si pool inconnu', () => {
    expect(cephMetricValue('ceph_pool_usage', clusterTarget({ pool: 'lab-rbd' }), cephData())).toBe(2.8);
    expect(cephMetricValue('ceph_pool_usage', clusterTarget({ pool: 'inconnu' }), cephData())).toBeNull();
  });
  it('multi-clusters sans clusterId explicite → null, jamais le premier cluster', () => {
    const data = cephData({
      clusters: [
        cephCluster('fsid-a'),
        cephCluster('fsid-b', { health: { ...cephData().health!, status: 'HEALTH_ERR' } }),
      ],
      ambiguous: false,
    });
    expect(cephMetricValue('ceph_health', clusterTarget(), data)).toBeNull();
    expect(cephMetricValue('ceph_osd_out', clusterTarget(), data)).toBeNull();
    expect(cephMetricValue('ceph_pool_usage', clusterTarget({ pool: 'lab-rbd' }), data)).toBeNull();
  });

  it('clusterId explicite sélectionne uniquement ce FSID, même si le payload est ambigu', () => {
    const data = cephData({
      clusters: [
        cephCluster('fsid-a'),
        cephCluster('fsid-b', {
          health: { ...cephData().health!, status: 'HEALTH_ERR', osdOut: 1 },
          osds: [{ osd: 9, host: 'pve9', usagePct: 1, weight: 1, state: 'out', up: false, commitMs: null, applyMs: null }],
          pools: [{ pool: 'lab-rbd', usedPct: 91, usedBytes: 91, totalBytes: 100, objects: 1, quotaMaxObjects: null, quotaMaxBytes: null }],
        }),
      ],
      ambiguous: true,
    });
    expect(cephMetricValue('ceph_health', clusterTarget({ clusterId: 'fsid-a' }), data)).toBe(1);
    expect(cephMetricValue('ceph_health', clusterTarget({ clusterId: 'fsid-b' }), data)).toBe(0);
    expect(cephMetricValue('ceph_osd_out', clusterTarget({ clusterId: 'fsid-b' }), data)).toBe(0);
    expect(cephMetricValue('ceph_pool_usage', clusterTarget({ clusterId: 'fsid-b', pool: 'lab-rbd' }), data)).toBe(91);
    expect(cephMetricValue('ceph_health', clusterTarget({ clusterId: 'fsid-inconnu' }), data)).toBeNull();
    expect(cephMetricValue('ceph_health', clusterTarget({ clusterId: 'unknown' }), data)).toBeNull();
    expect(cephMetricValue('ceph_health', clusterTarget({ clusterId: ' ' }), data)).toBeNull();
  });

  it('un seul cluster est exploitable, mais ambigu ou vide ne replie pas sur le top-level', () => {
    const one = cephData({ clusters: [cephCluster('fsid-a')], ambiguous: false });
    expect(cephMetricValue('ceph_health', clusterTarget(), one)).toBe(1);
    expect(cephMetricValue('ceph_health', clusterTarget(), cephData({ clusters: [cephCluster('fsid-a')], ambiguous: true }))).toBeNull();
    expect(cephMetricValue('ceph_health', clusterTarget(), cephData({ ambiguous: true }))).toBeNull();
    expect(cephMetricValue('ceph_health', clusterTarget(), cephData({ clusters: [], ambiguous: false, health: cephData().health }))).toBeNull();
    expect(cephMetricValue('ceph_health', clusterTarget(), cephData({ clusters: [cephCluster('unknown')], ambiguous: false }))).toBeNull();
    expect(cephMetricValue('ceph_health', clusterTarget({ clusterId: 'fsid-a' }), cephData())).toBeNull();
  });

  it('données inconnues ne deviennent jamais OK', () => {
    expect(cephMetricValue('ceph_health', clusterTarget(), null)).toBeNull();
    const unknownOsd = cephData({ osds: [{ osd: 0, host: null, usagePct: null, weight: null, state: 'in', up: null, commitMs: null, applyMs: null }] });
    expect(cephMetricValue('ceph_osd_out', clusterTarget(), unknownOsd)).toBeNull();
    expect(cephMetricValue('ceph_pg_degraded', clusterTarget(), cephData({ pgs: [{ state: '', count: null }] }))).toBeNull();
    expect(cephMetricValue('ceph_pg_degraded', clusterTarget(), cephData({ pgs: [{ state: 'unknown', count: null }] }))).toBeNull();
    expect(cephMetricValue('ceph_pool_usage', clusterTarget({ pool: 'lab-rbd' }), cephData({
      pools: [
        { pool: 'lab-rbd', usedPct: 10, usedBytes: 1, totalBytes: 10, objects: 1, quotaMaxObjects: null, quotaMaxBytes: null },
        { pool: 'lab-rbd', usedPct: 20, usedBytes: 2, totalBytes: 10, objects: 1, quotaMaxObjects: null, quotaMaxBytes: null },
      ],
    }))).toBeNull();
  });

  it('un OK avec compteurs vides, nuls ou incohérents ne produit jamais 1', () => {
    const zero = cephData({ health: { ...cephData().health!, osdTotal: 0, osdIn: 0, osdOut: 0, pgTotal: 0 } });
    expect(cephMetricValue('ceph_health', clusterTarget(), zero)).toBeNull();

    const inconsistent = cephData({ health: { ...cephData().health!, osdTotal: 2, osdIn: 1, osdOut: 0 } });
    expect(cephMetricValue('ceph_health', clusterTarget(), inconsistent)).toBeNull();

    const checked = cephData({ health: { ...cephData().health!, checks: [{ code: 'OSD_DOWN', severity: 'err', summary: 'down' }] } });
    expect(cephMetricValue('ceph_health', clusterTarget(), checked)).toBeNull();

    const nullCounters = cephCluster('fsid-a', {
      health: { ...cephData().health!, status: 'HEALTH_OK', osdTotal: null, osdIn: null, osdOut: null, pgTotal: null },
    });
    const data = cephData({ clusters: [nullCounters], ambiguous: false });
    expect(cephMetricValue('ceph_health', clusterTarget({ clusterId: 'fsid-a' }), data)).toBeNull();
  });

  it('une vue FSID obsolète ne produit jamais une récupération OK', () => {
    const stale = cephCluster('fsid-a');
    stale.stale = true;
    const data = cephData({ clusters: [stale], ambiguous: false });
    expect(cephMetricValue('ceph_health', clusterTarget({ clusterId: 'fsid-a' }), data)).toBeNull();
    expect(cephMetricValue('ceph_osd_out', clusterTarget({ clusterId: 'fsid-a' }), data)).toBeNull();
  });

  it('une lecture partielle ne produit jamais un OK, mais conserve les mauvaises nouvelles', () => {
    const incomplete = cephData({ incompleteSections: ['health', 'osds', 'pgs', 'pools'] });
    expect(cephMetricValue('ceph_health', clusterTarget(), incomplete)).toBeNull();
    expect(cephMetricValue('ceph_health', clusterTarget(), cephData({ incompleteSections: ['checks'] }))).toBeNull();
    expect(cephMetricValue('ceph_osd_out', clusterTarget(), incomplete)).toBeNull();
    expect(cephMetricValue('ceph_pg_degraded', clusterTarget(), incomplete)).toBeNull();
    expect(cephMetricValue('ceph_pool_usage', clusterTarget({ pool: 'lab-rbd' }), incomplete)).toBeNull();

    const bad = cephData({
      incompleteSections: ['health', 'osds', 'pgs'],
      health: { ...cephData().health!, status: 'HEALTH_WARN' },
      osds: [{ ...cephData().osds[0]!, state: 'out', up: false }],
      pgs: [{ state: 'active+remapped', count: 2 }],
    });
    expect(cephMetricValue('ceph_health', clusterTarget(), bad)).toBe(0);
    expect(cephMetricValue('ceph_osd_out', clusterTarget(), bad)).toBe(0);
    expect(cephMetricValue('ceph_pg_degraded', clusterTarget(), bad)).toBe(0);
  });

  it('un état PG non reconnu reste inconnu, pas mauvais ni sain', () => {
    expect(cephMetricValue('ceph_pg_degraded', clusterTarget(), cephData({ pgs: [{ state: 'future-state', count: 2 }] }))).toBeNull();
  });

  it('métrique non Ceph → null', () => {
    expect(cephMetricValue('cpu_pct', clusterTarget(), cephData())).toBeNull();
  });
});
