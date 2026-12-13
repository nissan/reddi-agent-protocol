/**
 * The standard clients, each used the way its own documentation shows, with
 * nothing from Reddi Agent Protocol registered. A row is one client with one
 * way of paying.
 */
// First, so the recording fetch is in place before any client module loads.
import "./record.js";
import { createRequire } from "node:module";
import { generateKeyPairSigner, type KeyPairSigner } from "@solana/kit";
import { createPayKitClient } from "@solana/pay-kit/client";
import { x402Client } from "@x402/core/client";
import { wrapFetchWithPayment } from "@x402/fetch";
import { ExactSvmScheme } from "@x402/svm/exact/client";
import { UptoSvmScheme } from "@x402/svm/upto/client";
import { ExactSvmSchemeV1 } from "@x402/svm/v1";

export interface ClientContext {
  signer: KeyPairSigner;
  /** RPC endpoint a client may use to build a payment. Unreachable in an offline run. */
  rpcUrl: string;
  /** "devnet" or "localnet", for clients that pin a cluster. */
  cluster: "devnet" | "localnet";
}

export interface ClientRow {
  id: string;
  client: string;
  /** Protocol and way of paying this row is set up for. */
  pays: string;
  /** Returns a `fetch` that pays a 402 by itself. */
  build(context: ClientContext): Promise<(input: string, init: RequestInit) => Promise<Response>>;
}

const x402 = (register: (client: x402Client, context: ClientContext) => void) => async (context: ClientContext) => {
  const client = new x402Client();
  register(client, context);
  // The global fetch is read at call time, so the recorder sees every request.
  const paid = wrapFetchWithPayment((input, init) => globalThis.fetch(input, init), client);
  return (input: string, init: RequestInit) => paid(input, init);
};

const payKit = (accept: "x402" | "mpp") => async (context: ClientContext) => {
  const client = await createPayKitClient({ signer: context.signer, rpcUrl: context.rpcUrl, network: context.cluster, accept: [accept], permissions: false });
  return (input: string, init: RequestInit) => client.fetch(input, init);
};

export const CLIENT_ROWS: ClientRow[] = [
  {
    id: "x402-fetch-exact",
    client: "@x402/fetch + @x402/svm",
    pays: "x402 version 2, exact",
    build: x402((client, { signer, rpcUrl }) => client.register("solana:*", new ExactSvmScheme(signer, { rpcUrl }))),
  },
  {
    id: "x402-fetch-upto",
    client: "@x402/fetch + @x402/svm",
    pays: "x402 version 2, upto",
    build: x402((client, { signer, rpcUrl }) => client.register("solana:*", new UptoSvmScheme(signer, { rpcUrl }))),
  },
  {
    id: "x402-fetch-v1-exact",
    client: "@x402/fetch + @x402/svm",
    pays: "x402 version 1, exact",
    build: x402((client, { signer, rpcUrl }) => {
      for (const network of ["solana-devnet", "solana"] as const) client.registerV1(network, new ExactSvmSchemeV1(signer, { rpcUrl }));
    }),
  },
  { id: "pay-kit-x402", client: "@solana/pay-kit client", pays: "x402 (the version the provider asks in)", build: payKit("x402") },
  { id: "pay-kit-mpp", client: "@solana/pay-kit client", pays: "MPP charge", build: payKit("mpp") },
];

/** Rows that need a machine this harness does not run on. They are recorded by hand. */
export const MANUAL_ROWS = [
  {
    id: "pay-cli",
    client: "pay CLI (solana-foundation/pay)",
    pays: "x402 or MPP, chosen by the CLI",
    needs: "a Mac with Touch ID and the pay CLI installed",
    command: `pay curl -i -X POST <provider>/v1/chat/completions -H 'content-type: application/json' -d '{"messages":[{"role":"user","content":"Say hello."}]}'`,
  },
] as const;

const require = createRequire(import.meta.url);
/** The versions that ran, read from what is installed. */
export function installedVersions(): Record<string, string> {
  const versions: Record<string, string> = {};
  for (const name of ["@x402/core", "@x402/fetch", "@x402/svm", "@solana/pay-kit", "mppx", "@solana/kit"]) {
    const entry = require.resolve(name);
    const root = entry.slice(0, entry.lastIndexOf(`node_modules/${name}/`) + `node_modules/${name}/`.length);
    versions[name] = (require(`${root}package.json`) as { version: string }).version;
  }
  return versions;
}

export const newPayer = (): Promise<KeyPairSigner> => generateKeyPairSigner();
