import { meteredSettlement } from "../listings/media-terms"

describe("media listing words", () => {
  it("says what a metered media job pays for, by its unit", () => {
    expect(meteredSettlement("second")).toBe("RAP escrow, metered: pay for the seconds made")
    expect(meteredSettlement("image")).toBe("RAP escrow, metered: pay for the images made")
  })
  it("keeps tokens for a provider that is not selling media", () => {
    expect(meteredSettlement()).toBe("RAP escrow, metered: pay for the tokens used")
  })
})
