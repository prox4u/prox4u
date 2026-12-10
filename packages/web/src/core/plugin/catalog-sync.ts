import { authApi } from '../../lib/auth-api';
import { registry } from './registry';

/**
 * Synchronise le catalogue des modules côté serveur avec les versions de
 * plugins enregistrées dans le registry (le serveur ne connaît pas les
 * versions — seul le web le sait). Idempotent : `created > 0` signifie que de
 * nouvelles entrées (état hérité de la famille) ont été créées → relancer un
 * /me pour rafraîchir la visibilité.
 *
 * Route réservée aux admins (`/api/admin/catalog-sync`, audit sécurité
 * 2026-12-05 item 2) : le 403 non-admin est avalé par les appelants — les
 * nouvelles versions sont provisionnées au prochain boot/login d'un admin.
 */
export function syncModuleCatalog(): Promise<{ ok: boolean; created: number }> {
  return authApi.catalogSync(registry.list().map((p) => p.manifest.id));
}
