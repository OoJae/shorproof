# Security

Shorproof is in development and **unaudited**. Everything runs on Robinhood Chain **testnet**; nothing is deployed on mainnet. Please don't keep real value in anything built from this repo.

## Reporting a vulnerability

Report privately through GitHub: **Security → Report a vulnerability** on this repository ([direct link](https://github.com/OoJae/shorproof/security/advisories/new)). Please don't open a public issue for a vulnerability.

A useful report includes:

- what is affected (circuit, contract, SDK, wallet, relayer or MCP server) and the commit you looked at;
- what an attacker can do, and what they need first;
- steps or a test that reproduces it.

We aim to acknowledge reports within 72 hours. Once a fix ships, we publish what happened and credit you by name or handle, unless you'd rather stay anonymous.

Mistakes in our claims count too. If [docs/CLAIMS.md](docs/CLAIMS.md) or the site says something the code doesn't back up, report it the same way, or publicly if it isn't exploitable.

## In scope

- Noir circuits in `circuits/`
- Solidity contracts in `contracts/src/` and their deployments listed in `deployments/`
- The SDK (`packages/sdk`), including key derivation and note encryption
- The web wallet (`apps/web`), the relayer (`services/relayer`) and the MCP server (`apps/mcp-server`)
- shorproof.dev, app.shorproof.dev and relay.shorproof.dev

## Out of scope

- Robinhood Chain itself, the Stock Token contracts and other third-party contracts (Uniswap v4, Chainlink, Pons)
- The $SHOR token contract, which is Pons' standard launch contract
- Known limitations already stated in [docs/CLAIMS.md](docs/CLAIMS.md), such as BN254 soundness against a quantum attacker
- Denial of service through traffic volume, and reports from automated scanners without a demonstrated impact

## Rewards

There is no paid bug bounty yet; we'll announce one if that changes. The on-chain Shor Bounty canaries ([docs/EMERGENCY.md](docs/EMERGENCY.md)) are separate: a valid proof that a curve is broken pays the canary's ETH pot and triggers the hatch. On testnet that pot is testnet ETH. They aren't a vulnerability reward.
