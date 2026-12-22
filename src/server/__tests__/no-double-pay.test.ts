import { eq } from "drizzle-orm";
import { beforeAll, expect, it, vi } from "vitest";
import { newAccount, testDb } from "../../../test/helpers/db";
let orgId = "";
vi.mock("../context", () => ({ requireAccess: async () => ({ orgId, user: { id: null }, access: { admin: true } }), requireAdmin: async () => ({ orgId }), getContext: async () => ({ orgId }) }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/navigation", () => ({ redirect: () => { throw new Error("redirect"); } }));
let db: Awaited<ReturnType<typeof testDb>>["db"];
let s: Awaited<ReturnType<typeof testDb>>["schema"];
let actions: typeof import("../actions");
let sync: typeof import("../sync");
beforeAll(async () => { ({ db, schema: s } = await testDb()); actions = await import("../actions"); sync = await import("../sync"); });
const row = (name: string) => ({ bandcamp_transaction_id: 55, bandcamp_transaction_item_id: 77, date: "05 Jan 2026 10:00:00 GMT", item_type: "album", item_name: name, artist: "Band", item_url: "https://b.bandcamp.com/album/x", currency: "USD", item_total: 10, net_amount: 8.5, quantity: 1, package: "digital download" });
it("finalizing the same sales twice at once pays them once", async () => {
  orgId = await newAccount();
  const [band] = await db.insert(s.bands).values({ orgId, name: "Band" }).returning();
  const [p] = await db.insert(s.people).values({ orgId, name: "A" }).returning();
  const [r] = await db.insert(s.splitRules).values({ orgId, scope: "band_default", bandId: band.id }).returning();
  await db.insert(s.splitShares).values({ orgId, ruleId: r.id, personId: p.id, bps: 10000 });
  const [imp] = await db.insert(s.imports).values({ orgId, filename: "t", rowCount: 0, addedCount: 0, duplicateCount: 0 }).returning();
  await db.insert(s.sales).values({ orgId, importId: imp.id, dedupeKey: "k", date: "2026-01-05", itemType: "album", category: "album", itemName: "k", artist: "", itemUrl: "", packageName: "", currency: "USD", netCents: 1000, transactionId: "k", routingKey: "k", bandId: band.id, raw: {} });
  const fd = new FormData(); fd.set("startDate", "2026-01-01"); fd.set("endDate", "2026-01-31");
  const out = await Promise.allSettled([actions.finalizePayout(null, fd), actions.finalizePayout(null, fd)]);
  const lines = await db.select().from(s.payouts).where(eq(s.payouts.orgId, orgId));
  expect(lines.map((l) => l.amountCents)).toEqual([1000]);
  expect(await db.select().from(s.periods).where(eq(s.periods.orgId, orgId))).toHaveLength(1);
  // Nor can the import they came from be undone, taking paid sales with it.
  const undo = new FormData();
  undo.set("id", String(imp.id));
  await expect(actions.deleteImport(undo)).rejects.toThrow("1 sale from it is in a payout already, so it stays.");
  expect(await db.select().from(s.sales).where(eq(s.sales.orgId, orgId))).toHaveLength(1);
  expect(out.map((o) => (o.status === "rejected" ? (o.reason as Error).message : o.value?.error)).sort()).toEqual(["Some of these sales were just paid in another payout. Reload the page.", "redirect"]);
});
it("a sale whose item was renamed on Bandcamp isn't imported again", async () => {
  orgId = await newAccount();
  const { parseBandcampApiReport } = await import("@/lib/bandcamp-csv");
  const a = await sync.saveSales(orgId, "1", parseBandcampApiReport([row("Old name")]));
  const b = await sync.saveSales(orgId, "2", parseBandcampApiReport([row("New name")]));
  expect([a.added, b.added]).toEqual([1, 0]);
  // Another item in the same order, and a refund of the first, are sales of their own.
  const c = await sync.saveSales(orgId, "3", parseBandcampApiReport([row("New name"), { ...row("Other"), bandcamp_transaction_item_id: 78 }, { ...row("New name"), net_amount: -8.5 }]));
  expect(c.added).toBe(2);
});
