#!/usr/bin/env bash
# Build the testnet indexer image here, ship it over SSH, and (re)start the container.
#
#   deploy/vps/deploy-indexer.sh <ssh-host> [v2|v3]
#
# One indexer per pool (default v2):
#   v2  container `shorproof-indexer`, 127.0.0.1:3312, /etc/shorproof/indexer.env,
#       served at https://relay.shorproof.dev/indexer/
#   v3  container `shorproof-indexer-v3`, 127.0.0.1:3313, /etc/shorproof/indexer-v3.env,
#       served at https://relay.shorproof.dev/indexer-v3/
# The indexer holds no secret: it reads public chain data and serves the same pages to everyone
# (docs/TESTNET.md, indexer section). The first deploy of each writes its env file for that pool;
# edit the file to change settings (services/indexer/src/config.ts lists every setting). The
# snapshot sits in a Docker volume named like the container, so a restart resumes instead of
# rescanning. nginx routes are in deploy/vps/nginx-relay.conf.
set -euo pipefail
HOST="${1:?usage: deploy-indexer.sh <ssh-host> [v2|v3]}"
VERSION="${2:-v2}"
cd "$(dirname "$0")/../.."
[ -z "$(git status --porcelain -- services/indexer packages)" ] || { echo "commit services/indexer/ and packages/ first"; exit 1; }
IMAGE="shorproof-indexer:$(git rev-parse --short HEAD)"
case "$VERSION" in
  v2) NAME=shorproof-indexer PORT=3312 ENV_FILE=/etc/shorproof/indexer.env ;;
  v3) NAME=shorproof-indexer-v3 PORT=3313 ENV_FILE=/etc/shorproof/indexer-v3.env ;;
  *) echo "pool must be v2 or v3"; exit 1 ;;
esac
POOL="$(node -p "require('./deployments/testnet-pool-$VERSION.json').pool")"

SSH=(ssh -o ConnectTimeout=20 -o ServerAliveInterval=15 -o ServerAliveCountMax=8)
retry() { for i in 1 2 3 4 5; do "$@" && return 0; echo "ssh step failed (attempt $i), retrying" >&2; sleep 3; done; return 1; }

docker build --platform linux/amd64 -f services/indexer/Dockerfile -t "$IMAGE" .
TAR="$(mktemp -t shorproof-indexer)"
trap 'rm -f "$TAR"' EXIT
docker save "$IMAGE" | gzip > "$TAR"
upload() { "${SSH[@]}" "$HOST" 'gunzip | sudo docker load' < "$TAR"; }
retry upload

swap() {
"${SSH[@]}" "$HOST" "IMAGE=$IMAGE PORT=$PORT POOL=$POOL NAME=$NAME F=$ENV_FILE bash -s" <<'REMOTE'
set -euo pipefail
if ! sudo test -f "$F"; then
  sudo install -d -m 0755 /etc/shorproof
  printf 'INDEXER_POOL=%s\nINDEXER_ALLOWED_ORIGIN=https://app.shorproof.dev\n' "$POOL" | sudo tee "$F" >/dev/null
  sudo chmod 644 "$F"
  echo "created $F for pool $POOL"
fi
# Never take a port another service on this shared host already uses.
if sudo ss -ltnH "sport = :$PORT" | grep -q . && ! sudo docker ps --format '{{.Names}} {{.Ports}}' | grep -q "^$NAME .*:$PORT->"; then
  echo "port $PORT is in use by something else; aborting"; exit 1
fi
sudo docker rm -f "$NAME" >/dev/null 2>&1 || true
sudo docker run -d --name "$NAME" --restart unless-stopped \
  --env-file "$F" -p 127.0.0.1:$PORT:8788 -v "$NAME":/data --memory 256m --cpus 0.5 \
  --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \
  --log-opt max-size=10m --log-opt max-file=3 \
  "$IMAGE" >/dev/null
# /health turns 200 once the first sync matches the chain.
for _ in $(seq 1 120); do curl -fsS -o /dev/null http://127.0.0.1:$PORT/health && break; sleep 5; done
curl -fsS http://127.0.0.1:$PORT/info; echo
REMOTE
}
retry swap
