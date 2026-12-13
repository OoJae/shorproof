# @shorproof/mcp-server

`shorproof-mcp` is an MCP server that lets an AI client trade privately in Shorproof Pool v3 on Robinhood Chain **testnet**:

- quotes, private swaps and balances;
- sealed batch orders (place, list, cancel);
- proofs made on this machine;
- transactions sent by a relayer.

It has no tools that send or withdraw.

Setup, client configuration, agent policies and the threat model are in [docs/MCP.md](../../docs/MCP.md).

```bash
pnpm test           # units + in-memory MCP client
pnpm e2e:fork       # full run against an anvil fork (see docs/MCP.md#testing)
pnpm e2e:batch:testnet  # batch orders on testnet through a relayer (needs E2E_RELAYER_URL)
```
