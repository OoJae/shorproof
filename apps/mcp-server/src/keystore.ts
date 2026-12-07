/**
 * Secrets live in the OS keychain, never in the config file or the MCP client's settings:
 *   macOS  : the login keychain, through /usr/bin/security
 *   Linux  : the Secret Service (GNOME Keyring, KWallet), through secret-tool
 * Values are written over stdin, never as command-line arguments (which `ps` shows).
 *
 * Owner secrets (the phrase's entropy, issued agent credentials) are stored on macOS with an
 * EMPTY list of trusted apps: every read shows a macOS dialog the person must answer, so another
 * program running as this user (an AI client's shell tool, say) can't read them silently. Click
 * "Allow", never "Always Allow". The Secret Service on Linux has no per-app rule like this: there,
 * any program running as this user can read them. The agent credential is stored without the
 * prompt: what it can do is bounded by its on-chain policy, and the agent-mode server reads it at
 * every start.
 *
 * SHORPROOF_MCP_KEYFILE=<path> swaps in a plain JSON file (mode 0600 required). It exists for
 * tests and forks only; the server says so on stderr when it is used.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";

export interface KeyStore {
  readonly kind: string;
  get(name: string): string | null;
  /** Whether an entry exists, without reading (or prompting for) its secret. */
  has(name: string): boolean;
  set(name: string, value: string): void;
  delete(name: string): void;
}

const SERVICE = "dev.shorproof.mcp";

/** The keychain entry names this server uses. Scoped by pool so a new pool never reuses a secret. */
export const secretName = (kind: "owner-entropy" | "agent-credential", pool: string): string => `${kind}:${pool.toLowerCase()}`;
export const issuedAgentName = (pool: string, index: number): string => `issued-agent:${pool.toLowerCase()}:${index}`;
/** Set once an agent index is revoked; that index is never funded again (its key may have leaked). */
export const revokedAgentName = (pool: string, index: number): string => `revoked-agent:${pool.toLowerCase()}:${index}`;

/** Entries whose every read needs the person's OK (macOS). */
export const isOwnerSecret = (name: string): boolean => name.startsWith("owner-entropy:") || name.startsWith("issued-agent:");

const NOT_FOUND = 44; // `security` exit status for "item not found"

class MacKeychain implements KeyStore {
  readonly kind = "macOS keychain";
  get(name: string): string | null {
    try {
      const b64 = execFileSync("/usr/bin/security", ["find-generic-password", "-s", SERVICE, "-a", name, "-w"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      return Buffer.from(b64, "base64").toString("utf8");
    } catch (e) {
      if ((e as { status?: number }).status === NOT_FOUND) return null;
      throw new Error(`the keychain refused to give out ${name.split(":")[0]} (was the macOS prompt denied?)`);
    }
  }

  has(name: string): boolean {
    return this.exists(name);
  }

  /** Whether an entry exists, without reading its secret (no prompt). */
  private exists(name: string): boolean {
    try {
      execFileSync("/usr/bin/security", ["find-generic-password", "-s", SERVICE, "-a", name], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  }
  set(name: string, value: string): void {
    if (!/^[a-z-]+:[0-9a-z:x]+$/.test(name)) throw new Error("bad keychain entry name");
    // Stored as base64 (no quotes to escape). `security -i` reads its command from stdin, so the
    // secret never appears in argv.
    const b64 = Buffer.from(value, "utf8").toString("base64");
    const protect = isOwnerSecret(name);
    // An existing entry keeps its old access list on update, so replace it outright.
    if (protect) this.delete(name);
    execFileSync("/usr/bin/security", ["-i"], {
      input: `add-generic-password -U -s ${SERVICE} -a "${name}" -l "Shorproof MCP ${name.split(":")[0]}"${protect ? ' -T ""' : ""} -w "${b64}"\n`,
      stdio: ["pipe", "ignore", "pipe"],
    });
    // Check without reading a protected secret back (which would prompt).
    if (protect ? !this.exists(name) : this.get(name) !== value) throw new Error("the keychain did not store the secret");
  }
  delete(name: string): void {
    try {
      execFileSync("/usr/bin/security", ["delete-generic-password", "-s", SERVICE, "-a", name], { stdio: "ignore" });
    } catch {
      /* not there */
    }
  }
}

class SecretTool implements KeyStore {
  readonly kind = "Secret Service (secret-tool)";
  get(name: string): string | null {
    try {
      const v = execFileSync("secret-tool", ["lookup", "service", SERVICE, "account", name], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      return v.length ? v : null;
    } catch {
      return null;
    }
  }
  has(name: string): boolean {
    return this.get(name) !== null;
  }
  set(name: string, value: string): void {
    execFileSync("secret-tool", ["store", "--label", `Shorproof MCP ${name.split(":")[0]}`, "service", SERVICE, "account", name], {
      input: value,
      stdio: ["pipe", "ignore", "pipe"],
    });
    if (this.get(name) !== value) throw new Error("the Secret Service did not store the secret");
  }
  delete(name: string): void {
    try {
      execFileSync("secret-tool", ["clear", "service", SERVICE, "account", name], { stdio: "ignore" });
    } catch {
      /* not there */
    }
  }
}

/** Tests and forks only. Refuses a file other users can read. */
export class FileKeyStore implements KeyStore {
  readonly kind: string;
  constructor(private readonly path: string) {
    this.kind = `INSECURE key file ${path} (tests and forks only)`;
  }
  private read(): Record<string, string> {
    if (!existsSync(this.path)) return {};
    if ((statSync(this.path).mode & 0o077) !== 0) throw new Error(`${this.path} must not be readable by other users (chmod 600)`);
    return JSON.parse(readFileSync(this.path, "utf8")) as Record<string, string>;
  }
  get(name: string): string | null {
    return this.read()[name] ?? null;
  }
  has(name: string): boolean {
    return this.get(name) !== null;
  }
  set(name: string, value: string): void {
    const all = { ...this.read(), [name]: value };
    writeFileSync(this.path, JSON.stringify(all, null, 2), { mode: 0o600 });
    chmodSync(this.path, 0o600);
  }
  delete(name: string): void {
    const all = this.read();
    delete all[name];
    writeFileSync(this.path, JSON.stringify(all, null, 2), { mode: 0o600 });
  }
}

export class MemoryKeyStore implements KeyStore {
  readonly kind = "memory";
  private readonly m = new Map<string, string>();
  get(name: string) {
    return this.m.get(name) ?? null;
  }
  has(name: string) {
    return this.m.has(name);
  }
  set(name: string, value: string) {
    this.m.set(name, value);
  }
  delete(name: string) {
    this.m.delete(name);
  }
}

export function systemKeyStore(): KeyStore {
  const file = process.env.SHORPROOF_MCP_KEYFILE;
  if (file) return new FileKeyStore(file);
  if (process.platform === "darwin") return new MacKeychain();
  if (process.platform === "linux") {
    try {
      execFileSync("secret-tool", ["--version"], { stdio: "ignore" });
      return new SecretTool();
    } catch {
      throw new Error("no Secret Service: install libsecret-tools (secret-tool) and a keyring");
    }
  }
  throw new Error(`no supported keychain on ${process.platform}`);
}
