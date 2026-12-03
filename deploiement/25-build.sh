#!/usr/bin/env bash
# Prox4u — build production complet (shared → server → web)
# À exécuter sur le serveur cible après un git clone (voie git-only) — le
# tarball (20-package-release.sh) pré-buildait, la voie git a besoin de ce
# script. Le service systemd exécute packages/server/dist, l'UI est servie
# depuis packages/web/dist : les deux builds sont REQUIS.
#
# Usage :
#   ./deploiement/25-build.sh [dossier-install]
#     dossier-install  racine de l'application (défaut : dossier parent du kit)
#
# Idempotent : relançable. Le lockfile doit être à jour (sinon : pnpm install
# sur la machine de dev + commit de pnpm-lock.yaml).
set -euo pipefail

INSTALL_DIR="${1:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
cd "$INSTALL_DIR"

ok()  { echo "✓ $*"; }
die() { echo "✗ $*" >&2; exit 1; }

command -v pnpm >/dev/null 2>&1 || die "pnpm introuvable → npm install -g pnpm (ou corepack enable)"
command -v node >/dev/null 2>&1 || die "node introuvable → installer Node.js ≥ 20 (DEPLOY.md §1)"

echo "→ pnpm install (dépendances complètes — devDeps requis pour le build)"
pnpm install --frozen-lockfile

echo "→ Build production (shared → server → web)"
pnpm -r build

[[ -f packages/server/dist/index.js ]] || die "build server manquant : packages/server/dist/index.js"
[[ -f packages/web/dist/index.html ]]  || die "build web manquant : packages/web/dist/index.html"
ok "build OK : packages/server/dist/index.js + packages/web/dist/index.html"
echo
echo "Suite : ./deploiement/30-env-setup.sh (si .env absent) → ./up.sh (voir DEPLOY.md §5-§7)"
