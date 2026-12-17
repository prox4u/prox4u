import { describe, expect, it } from 'vitest';
import { OS_EOL_TABLE, osEolInfo } from './os-eol';

// `now` injecté → tests déterministes (indépendants de la date du jour).
const NOW_2026_12 = Date.parse('2026-12-17T12:00:00Z');

describe('osEolInfo (INV-F3.1)', () => {
  it('OS inconnu ou absent → unknown (jamais de finding en aval)', () => {
    expect(osEolInfo(null, NOW_2026_12)).toEqual({ status: 'unknown' });
    expect(osEolInfo('LXC', NOW_2026_12)).toEqual({ status: 'unknown' });
    expect(osEolInfo('Arch Linux (rolling)', NOW_2026_12).status).toBe('unknown');
    expect(osEolInfo('FreeBSD 14.1', NOW_2026_12).status).toBe('unknown');
  });

  it('Ubuntu : EOL passé / bientôt / ok', () => {
    // 18.04 : EOL 2023-04-30 → dépassée fin 2026.
    expect(osEolInfo('Ubuntu 18.04.6 LTS', NOW_2026_12)).toMatchObject({ status: 'eol', eolAt: '2023-04-30' });
    // 20.04 : EOL 2025-04-30 → dépassée.
    expect(osEolInfo('Ubuntu 20.04.6 LTS', NOW_2026_12).status).toBe('eol');
    // 22.04 : EOL 2027-04-30 → à ~4,4 mois → bientôt.
    expect(osEolInfo('Ubuntu 22.04.5 LTS', NOW_2026_12)).toMatchObject({ status: 'soon', eolAt: '2027-04-30' });
    // 24.04 : EOL 2029 → ok.
    expect(osEolInfo('Ubuntu 24.04.5 LTS', NOW_2026_12).status).toBe('ok');
  });

  it('la fenêtre « soon » est de 6 mois', () => {
    // 22.04 à 2027-04-30 : > 6 mois avant (2026-09-15) → ok ; à 2026-12-17 → soon.
    expect(osEolInfo('Ubuntu 22.04 LTS', Date.parse('2026-09-15T12:00:00Z')).status).toBe('ok');
    expect(osEolInfo('Ubuntu 22.04 LTS', Date.parse('2026-12-17T12:00:00Z')).status).toBe('soon');
  });

  it('Debian par numéro ET par codename', () => {
    expect(osEolInfo('Debian GNU/Linux 10 (buster)', NOW_2026_12).status).toBe('eol');
    // 11 : EOL 2026-06-30 → dépassée à fin 2026.
    expect(osEolInfo('Debian GNU/Linux 11 (bullseye)', NOW_2026_12).status).toBe('eol');
  });

  it('Debian 11 à fin juin 2026 : eol dès juillet 2026', () => {
    expect(osEolInfo('Debian GNU/Linux 11', Date.parse('2026-07-15T12:00:00Z')).status).toBe('eol');
    expect(osEolInfo('Debian GNU/Linux bookworm', NOW_2026_12).status).toBe('ok');
    expect(osEolInfo('Debian GNU/Linux 13 (trixie)', NOW_2026_12).status).toBe('ok');
  });

  it('CentOS / Rocky / Alma', () => {
    expect(osEolInfo('CentOS Linux 7 (Core)', NOW_2026_12).status).toBe('eol');
    expect(osEolInfo('CentOS Linux 8 (Core)', NOW_2026_12).status).toBe('eol');
    expect(osEolInfo('Rocky Linux 8.10 (OoTwQw)', NOW_2026_12).status).toBe('ok');
    expect(osEolInfo('AlmaLinux 9.5 (Lime Lemat)', NOW_2026_12).status).toBe('ok');
  });

  it('Windows Server : 2012/2016/2019/2022', () => {
    expect(osEolInfo('Microsoft Windows Server 2012 R2 Standard', NOW_2026_12)).toMatchObject({ status: 'eol' });
    // 2016 : EOL 2027-01-12 → à ~1 mois → soon.
    expect(osEolInfo('Microsoft Windows Server 2016 Standard', NOW_2026_12)).toMatchObject({ status: 'soon', eolAt: '2027-01-12' });
    expect(osEolInfo('Microsoft Windows Server 2019 Datacenter', NOW_2026_12).status).toBe('ok');
    expect(osEolInfo('Microsoft Windows Server 2022 Standard', NOW_2026_12).status).toBe('ok');
  });

  it('chaque entrée a une date ISO valide et un label', () => {
    for (const e of OS_EOL_TABLE) {
      expect(Number.isNaN(Date.parse(e.eol)), `date invalide : ${e.label} ${e.eol}`).toBe(false);
      expect(e.label.length).toBeGreaterThan(0);
    }
  });
});