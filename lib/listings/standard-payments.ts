/**
 * Standard payments a provider's ADL states beside RAP escrow
 * (`extensions.identity.standardPayments`), for the listing page.
 *
 * The same rule as `standardPaymentsFromAdl` in the protocol package, kept
 * here so the page does not load the validator: an entry is shown only when
 * it is a rail this protocol knows, stated exactly as that rail is. Anything
 * else, such as a direct payment that claims a judge, is left out.
 */

const RAILS = {
  "x402-exact": { protocol: "x402", scheme: "exact", refundOfUnusedTokens: false, name: "x402 exact" },
  "x402-upto": { protocol: "x402", scheme: "upto", refundOfUnusedTokens: true, name: "x402 upto" },
  "mpp-charge": { protocol: "mpp", scheme: "charge", refundOfUnusedTokens: false, name: "MPP charge" },
} as const

export type StandardPaymentLabel = { rail: keyof typeof RAILS; name: string; refundOfUnusedTokens: boolean }

export function standardPaymentLabels(stated: unknown): StandardPaymentLabel[] {
  if (!Array.isArray(stated)) return []
  const labels: StandardPaymentLabel[] = []
  for (const entry of stated.slice(0, 8)) {
    if (typeof entry !== "object" || entry === null) continue
    const given = entry as Record<string, unknown>
    const rail = typeof given.rail === "string" && Object.hasOwn(RAILS, given.rail) ? (given.rail as keyof typeof RAILS) : undefined
    if (!rail || labels.some((label) => label.rail === rail)) continue
    const known = RAILS[rail]
    if (Object.keys(given).length !== 6 || given.protocol !== known.protocol || given.scheme !== known.scheme || given.refundOfUnusedTokens !== known.refundOfUnusedTokens || given.judge !== false || given.rating !== false) continue
    labels.push({ rail, name: known.name, refundOfUnusedTokens: known.refundOfUnusedTokens })
  }
  return labels
}

/** One sentence for the listing: which standard payments, and what they do not carry. */
export function standardPaymentSummary(labels: readonly StandardPaymentLabel[], options: { decision?: boolean; media?: boolean } = {}): string {
  if (labels.length === 0) return ""
  const names = labels.map((label) => label.name)
  const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`
  // A decision provider sells one answer at one price: there are no unused tokens to speak of.
  if (options.decision) return `Also takes ${list}. These are direct payments, not RAP escrow: no judge and no rating. You pay the price of one decision; it comes back if the answer does not fit.`
  const refunding = labels.filter((label) => label.refundOfUnusedTokens).map((label) => label.name)
  const fixed = labels.length - refunding.length
  // A media job is priced by the second or by the image, so the sentence speaks of the job and its result, not of tokens.
  if (options.media) {
    const paid = refunding.length === 0
      ? "You pay the fixed maximum for a job; a shorter or smaller result is not refunded."
      : fixed === 0
        ? "You deposit the maximum for a job and get back what the result did not use."
        : `On ${refunding.join(" and ")} you get back what the result did not use; on the rest you pay the fixed maximum for a job.`
    return `Also takes ${list} for jobs done in one call. These are direct payments, not RAP escrow: no judge and no rating. ${paid}`
  }
  const refund = refunding.length === 0
    ? "You pay the fixed maximum for a call; unused tokens are not refunded."
    : fixed === 0
      ? "You deposit the maximum for a call and get back what it did not use."
      : `On ${refunding.join(" and ")} you get back what a call did not use; on the rest you pay the fixed maximum.`
  return `Also takes ${list}. These are direct payments, not RAP escrow: no judge and no rating. ${refund}`
}
