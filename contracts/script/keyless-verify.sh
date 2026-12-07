#!/usr/bin/env bash
# Verify a real proof against a live chain's EVM WITHOUT any private key or broadcast:
# a contract-creation eth_call whose constructor deploys libs + verifier and calls verify().
#
#   ./script/keyless-verify.sh joinsplit https://rpc.testnet.chain.robinhood.com
set -euo pipefail

CIRCUIT="${1:?circuit}"
RPC="${2:?rpc url}"
cd "$(dirname "$0")/.."
NAME="$(echo "${CIRCUIT:0:1}" | tr '[:lower:]' '[:upper:]')${CIRCUIT:1}Verifier"
F="src/verifiers/generated/$NAME.sol"
FIX="test/fixtures/$CIRCUIT"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# Fresh random caller → nonce 0 → predictable harness + library addresses.
FROM="$(cast to-check-sum-address "0x$(python3 -c 'import secrets; print(secrets.token_hex(20))')")"
H="$(cast compute-address "$FROM" --nonce 0 | awk '{print $NF}')"
A="$(cast compute-address "$H" --nonce 1 | awk '{print $NF}')"
B="$(cast compute-address "$H" --nonce 2 | awk '{print $NF}')"

forge build --out "$TMP/out" --libraries "$F:ZKTranscriptLib:$A" --libraries "$F:RelationsLib:$B" >/dev/null
bc() { python3 -c "import json,sys; print(json.load(open(sys.argv[1]))['bytecode']['object'])" "$TMP/out/$1"; }
ZK="$(bc "$NAME.sol/ZKTranscriptLib.json")"
RL="$(bc "$NAME.sol/RelationsLib.json")"
VC="$(bc "$NAME.sol/$NAME.json")"
HC="$(bc "VerifyHarness.sol/VerifyHarness.json")"
case "$VC" in *__\$*) echo "verifier not fully linked"; exit 1;; esac

PROOF="0x$(xxd -p "$FIX/proof" | tr -d '\n')"
PI="$(xxd -p -c 32 "$FIX/public_inputs" | sed 's/^/0x/' | paste -sd, -)"
CALL="$(cast calldata 'verify(bytes,bytes32[])' "$PROOF" "[$PI]")"
ARGS="$(cast abi-encode 'f(bytes,bytes,bytes,bytes)' "$ZK" "$RL" "$VC" "$CALL")"

python3 - "$FROM" "$HC${ARGS:2}" > "$TMP/req.json" <<'EOF'
import json, sys
print(json.dumps({"jsonrpc": "2.0", "id": 1, "method": "eth_call",
                  "params": [{"from": sys.argv[1], "data": sys.argv[2], "gas": hex(60_000_000)}, "latest"]}))
EOF
RES="$(curl -s -m 120 -X POST -H 'content-type: application/json' --data @"$TMP/req.json" "$RPC")"
OUT="$(echo "$RES" | python3 -c 'import sys,json; r=json.load(sys.stdin); print(r.get("result") or ("ERR " + json.dumps(r.get("error"))))')"
case "$OUT" in ERR*) echo "$OUT"; exit 1;; esac
cast abi-decode --input 'f(bool,bytes,uint256,uint256)' "$OUT" | {
  read -r ok; read -r ret; read -r gas; read -r size
  echo "chainId:        $(cast chain-id --rpc-url "$RPC")"
  echo "call ok:        $ok"
  echo "verify() ret:   $ret"
  echo "verify gas:     $gas"
  echo "verifier bytes: $size"
}
