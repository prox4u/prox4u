import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Role } from '@prox4u/shared';
import { parseCookies, SESSION_COOKIE } from './session.js';
import type { AuthContext } from './runtime.js';

declare module 'fastify' {
  interface FastifyRequest {
    /** Utilisateur authentifié (posé par le guard sur toutes les routes protégées). */
    authUser?: { id: string; username: string; role: Role; groupIds: string[] };
  }
}

/**
 * Garde d'API : hook onRequest global.
 * - /api/auth/login et /api/health sont publics (le health sert de liveness
 *   probe à server.sh — il ne doit PAS exiger de session) ; tout le reste de
 *   /api/* exige une session valide.
 * - /api/admin/* exige en plus le rôle admin. De même PUT /api/alarms/config
 *   (la config Centreon porte les secrets CLAPI/NSCA et les destinations réseau
 *   restUrl/clapiHost — sa modification est réservée aux admins ; la lecture
 *   masquée et les règles restent accessibles aux utilisateurs du module).
 * - Les ÉCRITURES de règles d'alarme (POST /api/alarms/rules, PATCH·DELETE
 *   /api/alarms/rules/:id, POST .../test, POST .../provision — effets externes
 *   Centreon/NSCA : création d'hôtes/services, trames passives) exigent le rôle
 *   admin OU l'appartenance à un des groupes configurés (ALARM_ACTION_GROUPS,
 *   défaut « Administrateurs, Exploitations » — variable DÉDIÉE au module,
 *   indépendante d'INFLUX_ACTION_GROUPS). La lecture et les ack/unack restent
 *   ouverts à toute session.
 * - /api/influxdb/actions/* (les ACTIONS InfluxDB — flush, archivage, recréation/
 *   suppression de bases et tables) exigent le rôle admin OU l'appartenance à un
 *   des groupes configurés (INFLUX_ACTION_GROUPS, défaut « Administrateurs,
 *   Exploitations »). La LECTURE (GET /api/influxdb, /history) reste ouverte à
 *   toute session : seul le module est visible par tous, les actions restreintes.
 *   Idem pour les ÉCRITURES de tâches (POST /api/influxdb/tasks… — lot 20.4) ;
 *   leur LECTURE (GET) reste ouverte à toute session.
 * - /sample (page de design) exige une session : plus de contenu public.
 * Les routes existantes des modules (dashboard, supervision…) ne sont pas modifiées :
 * la protection est transversale.
 */
export function registerAuthGuard(
  app: FastifyInstance,
  auth: AuthContext,
  influxActionGroups: string[],
  alarmActionGroups: string[] = [],
): void {
  const allowedGroups = new Set(influxActionGroups);
  const allowedAlarmGroups = new Set(alarmActionGroups);
  /** Rôle admin OU membre d'un des groupes autorisés (logique partagée InfluxDB / alarmes). */
  const inAllowedGroup = (groupIds: string[], allowed: Set<string>): boolean =>
    groupIds.some((gid) => allowed.has(auth.store.groupById(gid)?.name ?? ''));
  app.addHook('onRequest', async (req: FastifyRequest, reply: FastifyReply) => {
    const url = req.url.split('?')[0];
    if (!url.startsWith('/api/') && url !== '/sample') return; // SPA, statiques…
    if (url === '/api/auth/login' || url === '/api/health') return; // publics (login + liveness probe)
    // Status page publique (piste H3 #58) : accès par clé en query param
    // (comparée en temps constant dans la route — 404 si erronée/désactivée).
    if (url === '/api/status') return;

    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    const session = auth.sessions.get(token);
    if (!session) {
      return reply.code(401).send({ error: 'unauthorized', code: 'no-session' });
    }
    const user = auth.store.userById(session.userId);
    if (!user || !user.active) {
      // compte supprimé/désactivé pendant la session → invalidation immédiate
      if (token) auth.sessions.destroy(token);
      return reply.code(401).send({ error: 'unauthorized', code: 'no-session' });
    }
    const groupIds = auth.store.groupIdsForUser(user.id);
    req.authUser = { id: user.id, username: user.username, role: user.role, groupIds };

    const needsAdmin =
      url.startsWith('/api/admin/') || (url === '/api/alarms/config' && req.method === 'PUT');
    if (needsAdmin && user.role !== 'admin') {
      return reply.code(403).send({ error: 'forbidden', code: 'admin-required' });
    }

    // Actions InfluxDB : rôle admin OU membre d'un des groupes configurés.
    if (url.startsWith('/api/influxdb/actions/')) {
      if (user.role !== 'admin' && !inAllowedGroup(groupIds, allowedGroups)) {
        return reply.code(403).send({ error: 'forbidden', code: 'influx-actions-group' });
      }
    }

    // Tâches InfluxDB (lot 20.4, INF-A/I2) : les ÉCRITURES (POST /api/influxdb/tasks
    // et …/cancel — effets lourds : backup/restore/export/archivage) exigent le rôle
    // admin OU l'appartenance à un des groupes INFLUX_ACTION_GROUPS (mêmes groupes
    // que les actions). La LECTURE (GET liste/détail) reste ouverte à toute session,
    // comme /backups.
    if (url.startsWith('/api/influxdb/tasks') && req.method !== 'GET') {
      if (user.role !== 'admin' && !inAllowedGroup(groupIds, allowedGroups)) {
        return reply.code(403).send({ error: 'forbidden', code: 'influx-actions-group' });
      }
    }

    // Écritures de règles d'alarme (effets externes Centreon/NSCA : création
    // d'hôtes/services, trames passives) : rôle admin OU membre d'un des
    // groupes ALARM_ACTION_GROUPS. Les ack/unack (simple marqueur) et la
    // lecture restent ouverts à toute session.
    if (url.startsWith('/api/alarms/rules') && req.method !== 'GET' && !/\/(ack|unack)$/.test(url)) {
      if (user.role !== 'admin' && !inAllowedGroup(groupIds, allowedAlarmGroups)) {
        return reply.code(403).send({ error: 'forbidden', code: 'alarm-actions-group' });
      }
    }
  });
}
