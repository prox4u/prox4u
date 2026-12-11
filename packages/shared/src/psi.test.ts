import { describe, expect, it } from 'vitest';
import { parseVmPressure, psiSeverity } from './psi.js';

describe('parseVmPressure', () => {
  it('extrait les 6 champs (QEMU : entiers)', () => {
    const p = parseVmPressure({
      pressurecpusome: 0,
      pressurecpufull: 0,
      pressurememorysome: 2,
      pressurememoryfull: 1,
      pressureiosome: 12,
      pressureiofull: 3,
    });
    expect(p).toEqual({ cpuSome: 0, cpuFull: 0, memSome: 2, memFull: 1, ioSome: 12, ioFull: 3 });
  });

  it('extrait les 6 champs (LXC : chaînes décimales)', () => {
    const p = parseVmPressure({
      pressureiosome: '1.64',
      pressureiofull: '1.55',
      pressurecpusome: '0.13',
      pressurecpufull: '0.00',
      pressurememorysome: '0.68',
      pressurememoryfull: '0.64',
    });
    expect(p).toEqual({ cpuSome: 0.13, cpuFull: 0, memSome: 0.68, memFull: 0.64, ioSome: 1.64, ioFull: 1.55 });
  });

  it('champ invalide → null (les autres sont conservés)', () => {
    const p = parseVmPressure({ pressurecpusome: 'abc', pressureiosome: '1.5' });
    expect(p).toEqual({ cpuSome: null, cpuFull: null, memSome: null, memFull: null, ioSome: 1.5, ioFull: null });
  });

  it('tous champs absents / invalides → null (PVE sans PSI)', () => {
    expect(parseVmPressure({ cpu: 0.5, mem: 1024 })).toBeNull();
    expect(parseVmPressure({ pressurecpusome: 'n/a' })).toBeNull();
    expect(parseVmPressure(null)).toBeNull();
    expect(parseVmPressure(undefined)).toBeNull();
  });

  it('arrondit au centième', () => {
    const p = parseVmPressure({ pressurecpusome: 1.23456 });
    expect(p?.cpuSome).toBe(1.23);
  });
});

describe('psiSeverity', () => {
  it('na si les deux valeurs sont null', () => {
    expect(psiSeverity(null, null)).toBe('na');
  });

  it('crit : full ≥ 10 ou some ≥ 25', () => {
    expect(psiSeverity(30, 0)).toBe('crit');
    expect(psiSeverity(0, 10)).toBe('crit');
    expect(psiSeverity(9, 0)).toBe('ok'); // sous les seuils warn
  });

  it('warn : full ≥ 1 ou some ≥ 10', () => {
    expect(psiSeverity(10, 0)).toBe('warn');
    expect(psiSeverity(0, 1)).toBe('warn');
    expect(psiSeverity(9.9, 0.9)).toBe('ok');
  });

  it('ok au-dessus de 0, null toléré par champ', () => {
    expect(psiSeverity(1.64, null)).toBe('ok');
    expect(psiSeverity(0, 0)).toBe('ok');
  });
});