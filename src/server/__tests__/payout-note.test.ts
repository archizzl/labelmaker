import { describe, expect, it } from "vitest";
import { bandStarts, payoutNote } from "../period-view";

const scope = { bandId: null, startDate: "2025-06-14", endDate: "2026-12-22" };
const period = { ...scope, name: "Jun 14, 2025 – Dec 22, 2026" };
const earlier = [
  { bandId: 1, endDate: "2026-08-31" },
  { bandId: 1, endDate: "2026-10-06" },
  { bandId: 2, endDate: "2026-10-22" },
];
const names = new Map([[1, "Band A"], [2, "Band B"], [3, "Band C"]]);
const note = (bands: number[], sales: { bandId: number; date: string }[], p = period) =>
  payoutNote(p, { byBand: bands.map((bandId) => ({ bandId, cents: 100 })) }, (id) => names.get(id)!, bandStarts(scope, earlier, sales));

describe("the dates in a payment's note", () => {
  it("start when the band was last paid", () => {
    expect(note([1], [{ bandId: 1, date: "2026-11-01" }])).toBe("Label payout Oct 6 – Dec 22, 2026: Band A");
  });
  it("start with the band paid longest ago", () => {
    expect(note([1, 2], [{ bandId: 2, date: "2026-11-02" }, { bandId: 1, date: "2026-11-01" }])).toBe("Label payout Oct 6 – Dec 22, 2026: Band A, Band B");
  });
  it("reach back for an older sale that wasn't paid", () => {
    expect(note([1], [{ bandId: 1, date: "2026-11-01" }, { bandId: 1, date: "2026-05-24" }])).toBe("Label payout May 24 – Dec 22, 2026: Band A");
  });
  it("cover the whole payout for a band never paid before", () => {
    expect(note([3], [{ bandId: 3, date: "2026-11-01" }])).toBe("Label payout Jun 14, 2025 – Dec 22, 2026: Band C");
  });
  it("count an earlier label-wide payout for every band", () => {
    const since = bandStarts(scope, [{ bandId: null, endDate: "2026-09-30" }], [{ bandId: 3, date: "2026-11-01" }]);
    expect(since.get(3)).toBe("2026-09-30");
  });
  it("keep the band in a band payout's name, and a name someone typed", () => {
    const sales = [{ bandId: 1, date: "2026-11-01" }];
    expect(note([1], sales, { ...period, name: `Band A — ${period.name}` })).toBe("Label payout Band A — Oct 6 – Dec 22, 2026");
    expect(note([1], sales, { ...period, name: "Winter payout" })).toBe("Label payout Winter payout: Band A");
  });
});
