import "server-only";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { db, schema } from "@/db";
import { allocate } from "@/lib/money";
import { computeLedger, type Deduction, deductionMatches, type EngineContext, type EngineSale, LABEL_SHARE, lockedSplit, type SaleResult, summarize } from "@/lib/splits";
import { loadLedger } from "./data";

/*
 * Payouts finalized before each sale's split was kept (period_sales.split) only have their totals:
 * what each withholding destination and each person got. This works out how their sales were split
 * from those, so later rules stop being applied to them. A payout is only filled in when the result
 * adds up to exactly what it recorded; anything else is left as it was.
 */

type Period = typeof schema.periods.$inferSelect;
type PaidLine = Pick<typeof schema.payouts.$inferSelect, "personId" | "currency" | "byBand">;

/** More deductions than this and only today's full set is tried. */
const MAX_CHOICES = 10;

const isPeople = (d: { destination: string }) => d.destination === "person";
/** What's left of a sale for its people, after everything withheld. */
const peopleCents = (r: SaleResult) => r.netCents - r.deductions.filter((d) => !isPeople(d)).reduce((a, d) => a + d.cents, 0);

/** Every combination of the deductions, the fullest first. */
function choices(deductions: Deduction[]): Deduction[][] {
  if (deductions.length > MAX_CHOICES) return [deductions];
  return Array.from({ length: 2 ** deductions.length }, (_, mask) => deductions.filter((_d, i) => !(mask & (1 << i)))).sort((a, b) => b.length - a.length);
}

/** `band|currency` → person → cents, from a payout's lines. */
function paidByBand(lines: PaidLine[]) {
  const out = new Map<string, Map<number, number>>();
  for (const l of lines) {
    for (const [band, cents] of Object.entries(l.byBand)) {
      const key = `${band}|${l.currency}`;
      const people = out.get(key) ?? new Map<number, number>();
      people.set(l.personId, (people.get(l.personId) ?? 0) + cents);
      out.set(key, people);
    }
  }
  return out;
}

const bandKey = (r: SaleResult) => `${r.bandId}|${r.currency}`;
const total = (m: Map<unknown, number>) => [...m.values()].reduce((a, c) => a + c, 0);

/** How a payout split its sales, or null if no set of today's deductions gives what it recorded. */
export function rebuildSplits(period: Pick<Period, "snapshot">, lines: PaidLine[], mine: Set<number>, sales: EngineSale[], ctx: EngineContext): SaleResult[] | null {
  if (!period.snapshot) return null;
  const paid = paidByBand(lines);
  const own = sales.filter((s) => mine.has(s.id));
  const candidates = ctx.deductions.filter((d) => own.some((s) => deductionMatches(d, s)));

  for (const deductions of choices(candidates)) {
    const results = computeLedger(sales, { ...ctx, deductions }).filter((r) => mine.has(r.saleId));
    const now = summarize(results);
    const sameTotals =
      now.currencies.length === period.snapshot.currencies.length &&
      period.snapshot.currencies.every((c) => {
        const s = now.byCurrency[c.currency];
        const was = c.byDestination.filter((d) => d.cents !== 0);
        const is = [...(s?.byDestination ?? [])].filter(([, cents]) => cents !== 0);
        return s?.grossCents === c.grossCents && was.length === is.length && was.every((d) => s.byDestination.get(d.key) === d.cents);
      });
    if (!sameTotals) continue;
    const left = new Map<string, number>();
    for (const r of results) left.set(bandKey(r), (left.get(bandKey(r)) ?? 0) + peopleCents(r));
    if (![...paid].every(([key, people]) => total(people) === (left.get(key) ?? 0))) continue;

    // Who shared each band's money: today's split if it gives what they were paid, else what they were paid.
    const changed = new Map<string, { key: number; weight: number }[]>();
    for (const [key, people] of paid) {
      const [band, currency] = key.split("|");
      const live = [...now.byCurrency[currency].byPerson].flatMap(([p, v]) => (v.byBand.get(Number(band)) ? [[p, v.byBand.get(Number(band))!] as const] : []));
      const given = [...people].filter(([, c]) => c !== 0);
      if (live.length === given.length && live.every(([p, c]) => Math.abs(c - (people.get(p) ?? 0)) <= 1)) continue;
      const cents = given.map(([, c]) => c);
      if (!given.length || (Math.min(...cents) < 0 && Math.max(...cents) > 0)) continue;
      const even = Math.max(...cents) - Math.min(...cents) <= 1;
      changed.set(key, given.map(([p, c]) => ({ key: p, weight: even ? 1 : Math.abs(c) })));
    }
    return results.map((r) => {
      const weights = changed.get(bandKey(r));
      if (!weights) return r;
      const cents = peopleCents(r);
      const sum = weights.reduce((a, w) => a + w.weight, 0);
      const weightOf = new Map(weights.map((w) => [w.key, w.weight]));
      return {
        ...r,
        shares: cents === 0 ? [] : allocate(cents, weights).map((a) => ({ personId: a.key, cents: a.cents, exact: (cents * weightOf.get(a.key)!) / sum })),
        ruleId: null,
        ruleSource: null,
        unallocatedCents: 0,
        problem: null,
      };
    });
  }
  return null;
}

