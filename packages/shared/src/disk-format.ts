/**
 * 63 lot 1a — format disque PAR VM : parsing de `/storage/{s}/content?content=images`
 * (source autoritaire, Q4 plan 63) + dérivation repli par type de stockage +
 * agrégation par vmid. PUR. Rien n'est inventé : inconnu = null/vide, jamais un
 * format supposé.
 */

/** Volume d'un datastore (réponse `content=images`). */
export interface PveVolumeFormat {
  volid: string;
  /** format PVE (`subvol`, `raw`, `qcow2`, `vmdk`…) — null si absent. */
  format: string | null;
  /** vmid déduit du volid (`…:vm-<n>-disk-0`) — null si non déductible. */
  vmid: number | null;
}

/** Parse la liste `content=images` d'un datastore (défensif : liste invalide → []). */
export function parseStorageImages(raw: unknown): PveVolumeFormat[] {
  if (!Array.isArray(raw)) return [];
  const out: PveVolumeFormat[] = [];
  for (const entry of raw) {
    if (entry == null || typeof entry !== 'object') continue;
    const e = entry as { volid?: unknown; format?: unknown };
    if (typeof e.volid !== 'string') continue;
    const m = /vm-(\d+)-/.exec(e.volid);
    out.push({
      volid: e.volid,
      format: typeof e.format === 'string' && e.format !== '' ? e.format : null,
      vmid: m == null ? null : Number(m[1]),
    });
  }
  return out;
}

/**
 * Dérivation REPLI (Q4) quand la collecte `content=images` est indisponible :
 * le type de stockage implique un format de bloc/disque. `dir`/`nfs` = fichier
 * par format → inconnu sans la collecte (null, jamais supposé).
 */
export function deriveDiskFormatFromStorageType(type: string | null | undefined): string | null {
  switch (type) {
    case 'zfs':
      return 'zvol (raw)';
    case 'lvmthin':
    case 'lvm':
      return 'raw (LVM)';
    default:
      return null;
  }
}

/**
 * Agrégation par vmid : formats DISTINCTS (triés) de tous les volumes d'une VM,
 * tous datastores confondus. Map vide si rien de déductible.
 */
export function mergeDiskFormats(volumes: PveVolumeFormat[]): Map<number, string[]> {
  const out = new Map<number, Set<string>>();
  for (const v of volumes) {
    if (v.vmid == null || v.format == null) continue;
    const set = out.get(v.vmid) ?? new Set<string>();
    set.add(v.format);
    out.set(v.vmid, set);
  }
  const res = new Map<number, string[]>();
  for (const [vmid, set] of out) res.set(vmid, [...set].sort());
  return res;
}

/**
 * Dérivation REPLI (Q4) quand la collecte `content=images` ne voit rien :
 * formats déduits du type de stockage de chaque disque de la VM (config).
 * `null` si aucun type dérivable (dir/nfs/inconnu — jamais supposé).
 */
export function deriveDiskFormats(disks: Array<{ storage: string }>, types: Map<string, string>): string[] | null {
  const set = new Set<string>();
  for (const d of disks) {
    const f = deriveDiskFormatFromStorageType(types.get(d.storage));
    if (f != null) set.add(f);
  }
  return set.size > 0 ? [...set].sort() : null;
}
