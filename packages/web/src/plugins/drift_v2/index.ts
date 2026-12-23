import { FileDiff } from 'lucide-react';
import type { Plugin } from '../../core/plugin/types';
import { DriftPage } from './pages/drift';

/**
 * Plugin Dérive de configuration v2 — DRF-B (plan 32, phase 4) : page
 * `drift_v2` au-dessus du moteur DRF-A (plan 29, inchangé) — état dans l'URL
 * (`?ep/cat/q/sev/view`), recherche chemin/valeurs, tri accessible
 * (`SortableHead`), pagination, **vue par objet** (regroupements repliables
 * avec liens VM/Stockage), **avant/après côte à côte** (JSON mis en forme),
 * export CSV/JSON de la vue filtrée (`lib/download.ts`), confirmation de
 * référence avec nom + décompte, âge de la référence / du dernier instantané.
 *
 * La gravité des écarts (`driftSeverity`, règles par défaut) est introduite ici
 * (tri/filtre/badge) — la surcharge `drift.json` et la métrique d'alarme
 * arrivent au DRF-C.
 *
 * Convention de versionnement : v1 (`drift`) intacte en rollback (`?v=drift`).
 */
export const driftPluginV2: Plugin = {
  manifest: {
    id: 'drift_v2',
    name: 'Dérive de configuration',
    version: '2.0.0',
    routes: [
      { path: '/drift', element: DriftPage },
    ],
    menu: [
      { id: 'drift', to: '/drift', labelKey: 'nav.drift', icon: FileDiff, order: 70 },
    ],
  },
  init(ctx) {
    ctx.logger.info('drift_v2 prêt — 1 route + 1 entrée de menu exposées au host (DRF-B : URL, vue objet, avant/après, exports)');
  },
};