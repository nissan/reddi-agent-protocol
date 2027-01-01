import { sameOriginForm } from "@/lib/mcp-connector/form";

const ORIGIN = "https://devnet.agent-protocol.reddi.tech";

describe("sameOriginForm", () => {
  it("accepts our own origin, or Origin: null only when the browser says same-origin", () => {
    expect(sameOriginForm("same-origin", ORIGIN, ORIGIN)).toBe(true);
    expect(sameOriginForm("same-origin", "null", ORIGIN)).toBe(true);
    expect(sameOriginForm("same-origin", null, ORIGIN)).toBe(true);
    expect(sameOriginForm(null, ORIGIN, ORIGIN)).toBe(true);
    expect(sameOriginForm(null, null, ORIGIN)).toBe(true);
  });

  it("refuses other sites, sandboxed frames and a null origin with no Sec-Fetch-Site", () => {
    expect(sameOriginForm("cross-site", ORIGIN, ORIGIN)).toBe(false);
    expect(sameOriginForm("same-site", ORIGIN, ORIGIN)).toBe(false);
    expect(sameOriginForm("cross-site", "null", ORIGIN)).toBe(false);
    expect(sameOriginForm("same-origin", "https://evil.example", ORIGIN)).toBe(false);
    expect(sameOriginForm(null, "https://evil.example", ORIGIN)).toBe(false);
    expect(sameOriginForm(null, "null", ORIGIN)).toBe(false);
  });
});
