#!/usr/bin/env node
/**
 * 63 lot 3a (plan 63 — banc de mesure) — timings des MODELES PURS de la vue
 * d'ensemble à l'échelle (100 / 500 / 2000 nœuds), sur parc synthétique
 * déterministe. Prérequis des items perf spec 02 §D (mesurer avant/après —
 * sinon optimisation à l'aveugle).
 *
 * Usage : node scripts/bench-vue-ensemble.mjs   (depuis la racine du repo,
 * après `cd packages/shared && npm run build`).
 */
import {
  aggregateKpis,
  buildEndpointTableModel,
  buildNodeMatrixModel,
  syntheticEndpoints,
} from '../packages/shared/dist/index.js';

const SIZES = [
  { clusters: 2, nodesPerCluster: 50, vmsPerNode: 4 },
  { clusters: 2, nodesPerCluster: 250, vmsPerNode: 4 },
  { clusters: 2, nodesPerCluster: 1000, vmsPerNode: 4 },
];
const ITER = 5;

function bench(label, fn) {
  fn(); // échauffement (JIT)
  const times = [];
  for (let i = 0; i < ITER; i++) {
    const t0 = performance.now();
    fn();
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  return { label, median: times[Math.floor(ITER / 2)] };
}

const rows = [];
for (const size of SIZES) {
  const eps = syntheticEndpoints(size);
  const nodes = size.clusters * size.nodesPerCluster;
  console.log(`\n== ${nodes} nœuds (${size.clusters}×${size.nodesPerCluster}) × ${size.vmsPerNode} VMs/nœud = ${nodes * size.vmsPerNode} VMs ==`);
  const results = [
    bench('buildNodeMatrixModel', () => buildNodeMatrixModel(eps)),
    bench('buildEndpointTableModel', () => buildEndpointTableModel(eps)),
    bench('aggregateKpis', () => aggregateKpis(eps)),
  ];
  for (const r of results) {
    console.log(`  ${r.label.padEnd(28)} ${r.median.toFixed(2)} ms (médiane ${ITER} itérations)`);
    rows.push({ nodes, ...r });
  }
}

console.log('\n== résumé (médiane ms par taille de parc) ==');
for (const r of rows) console.log(`  ${String(r.nodes).padStart(5)} nœuds  ${r.label.padEnd(28)} ${r.median.toFixed(2)} ms`);

// --- Timings API (serveur labo en marche) — même discipline, échelle réelle --
const BASE = process.env.BENCH_BASE ?? 'https://localhost:8080';
try {
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  const login = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'test-admin', password: 'Prox4u-TestAdmin-2026' }),
  });
  const cookie = (login.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
  if (!cookie) throw new Error('pas de cookie de session');
  console.log(`\n== timings API ${BASE} (test-admin, ${ITER} itérations) ==`);
  for (const path of ['/api/health', '/api/dashboard', '/api/endpoints', '/api/overcommit-risk']) {
    const t0All = performance.now();
    let last = 0;
    for (let i = 0; i < ITER; i++) {
      const t0 = performance.now();
      const res = await fetch(`${BASE}${path}`, { headers: { Cookie: cookie } });
      await res.text();
      last = performance.now() - t0;
    }
    console.log(`  ${path.padEnd(24)} ${last.toFixed(1)} ms (dernier appel)`);
    void t0All;
  }
} catch (e) {
  console.log(`\n== timings API : ignorés (${e.message}) — serveur labo arrêté ? ==`);
}