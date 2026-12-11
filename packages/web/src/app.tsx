import { useEffect } from 'react';
import { BrowserRouter, Navigate, Outlet, Route, Routes } from 'react-router-dom';
import { parsePluginVersion } from '@prox4u/shared';
import { Sidebar } from './components/layout/sidebar';
import { Topbar } from './components/layout/topbar';
import { AnnouncementsBanner } from './components/layout/announcements-banner';
import { ModuleRoute, ProtectedRoute } from './components/auth/protected-route';
import { useSnapshotStream } from './core/data/use-snapshot-stream';
import { FEATURES } from './core/config/features';
import { registry } from './core/plugin/registry';
import { syncModuleCatalog } from './core/plugin/catalog-sync';
import { ModuleDisabled } from './core/ui/ModuleDisabled';
import { VersionSwitch, type VersionRef } from './core/ui/VersionSwitch';
import { LoginPage } from './pages/login';
import { StatusPage } from './pages/status';
import { ProfilePage } from './pages/profile';
import { AdminPage } from './pages/admin';
import { useAuth } from './store/auth';
import { useUserConfig } from './store/user-config';

/**
 * Arborescence de routes :
 * - /login : public (page de connexion) ;
 * - /status : PUBLIC (status page — piste H3 #58, accès par clé en query
 *   param, hors session et hors AppShell) ;
 * - le reste est protégé par session (ProtectedRoute) ; mustChangePassword
 *   force /profile?tab=password avant tout accès.
 * - chaque famille de plugin a son ModuleRoute (visibilité = autorisés ∩ préférences).
 * - /admin exige le rôle admin.
 */
