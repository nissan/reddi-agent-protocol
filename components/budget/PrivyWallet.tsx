"use client";

/**
 * "No Solana wallet? Sign in with email or Google" for the Budget page.
 *
 * Privy makes the person a Solana wallet that they control (see
 * lib/budget/privy.ts). It is offered to the page's wallet adapter as a
 * Wallet Standard wallet, so the Budget flow signs with it through the same
 * `useWallet()` calls and the same transaction checks as Phantom or Solflare.
 * Loaded only when the build has a Privy app id.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { PrivyProvider, useAddFunds, usePrivy } from "@privy-io/react-auth";
import { useExportWallet, useStandardWallets } from "@privy-io/react-auth/solana";
import { createSolanaRpc, createSolanaRpcSubscriptions } from "@solana/kit";
import { registerWallet } from "@wallet-standard/wallet";
import type { Wallet } from "@wallet-standard/base";
import { useWallet } from "@solana/wallet-adapter-react";
import { Connection, VersionedTransaction } from "@solana/web3.js";
import { getNetworkProfile } from "@/lib/config/network";
import { cardFundingDestination, SOL_MINT, type PrivyBudgetConfig } from "@/lib/budget/privy";
import { checkSwapOrder, JUPITER_SWAP_API, swapLamports, swapOrderUrl, type SwapExecute, type SwapOrder } from "@/lib/budget/card-swap";

/** The name the wallet adapter lists the sign-in wallet under. */
export const SIGN_IN_WALLET_NAME = "Email or Google (Privy)";

type Chain = "solana:mainnet" | "solana:devnet";
type SignTransactionInput = { transaction: Uint8Array; chain?: string } & Record<string, unknown>;

/**
 * Privy's standard wallet, renamed for the wallet list and pinned to the
 * build's chain: the wallet adapter signs without naming a chain, and Privy
 * would otherwise show and simulate a devnet transaction as mainnet.
 */
function pinnedWallet(inner: Wallet, chain: Chain): Wallet {
  const features = inner.features as Record<string, Record<string, unknown>>;
  const sign = features["solana:signTransaction"];
  const pinned: Record<string, unknown> = { ...features };
  if (sign && typeof sign.signTransaction === "function") {
    const signTransaction = sign.signTransaction as (...inputs: SignTransactionInput[]) => Promise<unknown>;
    pinned["solana:signTransaction"] = {
      ...sign,
      signTransaction: (...inputs: SignTransactionInput[]) => signTransaction.call(sign, ...inputs.map((input) => ({ ...input, chain: input.chain ?? chain }))),
    };
  }
  return {
    get version() {
      return inner.version;
    },
    get name() {
      return SIGN_IN_WALLET_NAME;
    },
    get icon() {
      return inner.icon;
    },
    get chains() {
      return inner.chains.filter((c) => c === chain);
    },
    get accounts() {
      return inner.accounts;
    },
    get features() {
      return pinned as Wallet["features"];
    },
  };
}

type Props = {
  config: PrivyBudgetConfig;
  mainnet: boolean;
  /** The mint of the token the Budget form has picked: card-bought SOL is swapped into it (null for SOL). */
  mint: string | null;
  /** The token's name, for the buttons. */
  token: string;
};

export default function PrivyWallet(props: Props) {
  const chain: Chain = props.mainnet ? "solana:mainnet" : "solana:devnet";
  const rpcs = useMemo(() => {
    const network = getNetworkProfile();
    // The mainnet build's RPC is the app's own /api/rpc proxy, a relative URL.
    const http = new URL(network.solana.rpcHttp, window.location.origin).toString();
    return {
      [chain]: {
        rpc: createSolanaRpc(http),
        rpcSubscriptions: createSolanaRpcSubscriptions(network.solana.rpcWs ?? http.replace(/^http/, "ws")),
        blockExplorerUrl: "https://explorer.solana.com",
      },
    };
  }, [chain]);
  return (
    <PrivyProvider
      appId={props.config.appId}
      config={{
        loginMethods: ["email", "google"],
        appearance: { walletChainType: "solana-only", theme: "dark" },
        embeddedWallets: { solana: { createOnLogin: "users-without-wallets" }, ethereum: { createOnLogin: "off" } },
        externalWallets: { solana: { chain } },
        solana: { rpcs },
      }}
    >
      <SignInWallet {...props} chain={chain} />
    </PrivyProvider>
  );
}

