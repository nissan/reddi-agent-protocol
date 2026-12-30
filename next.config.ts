import type { NextConfig } from "next";
import localSurfpoolProfile from "./config/networks/local-surfpool.json";
import { isLoopbackRpcUrl } from "./lib/config/loopback-endpoint";
import { resolveNetworkProfileNameFromEnv } from "./lib/config/network-profile-name";
import { assertNoProviderSecretsOnMainnet } from "./lib/config/mainnet-provider-guard";
import { legacyPageRedirects } from "./lib/legacy-pages";
import { markdownPageRewrites } from "./lib/llms/markdown-aliases";

const PLAYWRIGHT_SIGNER_BUILD_REFUSAL =
  "NEXT_PUBLIC_PLAYWRIGHT_WALLET_SECRET_KEY is refused unless the build/dev profile is local-surfpool with loopback-only RPC/WS";

function localSurfpoolRpcDefaults(): { rpcHttp: string; rpcWs?: string } {
  const solana = localSurfpoolProfile.solana;
  return { rpcHttp: solana.rpcHttp, rpcWs: solana.rpcWs };
}

function firstNonBlank(...values: (string | undefined)[]): string {
  for (const value of values) {
    const trimmed = value?.trim();
    if (trimmed) return trimmed;
  }
  return "";
}

function assertSafePlaywrightSignerBuildEnv(): void {
  if (!process.env.NEXT_PUBLIC_PLAYWRIGHT_WALLET_SECRET_KEY) return;
  const profile = resolveNetworkProfileNameFromEnv(process.env);
  const localDefaults = profile === "local-surfpool" ? localSurfpoolRpcDefaults() : undefined;
  const rpcHttp = firstNonBlank(
    process.env.NEXT_PUBLIC_RPC_ENDPOINT,
    process.env.NEXT_PUBLIC_RPC_URL,
    process.env.DEMO_DEVNET_RPC,
    localDefaults?.rpcHttp,
  );
  const rpcWs = firstNonBlank(process.env.NEXT_PUBLIC_RPC_WS_ENDPOINT, localDefaults?.rpcWs);
  if (profile !== "local-surfpool" || !isLoopbackRpcUrl(rpcHttp, "http:") || (rpcWs && !isLoopbackRpcUrl(rpcWs, "ws:"))) {
    throw new Error(PLAYWRIGHT_SIGNER_BUILD_REFUSAL);
  }
}

assertSafePlaywrightSignerBuildEnv();
// A mainnet build holds the Budget relay and no provider key (#1203): refuse it with a sandbox payee key set.
assertNoProviderSecretsOnMainnet(process.env);

// Emit the exact same effective profile that the signer guard validated. In
// particular, a stale/manual NEXT_PUBLIC_BUILD_NETWORK_PROFILE must never let
// the guard validate local-surfpool and then emit a conflicting public profile.
const buildNetworkProfile = resolveNetworkProfileNameFromEnv(process.env);
const buildAllowUnsafeEscrowOverride = (process.env.ALLOW_UNSAFE_ESCROW_OVERRIDE ?? "").trim();

const buildEnv: Record<string, string> = {};
if (buildNetworkProfile) buildEnv.NEXT_PUBLIC_BUILD_NETWORK_PROFILE = buildNetworkProfile;
if (buildAllowUnsafeEscrowOverride) {
  buildEnv.NEXT_PUBLIC_BUILD_ALLOW_UNSAFE_ESCROW_OVERRIDE = buildAllowUnsafeEscrowOverride;
}

/**
 * Optional peers of @privy-io/react-auth (the Budget page's sign-in wallet)
 * that RAP never uses: Farcaster mini apps, Abstract and EVM smart wallets.
 * Privy imports them lazily; without this the webpack dev server (the e2e
 * lanes) fails to resolve them.
 */
const UNUSED_PRIVY_PEERS = ["@farcaster/mini-app-solana", "@abstract-foundation/agw-client", "permissionless"];

const nextConfig: NextConfig = {
  allowedDevOrigins: ["localhost", "127.0.0.1"],
  webpack(config) {
    config.resolve ??= {};
    config.resolve.alias = { ...(config.resolve.alias ?? {}), ...Object.fromEntries(UNUSED_PRIVY_PEERS.map((name) => [name, false])) };
    return config;
  },
  turbopack: {
    resolveAlias: Object.fromEntries(UNUSED_PRIVY_PEERS.map((name) => [name, "./lib/empty-module.ts"])),
  },
  ...(Object.keys(buildEnv).length ? { env: buildEnv } : {}),
  // Pages that need the legacy API routes go to their replacements where those routes are off.
  async redirects() {
    return legacyPageRedirects(process.env);
  },
  // Markdown versions of key pages for agents (llms.txt convention: the page URL plus ".md").
  async rewrites() {
    return markdownPageRewrites();
  },
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          { key: "X-Frame-Options", value: "DENY" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
        ],
      },
    ]
  },
};

export default nextConfig;
