import type { FastifyInstance } from 'fastify';
import {
  DRIFT_CATEGORIES,
  DRIFT_COMPARE_CATEGORIES,
  DRIFT_COMPARE_DEFAULT_IGNORE,
  DRIFT_MAX_COMPARE_IGNORE,
  DRIFT_MAX_SNAPSHOTS,
  driftCompareClusters,
  driftCountByCategory,
  driftDiffSnapshots,
  driftFilterExcluded,
  driftSeverity,
  type DriftSnapshot,
} from '@prox4u/shared';
import { DRIFT_TEMPLATE_NAME_RE } from '../../core/config-drift-store.js';
import type { AppContext, Poller } from '../../core/poller.js';

/** DRF-C/C1 — bornes de la route d'acceptation (défense en profondeur ; la
 *  logique pure est dans shared `driftApplyToBaseline`). */
const DRIFT_ACCEPT_MAX_PATHS = 500;
const DRIFT_ACCEPT_MAX_COMMENT = 500;

/**
 * Module Dérive de configuration (piste D1, GitHub #50) :
 * - GET  /api/config-drift[?endpoint=]      (session) — état + diffs bornés
 *   d'un endpoint, ou résumé par endpoint (KPIs page /drift) ; `diffTotal`
 *   (D6-lite, plan 29) = total PRÉ-troncature du journal ; `exclusions`
 *   (DRF-C/C2) = motifs actifs de drift.json (info UI) ; DRF-D1 (plan 52) —
 *   le résumé est ENRICHI add-only par endpoint : `severityCounts`
 *   (crit/medium/low, sur le journal borné), `diffTotal`, `partial`,
 *   `baselineAgeSec`, `lastEventAt` (vue « Tous les clusters » + widget
 *   overview `drift-summary`) ;
 * - POST /api/admin/config-drift/baseline   (ADMIN uniquement, audit HMAC) —
 *   collecte fraîche + pose en baseline (diffs purgés) ;
 * - POST /api/admin/config-drift/snapshot   (ADMIN uniquement, audit HMAC —
 *   D8-lite, plan 29) — instantané À LA DEMANDE sans toucher la baseline ;
 * - POST /api/admin/config-drift/accept     (ADMIN uniquement, audit HMAC —
 *   DRF-C/C1, plan 33) — acceptation À L'UNITÉ de écarts dans la référence
 *   (`{ endpoint, paths[], comment? }`), journalisée (auteur + commentaire) ;
 * - GET  /api/config-drift/templates        (session — DRF-D3, plan 52) —
 *   liste des modèles de cohérence (MÉTADONNÉES : le snapshot ne sort pas) ;
 * - POST /api/admin/config-drift/templates  (ADMIN, audit HMAC — DRF-D3) —
 *   création `{ name, endpoint }` depuis le snapshot courant ;
 * - DELETE /api/admin/config-drift/templates/:name (ADMIN, audit — DRF-D3) ;
 * - GET  /api/config-drift/compare?model=<epId|tpl:<nom>>&other=<epId>
 *   (session — DRF-D3) — comparaison inter-clusters CALCULÉE CÔTÉ SERVEUR
 *   (les snapshots bruts ne sortent pas de l'API — seuls les diffs sont
 *   renvoyés) ; liste blanche de catégories IMPOSÉE (D4 : dc/firewall/
 *   backup/acl/storage — vm/network/ha jamais comparés) ; `ignore` optionnel
 *   (motifs regex, cumulés au défaut DRIFT_COMPARE_DEFAULT_IGNORE) ;
 * - GET  /api/config-drift/events           (session — DRF-E1, plan 52) —
 *   journal des événements de dérive (`appeared`/`resolved` émis par le tick
 *   poller, `accepted` par la route accept — double écriture avec
 *   DriftAcceptJournal), requête bornée (endpoint/type/période/chemin) ;
 * - GET  /api/config-drift/snapshots        (session — plan 71 DRF-V2/E1) —
 *   métadonnées de l'historique borné N=30 (takenAt) ;
 * - GET  /api/config-drift/history-diff     (session — plan 71) — diff serveur
 *   entre deux snapshots (`from`/`to` = takenAt).
 *
 * Lecture seule côté PVE (décision 2026-12-10) : les seules écritures sont le
 * store local `data/config-drift/<endpointId>.json` + le journal d'acceptations.
 */
