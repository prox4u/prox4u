import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { EndpointSnapshot, NodeHealth, NodeTrendRow, NodeTrendsResponse } from '@prox4u/shared';
import { lastTrendValue, usageSeverity } from '@prox4u/shared';
import { Badge } from '../../../components/ui/badge';
import { Sparkline } from '../../../components/ui/sparkline';
import { Table, TableBody, TableCell, TableHead, TableHeader } from '../../../components/ui/table';
import { fetchNodeTrends } from '../../../core/api/apiClient';
import { useOvercommitConfig } from '../../../core/data/use-endpoint';
import { NodeHaBadge, NodeMaintenanceIcon } from './node-state-badges';

interface MatrixRow {
  ep: EndpointSnapshot;
  node: NodeHealth;
  vmsRunning: number;
  vmsTotal: number;
  /** true = première ligne du cluster (affiche le nom du cluster, sinon cellule vide). */
  firstOfCluster: boolean;
}

/**
 * #63 — cellule « Tendance 7 j » : deux sparklines CPU (gauche) / RAM (droite),
 * teintées usageSeverity de la DERNIÈRE valeur connue (cohérent avec les
 * cellules %), tooltip avec les dernières valeurs. Sans données → « — ».
 */
function TrendCell({ row }: { row: NodeTrendRow | undefined }) {
  const config = useOvercommitConfig();
  if (!row) return <span className="text-muted-foreground">—</span>;
  const cpu = lastTrendValue(row.points, 'cpu');
  const ram = lastTrendValue(row.points, 'ram');
  if (cpu == null && ram == null) return <span className="text-muted-foreground">—</span>;
  const toneCls = (v: number | null) => {
    if (v == null) return 'text-muted-foreground';
    const tone = usageSeverity(v, config);
    return tone === 'crit' ? 'text-crit' : tone === 'warn' ? 'text-warn' : 'text-ok';
  };
  const fmt = (v: number | null) => (v == null ? '—' : `${v.toFixed(0)} %`);
  return (
    <span className="inline-flex items-center gap-2 whitespace-nowrap">
      <span className={toneCls(cpu)} title={`CPU — ${fmt(cpu)}`}>
        <Sparkline values={row.points.map((p) => p.cpu)} ariaLabel="CPU" />
      </span>
      <span className={toneCls(ram)} title={`RAM — ${fmt(ram)}`}>
        <Sparkline values={row.points.map((p) => p.ram)} ariaLabel="RAM" />
      </span>
    </span>
  );
}

/**
 * Vue d'ensemble — matrice nœuds tous clusters : une ligne par nœud, groupés
 * par cluster, usage courant (CPU / RAM / disque) teinté selon les seuils
 * d'usage d'overcommit.json, VMs en marche/total, sparklines « Tendance 7 j »
 * (CPU/RAM, piste G4 GitHub #63), clic → page nœud.
 * Source : snapshot WS (NodeHealth + VmSummary) + GET /api/node-trends
 * (fetch interne montage + refresh 5 min — la carte reste autonome dans la
 * grille personnalisable ; cache serveur 5 min → recharge bon marché).
 * Nœud hors ligne : badge crit + cellules « — » (jamais de valeur inventée) ;
 * tendances indisponibles (API/agent en échec) : « — » aussi.
 */
