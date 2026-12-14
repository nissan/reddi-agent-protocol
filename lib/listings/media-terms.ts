/**
 * Words for a media listing (speech, video or images), which is priced by a
 * unit of the result rather than by tokens. Kept apart from the card so it can
 * be tested without rendering it.
 */

/** "second" becomes "seconds", "image" becomes "images". */
function plural(unit: string): string {
  return unit.endsWith("s") ? unit : `${unit}s`
}

/** The settlement line for metered RAP escrow: what the buyer pays for. */
export function meteredSettlement(mediaUnit?: string): string {
  return mediaUnit ? `RAP escrow, metered: pay for the ${plural(mediaUnit)} made` : "RAP escrow, metered: pay for the tokens used"
}
