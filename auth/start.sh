#!/usr/bin/env bash
# Lancé derrière oauth2-proxy (voir Procfile). Démarre Strapi et, si MAGIC_LINK_ENABLED=true,
# le fournisseur de liens de connexion. Si l'un s'arrête, tout s'arrête et Scalingo relance le conteneur.
set -u
export HOST=127.0.0.1

if [ "${MAGIC_LINK_ENABLED:-}" != "true" ]; then
  exec pnpm start
fi

pids=()
stop() { trap - TERM INT; kill -TERM "${pids[@]}" 2>/dev/null; wait; }
trap 'stop; exit 143' TERM INT

node auth/magic-link.mjs & pids+=($!)
pnpm start & pids+=($!)
wait -n
status=$?
echo "[start] un processus s'est arrêté (code $status), arrêt du conteneur" >&2
stop
exit 1
