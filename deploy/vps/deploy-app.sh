#!/usr/bin/env bash
# Build the private wallet (apps/web) here and ship the static files to the VPS.
#
#   deploy/vps/deploy-app.sh <ssh-host>
#
# Each deploy lands in /var/www/shorproof-app/releases/<git sha>; `current` is switched
# atomically and the last three releases are kept for rollback. First-time server setup
# (nginx site + certificate) is in the ops runbook, kept outside this repo.
set -euo pipefail
HOST="${1:?usage: deploy-app.sh <ssh-host>}"
cd "$(dirname "$0")/../.."
[ -z "$(git status --porcelain -- apps/web packages)" ] || { echo "commit apps/web/ and packages/ first"; exit 1; }
SHA="$(git rev-parse --short HEAD)"

# The app may only talk to what nginx-app.conf's CSP allows; refuse to build a mismatch.
export VITE_RPC_URL="${VITE_RPC_URL:-https://rpc.testnet.chain.robinhood.com}"
export VITE_RELAYER_URL="${VITE_RELAYER_URL:-https://relay.shorproof.dev}"
grep -qF "connect-src 'self' $VITE_RPC_URL $VITE_RELAYER_URL;" deploy/vps/nginx-app.conf || {
  echo "nginx-app.conf's connect-src doesn't match $VITE_RPC_URL $VITE_RELAYER_URL"; exit 1;
}
# Optional indexers: one URL, or one per pool ("v3=https://relay.shorproof.dev/indexer-v3,v2=…").
# Each one's origin must be in connect-src too.
if [ -n "${VITE_INDEXER_URL:-}" ]; then
  CONNECT="$(sed -n "s/.*connect-src \([^;]*\);.*/\1/p" deploy/vps/nginx-app.conf)"
  # (An assignment, so a malformed URL stops the script under set -e.)
  INDEXER_ORIGINS="$(node -e '
    const raw = process.argv[1].trim();
    const urls = /^v\d+=/.test(raw) ? raw.split(",").map((p) => p.slice(p.indexOf("=") + 1).trim()) : [raw];
    console.log(urls.map((u) => new URL(u).origin).join("\n"));' "$VITE_INDEXER_URL")"
  for INDEXER_ORIGIN in $INDEXER_ORIGINS; do
    case " $CONNECT " in
      *" $INDEXER_ORIGIN "*) ;;
      *) echo "nginx-app.conf's connect-src doesn't allow the indexer at $INDEXER_ORIGIN"; exit 1 ;;
    esac
  done
fi

# The app must prove with the circuits of the pool it targets (src/lib/config.ts also refuses to
# start on a mismatch). The target is VITE_POOL if set, else CURRENT_TESTNET_POOL.
CIRCUITS_POOL="$(node -p "require('./apps/web/src/prover/circuits.json').pool")"
TARGET_POOL="${VITE_POOL:-$(sed -n 's/^export const CURRENT_TESTNET_POOL = POOL_V\([0-9]*\)_TESTNET;$/v\1/p' packages/chain/src/deployments.ts)}"
[ -n "$TARGET_POOL" ] && [ "$CIRCUITS_POOL" = "$TARGET_POOL" ] || {
  echo "apps/web's circuits are for pool $CIRCUITS_POOL, but this build targets pool ${TARGET_POOL:-?}"; exit 1;
}

pnpm --filter @shorproof/web build
TAR="$(mktemp -t shorproof-app)"
trap 'rm -f "$TAR"' EXIT
# No macOS extended attributes or ._ files in the archive (GNU tar on the server warns about them).
COPYFILE_DISABLE=1 tar --no-mac-metadata -C apps/web/dist -czf "$TAR" .

# Same SSH flakiness as deploy.sh: every remote step is idempotent and retried.
SSH=(ssh -o ConnectTimeout=20 -o ServerAliveInterval=15 -o ServerAliveCountMax=8)
retry() { for i in 1 2 3 4 5; do "$@" && return 0; echo "ssh step failed (attempt $i), retrying" >&2; sleep 3; done; return 1; }

upload() {
  "${SSH[@]}" "$HOST" "set -euo pipefail
    R=/var/www/shorproof-app/releases/$SHA
    sudo rm -rf \"\$R\" && sudo mkdir -p \"\$R\"
    sudo tar -xzf - -C \"\$R\" --no-same-owner
    sudo chmod -R a+rX \"\$R\"
    test -f \"\$R/index.html\" && test -f \"\$R/bb/barretenberg-threads.wasm.gz\"" < "$TAR"
}
retry upload

swap() {
  "${SSH[@]}" "$HOST" "set -euo pipefail
    cd /var/www/shorproof-app
    sudo ln -sfn releases/$SHA current.next
    sudo mv -T current.next current
    ls -1dt releases/*/ | tail -n +4 | xargs -r sudo rm -rf
    echo \"current -> \$(readlink current)\""
}
retry swap
