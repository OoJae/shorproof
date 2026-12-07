#!/usr/bin/env bash
# Build the site for x86-64 here, ship the image over SSH, and swap the container.
# Building locally keeps the build's memory spike off a shared server.
#
#   deploy/vps/deploy.sh <ssh-host>
#
# First-time server setup (nginx site + certificate) is in docs/DEPLOY.md.
set -euo pipefail
HOST="${1:?usage: deploy.sh <ssh-host>}"
cd "$(dirname "$0")/../.."
[ -z "$(git status --porcelain -- apps packages)" ] || { echo "commit apps/ and packages/ first"; exit 1; }
IMAGE="shorproof-site:$(git rev-parse --short HEAD)"
# The link to the VPS sometimes drops during the SSH handshake; retry and keep long transfers alive.
SSH=(ssh -o ConnectTimeout=30 -o ConnectionAttempts=3 -o ServerAliveInterval=15 -o ServerAliveCountMax=8)

docker build --platform linux/amd64 -f apps/site/Dockerfile -t "$IMAGE" \
  --build-arg NEXT_PUBLIC_SITE_URL=https://shorproof.dev \
  --build-arg NEXT_PUBLIC_SHOR_ADDRESS="${NEXT_PUBLIC_SHOR_ADDRESS:-}" .
docker save "$IMAGE" | gzip | "${SSH[@]}" "$HOST" 'gunzip | sudo docker load'

"${SSH[@]}" "$HOST" "IMAGE=$IMAGE bash -s" <<'REMOTE'
set -euo pipefail
sudo docker rm -f shorproof-site >/dev/null 2>&1 || true
sudo docker run -d --name shorproof-site --restart unless-stopped \
  -p 127.0.0.1:3310:3000 --memory 512m --cpus 1 \
  --read-only --tmpfs /tmp --tmpfs /app/apps/site/.next/cache:mode=1777 \
  --cap-drop ALL --security-opt no-new-privileges \
  --log-opt max-size=10m --log-opt max-file=3 \
  "$IMAGE" >/dev/null
for _ in $(seq 1 30); do curl -fsS -o /dev/null http://127.0.0.1:3310/ && break; sleep 1; done
curl -fsS -o /dev/null -w "shorproof-site up: %{http_code}\n" http://127.0.0.1:3310/
REMOTE