export default function App() {
  const refresh = useAuth((s) => s.refresh);
  // Ids de versions EXACTS visibles (autorisées ∩ sélection profil) : seules ces
  // versions sont rendues sur les routes partagées (cohérence menu/URL).
  const visibleVersionIds = useAuth((s) => s.visibleVersionIds);

  // Hydratation de la session au boot (cookie httpOnly → GET /api/auth/me) +
  // synchronisation du catalogue serveur avec les versions enregistrées.
  useEffect(() => {
    void refresh();
    void syncModuleCatalog()
      .then((r) => {
        if (r.created > 0) void refresh(); // nouvelles entrées → re-hydrater
      })
      .catch(() => {}); // pas de session (page /login) ou non-admin (403) → sans objet
  }, [refresh]);

  // Personnalisation d'interface par utilisateur : chargement de la config
  // (GET /api/user-config) APRÈS l'auth (boot, connexion), réinitialisation
  // de l'état local à la déconnexion (la config n'appartient plus à cet user).
  const authStatus = useAuth((s) => s.status);
  const userId = useAuth((s) => s.user?.id);
  const loadUserConfig = useUserConfig((s) => s.load);
  const invalidateUserConfig = useUserConfig((s) => s.invalidate);
  useEffect(() => {
    if (authStatus === 'authed' && userId) {
      void loadUserConfig();
    } else {
      invalidateUserConfig();
    }
  }, [authStatus, userId, loadUserConfig, invalidateUserConfig]);

  // Routes des plugins initialisés (toutes versions), groupées par famille
  // (ModuleRoute de visibilité). Si plusieurs versions partagent un chemin,
  // la route est un VersionSwitch : ?v=<id de plugin> choisit la version
  // (défaut = la version active de la famille).
  const families = new Map<string, Array<{ path: string; versions: VersionRef[] }>>();
  for (const p of registry.initialized()) {
    const family = parsePluginVersion(p.manifest.id).family;
    const list = families.get(family) ?? [];
    for (const r of p.manifest.routes ?? []) {
      const existing = list.find((x) => x.path === r.path);
      if (existing) existing.versions.push({ id: p.manifest.id, element: r.element });
      else list.push({ path: r.path, versions: [{ id: p.manifest.id, element: r.element }] });
    }
    families.set(family, list);
  }

  return (
    <BrowserRouter>
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="/status" element={<StatusPage />} />
        <Route element={<ProtectedRoute />}>
          <Route element={<AppShell />}>
            {/*
             * Routes de repli : un module dont le plugin est désactivé par feature
             * flag (disjoncteur) affiche ModuleDisabled au lieu d'une route morte.
             */}
            {!FEATURES.USE_PLUGIN_HYPERVISION && (
              <>
                <Route path="/" element={<ModuleDisabled module="hypervision" flag="VITE_USE_PLUGIN_HYPERVISION" />} />
                <Route path="/e/:endpointId" element={<ModuleDisabled module="hypervision" flag="VITE_USE_PLUGIN_HYPERVISION" />} />
                <Route path="/e/:endpointId/n/:nodeId" element={<ModuleDisabled module="hypervision" flag="VITE_USE_PLUGIN_HYPERVISION" />} />
              </>
            )}
            {!FEATURES.USE_PLUGIN_NETWORK && <Route path="/topology" element={<ModuleDisabled module="network" flag="VITE_USE_PLUGIN_NETWORK" />} />}
            {!FEATURES.USE_PLUGIN_STORAGE && <Route path="/storage" element={<ModuleDisabled module="storage" flag="VITE_USE_PLUGIN_STORAGE" />} />}
            {!FEATURES.USE_PLUGIN_VM_VIEW && <Route path="/vms" element={<ModuleDisabled module="vm-view" flag="VITE_USE_PLUGIN_VM_VIEW" />} />}
            {!FEATURES.USE_PLUGIN_PROXMOX_INVENTORY && <Route path="/proxmox-inventory" element={<ModuleDisabled module="proxmox-inventory" flag="VITE_USE_PLUGIN_PROXMOX_INVENTORY" />} />}
            {!FEATURES.USE_PLUGIN_CENTREON_NSCA && (
              <>
                <Route path="/alarms" element={<ModuleDisabled module="centreon-nsca" flag="VITE_USE_PLUGIN_CENTREON_NSCA" />} />
                <Route path="/alarms/new" element={<ModuleDisabled module="centreon-nsca" flag="VITE_USE_PLUGIN_CENTREON_NSCA" />} />
                <Route path="/alarms/edit/:id" element={<ModuleDisabled module="centreon-nsca" flag="VITE_USE_PLUGIN_CENTREON_NSCA" />} />
              </>
            )}
            {!FEATURES.USE_PLUGIN_DOCS && (
              <>
                <Route path="/docs" element={<ModuleDisabled module="docs" flag="VITE_USE_PLUGIN_DOCS" />} />
                <Route path="/docs/:moduleId" element={<ModuleDisabled module="docs" flag="VITE_USE_PLUGIN_DOCS" />} />
              </>
            )}

            {/* Routes des plugins, par famille (visibilité par utilisateur). */}
            {[...families.entries()].map(([family, routes]) => {
              const canonicalId = registry
                .active()
                .find((p) => parsePluginVersion(p.manifest.id).family === family)?.manifest.id;
              return (
                <Route key={family} element={<ModuleRoute moduleId={family} />}>
                  {routes.map((r) => {
                    // Seules les versions VISIBLES pour l'utilisateur (autorisées ∩
                    // sélection profil) sont rendues : « sélectionner la V1 et non la
                    // v2 » → /vms sert la v1, même si la canonique (la plus récente)
                    // est la v2. Aucune version visible → ModuleRoute a déjà redirigé
                    // vers /profile (visibleModuleIds = familles des versions visibles).
                    const visible = r.versions.filter((v) => visibleVersionIds.includes(v.id));
                    const versions = visible.length > 0 ? visible : r.versions;
                    if (versions.length > 1) {
                      // Version par défaut : la canonique si sélectionnée, sinon la première.
                      const activeId = versions.find((v) => v.id === canonicalId)?.id ?? versions[0].id;
                      return <Route key={r.path} path={r.path} element={<VersionSwitch versions={versions} activeId={activeId} />} />;
                    }
                    const El = versions[0].element;
                    return <Route key={r.path} path={r.path} element={<El />} />;
                  })}
                </Route>
              );
            })}

            {/* Profil (tous les rôles) */}
            <Route path="/profile" element={<ProfilePage />} />

            {/* Administration (rôle admin) */}
            <Route element={<ProtectedRoute role="admin" />}>
              <Route path="/admin" element={<AdminPage />} />
            </Route>

            <Route path="*" element={<Navigate to="/" replace />} />
          </Route>
        </Route>
      </Routes>
    </BrowserRouter>
  );
}

/** Coquille de l'app (sidebar + topbar + flux WS) — rendue seulement si connecté. */
function AppShell() {
  useSnapshotStream();

  return (
    <div className="flex h-screen overflow-hidden print:h-auto print:overflow-visible">
      <Sidebar />
      <div className="flex min-w-0 flex-1 flex-col print:h-auto print:overflow-visible">
        <Topbar />
        {/* Bannières in-app (annonces admin — piste G8) : entre la topbar et le contenu. */}
        <AnnouncementsBanner />
        <main className="flex-1 overflow-y-auto print:overflow-visible">
          <div className="mx-auto max-w-[1400px] px-4 py-6">
            <Outlet />
          </div>
        </main>
      </div>
    </div>
  );
}
