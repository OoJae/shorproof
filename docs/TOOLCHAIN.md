# Toolchain (pinned)

| Tool | Version | How it's installed | Notes |
|---|---|---|---|
| node | 26.0.0 (engines ≥24) | system | |
| pnpm | 11.1.2 | `packageManager` field | `allowBuilds` in `pnpm-workspace.yaml`: esbuild yes, msgpackr-extract no |
| Noir (`nargo`) | 1.0.0 | GitHub release tarball → `~/.nargo/bin` | `curl \| bash` noirup isn't used |
| Poseidon2 (Noir) | `noir-lang/poseidon` v0.4.0 | `circuits/lib/Nargo.toml` | Noir 1.0 moved it out of stdlib |
| Barretenberg (`bb`) | **bb.js 5.3.0** | `circuits/package.json` devDep → `pnpm exec bb` | See below |
| Foundry | 1.8.3 | Homebrew | solc 0.8.30, EVM cancun, optimizer 200 runs |
| Rust | 1.96.0 (host); 1.91.0 for Stylus crates | rustup | `rust/stylus-hello/rust-toolchain.toml` |
| cargo-stylus / stylus-sdk | 0.10.10 | cargo | Activations are currently **paused** on Robinhood Chain (see PHASE0) |
| Next.js / React | 16.5.0 / 19.3.1 | pnpm | Turbopack: workspace TS packages use extensionless relative imports |
| viem | 2.58.10 | pnpm | |
| @noble/post-quantum | 0.7.1 | pnpm | `ml_kem768_x25519` = X-Wing. Self-audited only, no side-channel guarantees |
| @noble/ciphers / hashes | 2.4.0 / 2.5.0 | pnpm | |

## Why `bb` comes from bb.js 5.3.0, not the native 6.1.0 release
The browser prover is bb.js. If the CLI that generates the Solidity verifier and VK were a different version from the in-browser prover, proofs could stop matching the deployed verifier without anyone noticing. npm has no stable 6.x bb.js yet, so the CLI and the browser both use 5.3.0. A native `bb` 6.1.0 sits in `~/.bb/bin`, but nothing uses it.

**Upgrade rule:** bump bb.js, rerun `circuits/scripts/build-verifier.sh`, and the new verifier ships only through the `VerifierRegistry` timelock.

## Verifier build
`circuits/scripts/build-verifier.sh <circuit>` runs: compile → execute → `gates` → `write_vk -t evm` → `prove -t evm` → `verify` → `write_solidity_verifier`. It then:
- renames `HonkVerifier` to `<Name>Verifier`;
- **refuses output that isn't `BaseZKHonkVerifier`**, so a non-ZK verifier can never ship;
- writes a sha256;
- copies the proof and public inputs into `contracts/test/fixtures/<circuit>/`.

The generated verifier needs `ZKTranscriptLib` and `RelationsLib` deployed and linked.