export function registerConfigDrift(app: FastifyInstance, ctx: AppContext, poller: Poller): void {
  app.get('/api/config-drift', async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const endpointId = typeof q.endpoint === 'string' && q.endpoint !== '' ? q.endpoint : undefined;
    const fetchedAt = Date.now();
    // DRF-C/C2 — motifs d'exclusion actifs (drift.json, hot-reload) : l'UI peut
    // les afficher (« N exclusions actives ») ; le filtrage des diffs est déjà
    // appliqué côté poller (getEndpointDrift).
    const exclusions = ctx.driftConfig?.getExclusions() ?? [];
    if (endpointId) {
      const st = poller.getEndpointDrift(endpointId);
      reply.send({
        endpointId,
        hasBaseline: st.baseline != null && st.baselineAt != null,
        baselineAt: st.baselineAt,
        lastSnapshotAt: st.lastSnapshotAt,
        diffs: st.diffs,
        /** D6-lite (plan 29) — total des écarts AVANT troncature du journal. */
        diffTotal: st.diffTotal ?? st.diffs.length,
        counts: driftCountByCategory(st.diffs),
        /** D1 (plan 29) — éléments non lus du dernier snapshot (null = complet). */
        partial: st.lastSnapshot?.partial ?? null,
        categories: DRIFT_CATEGORIES,
        exclusions,
        fetchedAt,
      });
      return;
    }
    reply.send({
      endpoints: ctx.endpoints.map((ep) => {
        const st = poller.getEndpointDrift(ep.id);
        // DRF-D1 (plan 52) — enrichissements ADD-ONLY du résumé (vue tous
        // clusters de la page /drift + widget overview `drift-summary`) :
        // compteurs par gravité (sur le journal borné — `diffTotal` reste le
        // total réel), partiel, âge de la référence, dernier événement.
        const severityCounts = { crit: 0, medium: 0, low: 0 };
        let lastEventAt: number | null = null;
        for (const d of st.diffs) {
          severityCounts[driftSeverity(d.path, d.category)]++;
          const t = Math.max(d.firstSeenAt ?? 0, d.lastSeenAt ?? 0);
          if (t > 0 && (lastEventAt == null || t > lastEventAt)) lastEventAt = t;
        }
        return {
          endpointId: ep.id,
          hasBaseline: st.baseline != null && st.baselineAt != null,
          baselineAt: st.baselineAt,
          lastSnapshotAt: st.lastSnapshotAt,
          diffCount: st.diffTotal ?? st.diffs.length,
          severityCounts,
          diffTotal: st.diffTotal ?? st.diffs.length,
          partial: st.lastSnapshot?.partial ?? null,
          baselineAgeSec: st.baselineAt != null ? Math.max(0, Math.floor((fetchedAt - st.baselineAt) / 1000)) : null,
          lastEventAt,
        };
      }),
      categories: DRIFT_CATEGORIES,
      exclusions,
      fetchedAt,
    });
  });

  // --- Plan 71 (DRF-V2/E1) — historique borné N=30 + comparaison deux dates ---

  /**
   * Métadonnées de l'historique (sélecteur UI) — les CATÉGORIES complètes ne
   * sortent JAMAIS (même principe que les modèles DRF-D3). `takenAt` = epoch ms.
   */
  app.get('/api/config-drift/snapshots', async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const endpointId = typeof q.endpoint === 'string' ? q.endpoint.trim() : '';
    const store = ctx.configDrift;
    if (!store) return reply.code(503).send({ error: 'store config-drift non monté' });
    if (endpointId === '') return reply.code(400).send({ error: 'endpoint requis' });
    const st = store.load(endpointId);
    reply.send({
      endpointId,
      snapshots: (st.snapshots ?? []).map((s) => ({ takenAt: s.collectedAt })),
      max: DRIFT_MAX_SNAPSHOTS,
    });
  });

  /**
   * Diff CALCULÉ CÔTÉ SERVEUR entre DEUX snapshots de l'historique
   * (`from`/`to` = `takenAt` epoch ms de la liste — `from` = référence,
   * `to` = courant ; sens « ce qui a changé de from à to »). Exclusions
   * `drift.json` appliquées (cohérent DRF-C/C2). La route `/compare`
   * inter-clusters EXISTANTE est inchangée.
   */
  app.get('/api/config-drift/history-diff', async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const endpointId = typeof q.endpoint === 'string' ? q.endpoint.trim() : '';
    const from = Number(q.from);
    const to = Number(q.to);
    const store = ctx.configDrift;
    if (!store) return reply.code(503).send({ error: 'store config-drift non monté' });
    if (endpointId === '') return reply.code(400).send({ error: 'endpoint requis' });
    if (!Number.isFinite(from) || !Number.isFinite(to)) {
      return reply.code(400).send({ error: 'from/to requis (epoch ms — takenAt de la liste /snapshots)' });
    }
    const st = store.load(endpointId);
    const snaps = st.snapshots ?? [];
    if (snaps.length < 2) {
      return reply.code(422).send({ error: "pas d'historique suffisant pour cet endpoint (≥ 2 snapshots requis)" });
    }
    const a = snaps.find((s) => s.collectedAt === from);
    const b = snaps.find((s) => s.collectedAt === to);
    if (!a || !b) return reply.code(400).send({ error: 'snapshot inconnu — from/to doivent être des takenAt listés par /snapshots' });
    const exclusions = ctx.driftConfig?.getExclusions() ?? [];
    const diffs = driftFilterExcluded(driftDiffSnapshots(a, b), exclusions);
    reply.send({ endpointId, from, to, diffs, counts: driftCountByCategory(diffs), fetchedAt: Date.now() });
  });

  app.post('/api/admin/config-drift/baseline', async (req, reply) => {
    const user = req.authUser;
    if (!user || user.role !== 'admin') return reply.code(403).send({ error: 'admin-only' });
    const body = (req.body ?? {}) as { endpoint?: unknown };
    const endpointId = typeof body.endpoint === 'string' ? body.endpoint.trim() : '';
    if (endpointId === '') return reply.code(400).send({ error: 'endpoint requis' });
    const res = await poller.resetDriftBaseline(endpointId);
    if (!res.ok) return reply.code(422).send(res);
    ctx.auth.audit.append({ id: user.id, username: user.username }, 'config-drift.baseline', endpointId);
    reply.send(res);
  });

  // D8-lite (plan 29) — instantané À LA DEMANDE (le bouton « Vérifier
  // maintenant » UI arrivera avec DRF-B/R9) : snapshot frais SANS toucher la
  // baseline ; sans baseline → auto-posée (message explicite du poller).
  app.post('/api/admin/config-drift/snapshot', async (req, reply) => {
    const user = req.authUser;
    if (!user || user.role !== 'admin') return reply.code(403).send({ error: 'admin-only' });
    const body = (req.body ?? {}) as { endpoint?: unknown };
    const endpointId = typeof body.endpoint === 'string' ? body.endpoint.trim() : '';
    if (endpointId === '') return reply.code(400).send({ error: 'endpoint requis' });
    const res = await poller.takeDriftSnapshot(endpointId);
    if (!res.ok) return reply.code(422).send(res);
    ctx.auth.audit.append({ id: user.id, username: user.username }, 'config-drift.snapshot', endpointId);
    reply.send(res);
  });

  // DRF-C/C1 (plan 33 vague 3 — spec 11 §C) — acceptation À L'UNITÉ : « c'est
  // normal, applique à la référence ». Body `{ endpoint, paths[], comment? }` ;
  // réponse `{ ok, message, applied[], skipped[] }` + audit HMAC + journal
  // « accepté » (auteur + commentaire, rétention bornée).
  app.post('/api/admin/config-drift/accept', async (req, reply) => {
    const user = req.authUser;
    if (!user || user.role !== 'admin') return reply.code(403).send({ error: 'admin-only' });
    const body = (req.body ?? {}) as { endpoint?: unknown; paths?: unknown; comment?: unknown };
    const endpointId = typeof body.endpoint === 'string' ? body.endpoint.trim() : '';
    if (endpointId === '') return reply.code(400).send({ error: 'endpoint requis' });
    // Chemins : chaînes non vides, dédoublonnées, bornées (ordre conservé).
    const paths = Array.isArray(body.paths)
      ? [...new Set(body.paths.filter((p): p is string => typeof p === 'string').map((p) => p.trim()).filter((p) => p !== ''))].slice(0, DRIFT_ACCEPT_MAX_PATHS)
      : [];
    if (paths.length === 0) return reply.code(400).send({ error: 'paths requis (au moins un chemin)' });
    const comment = typeof body.comment === 'string' && body.comment.trim() !== '' ? body.comment.trim().slice(0, DRIFT_ACCEPT_MAX_COMMENT) : null;
    const res = await poller.acceptDriftPaths(endpointId, paths, { id: user.id, username: user.username }, comment);
    if (!res.ok) return reply.code(422).send(res);
    ctx.auth.audit.append(
      { id: user.id, username: user.username },
      'config-drift.accept',
      endpointId,
      { paths: paths.length, applied: res.applied?.length ?? 0, skipped: res.skipped?.length ?? 0, ...(comment ? { comment } : {}) },
    );
    reply.send(res);
  });

  // --- DRF-D3 (plan 52 — spec 11 §D-3) : cohérence inter-clusters

  // Liste des modèles de cohérence (session) — MÉTADONNÉES seules (nom,
  // endpoint d'origine, dates) ; le snapshot du modèle ne sort JAMAIS de
  // l'API (la comparaison est calculée côté serveur, voir /compare).
  app.get('/api/config-drift/templates', async (_req, reply) => {
    const store = ctx.configDrift;
    if (store == null) return reply.code(503).send({ error: 'store config-drift indisponible' });
    reply.send({ templates: store.listTemplates(), fetchedAt: Date.now() });
  });

  // Création d'un modèle depuis le snapshot courant d'un endpoint (ADMIN,
  // audit HMAC). `{ name, endpoint }` — nom borné DRIFT_TEMPLATE_NAME_RE.
  app.post('/api/admin/config-drift/templates', async (req, reply) => {
    const user = req.authUser;
    if (!user || user.role !== 'admin') return reply.code(403).send({ error: 'admin-only' });
    const store = ctx.configDrift;
    if (store == null) return reply.code(503).send({ error: 'store config-drift indisponible' });
    const body = (req.body ?? {}) as { name?: unknown; endpoint?: unknown };
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const endpointId = typeof body.endpoint === 'string' ? body.endpoint.trim() : '';
    if (name === '' || !DRIFT_TEMPLATE_NAME_RE.test(name)) {
      return reply.code(400).send({ error: 'nom invalide (1-64 caractères : lettre/chiffre puis a-zA-Z0-9._-)' });
    }
    if (endpointId === '') return reply.code(400).send({ error: 'endpoint requis' });
    if (!ctx.endpoints.some((e) => e.id === endpointId)) return reply.code(404).send({ error: 'endpoint inconnu' });
    const st = poller.getEndpointDrift(endpointId);
    if (st.lastSnapshot == null) {
      return reply.code(422).send({ ok: false, message: 'pas de snapshot pour cet endpoint — lancez une collecte (« Vérifier maintenant »)' });
    }
    if (!store.saveTemplate({ name, endpointId, createdAt: Date.now(), snapshot: st.lastSnapshot })) {
      return reply.code(500).send({ ok: false, message: 'écriture du modèle impossible' });
    }
    ctx.auth.audit.append({ id: user.id, username: user.username }, 'config-drift.template.create', name, { endpoint: endpointId });
    reply.send({ ok: true, message: `modèle « ${name} » créé depuis ${endpointId}`, name });
  });

  // Suppression d'un modèle (ADMIN, audit HMAC) — 404 si inconnu.
  app.delete('/api/admin/config-drift/templates/:name', async (req, reply) => {
    const user = req.authUser;
    if (!user || user.role !== 'admin') return reply.code(403).send({ error: 'admin-only' });
    const store = ctx.configDrift;
    if (store == null) return reply.code(503).send({ error: 'store config-drift indisponible' });
    const { name } = req.params as { name: string };
    if (!store.deleteTemplate(name)) return reply.code(404).send({ error: 'modèle inconnu' });
    ctx.auth.audit.append({ id: user.id, username: user.username }, 'config-drift.template.delete', name);
    reply.send({ ok: true, message: `modèle « ${name} » supprimé` });
  });

  // Comparaison inter-clusters (session) — calculée CÔTÉ SERVEUR : seuls les
  // DIFFS sortent de l'API (jamais les snapshots bruts). `model` = endpoint id
  // OU `tpl:<nom>` (modèle) ; `other` = endpoint id. Liste blanche D4 imposée
  // (vm/network/ha jamais comparés). `ignore` : paramètre répété OU chaîne
  // séparée par des virgules — CUMULÉ au défaut DRIFT_COMPARE_DEFAULT_IGNORE.
  app.get('/api/config-drift/compare', async (req, reply) => {
    const q = req.query as Record<string, string | string[] | undefined>;
    const model = typeof q.model === 'string' ? q.model.trim() : '';
    const other = typeof q.other === 'string' ? q.other.trim() : '';
    if (model === '' || other === '') return reply.code(400).send({ error: 'model et other requis' });
    const rawIgnore = (Array.isArray(q.ignore) ? q.ignore : typeof q.ignore === 'string' ? [q.ignore] : [])
      .flatMap((s) => String(s).split(','))
      .map((s) => s.trim())
      .filter((s) => s !== '');
    // Défaut + motifs utilisateur (bornés — le plafond est aussi appliqué en shared).
    const ignore = [...DRIFT_COMPARE_DEFAULT_IGNORE, ...rawIgnore].slice(0, DRIFT_MAX_COMPARE_IGNORE);

    // Résolution du MODÈLE : endpoint (snapshot courant) ou modèle `tpl:<nom>`.
    let modelSnapshot: DriftSnapshot | null = null;
    if (model.startsWith('tpl:')) {
      const store = ctx.configDrift;
      if (store == null) return reply.code(503).send({ error: 'store config-drift indisponible' });
      const tplName = model.slice('tpl:'.length);
      if (!DRIFT_TEMPLATE_NAME_RE.test(tplName)) return reply.code(400).send({ error: 'nom de modèle invalide' });
      const tpl = store.loadTemplate(tplName);
      if (tpl == null) return reply.code(404).send({ error: 'modèle inconnu' });
      modelSnapshot = tpl.snapshot;
    } else {
      if (!ctx.endpoints.some((e) => e.id === model)) return reply.code(404).send({ error: 'endpoint inconnu' });
      modelSnapshot = poller.getEndpointDrift(model).lastSnapshot;
      if (modelSnapshot == null) return reply.code(422).send({ error: 'pas de snapshot pour le modèle — lancez une collecte' });
    }
    if (!ctx.endpoints.some((e) => e.id === other)) return reply.code(404).send({ error: 'endpoint inconnu' });
    const otherSnapshot = poller.getEndpointDrift(other).lastSnapshot;
    if (otherSnapshot == null) return reply.code(422).send({ error: 'pas de snapshot pour l\'endpoint comparé — lancez une collecte' });

    // D4 — liste blanche IMPOSÉE côté serveur (la catégorie ne vient PAS du
    // client) ; la fonction pure re-filtre par défense en profondeur.
    const diffs = driftCompareClusters(modelSnapshot, otherSnapshot, DRIFT_COMPARE_CATEGORIES, ignore);
    reply.send({
      model,
      other,
      categories: DRIFT_COMPARE_CATEGORIES,
      diffs,
      /** Catégories NON LUES à la collecte (UI : cellule « — » plutôt que « conforme »). */
      partial: {
        model: modelSnapshot.partial?.categories ?? [],
        other: otherSnapshot.partial?.categories ?? [],
      },
      fetchedAt: Date.now(),
    });
  });

  // --- DRF-E1 (plan 52 — spec 11 §E-1) : journal d'événements (Historique)

  // Journal des événements de dérive (session — onglet « Historique » de
  // /drift) : `appeared`/`resolved` (tick poller) + `accepted` (route
  // accept — double écriture). Requête bornée : `endpoint` (absent = tous),
  // `type`, `from`/`to` (epoch ms), `q` (sous-chaîne de chemin), `limit`
  // (défaut 200, max 1000). Tri DESC (plus récent d'abord).
  app.get('/api/config-drift/events', async (req, reply) => {
    const journal = ctx.driftEvents;
    if (journal == null) return reply.code(503).send({ error: 'journal d\'événements de dérive indisponible' });
    const q = req.query as Record<string, string | undefined>;
    const endpointId = typeof q.endpoint === 'string' && q.endpoint !== '' ? q.endpoint : undefined;
    const type = q.type === 'appeared' || q.type === 'resolved' || q.type === 'accepted' ? q.type : undefined;
    const fromNum = typeof q.from === 'string' && q.from !== '' && Number.isFinite(Number(q.from)) ? Number(q.from) : undefined;
    const toNum = typeof q.to === 'string' && q.to !== '' && Number.isFinite(Number(q.to)) ? Number(q.to) : undefined;
    const pathQuery = typeof q.q === 'string' && q.q.trim() !== '' ? q.q.trim() : undefined;
    const limitRaw = typeof q.limit === 'string' && Number.isFinite(Number(q.limit)) ? Math.floor(Number(q.limit)) : 200;
    const limit = Math.min(Math.max(limitRaw, 1), 1000);
    reply.send({ events: journal.list(endpointId, { type, from: fromNum, to: toNum, pathQuery, limit }), fetchedAt: Date.now() });
  });
}