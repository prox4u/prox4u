import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Plus, RefreshCw, Save, Server, Trash2, Zap } from 'lucide-react';
import {
  adminApi,
  type EndpointFormInput,
  type EndpointRow,
  type PbsFormInput,
  type PbsRow,
  type ProbeResult,
  type ServersState,
  type TopoNodeForm,
} from '../../lib/auth-api';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../ui/table';

/**
 * Onglet Administration « Serveurs surveillés » (plan 73) — CRUD clusters.json
 * (endpoints PVE + serveurs PBS + topologie physique). Tokens EN ÉCRITURE-SEULE :
 * la liste ne contient jamais tokenValue/apiToken (badge « défini ») ; à
 * l’édition, laisser le champ secret vide CONSERVE la valeur existante.
 * Toute modification marque l’état «_dirty_ » → bandeau « Appliquer (sans
 * redémarrage) » = POST reload (rechargement à chaud du poller). Chaque écriture
 * est tracée dans le journal d’audit admin (chaîne HMAC).
 */

interface EpFormState {
  id: string;
  name: string;
  url: string;
  user: string;
  tokenId: string;
  tokenValue: string;
  env: string;
  caFile: string;
  topo: TopoNodeForm[];
  editing: boolean;
}

interface PbsFormState {
  id: string;
  name: string;
  url: string;
  apiId: string;
  apiToken: string;
  serves: string[];
  shares: Record<string, string>;
  editing: boolean;
}

const EMPTY_EP: EpFormState = { id: '', name: '', url: '', user: 'supervision@pam', tokenId: '', tokenValue: '', env: '', caFile: '', topo: [], editing: false };
const EMPTY_PBS: PbsFormState = { id: '', name: '', url: '', apiId: '', apiToken: '', serves: [], shares: {}, editing: false };

