import { createHash } from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import { canonicalize, matchesStoredHash, sha256Json } from "../src/hash.js";

test("canonical JSON is stable across key order", () => {
  const a = { currency: "USDC", amount: "1.25", nested: { b: "2", a: "1" } };
  const b = { nested: { a: "1", b: "2" }, amount: "1.25", currency: "USDC" };
  assert.equal(canonicalize(a), canonicalize(b));
  assert.equal(sha256Json(a), sha256Json(b));
});

test("collation ties still have a stable order, including inside arrays", () => {
  const left = [{ "é": 1, "e\u0301": 2, Z: 3 }];
  const right = [{ Z: 3, "e\u0301": 2, "é": 1 }];
  assert.equal(canonicalize(left), '[{"Z":3,"e\u0301":2,"é":1}]');
  assert.equal(sha256Json(left), sha256Json(right));
  assert.notEqual(sha256Json(left), sha256Json([{ ...left[0], Z: 4 }]));
});

test("an existing locale-ordered receipt can replay its original request", () => {
  const original = { Z: 3, a: 1 };
  const legacy = Object.fromEntries(Object.entries(original).sort(([a], [b]) => a.localeCompare(b)));
  const digest = "sha256:" + createHash("sha256").update(JSON.stringify(legacy)).digest("hex");
  assert.ok(matchesStoredHash(digest, original));
  assert.ok(!matchesStoredHash(digest, { ...original, a: 2 }));
});
