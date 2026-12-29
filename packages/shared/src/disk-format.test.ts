import { describe, expect, it } from 'vitest';
import { deriveDiskFormats, deriveDiskFormatFromStorageType, mergeDiskFormats, parseStorageImages } from './disk-format';

describe('parseStorageImages (63 lot 1a)', () => {
  it('parse volid → vmid + format ; format absent → null', () => {
    const out = parseStorageImages([
      { volid: 'local-zfs:vm-100-disk-0', format: 'subvol' },
      { volid: 'local:101/vm-101-disk-0.raw', format: 'raw' },
      { volid: 'data:vm-102-disk-0', format: '' },
      { volid: 'data:iso/vz-9001.iso' },
      { format: 'raw' },
      null,
    ]);
    expect(out).toEqual([
      { volid: 'local-zfs:vm-100-disk-0', format: 'subvol', vmid: 100 },
      { volid: 'local:101/vm-101-disk-0.raw', format: 'raw', vmid: 101 },
      { volid: 'data:vm-102-disk-0', format: null, vmid: 102 },
      { volid: 'data:iso/vz-9001.iso', format: null, vmid: null },
    ]);
  });

  it('liste invalide → []', () => {
    expect(parseStorageImages(null)).toEqual([]);
    expect(parseStorageImages({})).toEqual([]);
  });
});

describe('deriveDiskFormatFromStorageType (63 lot 1a — repli Q4)', () => {
  it('zfs/lvm → format de bloc ; dir/nfs/inconnu → null (jamais supposé)', () => {
    expect(deriveDiskFormatFromStorageType('zfs')).toBe('zvol (raw)');
    expect(deriveDiskFormatFromStorageType('lvmthin')).toBe('raw (LVM)');
    expect(deriveDiskFormatFromStorageType('dir')).toBeNull();
    expect(deriveDiskFormatFromStorageType(undefined)).toBeNull();
  });
});

describe('mergeDiskFormats (63 lot 1a)', () => {
  it('formats DISTINCTS triés par vmid ; volumes sans vmid/format ignorés', () => {
    const m = mergeDiskFormats([
      { volid: 'a:vm-100-disk-0', format: 'subvol', vmid: 100 },
      { volid: 'a:vm-100-disk-1', format: 'raw', vmid: 100 },
      { volid: 'a:vm-100-disk-2', format: 'subvol', vmid: 100 },
      { volid: 'a:vm-101-cloudinit', format: null, vmid: 101 },
      { volid: 'a:x', format: 'raw', vmid: null },
    ]);
    expect(m.get(100)).toEqual(['raw', 'subvol']);
    expect(m.has(101)).toBe(false);
    expect(m.size).toBe(1);
  });
});

describe('deriveDiskFormats (63 lot 1a — repli Q4)', () => {
  it('types dérivables triés ; dir/inconnu ignorés ; aucun dérivable → null', () => {
    const types = new Map([['local-lvm', 'lvmthin'], ['local', 'dir'], ['pool-zfs', 'zfs']]);
    expect(deriveDiskFormats([{ storage: 'local-lvm' }, { storage: 'local' }], types)).toEqual(['raw (LVM)']);
    expect(deriveDiskFormats([{ storage: 'pool-zfs' }, { storage: 'local-lvm' }], types)).toEqual(['raw (LVM)', 'zvol (raw)']);
    expect(deriveDiskFormats([{ storage: 'local' }], types)).toBeNull();
    expect(deriveDiskFormats([], types)).toBeNull();
  });
});
