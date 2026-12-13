"use client";

import dynamic from "next/dynamic";
import { useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { BUDGET_NETWORK_LABEL, budgetNetwork } from "@/lib/budget/network";

const WalletMultiButton = dynamic(async () => (await import("@solana/wallet-adapter-react-ui")).WalletMultiButton, { ssr: false });

const NETWORK_LABEL = BUDGET_NETWORK_LABEL[budgetNetwork()];
const ACTIVATE_POLL_MS = 3000;

type View = {
  id: string;
  budget: string;
  payer: string;
  token: string;
  total: string;
  decimals: number;
  providers: { name: string; payee: string }[];
  judged: boolean;
  openHours: number;
  claimBy: number;
  state: "unclaimed" | "claimed" | "expired";
  emailConfirm: boolean;
};

const card = "rounded-2xl border border-white/10 bg-paper-raised p-5";
const primary = "rounded-xl bg-brand-green px-5 py-3 font-semibold text-black disabled:opacity-50";

function amount(units: string, decimals: number): string {
  const v = BigInt(units);
  const base = BigInt(10) ** BigInt(decimals);
  const frac = (v % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return frac ? `${v / base}.${frac}` : (v / base).toString();
}

function errorText(body: unknown, fallback: string): string {
  const message = (body as { error?: { message?: unknown } } | null)?.error?.message;
  return typeof message === "string" ? message : fallback;
}

/** A fresh agent key, made in this browser: the relay only ever sees its hash. */
async function newKey(): Promise<{ secret: string; sha256: string }> {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const secret = `rap_budget_${btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret).buffer as ArrayBuffer));
  return { secret, sha256: Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("") };
}

/** Opens this page inside a phone wallet's own browser, where the wallet can sign. */
function openInWallet(wallet: "Phantom" | "Solflare") {
  const u = encodeURIComponent(window.location.href);
  const ref = encodeURIComponent(window.location.origin);
  window.location.href = wallet === "Phantom" ? `https://phantom.app/ul/browse/${u}?ref=${ref}` : `https://solflare.com/ul/v1/browse/${u}?ref=${ref}`;
}

/**
 * The claim page for a Budget bought by phone QR (#1489). Opened in the
 * paying wallet's own browser: the wallet that paid signs the ordinary
 * authorization, naming the alert email and the hash of a key made here, and
 * the key is shown here once. The page that showed the QR never had it.
 */
export default function BudgetClaim() {
  const params = useSearchParams();
  const budget = params.get("b") ?? "";
  const { publicKey, signMessage } = useWallet();
  const [view, setView] = useState<View | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [key, setKey] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!budget) return;
    let live = true;
    void (async () => {
      try {
        const response = await fetch(`/api/budget/v1/qr/claim?b=${encodeURIComponent(budget)}`, { cache: "no-store" });
        const body = await response.json();
        if (!live) return;
        if (!response.ok) setProblem(errorText(body, "This Budget could not be found."));
        else setView(body as View);
      } catch {
        if (live) setProblem("This Budget could not be read. Check your connection and reload.");
      }
    })();
    return () => {
      live = false;
    };
  }, [budget]);

  const rightWallet = view && publicKey && publicKey.toBase58() === view.payer;

  async function claim() {
    if (!view || !publicKey || !signMessage || !rightWallet) return;
    setProblem(null);
    setBusy("Making your key…");
    try {
      const made = await newKey();
      const prepared = await fetch("/api/budget/v1/qr/claim/message", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ budget: view.budget, email: email.trim(), agentKeySha256: made.sha256 }),
      });
      const terms = (await prepared.json()) as { message?: string; issuedAt?: number };
      if (!prepared.ok || !terms.message || typeof terms.issuedAt !== "number") {
        setProblem(errorText(terms, "The claim could not be prepared. Nothing was signed."));
        return;
      }
      setBusy("Sign in your wallet…");
      const signature = await signMessage(Uint8Array.from(atob(terms.message), (c) => c.charCodeAt(0)));
      setBusy("Claiming…");
      const response = await fetch("/api/budget/v1/qr/claim", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ budget: view.budget, email: email.trim(), agentKeySha256: made.sha256, issuedAt: terms.issuedAt, signature: btoa(String.fromCharCode(...signature)) }),
      });
      const body = (await response.json()) as { id?: string };
      if (!response.ok || !body.id) {
        setProblem(errorText(body, "The key could not be claimed."));
        return;
      }
      setKey(`${made.secret}.${body.id}`);
      setBusy("Switching the key on…");
      for (let i = 0; i < 60; i++) {
        try {
          const activated = await fetch("/api/budget/v1/activate", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: body.id }), cache: "no-store" });
          const status = (await activated.json()) as { status?: string };
          if (activated.ok && status.status === "open") {
            setOpen(true);
            return;
          }
          if (!activated.ok && activated.status !== 503 && activated.status !== 429) {
            setProblem(errorText(status, "The key is claimed but could not be switched on yet. Keep it, and reload this page in a minute."));
            return;
          }
        } catch {
          // Retried.
        }
        await new Promise((resolve) => setTimeout(resolve, ACTIVATE_POLL_MS));
      }
      setProblem("The key is claimed; the Budget is still settling on chain. Keep the key: it starts working within a few minutes.");
    } catch {
      setProblem("The claim stopped before it finished. If your wallet signed, reload this page to see where it got to.");
    } finally {
      setBusy(null);
    }
  }

  async function copy() {
    if (!key) return;
    await navigator.clipboard.writeText(key);
    setCopied(true);
  }

  return (
    <>
      <header className={card}>
        <p className="section-label">Budget</p>
        <h1 className="mt-2 font-display text-3xl font-bold tracking-tight">Claim your agent&apos;s key</h1>
        <p className="mt-3 text-sm leading-6 text-gray-300">
          You paid for this Budget from your phone. Connect the same wallet, give an email for alerts and sign once. Your agent&apos;s key is made here, on this device, and shown
          once.
        </p>
      </header>

      {!budget || problem ? (
        <p className="rounded-xl border border-red-400/40 bg-red-500/10 p-4 text-sm text-red-100" role="alert" data-testid="claim-problem">
          {budget ? problem : "This link names no Budget."}
        </p>
      ) : null}

      {view ? (
        <section className={card} data-testid="claim-terms">
          <dl className="grid grid-cols-[auto,1fr] gap-x-4 gap-y-2 text-sm">
            <dt className="text-gray-400">Budget</dt>
            <dd>
              {amount(view.total, view.decimals)} {view.token}, open {view.openHours} h, {view.judged ? "with the RAP judge" : "no judge"}
            </dd>
            <dt className="text-gray-400">May pay</dt>
            <dd>{view.providers.map((p) => p.name).join(", ")}</dd>
            <dt className="text-gray-400">Paid by</dt>
            <dd className="break-all">{view.payer}</dd>
            <dt className="text-gray-400">Network</dt>
            <dd>{NETWORK_LABEL}</dd>
          </dl>
        </section>
      ) : null}

      {view && view.state === "claimed" && !key ? <p className={card}>This Budget&apos;s key has already been claimed. If that was not you, close the Budget from the Budget page with your wallet.</p> : null}
      {view && view.state === "expired" && !key ? (
        <p className={card}>
          The time to claim this key has passed. Nothing can be spent from this Budget: close it from the Budget page with your wallet to get everything back.
        </p>
      ) : null}

      {view && view.state === "unclaimed" && !key ? (
        <section className={`${card} space-y-4`}>
          {!publicKey ? (
            <div className="space-y-3">
              <WalletMultiButton />
              <p className="text-sm text-gray-400">No wallet to connect? Open this page in your wallet app&apos;s own browser:</p>
              <div className="flex flex-wrap gap-3">
                {(["Phantom", "Solflare"] as const).map((w) => (
                  <button key={w} type="button" onClick={() => openInWallet(w)} className="text-brand-green underline">
                    Open in {w}
                  </button>
                ))}
              </div>
            </div>
          ) : !rightWallet ? (
            <p className="text-sm text-amber-200" data-testid="claim-wrong-wallet">
              This wallet did not pay for this Budget. Connect the wallet that paid ({view.payer.slice(0, 4)}…{view.payer.slice(-4)}).
            </p>
          ) : (
            <>
              <label className="block text-sm">
                <span className="text-gray-300">Email for alerts about this Budget</span>
                <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} className="mt-1 w-full rounded-xl border border-white/15 bg-black/30 px-3 py-2" autoComplete="email" data-testid="claim-email" />
              </label>
              {view.emailConfirm ? <p className="text-sm text-gray-400">This network asks you to confirm the email first: you get a link by email before the key is made.</p> : null}
              <button type="button" onClick={claim} disabled={busy !== null || !email.includes("@") || !signMessage} className={primary} data-testid="claim-start">
                {busy ?? "Sign and claim my agent's key"}
              </button>
              <p className="text-sm text-gray-400">Your wallet signs a message, not a payment. It names the providers, the amounts, your email and your new key&apos;s fingerprint.</p>
            </>
          )}
        </section>
      ) : null}

      {key ? (
        <section className="space-y-3 rounded-3xl border border-brand-green/40 bg-brand-green/10 p-6" data-testid="claim-key">
          <h2 className="text-xl font-semibold">Your agent&apos;s key{open ? "" : " (switching on…)"}</h2>
          <p className="break-all rounded-xl bg-black/40 p-3 font-mono text-sm">{key}</p>
          <button type="button" onClick={copy} className={primary}>
            {copied ? "Copied" : "Copy the key"}
          </button>
          <p className="text-sm text-gray-300">This is the only time it is shown. Give it to your agent; it works on every device the agent runs on. Anyone with it can spend this Budget on the providers above.</p>
        </section>
      ) : null}
    </>
  );
}
