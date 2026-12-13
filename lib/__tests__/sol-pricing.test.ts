import { findSandboxProviderById } from "@/lib/sandbox/catalog";
import { perCallSolLabel } from "@/lib/directory/listing-price";
import { sandboxSolFee, settleSandboxCall } from "@/lib/sandbox/pricing";

test("directory and detail labels preserve every lamport", () => {
  expect(perCallSolLabel(0)).toBe("free");
  expect(perCallSolLabel(1_000_000)).toBe("◎ 0.0010 SOL/call");
  expect(perCallSolLabel(1_000_000_000)).toBe("◎ 1.0000 SOL/call");
  expect(perCallSolLabel(1)).toBe("◎ 0.000000001 SOL/call");
  expect(perCallSolLabel("10000")).toBe("◎ 0.00001 SOL/call");
  expect(perCallSolLabel(49999)).toBe("◎ 0.000049999 SOL/call");
  expect(perCallSolLabel(BigInt("9007199254740993"))).toBe("◎ 9007199.254740993 SOL/call");
});

test.each([[-1, 40], [0, 20]])("SOL ceiling at rate transition offset %i", (offset, divisor) => {
  const at = Date.parse("2027-04-01T00:00:00Z") + offset;
  const cap = BigInt(100_000_000);
  const threshold = cap * BigInt(divisor);
  expect(sandboxSolFee(BigInt(1), at)).toBe(BigInt(0));
  expect(sandboxSolFee(threshold - BigInt(1), at)).toBe(cap - BigInt(1));
  expect(sandboxSolFee(threshold, at)).toBe(cap);
  expect(sandboxSolFee(BigInt(5_000_000_000), at)).toBe(cap);
});

test("a 5 SOL charge conserves the full lock after the cap", () => {
  const max = BigInt(6_000_000_000);
  const result = settleSandboxCall(findSandboxProviderById("atlas-review")!, { inputTokens: 150_000_000, outputTokens: 0 }, max);
  expect(result.amount).toBe(BigInt(5_000_000_000));
  expect(result.fee).toBe(BigInt(100_000_000));
  expect(result.provider + result.fee + result.refunded).toBe(max);
});