export function NodeMatrixBody({ eps }: { eps: EndpointSnapshot[] }) {
  const { t } = useTranslation();
  const config = useOvercommitConfig();

  // #63 — tendances 7 j (CPU/RAM par nœud) : montage + refresh 5 min, repli
  // silencieux (offline → « — », jamais de blocage de la carte).
  const [trends, setTrends] = useState<NodeTrendsResponse | null>(null);
  useEffect(() => {
    let alive = true;
    const load = () => {
      fetchNodeTrends()
        .then((r) => {
          if (alive) setTrends(r);
        })
        .catch(() => {
          if (alive) setTrends(null);
        });
    };
    load();
    const id = setInterval(load, 5 * 60 * 1000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, []);

  const rows = useMemo<MatrixRow[]>(() => {
    const out: MatrixRow[] = [];
    let lastClusterId: string | null = null;
    // Regroupement par IDENTIFIANT d'endpoint (OVW-A3) — deux clusters peuvent
    // porter le même nom (renommage, duplication) : comparer les noms fusionnait
    // à tort deux groupes (l'en-tête « premier du cluster » manquait ou doublonnait).
    for (const ep of [...eps].sort((a, b) => a.name.localeCompare(b.name))) {
      const snap = ep.snapshot;
      if (!snap) continue;
      for (const node of [...snap.nodes].sort((a, b) => a.node.localeCompare(b.node))) {
        const vms = snap.vms.filter((v) => v.node === node.node);
        out.push({
          ep,
          node,
          vmsRunning: vms.filter((v) => v.status === 'running').length,
          vmsTotal: vms.length,
          firstOfCluster: ep.id !== lastClusterId,
        });
        lastClusterId = ep.id;
      }
    }
    return out;
  }, [eps]);

  const pctCell = (pct: number | null) => {
    if (pct === null) return <span className="text-muted-foreground">—</span>;
    const tone = usageSeverity(pct, config);
    const color = tone === 'crit' ? 'text-crit' : tone === 'warn' ? 'text-warn' : 'text-ok';
    return <span className={`tabular-nums ${color}`}>{pct.toFixed(0)} %</span>;
  };
  const dash = <span className="text-muted-foreground">—</span>;

  if (rows.length === 0) {
    return <div className="flex h-full items-center justify-center px-4 text-center text-xs text-muted-foreground">{t('overview.nodesMatrix.none')}</div>;
  }

  return (
    <div className="h-full overflow-y-auto">
      <Table>
        <TableHeader>
          <tr>
            <TableHead>{t('overview.cluster')}</TableHead>
            <TableHead>{t('topbar.nodes')}</TableHead>
            <TableHead>{t('common.state')}</TableHead>
            <TableHead>CPU</TableHead>
            <TableHead>RAM</TableHead>
            <TableHead>{t('metrics.disk')}</TableHead>
            <TableHead>VMs</TableHead>
            <TableHead>{t('overview.nodesMatrix.trend')}</TableHead>
          </tr>
        </TableHeader>
        <TableBody>
          {rows.map(({ ep, node, vmsRunning, vmsTotal, firstOfCluster }) => (
            <tr key={`${ep.id}-${node.node}`}>
              <TableCell className="whitespace-nowrap text-muted-foreground">{firstOfCluster ? ep.name : ''}</TableCell>
              <TableCell>
                <span className="inline-flex items-center gap-1.5">
                  <Link
                    to={`/e/${encodeURIComponent(ep.id)}/n/${encodeURIComponent(node.node)}`}
                    className="font-medium hover:text-primary hover:underline"
                  >
                    {node.node}
                  </Link>
                  <NodeMaintenanceIcon node={node} />
                  <NodeHaBadge node={node} />
                </span>
              </TableCell>
              <TableCell>
                {node.online ? (
                  <span className="whitespace-nowrap text-ok">
                    ● {t('nodes.online')}
                  </span>
                ) : (
                  <Badge tone="crit">{t('nodes.offline')}</Badge>
                )}
              </TableCell>
              <TableCell>{node.online ? pctCell(node.cpuPct) : dash}</TableCell>
              <TableCell>{node.online ? pctCell(node.ramPct) : dash}</TableCell>
              <TableCell>{node.online ? pctCell(node.diskPct) : dash}</TableCell>
              <TableCell className="tabular-nums">{node.online ? `${vmsRunning}/${vmsTotal}` : dash}</TableCell>
              <TableCell>{node.online ? <TrendCell row={trends?.rows.find((r) => r.endpoint === ep.id && r.node === node.node)} /> : dash}</TableCell>
            </tr>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}
