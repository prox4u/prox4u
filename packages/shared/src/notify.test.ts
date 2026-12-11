import { describe, expect, it } from 'vitest';
import {
  SEVERITY_META,
  buildDiscordPayload,
  buildGenericPayload,
  buildNtfyPublish,
  buildSlackPayload,
  buildTeamsPayload,
  isPrivateIp,
  maskWebhookUrl,
  notifyEventTitle,
  type NotifyEvent,
} from './notify.js';

const alarm: NotifyEvent = {
  kind: 'alarm',
  ruleId: 'r1',
  ruleName: 'CPU vm-web-01',
  targetLabel: 'vm-web-01',
  metric: 'cpu_pct',
  severity: 'crit',
  value: 94,
  threshold: 90,
  message: 'vm-web-01 CPU 94% (seuil 90%)',
  timestamp: 1765450000000,
};
const recovery: NotifyEvent = { ...alarm, kind: 'recovery', value: 40, message: 'Récupération — vm-web-01 CPU 40% (seuil 90%)' };
const warn: NotifyEvent = { ...alarm, severity: 'warn' };
const unknown: NotifyEvent = { ...alarm, severity: 'unknown' };

describe('notifyEventTitle', () => {
  it('alarme : emoji + sévérité + règle (cible)', () => {
    expect(notifyEventTitle(alarm)).toBe('🔴 CRITICAL — CPU vm-web-01 (vm-web-01)');
    expect(notifyEventTitle(warn)).toBe('⚠️ WARNING — CPU vm-web-01 (vm-web-01)');
    expect(notifyEventTitle(unknown)).toBe('❔ UNKNOWN — CPU vm-web-01 (vm-web-01)');
  });

  it('récupération : ✅ RÉCUPÉRÉ', () => {
    expect(notifyEventTitle(recovery)).toBe('✅ RÉCUPÉRÉ — CPU vm-web-01 (vm-web-01)');
  });
});

describe('buildSlackPayload', () => {
  it('texte + attachment coloré par sévérité', () => {
    const p = buildSlackPayload(alarm);
    expect(p.text).toBe('🔴 CRITICAL — CPU vm-web-01 (vm-web-01)');
    expect(p.attachments).toHaveLength(1);
    expect(p.attachments[0].color).toBe(SEVERITY_META.crit.color);
    expect(p.attachments[0].text).toContain('cpu_pct = 94 (seuil 90)');
  });

  it('récupération → couleur verte', () => {
    expect(buildSlackPayload(recovery).attachments[0].color).toBe(SEVERITY_META.ok.color);
  });
});

describe('buildDiscordPayload', () => {
  it('embed avec couleur décimale', () => {
    const p = buildDiscordPayload(alarm);
    expect(p.embeds).toHaveLength(1);
    expect(p.embeds[0].color).toBe(parseInt(SEVERITY_META.crit.color.slice(1), 16));
    expect(p.embeds[0].description).toContain('cpu_pct = 94 (seuil 90)');
  });
});

describe('buildTeamsPayload', () => {
  it('MessageCard avec themeColor sans « # »', () => {
    const p = buildTeamsPayload(alarm);
    expect(p['@type']).toBe('MessageCard');
    expect(p.themeColor).toBe(SEVERITY_META.crit.color.slice(1));
    expect(p.title).toBe('🔴 CRITICAL — CPU vm-web-01 (vm-web-01)');
  });
});

describe('buildNtfyPublish', () => {
  it('priorités : crit=5, warn=4, unknown=3, recovery=3', () => {
    expect(buildNtfyPublish(alarm).priority).toBe(5);
    expect(buildNtfyPublish(warn).priority).toBe(4);
    expect(buildNtfyPublish(unknown).priority).toBe(3);
    expect(buildNtfyPublish(recovery).priority).toBe(3);
  });

  it('tags par nature', () => {
    expect(buildNtfyPublish(alarm).tags).toEqual(['rotating_light']);
    expect(buildNtfyPublish(warn).tags).toEqual(['warning']);
    expect(buildNtfyPublish(recovery).tags).toEqual(['white_check_mark']);
  });

  it('message = détail metric/valeur/seuil ; titre = ligne commune', () => {
    const p = buildNtfyPublish(alarm);
    expect(p.title).toBe('🔴 CRITICAL — CPU vm-web-01 (vm-web-01)');
    expect(p.message).toContain('cpu_pct = 94 (seuil 90)');
  });
});

describe('buildGenericPayload', () => {
  it('contrat JSON stable', () => {
    const p = buildGenericPayload(alarm);
    expect(p.source).toBe('prox4u');
    expect(p.event).toBe('alarm');
    expect(p.severity).toBe('crit');
    expect(p.value).toBe(94);
    expect(p.threshold).toBe(90);
    expect((p.rule as { name: string }).name).toBe('CPU vm-web-01');
    expect(p.timestamp).toBe(new Date(alarm.timestamp).toISOString());
  });

  it('récupération → severity « ok »', () => {
    expect(buildGenericPayload(recovery).severity).toBe('ok');
    expect(buildGenericPayload(recovery).event).toBe('recovery');
  });
});

describe('maskWebhookUrl', () => {
  it('conserve scheme://host, masque path+query (le secret)', () => {
    expect(maskWebhookUrl('https://hooks.slack.com/services/T0000/B0000/xxxx')).toBe('https://hooks.slack.com/••••');
    expect(maskWebhookUrl('https://discord.com/api/webhooks/123/abc?wait=true')).toBe('https://discord.com/••••');
    expect(maskWebhookUrl('https://ntfy.sh/mon-topic')).toBe('https://ntfy.sh/••••');
  });

  it('URL invalide → tout masqué', () => {
    expect(maskWebhookUrl('pas une url')).toBe('••••');
  });
});

describe('isPrivateIp', () => {
  it('IPv4 privées', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '100.127.255.255', '0.1.2.3', '224.0.0.1', '239.1.2.3', '240.0.0.1', '255.255.255.255', '192.0.2.5', '198.18.0.1', '198.19.1.1', '203.0.113.9']) {
      expect(isPrivateIp(ip), ip).toBe(true);
    }
  });

  it('IPv4 publiques', () => {
    for (const ip of ['8.8.8.8', '1.1.1.1', '172.15.0.1', '172.32.0.1', '192.169.1.1', '100.128.0.1', '100.63.0.1', '66.35.66.66']) {
      expect(isPrivateIp(ip), ip).toBe(false);
    }
  });

  it('IPv6 privées', () => {
    for (const ip of ['::1', '::', 'fc00::1', 'fd12:3456:789a::1', 'fe80::1', '::ffff:192.168.1.1', '::ffff:10.0.0.1', 'fe80::abcd%eth0']) {
      expect(isPrivateIp(ip), ip).toBe(true);
    }
  });

  it('IPv6 publiques', () => {
    for (const ip of ['2606:4700::1111', '2001:4860:4860::8888', 'fe7f::1', '1234::1']) {
      expect(isPrivateIp(ip), ip).toBe(false);
    }
  });
});