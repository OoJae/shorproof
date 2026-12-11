#!/usr/bin/env bash
# Build the testnet relayer image here, ship it over SSH, and (re)start the container.
#
#   deploy/vps/deploy-relayer.sh <ssh-host>             # deploy / update
#   deploy/vps/deploy-relayer.sh <ssh-host> --init-key  # first time: make the server's key
#   deploy/vps/deploy-relayer.sh <ssh-host> --add-pool 0x…  # also serve another pool, then deploy
#
# The relayer's key lives only on the server, in /etc/shorproof/relayer.env (root, 0600).
# --init-key generates it there, inside the image, and prints only the address to fund with
# testnet ETH. It refuses to overwrite an existing file. The pool address and fees come from
# the same file; edit it there (see services/relayer/src/config.ts for every setting).
set -euo pipefail
HOST="${1:?usage: deploy-relayer.sh <ssh-host> [--init-key | --add-pool <address>]}"
MODE="${2:-deploy}"
ADD_POOL="${3:-}"
if [ "$MODE" = "--add-pool" ]; then
  [[ "$ADD_POOL" =~ ^0x[0-9a-fA-F]{40}$ ]] || { echo "--add-pool needs a 0x pool address"; exit 1; }
fi
cd "$(dirname "$0")/../.."
[ -z "$(git status --porcelain -- services/relayer packages)" ] || { echo "commit services/relayer/ and packages/ first"; exit 1; }
IMAGE="shorproof-relayer:$(git rev-parse --short HEAD)"
PORT=3311

SSH=(ssh -o ConnectTimeout=20 -o ServerAliveInterval=15 -o ServerAliveCountMax=8)
retry() { for i in 1 2 3 4 5; do "$@" && return 0; echo "ssh step failed (attempt $i), retrying" >&2; sleep 3; done; return 1; }

docker build --platform linux/amd64 -f services/relayer/Dockerfile -t "$IMAGE" .
TAR="$(mktemp -t shorproof-relayer)"
trap 'rm -f "$TAR"' EXIT
docker save "$IMAGE" | gzip > "$TAR"
upload() { "${SSH[@]}" "$HOST" 'gunzip | sudo docker load' < "$TAR"; }
retry upload

if [ "$MODE" = "--init-key" ]; then
  init() {
    "${SSH[@]}" "$HOST" "IMAGE=$IMAGE bash -s" <<'REMOTE'
set -euo pipefail
F=/etc/shorproof/relayer.env
if sudo test -e "$F"; then echo "$F already exists; not touching it"; exit 0; fi
sudo install -d -m 0700 /etc/shorproof
umask 077
# One offline container makes the key and its address; the key only travels over stdout into
# shell variables and stdin, never through command-line arguments (visible in `ps`).
read -r KEY ADDR < <(sudo docker run --rm --network none "$IMAGE" node -e \
  'import("viem/accounts").then(({generatePrivateKey,privateKeyToAddress})=>{const k=generatePrivateKey();process.stdout.write(k+" "+privateKeyToAddress(k)+"\n")})')
[[ "$KEY" =~ ^0x[0-9a-f]{64}$ && "$ADDR" =~ ^0x[0-9a-fA-F]{40}$ ]] || { echo "key generation failed"; exit 1; }
sudo tee "$F" >/dev/null <<EOF
RELAYER_PRIVATE_KEY=$KEY
SHORPROOF_POOL_TESTNET=0x1c100B54143dAEEEc01D9EEe193f52883B09a2ad
RELAYER_ALLOWED_ORIGIN=https://app.shorproof.dev
RELAYER_MIN_FEES={"0xc9f9c86933092bbbfff3ccb4b105a4a94bf3bd4e":"1000000000000000"}
RELAYER_DEFAULT_MIN_FEE=1000000000000000
EOF
sudo chmod 600 "$F"
unset KEY
echo "created $F; relayer address (fund it with testnet ETH): $ADDR"
REMOTE
  }
  retry init
  exit 0
fi

if [ "$MODE" = "--add-pool" ]; then
  # Appends to RELAYER_EXTRA_POOLS in place (idempotent). Never prints the file: it holds the key.
  addpool() {
    "${SSH[@]}" "$HOST" "POOL=$ADD_POOL bash -s" <<'REMOTE'
set -euo pipefail
F=/etc/shorproof/relayer.env
sudo test -f "$F" || { echo "$F is missing: run deploy-relayer.sh <host> --init-key first"; exit 1; }
if sudo grep -qi "^RELAYER_EXTRA_POOLS=.*$POOL" "$F"; then
  echo "pool already configured"
elif sudo grep -q "^RELAYER_EXTRA_POOLS=" "$F"; then
  sudo sed -i "s|^RELAYER_EXTRA_POOLS=\(.*\)\$|RELAYER_EXTRA_POOLS=\1,$POOL|; s|^RELAYER_EXTRA_POOLS=,|RELAYER_EXTRA_POOLS=|" "$F"
  echo "pool appended to RELAYER_EXTRA_POOLS"
else
  echo "RELAYER_EXTRA_POOLS=$POOL" | sudo tee -a "$F" >/dev/null
  echo "RELAYER_EXTRA_POOLS added"
fi
REMOTE
  }
  retry addpool
fi

swap() {
"${SSH[@]}" "$HOST" "IMAGE=$IMAGE PORT=$PORT bash -s" <<'REMOTE'
set -euo pipefail
F=/etc/shorproof/relayer.env
sudo test -f "$F" || { echo "$F is missing: run deploy-relayer.sh <host> --init-key first"; exit 1; }
# Never take a port another service on this shared host already uses.
if sudo ss -ltnH "sport = :$PORT" | grep -q . && ! sudo docker ps --format '{{.Names}} {{.Ports}}' | grep -q "^shorproof-relayer .*:$PORT->"; then
  echo "port $PORT is in use by something else; aborting"; exit 1
fi
sudo docker rm -f shorproof-relayer >/dev/null 2>&1 || true
# 512 MB: idle it uses ~20 MB, but the batch solver's proof (bb.js WASM on Alpine) needs more than 256.
# /data holds the solver's sealed orders and the CRS, so they survive a redeploy.
sudo docker run -d --name shorproof-relayer --restart unless-stopped \
  --env-file "$F" -p 127.0.0.1:$PORT:8787 -v shorproof-relayer:/data --memory 512m --cpus 0.5 \
  --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \
  --log-opt max-size=10m --log-opt max-file=3 \
  "$IMAGE" >/dev/null
for _ in $(seq 1 30); do curl -fsS -o /dev/null http://127.0.0.1:$PORT/health && break; sleep 1; done
curl -fsS http://127.0.0.1:$PORT/info; echo
REMOTE
}
retry swap