/** Fill in the splits missing from finalized payouts, for every group. Returns the payouts that couldn't be worked out. */
export async function lockPastPayouts(): Promise<number[]> {
  const { periods, periodSales, payouts } = schema;
  const missing = await db.select({ orgId: periodSales.orgId, periodId: periodSales.periodId, dedupeKey: periodSales.dedupeKey }).from(periodSales).where(isNull(periodSales.split));
  const unknown: number[] = [];
  for (const orgId of new Set(missing.map((m) => m.orgId))) {
    const ids = [...new Set(missing.filter((m) => m.orgId === orgId).map((m) => m.periodId))];
    const [{ rows, engineSales, ctx }, periodRows, lines, listed] = await Promise.all([
      loadLedger(orgId, "9999-12-31"),
      db.select().from(periods).where(and(eq(periods.orgId, orgId), inArray(periods.id, ids))).orderBy(asc(periods.finalizedAt), asc(periods.id)),
      db.select().from(payouts).where(and(eq(payouts.orgId, orgId), inArray(payouts.periodId, ids))),
      db.select({ periodId: periodSales.periodId, dedupeKey: periodSales.dedupeKey }).from(periodSales).where(eq(periodSales.orgId, orgId)),
    ]);
    const keyOf = new Map(rows.map((s) => [s.id, s.dedupeKey]));
    for (const period of periodRows) {
      const keys = new Set(listed.filter((l) => l.periodId === period.id).map((l) => l.dedupeKey));
      const mine = new Set(rows.filter((s) => keys.has(s.dedupeKey)).map((s) => s.id));
      const periodLines = lines.filter((l) => l.periodId === period.id);
      const upTo = new Set(rows.filter((s) => s.date <= period.endDate).map((s) => s.id));
      const results = rebuildSplits(period, periodLines, mine, engineSales.filter((s) => upTo.has(s.id)), ctx);
      if (!results) {
        unknown.push(period.id);
        continue;
      }
      // Sales it took in without paying anyone stay open, so they can still be let go of (strandedSales).
      const paidBands = new Set(paidByBand(periodLines).keys());
      const sure = results.filter((r) => !r.problem && (paidBands.has(bandKey(r)) || !r.shares.some((s) => s.personId !== LABEL_SHARE && s.cents !== 0)));
      await db.transaction(async (tx) => {
        for (const r of sure) {
          await tx
            .update(periodSales)
            .set({ split: lockedSplit(r) })
            .where(and(eq(periodSales.periodId, period.id), eq(periodSales.dedupeKey, keyOf.get(r.saleId)!), isNull(periodSales.split)));
        }
      });
      const splitOf = new Map(sure.map((r) => [r.saleId, lockedSplit(r)]));
      for (const s of engineSales) s.locked ??= splitOf.get(s.id) ?? null;
    }
  }
  if (unknown.length) console.warn(`lockPastPayouts: couldn't work out the splits of payouts ${unknown.join(", ")}`);
  return unknown;
}
