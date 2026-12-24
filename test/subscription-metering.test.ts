import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Document metering against a real (pg-mem) subscriptions table.
 *
 * The load-bearing property is that metering never loses a write: documents that
 * finish together must each be counted, and a process holding a stale cached copy of
 * a subscription must not write that stale copy back over a newer plan assignment.
 */
const { query, resetDb } = vi.hoisted(() => {
  const { newDb } = require("pg-mem") as typeof import("pg-mem");

  const DDL = `
    CREATE TABLE IF NOT EXISTS subscriptions (
      tenant_id   text PRIMARY KEY,
      plan_id     text NOT NULL,
      status      text NOT NULL,
      data        jsonb NOT NULL,
      updated_at  timestamptz NOT NULL DEFAULT now()
    );
  `;

  let mem = newDb();
  let pool = new (mem.adapters.createPg().Pool)();
  const query = vi.fn((text: string, params?: unknown[]) => pool.query(text, params));
  const resetDb = async () => {
    mem = newDb();
    pool = new (mem.adapters.createPg().Pool)();
    mem.public.none(DDL);
    query.mockReset();
    query.mockImplementation((text: string, params?: unknown[]) => pool.query(text, params));
  };
  return { query, resetDb };
});

vi.mock("../src/db", () => ({
  query,
  ensureSchema: async () => {},
  whenDbReady: async () => {},
  closeDb: async () => {},
}));

import {
  createSubscriptionFromPlan,
  putSubscription,
  recordDocumentUsage,
  resolveSubscription,
} from "../src/billing/subscriptions";
import { getPlan } from "../src/billing/plans";
import type { Subscription } from "../src/types/subscription";

beforeEach(resetDb);

/** Reads the stored subscription straight from the table, bypassing the cache. */
const stored = async (tenantId: string): Promise<Subscription> => {
  const { rows } = await query(`SELECT data FROM subscriptions WHERE tenant_id = $1`, [tenantId]);
  return (rows as { data: Subscription }[])[0]!.data;
};

/** `recordDocumentUsage` is fire-and-forget; wait until the counter reaches `count`. */
const settled = async (tenantId: string, count: number): Promise<Subscription> => {
  for (let i = 0; i < 200; i++) {
    const sub = await stored(tenantId);
    if (sub.usage.documentsProcessed >= count) return sub;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return stored(tenantId);
};

describe("recordDocumentUsage", () => {
  it("counts every document when several finish at once", async () => {
    await putSubscription(createSubscriptionFromPlan("race", getPlan("starter")!));

    for (let i = 0; i < 5; i++) recordDocumentUsage("race", { pages: 2, tokensUsed: 10 });

    const sub = await settled("race", 5);
    expect(sub.usage.documentsProcessed).toBe(5);
    expect(sub.usage.pagesProcessed).toBe(10);
    expect(sub.usage.tokensUsed).toBe(50);
  });

  it("does not write a stale cached subscription back over a newer plan", async () => {
    const original = createSubscriptionFromPlan("swap", getPlan("starter")!);
    await putSubscription(original);
    // Warm this process's cache with the original subscription.
    expect((await resolveSubscription("swap"))?.id).toBe(original.id);

    // Another process reassigns the plan: the row changes underneath the cache.
    const replacement = createSubscriptionFromPlan("swap", getPlan("business")!);
    await query(`UPDATE subscriptions SET plan_id = $2, data = $3::jsonb WHERE tenant_id = $1`, [
      "swap",
      replacement.plan.id,
      JSON.stringify(replacement),
    ]);

    recordDocumentUsage("swap", { pages: 1 });

    const sub = await settled("swap", 1);
    expect(sub.id).toBe(replacement.id);
    expect(sub.plan.id).toBe("business");
    expect(sub.usage.documentsProcessed).toBe(1);
  });

  it("is a no-op for a tenant with no subscription", async () => {
    recordDocumentUsage("nobody", { pages: 1 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const { rows } = await query(`SELECT count(*)::int AS n FROM subscriptions`);
    expect((rows as { n: number }[])[0]!.n).toBe(0);
  });
});
