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
import { getNetworkProfile } from "@/lib/config/network";
import { cardFundingDestination, type PrivyBudgetConfig } from "@/lib/budget/privy";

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
  /** The mint of the token the Budget form has picked, for "Add money by card". */
  mint: string | null;
  /** The amount the Budget form shows, offered as the card amount. */
  amount: string;
  /** The token's name, for the button. */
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

function SignInWallet({ config, mint, amount, token, chain }: Props & { chain: Chain }) {
  const { ready, authenticated, login, logout } = usePrivy();
  const { wallets: standard } = useStandardWallets();
  const { exportWallet } = useExportWallet();
  const { addFunds } = useAddFunds();
  const adapter = useWallet();
  const [note, setNote] = useState<string | null>(null);
  const registered = useRef(false);
  const wanted = useRef(false);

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
    if (!wanted.current || !authenticated || !address) return;
    if (adapter.wallet?.adapter.name !== SIGN_IN_WALLET_NAME) {
      if (adapter.wallets.some((w) => w.adapter.name === SIGN_IN_WALLET_NAME)) adapter.select(SIGN_IN_WALLET_NAME as never);
      return;
    }
    if (!adapter.connected && !adapter.connecting) {
      wanted.current = false;
      adapter.connect().catch(() => setNote("The sign-in wallet could not connect. Reload the page and try again."));
    }
  }, [authenticated, address, adapter]);

  const usingIt = adapter.connected && adapter.wallet?.adapter.name === SIGN_IN_WALLET_NAME;
  const destination = cardFundingDestination(config, usingIt ? adapter.publicKey?.toBase58() ?? null : null, mint);

  async function start() {
    setNote(null);
    wanted.current = true;
    if (!authenticated) login();
  }

  async function payByCard() {
    if (!destination) return;
    setNote(null);
    try {
      const result = await addFunds({ destination, fiat: { defaultAmount: amount || undefined } });
      setNote(
        result.status === "confirmed"
          ? `Your ${token} has arrived. Open the Budget below.`
          : `Payment sent. ${token} usually arrives in a few minutes; open the Budget once it shows in your wallet.`,
      );
    } catch {
      setNote("The card payment was not completed. Nothing was charged by RAP.");
    }
  }

  async function signOut() {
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
              Add {token} by card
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
