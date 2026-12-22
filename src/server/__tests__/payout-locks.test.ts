import { and, eq } from "drizzle-orm";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { newAccount, testDb } from "../../../test/helpers/db";

let orgId = "";
vi.mock("../context", () => ({ requireAccess: async () => ({ orgId }), requireAdmin: async () => ({ orgId }), getContext: async () => ({ orgId }) }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw Object.assign(new Error("redirect"), { to });
  },
}));

let db: Awaited<ReturnType<typeof testDb>>["db"];
let schema: Awaited<ReturnType<typeof testDb>>["schema"];
let data: typeof import("../data");
let actions: typeof import("../actions");
let locks: typeof import("../payout-locks");
let people: typeof import("../people");

beforeAll(async () => {
  ({ db, schema } = await testDb());
  data = await import("../data");
  actions = await import("../actions");
  locks = await import("../payout-locks");
  people = await import("../people");
});

/** A band shared evenly by three people, with $4 of each CD kept by the label, a CD and an album sold in January, and that paid out. */
async function paidJanuary() {
  orgId = await newAccount();
  const s = schema;
  const [band] = await db.insert(s.bands).values({ orgId, name: "Band" }).returning();
  const members = await db.insert(s.people).values(["A", "B", "C"].map((name) => ({ orgId, name }))).returning();
  const [rule] = await db.insert(s.splitRules).values({ orgId, scope: "band_default", bandId: band.id }).returning();
  await db.insert(s.splitShares).values(members.map((m, i) => ({ orgId, ruleId: rule.id, personId: m.id, bps: i ? 3333 : 3334 })));
  await db.insert(s.deductions).values({ orgId, label: "CD costs", kind: "per_unit", amountCents: 400, currency: "USD", destination: "label", bandId: band.id, itemCategory: "merch" });
  const [imp] = await db.insert(s.imports).values({ orgId, filename: "t", rowCount: 0, addedCount: 0, duplicateCount: 0 }).returning();
  const sale = (key: string, date: string, category: "album" | "merch", netCents: number) =>
    db.insert(s.sales).values({
      orgId, importId: imp.id, dedupeKey: key, date, itemType: category, category, itemName: key, artist: "", itemUrl: "",
      packageName: "", currency: "USD", netCents, transactionId: key, routingKey: key, bandId: band.id, raw: {},
    });
  await sale("cd", "2026-01-05", "merch", 1000);
  await sale("album", "2026-01-10", "album", 901);
  const fd = new FormData();
  fd.set("startDate", "2026-01-01");
  fd.set("endDate", "2026-01-31");
  await expect(actions.finalizePayout(null, fd)).rejects.toThrow("redirect");
  const [period] = await db.select().from(s.periods).where(eq(s.periods.orgId, orgId));
  return { band, members, rule, sale, period };
}

/** Every sale's split now, by its key. */
async function splits() {
  const { results, saleById } = await data.computePeriod(orgId, "0000-01-01", "9999-12-31");
  return Object.fromEntries(
    results.map((r) => [
      saleById.get(r.saleId)!.dedupeKey,
      { kept: r.deductions.map((d) => [d.label, d.cents]), people: Object.fromEntries(r.shares.map((x) => [x.personId, x.cents])) },
    ]),
  );
}

/** A 20% cut added after the payout, and one member taken out of the split. */
async function changeTheRules({ band, members, rule }: Awaited<ReturnType<typeof paidJanuary>>) {
  await db.insert(schema.deductions).values({ orgId, label: "New cut", kind: "percent", percentBps: 2000, destination: "label", bandId: band.id });
  await db.delete(schema.splitShares).where(and(eq(schema.splitShares.ruleId, rule.id), eq(schema.splitShares.personId, members[2].id)));
}

