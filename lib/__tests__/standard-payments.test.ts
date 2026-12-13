import { standardPaymentLabels, standardPaymentSummary } from "../listings/standard-payments"

const exact = { rail: "x402-exact", protocol: "x402", scheme: "exact", refundOfUnusedTokens: false, judge: false, rating: false }
const upto = { rail: "x402-upto", protocol: "x402", scheme: "upto", refundOfUnusedTokens: true, judge: false, rating: false }
const mpp = { rail: "mpp-charge", protocol: "mpp", scheme: "charge", refundOfUnusedTokens: false, judge: false, rating: false }

describe("standard payment labels on a listing", () => {
  it("shows the rails a document states exactly, once each", () => {
    expect(standardPaymentLabels([exact, upto, mpp, exact]).map((l) => l.name)).toEqual(["x402 exact", "x402 upto", "MPP charge"])
    expect(standardPaymentLabels(undefined)).toEqual([])
    expect(standardPaymentLabels("x402-exact")).toEqual([])
  })

  it("leaves out an entry that claims what the rail does not have", () => {
    for (const bad of [{ ...exact, judge: true }, { ...exact, rating: true }, { ...exact, refundOfUnusedTokens: true }, { ...upto, refundOfUnusedTokens: false }, { ...exact, rail: "card" }, { ...exact, note: "escrow" }, { rail: "constructor" }, "x402-exact", null]) {
      expect(standardPaymentLabels([bad])).toEqual([])
    }
    expect(standardPaymentLabels([{ ...exact, judge: true }, upto]).map((l) => l.rail)).toEqual(["x402-upto"])
  })

  it("says in one sentence what these payments do not carry", () => {
    expect(standardPaymentSummary([])).toBe("")
    const fixedOnly = standardPaymentSummary(standardPaymentLabels([exact, mpp]))
    expect(fixedOnly).toBe("Also takes x402 exact and MPP charge. These are direct payments, not RAP escrow: no judge and no rating. You pay the fixed maximum for a call; unused tokens are not refunded.")
    expect(standardPaymentSummary(standardPaymentLabels([upto]))).toMatch(/Also takes x402 upto\. .*no judge and no rating\. You deposit the maximum for a call and get back what it did not use\.$/)
    expect(standardPaymentSummary(standardPaymentLabels([exact, upto, mpp]))).toMatch(/Also takes x402 exact, x402 upto and MPP charge\. .*On x402 upto you get back what a call did not use; on the rest you pay the fixed maximum\.$/)
  })
  it("words a decision provider's standard payments by the decision, not by tokens", () => {
    const exact = { rail: "x402-exact", protocol: "x402", scheme: "exact", refundOfUnusedTokens: false, judge: false, rating: false }
    expect(standardPaymentSummary(standardPaymentLabels([exact]), { decision: true })).toBe("Also takes x402 exact. These are direct payments, not RAP escrow: no judge and no rating. You pay the price of one decision; it comes back if the answer does not fit.")
    expect(standardPaymentSummary([], { decision: true })).toBe("")
  })
  it("words a media provider's standard payments by the job, not by tokens", () => {
    expect(standardPaymentSummary(standardPaymentLabels([exact, mpp]), { media: true })).toBe("Also takes x402 exact and MPP charge for jobs done in one call. These are direct payments, not RAP escrow: no judge and no rating. You pay the fixed maximum for a job; a shorter or smaller result is not refunded.")
    expect(standardPaymentSummary(standardPaymentLabels([upto]), { media: true })).toMatch(/You deposit the maximum for a job and get back what the result did not use\.$/)
    expect(standardPaymentSummary(standardPaymentLabels([exact, upto]), { media: true })).toMatch(/On x402 upto you get back what the result did not use; on the rest you pay the fixed maximum for a job\.$/)
    expect(standardPaymentSummary(standardPaymentLabels([exact, upto]), { media: true })).not.toMatch(/token/)
    expect(standardPaymentSummary([], { media: true })).toBe("")
  })
})