export function ServersAdmin() {
  const { t } = useTranslation();
  const [data, setData] = useState<ServersState | null>(null);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [epForm, setEpForm] = useState<EpFormState | null>(null);
  const [pbsForm, setPbsForm] = useState<PbsFormState | null>(null);
  const [probe, setProbe] = useState<ProbeResult | null>(null);
  const [topoMsg, setTopoMsg] = useState<string | null>(null);
  const [confirmDel, setConfirmDel] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await adminApi.servers());
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const err = (e: unknown) => setError((e as Error).message);

  // --- Endpoints ----------------------------------------------------------------

  function startEditEp(ep: EndpointRow) {
    setEpForm({
      id: ep.id,
      name: ep.name,
      url: ep.url,
      user: ep.user,
      tokenId: ep.tokenId,
      tokenValue: '',
      env: ep.env ?? '',
      caFile: ep.caFile ?? '',
      topo: ep.topology?.nodes ? ep.topology.nodes.map((n) => ({ ...n })) : [],
      editing: true,
    });
    setPbsForm(null);
    setProbe(null);
    setTopoMsg(null);
  }

  async function saveEp() {
    if (!epForm) return;
    setBusy(true);
    setError(null);
    try {
      const input: EndpointFormInput = {
        id: epForm.id,
        name: epForm.name,
        url: epForm.url,
        user: epForm.user,
        tokenId: epForm.tokenId,
        ...(epForm.tokenValue.trim() !== '' ? { tokenValue: epForm.tokenValue.trim() } : {}),
        ...(epForm.topo.length > 0 ? { topology: { nodes: epForm.topo } } : {}),
        ...(epForm.caFile.trim() !== '' ? { caFile: epForm.caFile.trim() } : {}),
        ...(epForm.env.trim() !== '' ? { env: epForm.env.trim() } : {}),
      };
      const res = await adminApi.saveEndpoint(input);
      setMsg(t(res.created ? 'admin.servers.created' : 'admin.servers.updated'));
      setDirty(true);
      setEpForm(null);
      await load();
    } catch (e) {
      err(e);
    } finally {
      setBusy(false);
    }
  }

  async function testEp() {
    if (!epForm || epForm.tokenValue.trim() === '') return; // write-only : sonde = valeur saisie
    setBusy(true);
    setError(null);
    setProbe(null);
    try {
      setProbe(
        await adminApi.probeEndpoint({
          url: epForm.url,
          user: epForm.user,
          tokenId: epForm.tokenId,
          tokenValue: epForm.tokenValue.trim(),
        }),
      );
    } catch (e) {
      err(e);
    } finally {
      setBusy(false);
    }
  }

  async function probeTopo() {
    if (!epForm || !epForm.editing) return;
    setBusy(true);
    setError(null);
    setTopoMsg(null);
    try {
      // `current` = topologie du formulaire (éditions manuelles non sauvées
      // préservées par la fusion côté serveur).
      const res = await adminApi.probeTopology(epForm.id, epForm.topo);
      if (!res.ok) {
        setTopoMsg(res.error ?? 'sonde KO');
        return;
      }
      // Fusion CÔTÉ SERVEUR (mergeProbedTopology — mêmes règles que la sync
      // automatique topologysync) : valeurs existantes ≠ A_CHANGER conservées,
      // nœuds nouveaux ajoutés. Le formulaire reçoit la topologie fusionnée.
      setEpForm({ ...epForm, topo: res.nodes.map((n) => ({ ...n })) });
      setTopoMsg(t('admin.servers.topoProbed', { n: res.probed ?? res.nodes.length, added: res.added?.length ?? 0 }));
    } catch (e) {
      err(e);
    } finally {
      setBusy(false);
    }
  }

  async function deleteEntity(id: string, pbs: boolean) {
    setBusy(true);
    setError(null);
    try {
      await adminApi.deleteEndpoint(id, pbs);
      setMsg(t(pbs ? 'admin.servers.pbsDeleted' : 'admin.servers.deleted'));
      setDirty(true);
      setConfirmDel(null);
      if (epForm?.id === id && !pbs) setEpForm(null);
      if (pbsForm?.id === id && pbs) setPbsForm(null);
      await load();
    } catch (e) {
      err(e);
    } finally {
      setBusy(false);
    }
  }

  // --- PBS ------------------------------------------------------------------------

  function startEditPbs(p: PbsRow) {
    setPbsForm({
      id: p.id,
      name: p.name,
      url: p.url,
      apiId: p.apiId,
      apiToken: '',
      serves: p.serves ?? [],
      shares: Object.fromEntries(Object.entries(p.shares ?? {}).map(([k, v]) => [k, String(v)])),
      editing: true,
    });
    setEpForm(null);
    setProbe(null);
  }

  async function savePbs() {
    if (!pbsForm) return;
    setBusy(true);
    setError(null);
    try {
      const shares: Record<string, number> = {};
      for (const [k, v] of Object.entries(pbsForm.shares)) {
        const n = Number(v);
        if (v.trim() !== '' && Number.isFinite(n)) shares[k] = n;
      }
      const input: PbsFormInput = {
        id: pbsForm.id,
        name: pbsForm.name,
        url: pbsForm.url,
        apiId: pbsForm.apiId,
        ...(pbsForm.apiToken.trim() !== '' ? { apiToken: pbsForm.apiToken.trim() } : {}),
        ...(pbsForm.serves.length > 0 ? { serves: pbsForm.serves } : {}),
        ...(Object.keys(shares).length > 0 ? { shares } : {}),
      };
      const res = await adminApi.savePbs(input);
      setMsg(t(res.created ? 'admin.servers.pbsCreated' : 'admin.servers.pbsUpdated'));
      setDirty(true);
      setPbsForm(null);
      await load();
    } catch (e) {
      err(e);
    } finally {
      setBusy(false);
    }
  }

  // --- Apply (reload à chaud) --------------------------------------------------------

  async function apply() {
    setBusy(true);
    setError(null);
    try {
      const res = await adminApi.reloadEndpoints();
      setMsg(t('admin.servers.reloaded', { added: res.added.length, removed: res.removed.length, kept: res.kept.length }));
      setDirty(false);
      await load();
    } catch (e) {
      err(e);
    } finally {
      setBusy(false);
    }
  }

  const field = 'w-full rounded-md border bg-background px-2 py-1 text-xs';

  return (
    <div className="flex max-w-5xl flex-col gap-4">
      <section className="space-y-1">
        <div className="flex items-center gap-2">
          <Server className="h-4 w-4" />
          <h3 className="text-sm font-semibold">{t('admin.servers.title')}</h3>
        </div>
        <p className="text-xs text-muted-foreground">{t('admin.servers.hint')}</p>
      </section>

      {error && (
        <p role="alert" className="rounded-lg border border-crit/30 bg-crit/10 px-3 py-2 text-xs text-crit">
          {error}
        </p>
      )}
      {msg && (
        <p role="status" className="rounded-lg border border-ok/30 bg-ok/10 px-3 py-2 text-xs text-ok">
          {msg}
        </p>
      )}
      {dirty && (
        <div className="flex items-center gap-3 rounded-lg border border-warn/40 bg-warn/10 px-3 py-2">
          <p className="text-xs text-warn">{t('admin.servers.dirty')}</p>
          <Button variant="outline" size="sm" onClick={() => void apply()} disabled={busy}>
            <RefreshCw className="h-3.5 w-3.5" /> {t('admin.servers.apply')}
          </Button>
        </div>
      )}

      {/* --- Liste endpoints --- */}
      <section className="space-y-2">
        <div className="flex items-center justify-between">
          <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t('admin.servers.endpoints')}</h4>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              setEpForm({ ...EMPTY_EP });
              setPbsForm(null);
            }}
          >
            <Plus className="h-3.5 w-3.5" /> {t('admin.servers.add')}
          </Button>
        </div>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t('admin.servers.id')}</TableHead>
              <TableHead>{t('admin.servers.name')}</TableHead>
              <TableHead>URL</TableHead>
              <TableHead>{t('admin.servers.user')}</TableHead>
              <TableHead>{t('admin.servers.env')}</TableHead>
              <TableHead>{t('admin.servers.token')}</TableHead>
              <TableHead>caFile</TableHead>
              <TableHead />
            </TableRow>
          </TableHeader>
          <TableBody>
            {(data?.endpoints ?? []).map((ep) => (
              <>
              <TableRow key={ep.id}>
                <TableCell className="font-mono text-xs">{ep.id}</TableCell>
                <TableCell className="text-xs">{ep.name}</TableCell>
                <TableCell className="max-w-56 break-all font-mono text-xs">{ep.url}</TableCell>
                <TableCell className="font-mono text-xs">{ep.user}</TableCell>
                <TableCell className="text-xs">{ep.env || '—'}</TableCell>
                <TableCell>
                  <Badge tone={ep.hasToken ? 'ok' : 'warn'}>{ep.hasToken ? t('admin.servers.tokenSet') : t('admin.servers.tokenMissing')}</Badge>
                </TableCell>
                <TableCell className="font-mono text-xs">{ep.caFile || '—'}</TableCell>
                <TableCell>
                  <div className="flex items-center gap-1">
                    <Button variant="ghost" size="sm" onClick={() => startEditEp(ep)}>
                      {t('admin.servers.edit')}
                    </Button>
                    {confirmDel === ep.id ? (
                      <Button variant="outline" size="sm" onClick={() => void deleteEntity(ep.id, false)} disabled={busy}>
                        {t('admin.servers.confirmDelete')}
                      </Button>
                    ) : (
                      <Button variant="ghost" size="sm" onClick={() => setConfirmDel(ep.id)}>
                        <Trash2 className="h-3.5 w-3.5 text-crit" />
                      </Button>
                    )}
                  </div>
                </TableCell>
              </TableRow>
              {/* Plan 73 (retours utilisateur) — topologie DÉTAILLÉE sous le
                  cluster : UNE SOUS-LIGNE PAR NŒUD (même contenu que le
                  formulaire d'édition) : name — site / bâtiment / salle (+ url).
                  Badge « obsolète » si le nœud est déclaré mais absent du
                  cluster réel (signalé par topologysync — retrait via Éditer). */}
              {(ep.topology?.nodes ?? []).map((n) => {
                const obsolete = (ep.obsoleteNodes ?? []).includes(n.name);
                return (
                  <TableRow key={`${ep.id}-topo-${n.name}`} className="border-t-0 bg-secondary/20 hover:bg-secondary/20">
                    {/* Cellule vide = colonne Id : le nœud s'aligne SOUS la colonne Nom
                        (retour utilisateur — « en dessous du nom du cluster »). */}
                    <TableCell className="py-0.5" />
                    <TableCell colSpan={7} className="py-0.5">
                      <span className="font-mono text-[11px] text-muted-foreground">
                        {n.name} — {n.site} / {n.batiment} / {n.salle}
                        {n.url ? ` · ${n.url}` : ''}
                      </span>
                      {obsolete && (
                        <Badge tone="warn" className="ml-2">
                          {t('admin.servers.obsoleteNode')}
                        </Badge>
                      )}
                    </TableCell>
                  </TableRow>
                );
              })}
              </>
            ))}
          </TableBody>
        </Table>
      </section>

      {/* --- Formulaire endpoint --- */}
      {epForm && (
        <section className="space-y-3 rounded-xl border p-3">
          <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            {epForm.editing ? t('admin.servers.editEp', { id: epForm.id }) : t('admin.servers.add')}
          </h4>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
            <label className="space-y-1 text-[11px]">
              <span className="text-muted-foreground">{t('admin.servers.id')}</span>
              <Input className={field} value={epForm.id} disabled={epForm.editing} onChange={(e) => setEpForm({ ...epForm, id: e.target.value })} />
            </label>
            <label className="space-y-1 text-[11px]">
              <span className="text-muted-foreground">{t('admin.servers.name')}</span>
              <Input className={field} value={epForm.name} onChange={(e) => setEpForm({ ...epForm, name: e.target.value })} />
            </label>
            <label className="space-y-1 text-[11px]">
              <span className="text-muted-foreground">URL API PVE</span>
              <Input className={field} value={epForm.url} placeholder="https://host:8006" onChange={(e) => setEpForm({ ...epForm, url: e.target.value })} />
            </label>
            <label className="space-y-1 text-[11px]">
              <span className="text-muted-foreground">{t('admin.servers.user')}</span>
              <Input className={field} value={epForm.user} onChange={(e) => setEpForm({ ...epForm, user: e.target.value })} />
            </label>
            <label className="space-y-1 text-[11px]">
              <span className="text-muted-foreground">tokenId</span>
              <Input className={field} value={epForm.tokenId} onChange={(e) => setEpForm({ ...epForm, tokenId: e.target.value })} />
            </label>
            <label className="space-y-1 text-[11px]">
              <span className="text-muted-foreground">tokenValue</span>
              <Input
                className={field}
                type="password"
                value={epForm.tokenValue}
                placeholder={epForm.editing ? t('admin.servers.tokenKeep') : t('admin.servers.tokenRequired')}
                onChange={(e) => setEpForm({ ...epForm, tokenValue: e.target.value })}
              />
            </label>
            <label className="space-y-1 text-[11px]">
              <span className="text-muted-foreground">{t('admin.servers.env')}</span>
              <Input className={field} value={epForm.env} placeholder="prod / lab" onChange={(e) => setEpForm({ ...epForm, env: e.target.value })} />
            </label>
            <label className="space-y-1 text-[11px]">
              <span className="text-muted-foreground">caFile</span>
              <Input className={field} value={epForm.caFile} placeholder="certs/cluster-ca.pem (optionnel)" onChange={(e) => setEpForm({ ...epForm, caFile: e.target.value })} />
            </label>
          </div>

          {/* Topologie */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-medium text-muted-foreground">{t('admin.servers.topology')}</span>
              <div className="flex items-center gap-1">
                {epForm.editing && (
                  <Button variant="outline" size="sm" onClick={() => void probeTopo()} disabled={busy}>
                    <Zap className="h-3.5 w-3.5" /> {t('admin.servers.probeTopo')}
                  </Button>
                )}
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setEpForm({ ...epForm, topo: [...epForm.topo, { name: '', site: 'SITE_A_CHANGER', batiment: 'BATIMENT_A_CHANGER', salle: 'SALLE_A_CHANGER' }] })}
                >
                  <Plus className="h-3.5 w-3.5" /> {t('admin.servers.addNode')}
                </Button>
              </div>
            </div>
            {topoMsg && <p className="text-[11px] text-muted-foreground">{topoMsg}</p>}
            {epForm.topo.map((n, i) => (
              <div key={i} className="grid grid-cols-2 gap-1 sm:grid-cols-6">
                <Input className={field} value={n.name} placeholder="name" onChange={(e) => { const topo = [...epForm.topo]; topo[i] = { ...n, name: e.target.value }; setEpForm({ ...epForm, topo }); }} />
                <Input className={field} value={n.url ?? ''} placeholder="url (opt.)" onChange={(e) => { const topo = [...epForm.topo]; topo[i] = { ...n, url: e.target.value || undefined }; setEpForm({ ...epForm, topo }); }} />
                <Input className={field} value={n.site} placeholder="site" onChange={(e) => { const topo = [...epForm.topo]; topo[i] = { ...n, site: e.target.value }; setEpForm({ ...epForm, topo }); }} />
                <Input className={field} value={n.batiment} placeholder="bâtiment" onChange={(e) => { const topo = [...epForm.topo]; topo[i] = { ...n, batiment: e.target.value }; setEpForm({ ...epForm, topo }); }} />
                <Input className={field} value={n.salle} placeholder="salle" onChange={(e) => { const topo = [...epForm.topo]; topo[i] = { ...n, salle: e.target.value }; setEpForm({ ...epForm, topo }); }} />
                <Button variant="ghost" size="sm" onClick={() => { const topo = epForm.topo.filter((_, j) => j !== i); setEpForm({ ...epForm, topo }); }}>
                  <Trash2 className="h-3.5 w-3.5 text-crit" />
                </Button>
              </div>
            ))}
          </div>

          {probe && (
            <p className={`text-xs ${probe.ok ? 'text-ok' : 'text-crit'}`}>
              {probe.ok
                ? t('admin.servers.probeOk', { version: probe.version ?? '?', nodes: probe.nodeCount ?? 0 })
                : t('admin.servers.probeFail', { msg: probe.error ?? '?' })}
            </p>
          )}
          {epForm.editing && epForm.tokenValue.trim() === '' && (
            <p className="text-[11px] text-muted-foreground">{t('admin.servers.probeNeedsToken')}</p>
          )}

          <div className="flex items-center gap-2">
            <Button variant="outline" size="md" onClick={() => void saveEp()} disabled={busy}>
              <Save className="h-3.5 w-3.5" /> {busy ? '…' : t('admin.servers.save')}
            </Button>
            <Button
              variant="outline"
              size="md"
              onClick={() => void testEp()}
              disabled={busy || epForm.tokenValue.trim() === ''}
            >
              <Zap className="h-3.5 w-3.5" /> {t('admin.servers.test')}
            </Button>
            <Button variant="ghost" size="md" onClick={() => { setEpForm(null); setProbe(null); }}>
              {t('admin.servers.cancel')}
            </Button>
          </div>
        </section>
      )}

      {/* --- PBS --- */}
      <section className="space-y-2">
        <div className="flex items-center justify-between">
          <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t('admin.servers.pbsSection')}</h4>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              setPbsForm({ ...EMPTY_PBS });
              setEpForm(null);
            }}
          >
            <Plus className="h-3.5 w-3.5" /> {t('admin.servers.add')}
          </Button>
        </div>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t('admin.servers.id')}</TableHead>
              <TableHead>{t('admin.servers.name')}</TableHead>
              <TableHead>URL</TableHead>
              <TableHead>apiId</TableHead>
              <TableHead>{t('admin.servers.servesCol')}</TableHead>
              <TableHead>{t('admin.servers.sharesCol')}</TableHead>
              <TableHead>{t('admin.servers.token')}</TableHead>
              <TableHead />
            </TableRow>
          </TableHeader>
          <TableBody>
            {(data?.pbs ?? []).map((p) => (
              <TableRow key={p.id}>
                <TableCell className="font-mono text-xs">{p.id}</TableCell>
                <TableCell className="text-xs">{p.name}</TableCell>
                <TableCell className="max-w-56 break-all font-mono text-xs">{p.url}</TableCell>
                <TableCell className="font-mono text-xs">{p.apiId}</TableCell>
                <TableCell className="text-xs">{(p.serves ?? []).join(', ') || '—'}</TableCell>
                <TableCell className="text-xs">
                  {Object.keys(p.shares ?? {}).length > 0
                    ? Object.entries(p.shares ?? {}).map(([k, v]) => `${k}: ${v}%`).join(', ')
                    : '—'}
                </TableCell>
                <TableCell>
                  <Badge tone={p.hasToken ? 'ok' : 'warn'}>{p.hasToken ? t('admin.servers.tokenSet') : t('admin.servers.tokenMissing')}</Badge>
                </TableCell>
                <TableCell>
                  <div className="flex items-center gap-1">
                    <Button variant="ghost" size="sm" onClick={() => startEditPbs(p)}>
                      {t('admin.servers.edit')}
                    </Button>
                    {confirmDel === `pbs:${p.id}` ? (
                      <Button variant="outline" size="sm" onClick={() => void deleteEntity(p.id, true)} disabled={busy}>
                        {t('admin.servers.confirmDelete')}
                      </Button>
                    ) : (
                      <Button variant="ghost" size="sm" onClick={() => setConfirmDel(`pbs:${p.id}`)}>
                        <Trash2 className="h-3.5 w-3.5 text-crit" />
                      </Button>
                    )}
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </section>

      {/* --- Formulaire PBS --- */}
      {pbsForm && (
        <section className="space-y-3 rounded-xl border p-3">
          <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            {pbsForm.editing ? t('admin.servers.editPbs', { id: pbsForm.id }) : t('admin.servers.add')}
          </h4>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <label className="space-y-1 text-[11px]">
              <span className="text-muted-foreground">{t('admin.servers.id')}</span>
              <Input className={field} value={pbsForm.id} disabled={pbsForm.editing} onChange={(e) => setPbsForm({ ...pbsForm, id: e.target.value })} />
            </label>
            <label className="space-y-1 text-[11px]">
              <span className="text-muted-foreground">{t('admin.servers.name')}</span>
              <Input className={field} value={pbsForm.name} onChange={(e) => setPbsForm({ ...pbsForm, name: e.target.value })} />
            </label>
            <label className="space-y-1 text-[11px]">
              <span className="text-muted-foreground">URL</span>
              <Input className={field} value={pbsForm.url} placeholder="https://pbs:8007" onChange={(e) => setPbsForm({ ...pbsForm, url: e.target.value })} />
            </label>
            <label className="space-y-1 text-[11px]">
              <span className="text-muted-foreground">apiId</span>
              <Input className={field} value={pbsForm.apiId} placeholder="prox4u@pbs!prox4u" onChange={(e) => setPbsForm({ ...pbsForm, apiId: e.target.value })} />
            </label>
            <label className="space-y-1 text-[11px]">
              <span className="text-muted-foreground">apiToken</span>
              <Input
                className={field}
                type="password"
                value={pbsForm.apiToken}
                placeholder={pbsForm.editing ? t('admin.servers.tokenKeep') : t('admin.servers.tokenRequired')}
                onChange={(e) => setPbsForm({ ...pbsForm, apiToken: e.target.value })}
              />
            </label>
          </div>
          <div className="space-y-1">
            <span className="text-[11px] font-medium text-muted-foreground">{t('admin.servers.serves')}</span>
            <div className="flex flex-wrap gap-2">
              {(data?.endpoints ?? []).map((ep) => (
                <label key={ep.id} className="flex items-center gap-1 text-[11px]">
                  <input
                    type="checkbox"
                    checked={pbsForm.serves.includes(ep.id)}
                    onChange={(e) => {
                      const serves = e.target.checked ? [...pbsForm.serves, ep.id] : pbsForm.serves.filter((s) => s !== ep.id);
                      const shares = { ...pbsForm.shares };
                      if (!e.target.checked) delete shares[ep.id];
                      setPbsForm({ ...pbsForm, serves, shares });
                    }}
                  />
                  {ep.id}
                  {pbsForm.serves.includes(ep.id) && (
                    <Input
                      className="w-16 rounded-md border bg-background px-1 py-0.5 text-[11px]"
                      type="number"
                      min={0}
                      max={100}
                      value={pbsForm.shares[ep.id] ?? ''}
                      placeholder="%"
                      onChange={(e) => setPbsForm({ ...pbsForm, shares: { ...pbsForm.shares, [ep.id]: e.target.value } })}
                    />
                  )}
                </label>
              ))}
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="md" onClick={() => void savePbs()} disabled={busy}>
              <Save className="h-3.5 w-3.5" /> {busy ? '…' : t('admin.servers.save')}
            </Button>
            <Button variant="ghost" size="md" onClick={() => setPbsForm(null)}>
              {t('admin.servers.cancel')}
            </Button>
          </div>
        </section>
      )}

      <p className="text-[11px] text-muted-foreground">{t('admin.servers.auditNote')}</p>
    </div>
  );
}