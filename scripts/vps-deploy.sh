#!/usr/bin/env bash
# بيزارا — rebuild and swap WITHOUT dropping the till.
#
# The new container is started and proven to answer BEFORE the old one is
# removed, so there is always a container serving. A broken build therefore
# cannot take the cafe down: if the new one does not come up, the old one is
# left running and the deploy fails loudly.
#
# This file is the record of what runs on the server. The LIVE copy is kept at
# $HOME/apps/pizzara/deploy.sh — OUTSIDE the clone — because the deploy does
# `git reset --hard`, which would wipe a script kept inside it. Change both.
set -euo pipefail

BASE="$HOME/apps/pizzara"
cd "$BASE/repo"

# The hostname is read, not written here. It used to be a literal, and when the
# server's address changed the cafe's URL died with it while the app itself was
# fine — sslip.io puts the server's IP inside the hostname, so the two cannot
# drift apart. A host in a file is one line to change, with no rebuild.
H=$(cat "$BASE/.host")
[ -n "$H" ] || { echo "$(date -Is) no hostname in $BASE/.host"; exit 1; }

git fetch --quiet origin main
OLD=$(git rev-parse --short HEAD)
NEW=$(git rev-parse --short origin/main)

# Up to date is only a reason to stop if something is actually serving. On a
# fresh server the clone already equals origin/main and no container exists, so
# the plain `[ "$OLD" = "$NEW" ] && exit 0` made the FIRST deploy a no-op.
if [ "$OLD" = "$NEW" ] && { docker container inspect pizzara >/dev/null 2>&1 || docker container inspect pizzara-b >/dev/null 2>&1; }; then
  exit 0
fi
git reset --quiet --hard origin/main
NEW=$(git rev-parse --short HEAD)

SUPA=$(grep "^NEXT_PUBLIC_SUPABASE_URL=" "$BASE/.env" | cut -d= -f2-)
# Public, and already in the HTML of every page ever served — baked into the
# bundle so the browser still has it if the layout's runtime <script> ever
# fails to arrive. Without that fallback the till dies on "Missing Supabase
# env vars" and nobody can even sign in.
SUPAKEY=$(grep "^NEXT_PUBLIC_SUPABASE_ANON_KEY=" "$BASE/.env" | cut -d= -f2-)
[ -n "$SUPA" ] && [ -n "$SUPAKEY" ] || { echo "$(date -Is) refusing to build: NEXT_PUBLIC_* missing from $BASE/.env"; exit 1; }
echo "$(date -Is) building $OLD -> $NEW for $H"
docker build -q --build-arg COMMIT_REF="$NEW" --build-arg NEXT_PUBLIC_SUPABASE_URL="$SUPA" \
  --build-arg NEXT_PUBLIC_SUPABASE_ANON_KEY="$SUPAKEY" \
  -t "pizzara:$NEW" -t pizzara:latest . >/dev/null

PROBE="pizzara-probe"
# Two fixed names, alternating. An earlier version renamed the new container
# into place, and that rename is a Docker event Traefik reads as "gone, then
# back" — one request failed at exactly that moment in testing. Alternating
# means the live container is never renamed, only started and stopped.
#
# `docker inspect` matches IMAGES as well as containers, and `pizzara:latest`
# exists the moment the build above finishes — so the plain form always said
# "pizzara is live", picked pizzara-b as staging, and then removed the container
# that was actually serving. Ask specifically about a CONTAINER.
if docker container inspect pizzara >/dev/null 2>&1; then LIVE="pizzara"; STAGING="pizzara-b"; else LIVE="pizzara-b"; STAGING="pizzara"; fi
docker rm -f "$STAGING" "$PROBE" >/dev/null 2>&1 || true
echo "$(date -Is) live=$LIVE -> staging=$STAGING"

# Prove the image serves BEFORE it is reachable from the street. Started with
# traefik.enable=false, so a broken build is discovered by us and never by a
# customer; labels cannot be added to a running container, hence the two steps.
docker run -d --name "$PROBE" --network coolify --label traefik.enable=false \
  --env-file "$BASE/.env" "pizzara:$NEW" >/dev/null
PROBE_OK=""
for _ in $(seq 1 60); do
  if docker exec "$PROBE" wget -qO- -T 2 http://127.0.0.1:3000/menu >/dev/null 2>&1; then PROBE_OK=1; break; fi
  sleep 1
done
if [ -z "$PROBE_OK" ]; then
  echo "$(date -Is) NEW BUILD DID NOT ANSWER — keeping $OLD live, nothing was exposed"
  docker logs --tail 30 "$PROBE" 2>&1 | sed "s/^/    /"
  docker rm -f "$PROBE" >/dev/null 2>&1 || true
  git reset --quiet --hard "$OLD"
  exit 1
fi
docker rm -f "$PROBE" >/dev/null 2>&1 || true

# Same labels as the live one: while both run, Traefik simply has two servers
# for one service, which is exactly the overlap we want.
docker run -d --name "$STAGING" --restart unless-stopped --network coolify \
  --env-file "$BASE/.env" \
  --label traefik.enable=true --label traefik.docker.network=coolify \
  --label "traefik.http.routers.pizzara-http.entryPoints=http" \
  --label "traefik.http.routers.pizzara-http.rule=Host(\`$H\`)" \
  --label "traefik.http.routers.pizzara-http.middlewares=pizzara-https" \
  --label "traefik.http.middlewares.pizzara-https.redirectscheme.scheme=https" \
  --label "traefik.http.middlewares.pizzara-https.redirectscheme.permanent=true" \
  --label "traefik.http.routers.pizzara-https.entryPoints=https" \
  --label "traefik.http.routers.pizzara-https.rule=Host(\`$H\`)" \
  --label "traefik.http.routers.pizzara-https.tls=true" \
  --label "traefik.http.routers.pizzara-https.tls.certresolver=letsencrypt" \
  --label "traefik.http.routers.pizzara-https.service=pizzara-svc" \
  --label "traefik.http.services.pizzara-svc.loadbalancer.server.port=3000" \
  "pizzara:$NEW" >/dev/null

# Already proven above; this only waits for THIS container to boot.
UP=""
for _ in $(seq 1 40); do
  if docker exec "$STAGING" wget -qO- -T 2 http://127.0.0.1:3000/menu >/dev/null 2>&1; then UP=1; break; fi
  sleep 1
done
if [ -z "$UP" ]; then
  echo "$(date -Is) NEW CONTAINER DID NOT ANSWER — keeping $OLD live"
  docker logs --tail 30 "$STAGING" 2>&1 | sed "s/^/    /"
  docker rm -f "$STAGING" >/dev/null 2>&1 || true
  git reset --quiet --hard "$OLD"
  exit 1
fi

# The new one is already taking traffic, so removing the old leaves no gap — and
# there is no rename to make Traefik blink. The guard matters on a first deploy,
# where LIVE and STAGING can name the same container we have just started.
[ "$LIVE" != "$STAGING" ] && docker rm -f "$LIVE" >/dev/null 2>&1 || true
docker image prune -f >/dev/null 2>&1 || true
echo "$(date -Is) deployed $NEW on $H"
