import { useTranslation } from 'react-i18next';
import { Wrench } from 'lucide-react';
import type { NodeHealth } from '@prox4u/shared';
import { isNodeInMaintenance } from '@prox4u/shared';
import { Badge } from '../../../components/ui/badge';

/**
 * Badges d'état d'un nœud — convention Proxmox :
 *  - clé à molette BLEUE = nœud en mode maintenance (icône native de l'UI PVE
 *    pour le mode maintenance nœud, patch fix #6144 — état CRM/LRM) ;
 *  - badge « HA » = nœud géré par le HA manager (infobulle : état CRM + LRM).
 * Partagés par les trois listes de nœuds : arbre sidebar, matrice vue d'ensemble,
 * table « Santé des nœuds ». Rien ne s'affiche si l'état HA est inconnu.
 */
export function NodeMaintenanceIcon({ node, className = 'h-3.5 w-3.5' }: { node: NodeHealth; className?: string }) {
  const { t } = useTranslation();
  if (!isNodeInMaintenance(node)) return null;
  return (
    <span
      className="inline-flex shrink-0 items-center text-primary"
      title={t('nodes.maintenance.tip')}
      aria-label={t('nodes.maintenance')}
    >
      <Wrench className={className} aria-hidden />
    </span>
  );
}

export function NodeHaBadge({ node }: { node: NodeHealth }) {
  const { t } = useTranslation();
  const ha = node.ha;
  // HA manager joignable mais AUCUN nœud membre (HA désactivé / non armé) :
  // badge neutre — la vérification a eu lieu, l'absence est intentionnelle.
  if (ha?.off) {
    return (
      <Badge tone="default" className="shrink-0 px-1.5 py-0 text-[10px] text-muted-foreground" title={t('nodes.haOff.tip')}>
        {t('nodes.haOff')}
      </Badge>
    );
  }
  if (!ha?.managed) return null;
  return (
    <Badge
      tone="default"
      className="shrink-0 px-1.5 py-0 text-[10px]"
      title={t('nodes.ha.tip', { crm: ha.crmState ?? '—', lrm: ha.lrmState ?? '—' })}
    >
      {t('nodes.ha')}
    </Badge>
  );
}