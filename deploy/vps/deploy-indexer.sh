#!/usr/bin/env bash
# Build the testnet indexer image here, ship it over SSH, and (re)start the container.
#
#   deploy/vps/deploy-indexer.sh <ssh-host>
#
# The indexer holds no secret: it reads public chain data and serves the same pages to everyone
# (docs/TESTNET.md, indexer section). Its settings live in /etc/shorproof/indexer.env on the
# server; the first deploy writes them for the wallet's pool (Pool v2). Edit that file to change
# them (services/indexer/src/config.ts lists every setting). The snapshot sits in the Docker volume
# `shorproof-indexer`, so a restart resumes instead of rescanning.
# nginx serves it at https://relay.shorproof.dev/indexer/ (deploy/vps/nginx-relay.conf).
set -euo pipefail
HOST="${1:?usage: deploy-indexer.sh <ssh-host>}"
cd "$(dirname "$0")/../.."
[ -z "$(git status --porcelain -- services/indexer packages)" ] || { echo "commit services/indexer/ and packages/ first"; exit 1; }
IMAGE="shorproof-indexer:$(git rev-parse --short HEAD)"
PORT=3312
POOL_V2="$(node -p 'require("./deployments/testnet-pool-v2.json").pool')"

SSH=(ssh -o ConnectTimeout=20 -o ServerAliveInterval=15 -o ServerAliveCountMax=8)
retry() { for i in 1 2 3 4 5; do "$@" && return 0; echo "ssh step failed (attempt $i), retrying" >&2; sleep 3; done; return 1; }

docker build --platform linux/amd64 -f services/indexer/Dockerfile -t "$IMAGE" .
TAR="$(mktemp -t shorproof-indexer)"
trap 'rm -f "$TAR"' EXIT
docker save "$IMAGE" | gzip > "$TAR"
upload() { "${SSH[@]}" "$HOST" 'gunzip | sudo docker load' < "$TAR"; }
retry upload

swap() {
"${SSH[@]}" "$HOST" "IMAGE=$IMAGE PORT=$PORT POOL=$POOL_V2 bash -s" <<'REMOTE'
set -euo pipefail
F=/etc/shorproof/indexer.env
if ! sudo test -f "$F"; then
  sudo install -d -m 0755 /etc/shorproof
  printf 'INDEXER_POOL=%s\nINDEXER_ALLOWED_ORIGIN=https://app.shorproof.dev\n' "$POOL" | sudo tee "$F" >/dev/null
  sudo chmod 644 "$F"
  echo "created $F for pool $POOL"
fi
# Never take a port another service on this shared host already uses.
if sudo ss -ltnH "sport = :$PORT" | grep -q . && ! sudo docker ps --format '{{.Names}} {{.Ports}}' | grep -q "^shorproof-indexer .*:$PORT->"; then
  echo "port $PORT is in use by something else; aborting"; exit 1
fi
sudo docker rm -f shorproof-indexer >/dev/null 2>&1 || true
sudo docker run -d --name shorproof-indexer --restart unless-stopped \
  --env-file "$F" -p 127.0.0.1:$PORT:8788 -v shorproof-indexer:/data --memory 256m --cpus 0.5 \
  --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \
  --log-opt max-size=10m --log-opt max-file=3 \
  "$IMAGE" >/dev/null
# /health turns 200 once the first sync matches the chain.
for _ in $(seq 1 120); do curl -fsS -o /dev/null http://127.0.0.1:$PORT/health && break; sleep 5; done
curl -fsS http://127.0.0.1:$PORT/info; echo
REMOTE
}
retry swap
