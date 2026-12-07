import { describe, expect, it } from "vitest";
import { formatDay } from "@/lib/recruitment/labels";

// A calendar day kept as text is shown like every other date, and is the same day in every time zone.
describe("formatDay", () => {
  it("shows a stored day as a readable date", () => {
    expect(formatDay("2026-12-07")).toBe("7 Dec 2026");
    expect(formatDay("2027-01-01")).toBe("1 Jan 2027");
  });

  it("returns anything that is not a stored day unchanged", () => {
    expect(formatDay("")).toBe("");
    expect(formatDay("7 Dec 2026")).toBe("7 Dec 2026");
    expect(formatDay("2026-13-45")).toBe("2026-13-45");
  });
});