const WANT_KEY = "rap-budget-privy-connect";

function SignInWallet({ config, mint, token, chain }: Props & { chain: Chain }) {
  const { ready, authenticated, login, logout } = usePrivy();
  const { wallets: standard } = useStandardWallets();
  const { exportWallet } = useExportWallet();
  const { addFunds } = useAddFunds();
  const adapter = useWallet();
  const [note, setNote] = useState<string | null>(null);
  const [swapping, setSwapping] = useState(false);
  const registered = useRef(false);
  // Counts the person's asks to use the sign-in wallet; the effect below handles each ask once. A pending
  // ask is kept in sessionStorage too, because a Google sign-in leaves the page and comes back, and should
  // still end with the wallet connected. (This component only renders in the browser.)
  const [ask, setAsk] = useState(() => (sessionStorage.getItem(WANT_KEY) ? 1 : 0));
  const handled = useRef(0);

  const privy = standard.find((w) => (w as unknown as { isPrivyWallet?: boolean }).isPrivyWallet);
  const address = privy?.accounts[0]?.address ?? null;

  // Offer Privy's wallet to the wallet adapter once there is one. Wallet Standard has no way to take a
  // wallet back, so it stays listed for this page load; signing out empties its accounts.
  useEffect(() => {
    if (!privy || registered.current) return;
    registered.current = true;
    registerWallet(pinnedWallet(privy as unknown as Wallet, chain));
  }, [privy, chain]);

  // After signing in, pick the sign-in wallet in the adapter, then connect it once it is selected.
  useEffect(() => {
    if (ask === 0 || handled.current === ask || !authenticated || !address) return;
    if (adapter.wallet?.adapter.name !== SIGN_IN_WALLET_NAME) {
      if (adapter.wallets.some((w) => w.adapter.name === SIGN_IN_WALLET_NAME)) adapter.select(SIGN_IN_WALLET_NAME as never);
      return;
    }
    if (adapter.connecting) return;
    // Connect on the next task, not in this effect: just after select(), the wallet provider (a parent)
    // has not yet subscribed to the new adapter, and this wallet connects without waiting, so connecting
    // here would emit "connect" before anyone listens and leave the page showing no wallet.
    const timer = setTimeout(() => {
      handled.current = ask;
      sessionStorage.removeItem(WANT_KEY);
      if (!adapter.connected) {
        adapter.connect().catch(() => setNote("The sign-in wallet could not connect. Reload the page and try again."));
      }
    }, 0);
    return () => clearTimeout(timer);
  }, [ask, authenticated, address, adapter]);

  const usingIt = adapter.connected && adapter.wallet?.adapter.name === SIGN_IN_WALLET_NAME;
  const wallet = usingIt ? adapter.publicKey?.toBase58() ?? null : null;
  const destination = cardFundingDestination(config, wallet);
  /** Card-bought SOL is swapped into the Budget's token unless the Budget is in SOL. */
  const swapInto = destination && mint && mint !== SOL_MINT ? mint : null;

  async function start() {
    setNote(null);
    sessionStorage.setItem(WANT_KEY, "1");
    setAsk((n) => n + 1);
    if (!authenticated) login();
  }

  async function payByCard() {
    if (!destination) return;
    setNote(null);
    try {
      const result = await addFunds({ destination, fiat: {} });
      const next = swapInto ? ` Then press "Swap SOL to ${token}".` : " Then open the Budget below.";
      setNote(result.status === "confirmed" ? `Your SOL has arrived.${next}` : `Payment sent. SOL usually arrives in a few minutes.${next}`);
    } catch {
      setNote("The card payment was not completed. RAP charged nothing.");
    }
  }

  /** Swaps all but 0.015 SOL into the Budget's token: the wallet signs one Jupiter swap after the page checks it. */
  async function swap() {
    if (!wallet || !swapInto || !adapter.signTransaction) return;
    setNote(null);
    setSwapping(true);
    try {
      const network = getNetworkProfile();
      const connection = new Connection(new URL(network.solana.rpcHttp, window.location.origin).toString(), "confirmed");
      const lamports = swapLamports(BigInt(await connection.getBalance(adapter.publicKey!)));
      if (lamports === null) {
        setNote("There is not enough SOL to swap yet. If you just paid by card, wait a few minutes and try again.");
        return;
      }
      const order = (await (await fetch(swapOrderUrl(wallet, lamports, swapInto))).json()) as SwapOrder;
      const wrong = checkSwapOrder(order, { wallet, lamports });
      if (wrong) {
        setNote(`${wrong} Nothing was signed.`);
        return;
      }
      const signed = await adapter.signTransaction(VersionedTransaction.deserialize(Buffer.from(order.transaction!, "base64")));
      const executed = await fetch(`${JUPITER_SWAP_API}/execute`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ signedTransaction: Buffer.from(signed.serialize()).toString("base64"), requestId: order.requestId }),
      });
      const result = (await executed.json()) as SwapExecute;
      setNote(
        result.status === "Success"
          ? `Swapped. Your ${token} is in your wallet: open the Budget below.`
          : `The swap did not go through${result.code !== undefined ? ` (Jupiter code ${result.code})` : ""}. Your SOL is still in your wallet; try again.`,
      );
    } catch {
      setNote("The swap was not completed. Your SOL is still in your wallet.");
    } finally {
      setSwapping(false);
    }
  }

  async function signOut() {
    sessionStorage.removeItem(WANT_KEY);
    handled.current = ask;
    if (usingIt) await adapter.disconnect().catch(() => undefined);
    await logout();
  }

  if (!ready) return null;
  return (
    <div className="space-y-2" data-testid="budget-privy">
      {!usingIt ? (
        <div className="flex flex-wrap items-center gap-4">
          <button type="button" onClick={start} className="rounded-xl border border-white/20 px-4 py-2 text-sm font-semibold text-white hover:border-brand-green/60" data-testid="budget-privy-start">
            {authenticated ? "Use my sign-in wallet" : "Sign in with email or Google"}
          </button>
          <span className="text-sm text-gray-400">
            No Solana wallet? Sign in and get one that you control. RAP never holds its key, and you can move it to Phantom or Solflare any time.
          </span>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-3 text-sm text-gray-300" data-testid="budget-privy-active">
          <span>Signed in. Your wallet: <code className="font-mono">{adapter.publicKey?.toBase58()}</code></span>
          {destination ? (
            <button type="button" onClick={payByCard} className="rounded-xl bg-brand-green px-4 py-2 font-semibold text-black" data-testid="budget-privy-card">
              Add money by card
            </button>
          ) : null}
          {swapInto ? (
            <button type="button" onClick={() => void swap()} disabled={swapping} className="rounded-xl border border-brand-green/60 px-4 py-2 font-semibold text-white" data-testid="budget-privy-swap">
              {swapping ? "Swapping…" : `Swap SOL to ${token}`}
            </button>
          ) : null}
          <button type="button" onClick={() => void exportWallet({ address: adapter.publicKey!.toBase58() })} className="underline">
            Export key
          </button>
          <button type="button" onClick={() => void signOut()} className="underline">
            Sign out
          </button>
        </div>
      )}
      {note ? <p className="text-sm text-amber-100" role="status">{note}</p> : null}
    </div>
  );
}
