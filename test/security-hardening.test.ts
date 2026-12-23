import type { AddressInfo } from "net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Regression tests for the security review fixes:
 *
 *  - the login throttle must survive the password step of an MFA login, or the
 *    second factor can be brute-forced by re-entering the password between guesses;
 *  - the password-reset redemption throttle must be per caller, not one global key;
 *  - a malformed cookie, an oversized upload and a malformed path id are client
 *    errors, not 500s;
 *  - the in-process caches are bounded;
 *  - `TRUST_PROXY` parses into what Express expects.
 */
const { query, resetDb, fakeRedis, redisStore } = vi.hoisted(() => {
  const { newDb } = require("pg-mem") as typeof import("pg-mem");

  const DDL = `
    CREATE TABLE IF NOT EXISTS tenants (
      key_hash text PRIMARY KEY,
      tenant_id text NOT NULL,
      name text,
      disabled boolean NOT NULL DEFAULT false,
      rate_limit integer,
      allowed_origins jsonb,
      allowed_functions jsonb,
      expires_at timestamptz,
      created_at timestamptz NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tenant_users (
      id uuid PRIMARY KEY,
      tenant_id text NOT NULL,
      email text NOT NULL UNIQUE,
      name text NOT NULL,
      role text NOT NULL,
      password_hash text NOT NULL,
      disabled boolean NOT NULL DEFAULT false,
      created_at timestamptz NOT NULL,
      updated_at timestamptz NOT NULL,
      mfa_secret text,
      mfa_enabled boolean NOT NULL DEFAULT false,
      mfa_last_counter bigint,
      mfa_recovery_codes jsonb
    );
    CREATE TABLE IF NOT EXISTS tenant_settings (
      tenant_id text PRIMARY KEY,
      data jsonb NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now()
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

  const redisStore = new Map<string, string>();
  const redisSets = new Map<string, Set<string>>();
  const fakeRedis = {
    get: async (key: string) => redisStore.get(key) ?? null,
    set: async (key: string, value: string) => {
      redisStore.set(key, value);
      return "OK";
    },
    getdel: async (key: string) => {
      const value = redisStore.get(key) ?? null;
      redisStore.delete(key);
      return value;
    },
    del: async (...keys: string[]) => keys.filter((k) => redisStore.delete(k) || redisSets.delete(k)).length,
    incr: async (key: string) => {
      const next = Number(redisStore.get(key) ?? 0) + 1;
      redisStore.set(key, String(next));
      return next;
    },
    expire: async () => 1,
    sadd: async (key: string, member: string) => {
      const set = redisSets.get(key) ?? new Set<string>();
      set.add(member);
      redisSets.set(key, set);
      return 1;
    },
    srem: async (key: string, ...members: string[]) => {
      const set = redisSets.get(key);
      members.forEach((m) => set?.delete(m));
      return members.length;
    },
    smembers: async (key: string) => [...(redisSets.get(key) ?? [])],
  };

  return { query, resetDb, fakeRedis, redisStore };
});

vi.mock("../src/db", () => ({
  query,
  ensureSchema: async () => {},
  whenDbReady: async () => {},
  closeDb: async () => {},
}));
vi.mock("../src/redis", () => ({
  getRedis: () => fakeRedis,
  peekRedis: () => undefined,
  whenRedisReady: async () => {},
}));
vi.mock("../src/observability/audit", () => ({ recordAuditEvent: vi.fn(async () => {}) }));

import express from "express";
import { MulterError } from "multer";

import { openApiRouter, tenantApiRouter } from "../src/http/tenant/routes";
import { errorHandler } from "../src/http/middleware/error";
import { parseCookies } from "../src/http/middleware/admin-auth";
import { createTenantUser } from "../src/auth/tenant-users";
import { beginEnrolment, confirmEnrolment } from "../src/auth/mfa";
import { counterFor, codeForCounter } from "../src/auth/totp";
import { generateApiKey, putTenant } from "../src/auth/tenants";
import { boundedSet } from "../src/ttl-cache";
import { parseTrustProxy } from "../src/main";

const app = express();
app.use(express.json());
app.use("/api", openApiRouter);
app.use("/tenant", tenantApiRouter);
app.post("/boom/upload", (_req, _res, next) => next(new MulterError("LIMIT_FILE_SIZE", "file")));
app.use(errorHandler);

let server: ReturnType<typeof app.listen>;
let base = "";

beforeAll(
  () =>
    new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        resolve();
      });
    }),
);
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

beforeEach(async () => {
  await resetDb();
  redisStore.clear();
});

type Body = { error?: { code: string; message: string }; mfaRequired?: boolean; challenge?: string };

const call = async (
  path: string,
  body: unknown,
  init: { method?: string; headers?: Record<string, string>; raw?: string } = {},
): Promise<{ status: number; body: Body; setCookie: string[] }> => {
  const res = await fetch(`${base}${path}`, {
    method: init.method ?? "POST",
    headers: { "content-type": "application/json", ...init.headers },
    body: init.raw ?? (body === undefined ? undefined : JSON.stringify(body)),
  });
  return {
    status: res.status,
    body: (await res.json().catch(() => ({}))) as Body,
    setCookie: res.headers.getSetCookie(),
  };
};

const EMAIL = "ada@example.test";
const PASSWORD = "correct horse battery staple";
const FAIL_KEY = `login_fail:tenant:email:${EMAIL}`;

/** A tenant owner with TOTP enrolled. Returns the secret so a test can mint codes. */
const seedMfaUser = async (): Promise<{ id: string; secret: string }> => {
  await putTenant(generateApiKey(), { tenantId: "acme", name: "Acme", createdAt: new Date().toISOString() });
  const user = await createTenantUser({
    tenantId: "acme",
    email: EMAIL,
    name: "Ada Okafor",
    role: "owner",
    password: PASSWORD,
  });
  const { secret } = await beginEnrolment("tenant_users", user.id, EMAIL);
  // Enrol with the previous step's code so the current one is still unused for login.
  const enrolled = await confirmEnrolment("tenant_users", user.id, codeForCounter(secret, counterFor() - 1));
  expect(enrolled.ok).toBe(true);
  return { id: user.id, secret };
};

describe("MFA login throttle", () => {
  it("does not reset the failure counter when only the password step succeeds", async () => {
    await seedMfaUser();

    const first = await call("/api/login", { email: EMAIL, password: PASSWORD });
    expect(first.body.mfaRequired).toBe(true);

    // Two wrong codes are counted…
    for (let i = 0; i < 2; i++) {
      const wrong = await call("/api/login/mfa", { challenge: first.body.challenge, code: "000000" });
      expect(wrong.status).toBe(401);
    }
    expect(redisStore.get(FAIL_KEY)).toBe("2");

    // …and re-entering the correct password must not wipe them. Before the fix this
    // cleared the counter, giving unlimited guesses at the 6-digit code.
    const again = await call("/api/login", { email: EMAIL, password: PASSWORD });
    expect(again.body.mfaRequired).toBe(true);
    expect(redisStore.get(FAIL_KEY)).toBe("2");
  });

  it("locks the second factor out after repeated wrong codes, whatever the password step does", async () => {
    await seedMfaUser();

    let challenge = (await call("/api/login", { email: EMAIL, password: PASSWORD })).body.challenge;
    for (let i = 0; i < 10; i++) {
      await call("/api/login/mfa", { challenge, code: "000000" });
      // Interleave a fresh, correct password step — the old reset trick.
      if (i < 9) challenge = (await call("/api/login", { email: EMAIL, password: PASSWORD })).body.challenge;
    }

    const blocked = await call("/api/login", { email: EMAIL, password: PASSWORD });
    expect(blocked.status).toBe(429);
  });

  it("clears the counter once the whole login completes", async () => {
    const { secret } = await seedMfaUser();

    const step = await call("/api/login", { email: EMAIL, password: PASSWORD });
    await call("/api/login/mfa", { challenge: step.body.challenge, code: "000000" });
    expect(redisStore.get(FAIL_KEY)).toBe("1");

    const done = await call("/api/login/mfa", {
      challenge: step.body.challenge,
      code: codeForCounter(secret, counterFor()),
    });
    expect(done.status).toBe(200);
    expect(done.setCookie.some((c) => c.startsWith("tenant_session="))).toBe(true);
    expect(redisStore.has(FAIL_KEY)).toBe(false);
  });
});

describe("password reset redemption throttle", () => {
  it("keys the counter on the caller, not on one constant shared by everyone", async () => {
    const res = await call("/api/password/reset", { token: "made-up", password: "a brand new passphrase" });
    expect(res.status).toBe(401);

    const keys = [...redisStore.keys()].filter((k) => k.startsWith("login_fail:password-reset:email:"));
    expect(keys).toHaveLength(1);
    expect(keys[0]).not.toBe("login_fail:password-reset:email:redeem");
    expect(keys[0]).toMatch(/^login_fail:password-reset:email:redeem:.+/);
  });
});

describe("client errors are not reported as server faults", () => {
  it("tolerates a cookie that is not valid percent-encoding", async () => {
    expect(parseCookies("tenant_session=%E0%A4%A; other=ok")).toEqual({ tenant_session: "%E0%A4%A", other: "ok" });

    const res = await call("/tenant/api/me", undefined, {
      method: "GET",
      headers: { cookie: "tenant_session=%E0%A4%A" },
    });
    expect(res.status).toBe(401);
  });

  it("answers an oversized upload with 413, not 500", async () => {
    const res = await call("/boom/upload", {});
    expect(res.status).toBe(413);
    expect(res.body.error?.code).toBe("FILE_TOO_LARGE");
  });

  it("answers malformed JSON with 400, not 500", async () => {
    const res = await call("/api/login", undefined, { raw: "{not json" });
    expect(res.status).toBe(400);
    expect(res.body.error?.code).toBe("INVALID_ARGS");
  });
});

describe("boundedSet", () => {
  it("never lets a cache grow past its cap, dropping expired entries first", () => {
    const map = new Map<string, { expiresAt: number }>();
    const future = Date.now() + 60_000;

    boundedSet(map, "stale", { expiresAt: Date.now() - 1 }, 3);
    boundedSet(map, "a", { expiresAt: future }, 3);
    boundedSet(map, "b", { expiresAt: future }, 3);
    boundedSet(map, "c", { expiresAt: future }, 3);
    expect([...map.keys()]).toEqual(["a", "b", "c"]);

    // Nothing expired left: the oldest insertion goes.
    boundedSet(map, "d", { expiresAt: future }, 3);
    expect([...map.keys()]).toEqual(["b", "c", "d"]);

    for (let i = 0; i < 100; i++) boundedSet(map, `k${i}`, { expiresAt: future }, 3);
    expect(map.size).toBe(3);
  });
});

describe("parseTrustProxy", () => {
  it("maps the env string onto Express's trust-proxy values", () => {
    expect(parseTrustProxy("")).toBeUndefined();
    expect(parseTrustProxy("  ")).toBeUndefined();
    expect(parseTrustProxy("true")).toBe(true);
    expect(parseTrustProxy("false")).toBe(false);
    expect(parseTrustProxy("1")).toBe(1);
    expect(parseTrustProxy("loopback, uniquelocal")).toBe("loopback, uniquelocal");
    expect(parseTrustProxy("10.0.0.0/8")).toBe("10.0.0.0/8");
  });
});
