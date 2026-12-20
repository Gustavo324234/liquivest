import { describe, expect, it } from "vitest";
import { Hono } from "hono";

import { createRateLimiter } from "./ratelimit.js";

describe("rate limiter (VF-18)", () => {
  it("returns 429 after the POST limit and sets Retry-After", async () => {
    let now = 0;
    const app = new Hono();
    app.use("/api/*", createRateLimiter({ getPerMin: 120, postPerMin: 2, trustProxy: false, now: () => now }));
    app.post("/api/x", (c) => c.json({ ok: true }));

    const mk = (ip: string) =>
      app.request("http://local/api/x", { method: "POST", headers: { "x-forwarded-for": ip } });

    // trustProxy=false, so x-forwarded-for is ignored and all come from "unknown"
    expect((await mk("1.1.1.1")).status).toBe(200);
    expect((await mk("2.2.2.2")).status).toBe(200);
    const limited = await mk("3.3.3.3");
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBeTruthy();
  });

  it("does not mix buckets across different IPs when proxy is trusted", async () => {
    let now = 0;
    const app = new Hono();
    app.use("/api/*", createRateLimiter({ getPerMin: 1, postPerMin: 20, trustProxy: true, now: () => now }));
    app.get("/api/x", (c) => c.json({ ok: true }));

    const mk = (ip: string) =>
      app.request("http://local/api/x", { headers: { "x-forwarded-for": ip } });

    expect((await mk("1.1.1.1")).status).toBe(200);
    expect((await mk("1.1.1.1")).status).toBe(429);
    // different IP still has budget
    expect((await mk("2.2.2.2")).status).toBe(200);
  });

  it("skips /health", async () => {
    let now = 0;
    const app = new Hono();
    app.use("/api/*", createRateLimiter({ getPerMin: 1, postPerMin: 1, trustProxy: false, now: () => now }));
    app.get("/health", (c) => c.json({ ok: true }));
    for (let i = 0; i < 5; i++) {
      expect((await app.request("http://local/health")).status).toBe(200);
    }
  });

  it("does not refill POST tokens by interleaving GET requests (VF-22)", async () => {
    let now = 0;
    const app = new Hono();
    app.use("/api/*", createRateLimiter({ getPerMin: 120, postPerMin: 20, trustProxy: true, now: () => now }));
    app.get("/api/x", (c) => c.json({ ok: true }));
    app.post("/api/x", (c) => c.json({ ok: true }));

    const headers = { "x-forwarded-for": "10.0.0.1" };
    for (let i = 0; i < 20; i++) {
      expect((await app.request("http://local/api/x", { method: "POST", headers })).status).toBe(200);
    }

    // Advance 1,000 ms: under POST rate (20/min = 1 token / 3,000 ms) no token is refilled yet;
    // under the old shared-bucket bug GET rate (120/min = 2 tokens/s) would have refilled 2 tokens.
    now += 1_000;
    expect((await app.request("http://local/api/x", { method: "GET", headers })).status).toBe(200);
    expect((await app.request("http://local/api/x", { method: "POST", headers })).status).toBe(429);
  });

  it("keeps GET and POST buckets independent per IP (VF-22)", async () => {
    let now = 0;
    const app = new Hono();
    app.use("/api/*", createRateLimiter({ getPerMin: 120, postPerMin: 20, trustProxy: true, now: () => now }));
    app.get("/api/x", (c) => c.json({ ok: true }));
    app.post("/api/x", (c) => c.json({ ok: true }));

    const headers = { "x-forwarded-for": "10.0.0.2" };
    for (let i = 0; i < 20; i++) {
      expect((await app.request("http://local/api/x", { method: "POST", headers })).status).toBe(200);
    }
    expect((await app.request("http://local/api/x", { method: "POST", headers })).status).toBe(429);
    expect((await app.request("http://local/api/x", { method: "GET", headers })).status).toBe(200);

    const otherHeaders = { "x-forwarded-for": "10.0.0.3" };
    for (let i = 0; i < 120; i++) {
      expect((await app.request("http://local/api/x", { method: "GET", headers: otherHeaders })).status).toBe(200);
    }
    expect((await app.request("http://local/api/x", { method: "GET", headers: otherHeaders })).status).toBe(429);
    expect((await app.request("http://local/api/x", { method: "POST", headers: otherHeaders })).status).toBe(200);
  });

  it("refills POST tokens normally at the POST rate (VF-22)", async () => {
    let now = 0;
    const app = new Hono();
    app.use("/api/*", createRateLimiter({ getPerMin: 120, postPerMin: 20, trustProxy: true, now: () => now }));
    app.post("/api/x", (c) => c.json({ ok: true }));

    const headers = { "x-forwarded-for": "10.0.0.4" };
    for (let i = 0; i < 20; i++) {
      expect((await app.request("http://local/api/x", { method: "POST", headers })).status).toBe(200);
    }
    now += 3_000;
    expect((await app.request("http://local/api/x", { method: "POST", headers })).status).toBe(200);
    expect((await app.request("http://local/api/x", { method: "POST", headers })).status).toBe(429);
  });
});
