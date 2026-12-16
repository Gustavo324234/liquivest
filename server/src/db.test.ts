import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { openDatabase } from "./db.js";

const dirs: string[] = [];

function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "liquivest-db-"));
  dirs.push(dir);
  return join(dir, "liquivest.sqlite");
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("LiquiVestDb", () => {
  it("opens WAL mode with busy timeout, foreign keys, and all three tables", () => {
    const store = openDatabase(tempDbPath(), { nonceCleanupIntervalMs: 0 });
    try {
      const pragma = (name: string) =>
        store.db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown>;
      expect(String(pragma("journal_mode").journal_mode).toLowerCase()).toBe("wal");
      expect(Number(pragma("busy_timeout").timeout)).toBe(5000);
      expect(Number(pragma("foreign_keys").foreign_keys)).toBe(1);

      const tables = store.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all() as Array<{ name: string }>;
      expect(tables.map((t) => t.name)).toEqual([
        "demo_state",
        "settlements",
        "used_nonces",
      ]);
    } finally {
      store.close();
    }
  });

  it("consumes a nonce once and rejects duplicates with the same key", () => {
    const store = openDatabase(":memory:", { nonceCleanupIntervalMs: 0 });
    try {
      const now = 1_000_000;
      const params = {
        network: "preprod",
        signer: "a".repeat(56),
        nonce: "f".repeat(32),
        expiresAt: now + 60_000,
        nowMs: now,
      };
      expect(store.consumeNonce(params)).toBe(true);
      expect(store.consumeNonce(params)).toBe(false);
      // Same nonce from another signer is a separate entry.
      expect(
        store.consumeNonce({ ...params, signer: "b".repeat(56) }),
      ).toBe(true);
    } finally {
      store.close();
    }
  });

  it("purges expired nonces and allows reuse after expiry", () => {
    const store = openDatabase(":memory:", { nonceCleanupIntervalMs: 0 });
    try {
      const nonce = {
        network: "preprod",
        signer: "a".repeat(56),
        nonce: "1".repeat(32),
        expiresAt: 2_000,
        nowMs: 1_000,
      };
      expect(store.consumeNonce(nonce)).toBe(true);
      expect(store.purgeExpiredNonces(1_999)).toBe(0);
      expect(store.purgeExpiredNonces(2_000)).toBe(1);
      expect(store.consumeNonce({ ...nonce, nowMs: 2_001 })).toBe(true);
    } finally {
      store.close();
    }
  });

  it("cleans expired nonces automatically on the cleanup timer", async () => {
    const store = openDatabase(":memory:", { nonceCleanupIntervalMs: 15 });
    try {
      expect(
        store.consumeNonce({
          network: "preprod",
          signer: "a".repeat(56),
          nonce: "2".repeat(32),
          expiresAt: 1,
          nowMs: 0,
        }),
      ).toBe(true);
      await new Promise((r) => setTimeout(r, 80));
      const row = store.db
        .prepare("SELECT COUNT(*) AS count FROM used_nonces")
        .get() as { count: number };
      expect(Number(row.count)).toBe(0);
    } finally {
      store.close();
    }
  });
});
