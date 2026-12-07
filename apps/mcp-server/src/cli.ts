#!/usr/bin/env -S npx tsx
/**
 * shorproof-mcp: an MCP server for private trading in Shorproof (Robinhood Chain testnet).
 *
 *   shorproof-mcp setup [--from <dir>]   fetch the pinned 2 MB proving setup (or copy it from <dir>)
 *   shorproof-mcp import-agent [file]    store an agent credential in the OS keychain (stdin if no file)
 *   shorproof-mcp import-owner           store the owner's recovery phrase in the OS keychain (prompted)
 *   shorproof-mcp issue-agent ...        owner: make agent i's credential under a policy (and fund it)
 *   shorproof-mcp fund-agent ...         owner: add funds to an issued agent
 *   shorproof-mcp revoke-agent --index i owner: move all of agent i's funds back
 *   shorproof-mcp status                 what is configured (never prints secrets)
 *   shorproof-mcp serve                  run the MCP server on stdio (what the AI client launches)
 *
 * Only `serve` talks MCP, and it exposes quotes, swaps and balances: nothing that moves value out
 * of the pool. Owner commands are for the person at the terminal, never tools.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { createPublicClient, http } from "viem";
import { robinhoodTestnet } from "@shorproof/chain";
import {
  type AgentCredential,
  type AgentPolicySpec,
  accountFromEntropy,
  agentAccountFromCredential,
  agentPolicyHash,
  bytesToHex,
  decodeAgentCredential,
  encodeAgentCredential,
  hexToBytes,
  issueAgentCredential,
  phraseToEntropy,
} from "@shorproof/sdk";
import { parseAmount } from "./amounts";
import { assetBySymbol, configPath, loadConfig, type ServerConfig } from "./config";
import { issuedAgentName, type KeyStore, revokedAgentName, secretName, systemKeyStore } from "./keystore";
import pins from "./pins.json" with { type: "json" };
import { checkCrs, crsDir, crsFiles, LocalProver } from "./prover";
import { Trader } from "./trader";
import { PoolWallet } from "./wallet";

const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const out = (s: string) => process.stderr.write(`${s}\n`);

function client(cfg: ServerConfig) {
  return createPublicClient({ chain: robinhoodTestnet, transport: http(cfg.rpcUrl, { retryCount: 3 }) });
}

async function checkChain(cfg: ServerConfig) {
  const id = await client(cfg).getChainId();
  if (id !== cfg.chainId) throw new Error(`the RPC is chain ${id}, not Robinhood Chain testnet (${cfg.chainId})`);
}

function ownerEntropy(ks: KeyStore, cfg: ServerConfig): Uint8Array {
  const hex = ks.get(secretName("owner-entropy", cfg.pool));
  if (!hex) throw new Error("no owner key stored: run `shorproof-mcp import-owner`");
  return hexToBytes(hex);
}

function agentCredential(ks: KeyStore, cfg: ServerConfig): AgentCredential {
  const t = ks.get(secretName("agent-credential", cfg.pool));
  if (!t) throw new Error("no agent credential stored: run `shorproof-mcp import-agent <file>`");
  const c = decodeAgentCredential(t);
  if (c.pool !== cfg.pool || c.network !== "testnet") throw new Error("the stored agent credential is for a different pool");
  return c;
}

function ownerTrader(cfg: ServerConfig, ks: KeyStore) {
  const entropy = ownerEntropy(ks, cfg);
  const acct = accountFromEntropy(entropy, { network: "testnet", pool: cfg.pool });
  entropy.fill(0);
  const pc = client(cfg);
  const wallet = new PoolWallet(acct, pc as never, cfg.pool, cfg.deployBlock, 0n, cfg.batch);
  return { trader: new Trader({ config: cfg, client: pc as never, prover: new LocalProver() }, wallet), acct };
}

// ------------------------------------------------------------------ setup

async function setup(from?: string) {
  const dir = crsDir();
  const f = crsFiles(dir);
  try {
    checkCrs(dir);
    out(`proving setup already in place: ${dir}`);
    return;
  } catch {
    /* fetch it */
  }
  let g1: Buffer;
  let g2: Buffer;
  if (from) {
    g1 = readFileSync(crsFiles(from).g1);
    g2 = readFileSync(crsFiles(from).g2);
  } else {
    out(`downloading ${pins.crs.points} BN254 points (${(pins.crs.points * 64) / 2 ** 20} MB) from ${pins.crsHost} (one time)`);
    const get = async (path: string, bytes?: number) => {
      const res = await fetch(`${pins.crsHost}/${path}`, bytes ? { headers: { Range: `bytes=0-${bytes - 1}` } } : {});
      if (!(res.ok || res.status === 206)) throw new Error(`${path}: HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    };
    g1 = await get("g1.dat", pins.crs.points * 64);
    g2 = await get("g2.dat");
  }
  if (sha256(g1) !== pins.crs.g1Sha256 || sha256(g2) !== pins.crs.g2Sha256) throw new Error("proving setup does not match its pinned hashes; nothing written");
  mkdirSync(dir, { recursive: true });
  writeFileSync(f.g1, g1);
  writeFileSync(f.g2, g2);
  out(`proving setup written to ${dir} (hashes match the pins)`);
}

// ------------------------------------------------------------------ secrets

/**
 * Reads a secret without echo. On a terminal it keeps reading across line breaks until `complete`
 * says the text is whole, so a multi-line paste is consumed here instead of the rest of it landing
 * in the shell (and its history) after this process exits.
 */
async function readSecretLine(prompt: string, complete: (s: string) => boolean = (s) => s.trim().length > 0): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const c of stdin) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString("utf8").trim();
  }
  process.stderr.write(prompt);
  return new Promise((resolve, reject) => {
    let buf = "";
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    const onData = (ch: string) => {
      for (const c of ch) {
        if (c === "\r" || c === "\n") {
          if (!complete(buf)) {
            buf += " ";
            continue;
          }
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off("data", onData);
          process.stderr.write("\n");
          resolve(buf.trim());
          return;
        }
        if (c === "\u0003") {
          stdin.setRawMode(false);
          reject(new Error("cancelled"));
          return;
        }
        if (c === "\u007f") buf = buf.slice(0, -1);
        else buf += c;
      }
    };
    stdin.on("data", onData);
  });
}

const parsesAsJson = (s: string) => {
  try {
    JSON.parse(s);
    return true;
  } catch {
    return false;
  }
};

async function importOwner(cfg: ServerConfig, ks: KeyStore) {
  out("Owner mode lets an AI client trade ALL of this phrase's private funds in this pool (it can't send or withdraw).");
  out("An agent credential (issue-agent) is safer: it is limited by a policy you set.");
  const phrase = await readSecretLine("Recovery phrase (24 words, hidden): ", (s) => s.trim().split(/\s+/).length >= 24);
  const entropy = phraseToEntropy(phrase);
  ks.set(secretName("owner-entropy", cfg.pool), bytesToHex(entropy));
  const npk = accountFromEntropy(entropy, { network: "testnet", pool: cfg.pool }).spend.npk;
  entropy.fill(0);
  out(`stored in ${ks.kind} for pool ${cfg.pool} (note key ${npk.toString(16).slice(0, 10)}…)`);
}

async function importAgent(cfg: ServerConfig, ks: KeyStore, file?: string) {
  const textIn = file ? readFileSync(file, "utf8") : await readSecretLine("Paste the agent credential, then Enter: ", parsesAsJson);
  const c = decodeAgentCredential(textIn);
  if (c.pool !== cfg.pool) throw new Error(`that credential is for pool ${c.pool}, not ${cfg.pool}`);
  ks.set(secretName("agent-credential", cfg.pool), encodeAgentCredential(c));
  out(`agent ${c.index} stored in ${ks.kind}. Delete the credential file now${file ? `: rm ${file}` : ""}.`);
}

// ------------------------------------------------------------------ owner: agents

function policyFromArgs(cfg: ServerConfig, v: Record<string, unknown>): AgentPolicySpec {
  const tokens = (v.token as string[] | undefined) ?? [];
  const pairs = (v.pair as string[] | undefined) ?? [];
  if (!tokens.length || !pairs.length) throw new Error("give at least one --token SYMBOL:maxPerSwap:maxFee and one --pair A/B");
  const assets = tokens.map((t) => {
    const [sym, maxIn, maxFee] = t.split(":");
    const a = assetBySymbol(cfg, sym ?? "");
    if (!a || !maxIn || !maxFee) throw new Error(`bad --token ${t} (want SYMBOL:maxPerSwap:maxFee, e.g. AMD:0.02:0.002)`);
    return { token: a.token, maxIn: parseAmount(maxIn, a.decimals), maxFee: parseAmount(maxFee, a.decimals) };
  });
  const routes = pairs.map((p) => {
    const r = cfg.routes.find((x) => x.name === p || x.name === p.split("/").reverse().join("/"));
    if (!r) throw new Error(`no pair ${p}; available: ${cfg.routes.map((x) => x.name).join(", ")}`);
    return r.bytes;
  });
  const days = Number(v.days ?? 7);
  const perDay = Number(v["swaps-per-day"] ?? 3);
  if (!Number.isInteger(days) || days < 1 || days > 90) throw new Error("--days must be 1 to 90");
  if (!Number.isInteger(perDay) || perDay < 1 || perDay > 100) throw new Error("--swaps-per-day must be 1 to 100");
  const today = Math.floor(Date.now() / 1000 / 86_400);
  return { assets, routes, expiryEpoch: today + days - 1, ticketsPerEpoch: perDay };
}

function issued(ks: KeyStore, cfg: ServerConfig, index: number): AgentCredential {
  const t = ks.get(issuedAgentName(cfg.pool, index));
  if (!t) throw new Error(`no issued agent ${index} for this pool in ${ks.kind}`);
  return decodeAgentCredential(t);
}

function parseFund(cfg: ServerConfig, s: string) {
  const [sym, amt] = s.split(":");
  const a = assetBySymbol(cfg, sym ?? "");
  if (!a || !amt) throw new Error(`bad --fund ${s} (want SYMBOL:amount, e.g. AMD:0.05)`);
  return { symbol: a.symbol, amount: parseAmount(amt, a.decimals) };
}

async function issueAgent(cfg: ServerConfig, ks: KeyStore, v: Record<string, unknown>) {
  const index = Number(v.index);
  if (!Number.isInteger(index) || index < 0) throw new Error("--index must be a non-negative integer");
  if (ks.has(issuedAgentName(cfg.pool, index))) {
    throw new Error(`agent ${index} was already issued; use another --index (an index is never reused, even after revoke-agent, because its key is the same)`);
  }
  const policy = policyFromArgs(cfg, v);
  const entropy = ownerEntropy(ks, cfg);
  const cred = issueAgentCredential(entropy, { network: "testnet", pool: cfg.pool }, index, policy);
  entropy.fill(0);
  ks.set(issuedAgentName(cfg.pool, index), encodeAgentCredential(cred));
  out(`agent ${index} issued (policy hash ${agentPolicyHash(cred).toString(16).slice(0, 12)}…, expires ${new Date((policy.expiryEpoch + 1) * 86_400_000).toISOString().replace(".000Z", "Z")})`);
  if (v.install) {
    ks.set(secretName("agent-credential", cfg.pool), encodeAgentCredential(cred));
    out(`installed as this machine's agent credential (${ks.kind})`);
  }
  if (v.out) {
    const path = String(v.out);
    try {
      // "wx": create only, never follow or overwrite something already there.
      writeFileSync(path, encodeAgentCredential(cred), { mode: 0o600, flag: "wx" });
    } catch (e) {
      if ((e as { code?: string }).code === "EEXIST") throw new Error(`${path} exists; not overwriting`);
      throw e;
    }
    out(`credential written to ${path} (mode 600). Move it to the agent's machine, run \`shorproof-mcp import-agent ${path}\` there, then delete it.`);
  }
  if (v.fund) await fundAgent(cfg, ks, { index, fund: v.fund });
}

async function fundAgent(cfg: ServerConfig, ks: KeyStore, v: Record<string, unknown>) {
  const cred = issued(ks, cfg, Number(v.index));
  if (ks.has(revokedAgentName(cfg.pool, cred.index))) throw new Error(`agent ${cred.index} was revoked; issue a new --index instead of funding a revoked key`);
  const { symbol, amount } = parseFund(cfg, String(v.fund));
  await checkChain(cfg);
  const { trader } = ownerTrader(cfg, ks);
  out(`funding agent ${cred.index} with ${String(v.fund).split(":")[1]} ${symbol} (proving locally, sending through ${cfg.relayerUrl})…`);
  const r = await trader.fundAgent(cred, symbol, amount);
  out(`funded: ${r.explorer} (relayer fee ${r.fee}, proof ${r.proveMs} ms)`);
}

async function revokeAgent(cfg: ServerConfig, ks: KeyStore, v: Record<string, unknown>) {
  const cred = issued(ks, cfg, Number(v.index));
  await checkChain(cfg);
  const { trader, acct } = ownerTrader(cfg, ks);
  // Marked first: even if moving the funds fails part-way, this index is never funded again.
  ks.set(revokedAgentName(cfg.pool, cred.index), new Date().toISOString().slice(0, 10).replaceAll("-", ""));
  out(`revoking agent ${cred.index}: moving its notes back to you…`);
  const r = await trader.revokeAgent(cred, acct.spend.sk);
  out(r.moved.length ? `moved back: ${r.moved.join(", ")}\n${r.txs.map((t) => `  ${cfg.explorer}/tx/${t}`).join("\n")}` : "nothing was moved");
  if (r.left.length) {
    out(`NOT moved (the agent's key can still trade these within its policy until they are):\n${r.left.map((l) => `  ${l}`).join("\n")}`);
    out(`Run revoke-agent --index ${cred.index} again, or with another relayer.`);
    process.exitCode = 2;
  } else {
    out(`Agent ${cred.index} has nothing left to spend.`);
  }
  out(`Agent ${cred.index} is marked revoked here, so fund-agent refuses it.`);
}

// ------------------------------------------------------------------ serve / status

async function serve(cfg: ServerConfig, ks: KeyStore) {
  await import("./stdout-guard");
  const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");
  const { createServer } = await import("./server");
  checkCrs();
  await checkChain(cfg);
  const pc = client(cfg);
  const prover = new LocalProver();
  let trader: Trader;
  if (cfg.mode === "agent") {
    const c = agentCredential(ks, cfg);
    const wallet = new PoolWallet(agentAccountFromCredential(c), pc as never, cfg.pool, cfg.deployBlock, agentPolicyHash(c), cfg.batch);
    trader = new Trader({ config: cfg, client: pc as never, prover }, wallet, c);
  } else {
    trader = ownerTrader(cfg, ks).trader;
  }
  if (ks.kind.startsWith("INSECURE")) out(`warning: keys come from an ${ks.kind}`);
  if (cfg.mode === "owner") {
    out("owner mode: the AI client can trade ALL of this phrase's private funds in this pool (within autoApproveUpTo/autoApproveDailyUpTo without asking). Prefer an agent key.");
  }
  const server = createServer(trader);
  await server.connect(new StdioServerTransport());
  out(`shorproof-mcp serving (${cfg.mode} mode, pool ${cfg.pool}) on stdio`);
  const stop = async () => {
    await prover.close();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

async function status(cfg: ServerConfig, ks: KeyStore) {
  const has = (n: string) => (ks.has(n) ? "stored" : "missing");
  let crs = "ok";
  try {
    checkCrs();
  } catch (e) {
    crs = (e as Error).message;
  }
  out(
    [
      `config        ${configPath()}${existsSync(configPath()) ? "" : " (not found; defaults)"}`,
      `mode          ${cfg.mode}`,
      `pool          ${cfg.pool} (Robinhood Chain testnet)`,
      `relayer       ${cfg.relayerUrl}`,
      `keychain      ${ks.kind}`,
      `owner key     ${has(secretName("owner-entropy", cfg.pool))}`,
      `agent key     ${has(secretName("agent-credential", cfg.pool))}`,
      `proving setup ${crs}`,
    ].join("\n"),
  );
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      from: { type: "string" },
      index: { type: "string" },
      token: { type: "string", multiple: true },
      pair: { type: "string", multiple: true },
      days: { type: "string" },
      "swaps-per-day": { type: "string" },
      fund: { type: "string" },
      out: { type: "string" },
      install: { type: "boolean" },
    },
  });
  const [cmd = "serve", arg] = positionals;
  const cfg = loadConfig();
  if (cmd === "serve") return serve(cfg, systemKeyStore());
  // One-shot commands exit when done (the prover's worker threads would otherwise keep node alive).
  const done = (code = process.exitCode ?? 0) => process.exit(code);
  if (cmd === "setup") return setup(values.from).then(() => done());
  const ks = systemKeyStore();
  const run: Record<string, () => Promise<void>> = {
    status: () => status(cfg, ks),
    "import-owner": () => importOwner(cfg, ks),
    "import-agent": () => importAgent(cfg, ks, arg),
    "issue-agent": () => issueAgent(cfg, ks, values),
    "fund-agent": () => fundAgent(cfg, ks, values),
    "revoke-agent": () => revokeAgent(cfg, ks, values),
  };
  const f = run[cmd];
  if (!f) throw new Error(`unknown command ${cmd}`);
  await f();
  done();
}

main().catch((e) => {
  // The person at the terminal reads this, not a model.
  out(`shorproof-mcp: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
