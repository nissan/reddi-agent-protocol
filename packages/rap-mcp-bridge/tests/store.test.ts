import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BridgeStore } from "../src/store.js";

test("only a missing snapshot starts empty and corrupt history blocks payment", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rap-history-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new BridgeStore(dir);
  const path = join(dir, "store.json");
  assert.deepEqual(store.read().quotes, []);
  let calls = 0;
  for (const raw of ["{", "{}", '{"quotes":[],"idempotency":{},"devnetReceipts":[{"receiptId":"lost"}]}']) {
    writeFileSync(path, raw);
    await assert.rejects(store.once("test", "hash", async () => ++calls), /store_invalid/);
    assert.equal(readFileSync(path, "utf8"), raw);
  }
  rmSync(path);
  mkdirSync(path);
  assert.throws(() => store.read(), /store_unreadable/);
  assert.equal(calls, 0);
});

test("interrupted replacement leaves the prior snapshot intact", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rap-interrupt-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new BridgeStore(dir);
  await store.once("done", "hash", async () => "signature");
  const path = join(dir, "store.json");
  const original = readFileSync(path, "utf8");
  assert.throws(() => store.checkpoint("bad", "hash", BigInt(1)), /BigInt/);
  assert.equal(readFileSync(path, "utf8"), original);
  assert.equal(await new BridgeStore(dir).once("done", "hash", async () => "duplicate"), "signature");
});