describe("sales already paid out", () => {
  it("keep the split they were paid by when the rules change, and new sales get the new rules", async () => {
    const t = await paidJanuary();
    const before = await splits();
    await changeTheRules(t);
    await t.sale("feb", "2026-02-01", "album", 1000);
    const after = await splits();
    expect(after.cd).toEqual(before.cd);
    expect(after.album).toEqual(before.album);
    expect(after.feb.kept).toEqual([["New cut", 200]]);
    expect(Object.keys(after.feb.people)).toHaveLength(2);
  });

  it("go back to today's rules when the payout is undone", async () => {
    const t = await paidJanuary();
    await changeTheRules(t);
    await db.delete(schema.periods).where(eq(schema.periods.id, t.period.id));
    expect((await splits()).album.kept).toEqual([["New cut", 180]]);
  });

  it("are split again if the sale's amount is changed", async () => {
    const t = await paidJanuary();
    await changeTheRules(t);
    await db.update(schema.sales).set({ netCents: 2000 }).where(and(eq(schema.sales.orgId, orgId), eq(schema.sales.dedupeKey, "album")));
    expect((await splits()).album.kept).toEqual([["New cut", 400]]);
  });

  it("follow a deduction's new name", async () => {
    await paidJanuary();
    await db.update(schema.deductions).set({ label: "Pressing", amountCents: 700 }).where(eq(schema.deductions.orgId, orgId));
    expect((await splits()).cd.kept).toEqual([["Pressing", 400]]);
  });

  it("move to the kept person when two are merged", async () => {
    const { members: [a, b, c] } = await paidJanuary();
    const before = await splits();
    await people.mergePeople(orgId, a.id, c.id);
    const after = (await splits()).album.people;
    expect(after).toEqual({ [a.id]: before.album.people[a.id] + before.album.people[c.id], [b.id]: before.album.people[b.id] });
  });

  it("count once towards a cost being paid back", async () => {
    const t = await paidJanuary();
    await db.delete(schema.periods).where(eq(schema.periods.id, t.period.id));
    await db.insert(schema.deductions).values({ orgId, label: "Studio", kind: "fixed", amountCents: 1000, currency: "USD", destination: "expense", bandId: t.band.id });
    const fd = new FormData();
    fd.set("startDate", "2026-01-01");
    fd.set("endDate", "2026-01-31");
    await expect(actions.finalizePayout(null, fd)).rejects.toThrow("redirect");
    // January put in $10.00 (600 + 400). A sale dated before it turning up later puts in nothing more.
    await t.sale("late", "2025-12-01", "album", 500);
    const after = await splits();
    expect(after.late.kept).toEqual([]);
    expect(after.album.kept).toEqual([["Studio", 400]]);
  });
});

describe("payouts from before each sale's split was kept", () => {
  const forget = () => db.update(schema.periodSales).set({ split: null }).where(eq(schema.periodSales.orgId, orgId));

  it("are worked out from what they recorded, though the rules have changed", async () => {
    const t = await paidJanuary();
    const before = await splits();
    await forget();
    await changeTheRules(t);
    expect((await splits()).album.kept).toEqual([["New cut", 180]]);
    expect(await locks.lockPastPayouts()).toEqual([]);
    const after = await splits();
    expect(after.cd.kept).toEqual(before.cd.kept);
    expect(after.album.kept).toEqual([]);
    // Each person's total is what they were paid.
    const { summary } = await data.computePeriod(orgId, "0000-01-01", "9999-12-31");
    const lines = await db.select().from(schema.payouts).where(eq(schema.payouts.orgId, orgId));
    for (const l of lines) expect(Math.abs(summary.byCurrency.USD.byPerson.get(l.personId)!.total - l.amountCents)).toBeLessThanOrEqual(1);
    expect(summary.byCurrency.USD.byPerson.size).toBe(3);
  });

  it("are left alone when nothing adds up to what they recorded", async () => {
    const t = await paidJanuary();
    await forget();
    await db.update(schema.deductions).set({ amountCents: 300 }).where(eq(schema.deductions.orgId, orgId));
    expect(await locks.lockPastPayouts()).toEqual([t.period.id]);
    const rows = await db.select().from(schema.periodSales).where(eq(schema.periodSales.orgId, orgId));
    expect(rows.every((r) => r.split === null)).toBe(true);
  });
});
