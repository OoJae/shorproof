import { type FormEvent, useMemo, useState } from "react";
import {
  type Account,
  accountFromEntropy,
  generateRecoveryPhrase,
  isValidRecoveryPhrase,
  MIN_PASSWORD_LENGTH,
  normalizePhrase,
  phraseToEntropy,
  WrongPasswordError,
} from "@shorproof/sdk";
import { createVault, forgetVault, loadVault, unlock } from "../lib/privateWallet";
import { KEY_SCOPE } from "../lib/config";
import { errorText } from "../lib/format";
import { Button, Card, Field, Notice } from "./ui";

type Mode = "welcome" | "create" | "confirm" | "restore" | "password" | "unlock";

export function Onboarding({ onReady }: { onReady: (a: Account) => void }) {
  const hasVault = !!loadVault();
  const [mode, setMode] = useState<Mode>(hasVault ? "unlock" : "welcome");
  const [phrase, setPhrase] = useState("");

  return (
    <div className="mx-auto w-full max-w-2xl">
      {mode === "welcome" && <Welcome onCreate={() => (setPhrase(generateRecoveryPhrase()), setMode("create"))} onRestore={() => setMode("restore")} />}
      {mode === "create" && <ShowPhrase phrase={phrase} onNext={() => setMode("confirm")} onBack={() => setMode("welcome")} />}
      {mode === "confirm" && <ConfirmPhrase phrase={phrase} onNext={() => setMode("password")} onBack={() => setMode("create")} />}
      {mode === "restore" && (
        <RestorePhrase
          onNext={(p) => {
            setPhrase(p);
            setMode("password");
          }}
          onBack={() => setMode(hasVault ? "unlock" : "welcome")}
        />
      )}
      {mode === "password" && <SetPassword phrase={phrase} onDone={onReady} />}
      {mode === "unlock" && <Unlock onReady={onReady} onRestore={() => setMode("restore")} />}
    </div>
  );
}

function Welcome({ onCreate, onRestore }: { onCreate: () => void; onRestore: () => void }) {
  return (
    <Card className="space-y-6">
      <div className="space-y-3">
        <p className="label">Private wallet · Robinhood Chain testnet</p>
        <h1 className="serif text-4xl leading-tight sm:text-5xl">Private trades that outlive Q-Day.</h1>
        <p className="text-ash">
          Your private account is a 24-word recovery phrase made in this browser. It never touches a server, and it isn't derived
          from your wallet's signature: a future quantum computer that cracks your wallet key still can't open your private notes.
        </p>
      </div>
      <div className="flex flex-wrap gap-3">
        <Button onClick={onCreate}>Create a private account</Button>
        <Button variant="ghost" onClick={onRestore}>
          Restore from a phrase
        </Button>
      </div>
      <Notice tone="warn">Testnet only. Unaudited. Not affiliated with Robinhood Markets, Inc.</Notice>
    </Card>
  );
}

function ShowPhrase({ phrase, onNext, onBack }: { phrase: string; onNext: () => void; onBack: () => void }) {
  const [saved, setSaved] = useState(false);
  const words = phrase.split(" ");
  return (
    <Card className="space-y-5">
      <div className="space-y-2">
        <p className="label">Step 1 of 3</p>
        <h2 className="serif text-3xl">Your recovery phrase</h2>
        <p className="text-ash">
          Write these 24 words down, in order, somewhere offline. They are the only way to recover your private balance. Anyone who
          has them can spend it and read your private history.
        </p>
      </div>
      <ol className="grid grid-cols-2 gap-2 sm:grid-cols-4" aria-label="Recovery phrase">
        {words.map((w, i) => (
          <li key={i} className="flex items-baseline gap-2 rounded-md border border-rule bg-onyx px-3 py-2 font-mono text-sm">
            <span className="w-5 text-right text-xs text-ash tabular">{i + 1}</span>
            <span data-testid={`word-${i + 1}`}>{w}</span>
          </li>
        ))}
      </ol>
      <Notice tone="warn">
        This is a <strong>Shorproof recovery phrase, not a wallet seed phrase</strong>. Never type it into MetaMask, another wallet
        or any website, and never share it. The only place it belongs is this app's Restore screen.
      </Notice>
      <label className="flex items-center gap-2.5 text-sm">
        <input type="checkbox" className="size-4 accent-[var(--color-copper)]" checked={saved} onChange={(e) => setSaved(e.target.checked)} />
        I've written all 24 words down.
      </label>
      <div className="flex gap-3">
        <Button variant="ghost" onClick={onBack}>
          Back
        </Button>
        <Button disabled={!saved} onClick={onNext}>
          Continue
        </Button>
      </div>
    </Card>
  );
}

