#!/usr/bin/env bash
# Build the site for x86-64 here, ship the image over SSH, and swap the container.
# Building locally keeps the build's memory spike off a shared server.
#
#   deploy/vps/deploy.sh <ssh-host>
#
# First-time server setup (nginx site + certificate) is in the ops runbook, kept outside this repo.
set -euo pipefail
HOST="${1:?usage: deploy.sh <ssh-host>}"
cd "$(dirname "$0")/../.."
[ -z "$(git status --porcelain -- apps packages)" ] || { echo "commit apps/ and packages/ first"; exit 1; }
IMAGE="shorproof-site:$(git rev-parse --short HEAD)"
# About one SSH handshake in six to this VPS times out waiting for the server banner.
# Every remote step is idempotent, so each one is retried; keepalives guard the long upload.
SSH=(ssh -o ConnectTimeout=20 -o ServerAliveInterval=15 -o ServerAliveCountMax=8)
retry() { for i in 1 2 3 4 5; do "$@" && return 0; echo "ssh step failed (attempt $i), retrying" >&2; sleep 3; done; return 1; }

docker build --platform linux/amd64 -f apps/site/Dockerfile -t "$IMAGE" \
  --build-arg NEXT_PUBLIC_SITE_URL=https://shorproof.dev \
  --build-arg NEXT_PUBLIC_SHOR_ADDRESS="${NEXT_PUBLIC_SHOR_ADDRESS:-}" .
TAR="$(mktemp -t shorproof-image)"
trap 'rm -f "$TAR"' EXIT
docker save "$IMAGE" | gzip > "$TAR"
upload() { "${SSH[@]}" "$HOST" 'gunzip | sudo docker load' < "$TAR"; }
retry upload

swap() {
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
}
retry swap
