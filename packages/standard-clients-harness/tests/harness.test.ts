import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { CLIENT_ROWS, installedVersions, newPayer, RAP_SCHEME_ROW, type ClientRow } from "../src/clients.js";
import { startControlServer } from "../src/control.js";
import { startLocalProvider } from "../src/provider.js";
import { comparable, renderMarkdown, type Results } from "../src/results.js";
import { runAll, runRow, type RunTarget } from "../src/run.js";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const committed = JSON.parse(readFileSync(join(packageRoot, "results.json"), "utf8")) as Results;
const target = async (origin: string, rap?: RunTarget["context"]["rap"]): Promise<RunTarget> => ({ origin, offline: true, context: { signer: await newPayer(), rpcUrl: "http://127.0.0.1:9", cluster: "devnet", ...(rap ? { rap } : {}) } });

// RAP-STDPAY-BASE-S1 and S2: the offline run, from pinned clients, with no network and no keys.
test("the offline run against a kit provider equals the committed record, and the provider settles only a paid call", async () => {
  const provider = await startLocalProvider();
  try {
    const { connection, signer } = provider.buyer();
    const rows = await runAll(await target(provider.origin, { connection, signer, maxLockBaseUnits: 1_000_000n }));
    assert.deepEqual(comparable({ versions: installedVersions(), rows }), comparable(committed), "results.json is out of date: run `npm run record` and commit it");
    // The chain is the kit's in-process test chain: nothing real can move. On it, the provider settles once for each paid row and never otherwise.
    const paid = rows.filter((row) => row.outcome === "paid").length;
    assert.deepEqual(provider.transactions(), { signed: paid, sent: paid }, "one settle for each paid row, none for the rest");
    // Clients with nothing from RAP registered still cannot pay: they are offered RAP's scheme only.
    for (const row of rows) assert.equal(row.outcome === "paid", row.id === RAP_SCHEME_ROW, `${row.id}: ${row.outcome} (${row.clientSaid})`);
    for (const row of rows) {
      // No funds can move unless the client completed a payment it understood.
      if (row.outcome !== "paid") assert.deepEqual(row.exchanges.flatMap((exchange) => exchange.sent), [], `${row.id} sent no payment`);
      assert.ok(row.exchanges.some((exchange) => exchange.to === "provider" && exchange.status === 402), `${row.id} was asked to pay`);
    }
  } finally {
    await provider.close();
  }
});

test("the committed table is the one rendered from the committed record", () => {
  assert.equal(readFileSync(join(packageRoot, "RESULTS.md"), "utf8"), renderMarkdown(committed));
  assert.equal(committed.mode, "offline");
  assert.deepEqual(committed.rows.map((row) => row.id), CLIENT_ROWS.map((row) => row.id));
});

// RAP-STDPAY-BASE-S3: a row is "paid" only with a payment sent and the provider's statement of it.
test("a paid row in the record carries the provider's proof of payment", () => {
  for (const row of committed.rows) {
    if (row.outcome !== "paid") continue;
    assert.ok(row.exchanges.some((exchange) => exchange.sent.length > 0), `${row.id} sent a payment`);
    assert.ok((row.proof ?? []).length > 0, `${row.id} has a settlement or receipt header`);
  }
});

// The control: without it, "not understood" could mean the harness cannot see.
test("against a standard x402 version 2 and MPP server the same clients understand the offer and start to pay", async () => {
  const control = await startControlServer();
  try {
    const rows = await runAll(await target(control.origin));
    const outcome = (id: string) => rows.find((row) => row.id === id)!;
    for (const id of ["x402-fetch-exact", "pay-kit-x402", "pay-kit-mpp"]) {
      const row = outcome(id);
      assert.equal(row.outcome, "started-to-pay", `${id}: ${row.clientSaid}`);
      // The only thing that stopped the payment is that an offline run refuses the RPC endpoint.
      assert.deepEqual(row.otherHosts, ["<rpc>"]);
    }
    // The control offers `exact` only, so clients set up for another way of paying find no match.
    for (const id of ["x402-fetch-upto", "x402-fetch-v1-exact"]) assert.equal(outcome(id).outcome, "not-understood", id);
    const first = outcome("x402-fetch-exact").exchanges[0];
    assert.deepEqual(first.received, ["payment-required", "www-authenticate"]);
  } finally {
    await control.close();
  }
});

/** A stand-in server and client, to hold the outcome rules themselves. */
function stubServer(answer: (paid: boolean) => { status: number; headers?: Record<string, string> }): Promise<{ origin: string; server: Server }> {
  const server = createServer((req, res) => {
    const { status, headers } = answer(req.headers["payment-signature"] !== undefined);
    res.writeHead(status, headers).end("{}");
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server })));
}
const payingClient: ClientRow = {
  id: "stub",
  client: "stub",
  pays: "stub",
  build: async () => async (input, init) => {
    const first = await fetch(input, init);
    return first.status === 402 ? fetch(input, { ...init, headers: { ...(init.headers as Record<string, string>), "payment-signature": "stub" } }) : first;
  },
};

test("outcome rules: paid needs a payment and proof; an answer without proof is never paid; a refused payment is refused", async () => {
  const cases: [string, (paid: boolean) => { status: number; headers?: Record<string, string> }][] = [
    ["paid", (paid) => (paid ? { status: 200, headers: { "payment-response": "abc" } } : { status: 402 })],
    ["answered-without-proof", (paid) => (paid ? { status: 200 } : { status: 402 })],
    ["answered-without-proof", () => ({ status: 200, headers: { "payment-response": "abc" } })],
    ["refused", () => ({ status: 402 })],
  ];
  for (const [expected, answer] of cases) {
    const { origin, server } = await stubServer(answer);
    try {
      const row = await runRow(payingClient, await target(origin));
      assert.equal(row.outcome, expected);
      assert.equal(row.proof !== undefined, expected === "paid");
    } finally {
      server.close();
    }
  }
});

test("an offline run refuses every request that is not to the provider under test", async () => {
  const { origin, server } = await stubServer(() => ({ status: 402 }));
  const elsewhere: ClientRow = { id: "elsewhere", client: "stub", pays: "stub", build: async () => async (input, init) => (await fetch(input, init), fetch("http://127.0.0.1:9/rpc", { method: "POST" })) };
  try {
    const row = await runRow(elsewhere, await target(origin));
    assert.equal(row.outcome, "started-to-pay");
    assert.match(row.clientSaid, /offline run: a request to <rpc>|offline run: a request to 127\.0\.0\.1:9 was refused/);
    assert.equal(row.exchanges[1].status, "blocked");
  } finally {
    server.close();
  }
});