function ConfirmPhrase({ phrase, onNext, onBack }: { phrase: string; onNext: () => void; onBack: () => void }) {
  const words = phrase.split(" ");
  const picks = useMemo(() => {
    const idx = new Set<number>();
    const r = new Uint32Array(8);
    crypto.getRandomValues(r);
    for (const x of r) {
      idx.add(x % 24);
      if (idx.size === 3) break;
    }
    return [...idx].sort((a, b) => a - b);
  }, []);
  const [answers, setAnswers] = useState<string[]>(["", "", ""]);
  const ok = picks.every((p, i) => answers[i]!.trim().toLowerCase() === words[p]);
  return (
    <Card className="space-y-5">
      <div className="space-y-2">
        <p className="label">Step 2 of 3</p>
        <h2 className="serif text-3xl">Check your copy</h2>
        <p className="text-ash">Type these words from what you wrote down.</p>
      </div>
      <div className="grid gap-3 sm:grid-cols-3">
        {picks.map((p, i) => (
          <Field key={p} label={`Word ${p + 1}`}>
            <input
              className="field"
              autoComplete="off"
              spellCheck={false}
              autoCapitalize="none"
              value={answers[i]}
              onChange={(e) => setAnswers((a) => a.map((v, j) => (j === i ? e.target.value : v)))}
            />
          </Field>
        ))}
      </div>
      <div className="flex gap-3">
        <Button variant="ghost" onClick={onBack}>
          Show the words again
        </Button>
        <Button disabled={!ok} onClick={onNext}>
          Continue
        </Button>
      </div>
    </Card>
  );
}

function RestorePhrase({ onNext, onBack }: { onNext: (phrase: string) => void; onBack: () => void }) {
  const [text, setText] = useState("");
  const words = normalizePhrase(text).split(" ").filter(Boolean);
  const valid = isValidRecoveryPhrase(text);
  return (
    <Card className="space-y-5">
      <div className="space-y-2">
        <p className="label">Restore</p>
        <h2 className="serif text-3xl">Enter your recovery phrase</h2>
        <p className="text-ash">
          The 24 words from when you created your private account. They stay in this browser; your notes are found by scanning the
          pool locally.
        </p>
      </div>
      <Field label="Recovery phrase" hint={text && !valid ? `${words.length} of 24 words${words.length === 24 ? " — one of them is wrong" : ""}` : undefined}>
        <textarea
          className="field min-h-32 resize-y"
          autoComplete="off"
          spellCheck={false}
          autoCapitalize="none"
          value={text}
          onChange={(e) => setText(e.target.value)}
          aria-label="Recovery phrase"
        />
      </Field>
      <div className="flex gap-3">
        <Button variant="ghost" onClick={onBack}>
          Back
        </Button>
        <Button disabled={!valid} onClick={() => onNext(normalizePhrase(text))}>
          Continue
        </Button>
      </div>
    </Card>
  );
}

