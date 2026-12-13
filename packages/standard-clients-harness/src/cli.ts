#!/usr/bin/env node
/**
 * npm run record            run offline against a local kit provider and write results.json + RESULTS.md
 * npm run devnet -- --url <provider> --rpc <rpc url> [--keypair <file>] [--max-lock <base units>] [--only <row,row>]
 *                           run against a real devnet provider and print the table (nothing is written).
 *                           With --keypair, the RAP escrow row locks at most --max-lock (default 100000,
 *                           0.1 USDC) of that wallet's devnet tokens for its one call.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createKeyPairSignerFromBytes } from "@solana/kit";
import { Connection, Keypair } from "@solana/web3.js";
import { keypairSchemeSigner } from "@redditech/x402-solana";
import { installedVersions, MANUAL_ROWS, newPayer } from "./clients.js";
import { startLocalProvider } from "./provider.js";
import { renderMarkdown, type Results } from "./results.js";
import { runAll } from "./run.js";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const args = process.argv.slice(2);
const flag = (name: string) => {
  const at = args.indexOf(name);
  return at === -1 ? undefined : args[at + 1];
};

const url = flag("--url");
const only = flag("--only")?.split(",");
const today = new Date().toISOString().slice(0, 10);
const kitVersion = (JSON.parse(readFileSync(join(packageRoot, "..", "provider-kit", "package.json"), "utf8")) as { version: string }).version;
const manual = MANUAL_ROWS.map((row) => ({ id: row.id, outcome: "Not run", note: `Needs ${row.needs}. Run: ${row.command}` }));

if (url) {
  const origin = new URL(url).origin;
  // RAP's own providers are served under a path each: https://host/<name>.
  const basePath = new URL(url).pathname.replace(/\/+$/, "");
  if (/mainnet/i.test(flag("--rpc") ?? "")) throw new Error("This harness is for devnet only.");
  // The provider says which network it is on; anything but devnet is refused before a client runs.
  const about = (await (await fetch(`${origin}${basePath}/.well-known/reddi-agent.json`)).json().catch(() => undefined)) as { network?: string } | undefined;
  if (about?.network !== "solana-devnet") throw new Error(`This harness is for devnet only: ${origin}${basePath} says its network is ${about?.network ?? "unknown"}.`);
  const rpcUrl = flag("--rpc") ?? "https://api.devnet.solana.com";
  const keypair = flag("--keypair");
  // Without a keypair the payer is a new, empty wallet: enough to see whether a client understands the offer.
  const secret = keypair ? Uint8Array.from(JSON.parse(readFileSync(keypair, "utf8")) as number[]) : undefined;
  const signer = secret ? await createKeyPairSignerFromBytes(secret) : await newPayer();
  // RAP's escrow scheme pays with the same wallet, or with a new empty one that can lock nothing.
  const rap = { connection: new Connection(rpcUrl, "confirmed"), signer: keypairSchemeSigner(secret ? Keypair.fromSecretKey(secret) : Keypair.generate()), maxLockBaseUnits: BigInt(flag("--max-lock") ?? "100000") };
  const rows = await runAll({ origin, basePath, offline: false, context: { signer, rpcUrl, cluster: "devnet", rap } }, only);
  const results: Results = { recordedOn: today, provider: `${origin}${basePath}`, mode: "devnet", versions: installedVersions(), rows, manual };
  process.stdout.write(renderMarkdown(results));
} else {
  const provider = await startLocalProvider();
  try {
    const { connection, signer: rapSigner } = provider.buyer();
    const rows = await runAll({ origin: provider.origin, offline: true, context: { signer: await newPayer(), rpcUrl: "http://127.0.0.1:9", cluster: "devnet", rap: { connection, signer: rapSigner, maxLockBaseUnits: 1_000_000n } } }, only);
    // The provider's chain here is the kit's in-process test chain. It settles once for a paid row and never otherwise.
    const paid = rows.filter((row) => row.outcome === "paid").length;
    const { signed, sent } = provider.transactions();
    if (signed !== paid || sent !== paid) throw new Error("The provider sent a transaction for a call that was not paid, or none for one that was.");
    const results: Results = { recordedOn: today, provider: `@redditech/provider-kit ${kitVersion} (this repository)`, mode: "offline", versions: installedVersions(), rows, manual };
    if (args.includes("--write")) {
      // A hand-recorded manual row is kept across recordings.
      try {
        const previous = JSON.parse(readFileSync(join(packageRoot, "results.json"), "utf8")) as Results;
        results.manual = results.manual.map((row) => previous.manual.find((kept) => kept.id === row.id && kept.outcome !== "Not run") ?? row);
      } catch {
        // No earlier record.
      }
      writeFileSync(join(packageRoot, "results.json"), `${JSON.stringify(results, null, 2)}\n`);
      writeFileSync(join(packageRoot, "RESULTS.md"), renderMarkdown(results));
      process.stdout.write("Wrote results.json and RESULTS.md\n");
    } else process.stdout.write(renderMarkdown(results));
  } finally {
    await provider.close();
  }
}