function SetPassword({ phrase, onDone }: { phrase: string; onDone: (a: Account) => void }) {
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const replacing = !!loadVault();
  const ok = pw.length >= MIN_PASSWORD_LENGTH && pw === pw2;

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      const entropy = phraseToEntropy(phrase);
      await createVault(entropy, pw);
      const account = accountFromEntropy(entropy, KEY_SCOPE);
      entropy.fill(0);
      onDone(account);
    } catch (e) {
      setErr(errorText(e));
      setBusy(false);
    }
  }

  return (
    <Card>
      <form className="space-y-5" onSubmit={submit}>
        <div className="space-y-2">
          <p className="label">Step 3 of 3</p>
          <h2 className="serif text-3xl">Lock it on this device</h2>
          <p className="text-ash">
            The phrase is stored here encrypted with this password, so you don't retype 24 words every visit. The password only
            protects this browser's copy; the phrase is your real backup.
          </p>
        </div>
        {replacing && <Notice tone="warn">This replaces the private account already saved in this browser. Make sure you have its phrase.</Notice>}
        <Field label="Password" hint={`At least ${MIN_PASSWORD_LENGTH} characters.`}>
          <input className="field" type="password" autoComplete="new-password" value={pw} onChange={(e) => setPw(e.target.value)} />
        </Field>
        <Field label="Repeat password">
          <input className="field" type="password" autoComplete="new-password" value={pw2} onChange={(e) => setPw2(e.target.value)} />
        </Field>
        {err && <Notice tone="error">{err}</Notice>}
        <Button type="submit" busy={busy} disabled={!ok}>
          {busy ? "Encrypting…" : "Open my private wallet"}
        </Button>
      </form>
    </Card>
  );
}

function Unlock({ onReady, onRestore }: { onReady: (a: Account) => void; onRestore: () => void }) {
  const [pw, setPw] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [forgetting, setForgetting] = useState(false);
  const [confirmText, setConfirmText] = useState("");

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      onReady(await unlock(pw));
    } catch (e) {
      setErr(e instanceof WrongPasswordError ? "Wrong password." : errorText(e));
      setBusy(false);
    }
  }

  return (
    <Card className="space-y-5">
      <form className="space-y-5" onSubmit={submit}>
        <div className="space-y-2">
          <p className="label">Welcome back</p>
          <h2 className="serif text-3xl">Unlock your private wallet</h2>
        </div>
        <Field label="Password">
          <input className="field" type="password" autoComplete="current-password" autoFocus value={pw} onChange={(e) => setPw(e.target.value)} />
        </Field>
        {err && <Notice tone="error">{err}</Notice>}
        <div className="flex flex-wrap gap-3">
          <Button type="submit" busy={busy} disabled={!pw}>
            {busy ? "Unlocking…" : "Unlock"}
          </Button>
          <Button type="button" variant="ghost" onClick={onRestore}>
            Use a different phrase
          </Button>
        </div>
      </form>
      <div className="border-t border-rule pt-4">
        {!forgetting ? (
          <button className="text-sm text-ash underline-offset-4 hover:underline" onClick={() => setForgetting(true)}>
            Forgot the password? Remove this account from the browser
          </button>
        ) : (
          <div className="space-y-3">
            <Notice tone="warn">
              This deletes the encrypted copy in this browser. Your private balance is safe on-chain, but you'll need your 24-word
              phrase to get it back. Type <span className="font-mono">REMOVE</span> to confirm.
            </Notice>
            <div className="flex gap-3">
              <input className="field max-w-48" value={confirmText} onChange={(e) => setConfirmText(e.target.value)} aria-label="Type REMOVE to confirm" />
              <Button
                variant="danger"
                disabled={confirmText !== "REMOVE"}
                onClick={() => {
                  forgetVault();
                  location.reload();
                }}
              >
                Remove
              </Button>
              <Button variant="ghost" onClick={() => setForgetting(false)}>
                Cancel
              </Button>
            </div>
          </div>
        )}
      </div>
    </Card>
  );
}
