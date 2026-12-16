/**
 * SQLite persistence for the server, backed by Node's built-in `node:sqlite`
 * (no native addon, no compilation step).
 *
 * The schema stores consumed signature nonces, settlement hand-off state and
 * demo sandbox state (locks, in-flight UTxO reservations, daily caps).
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type DbOptions = {
  /** Cleanup interval for expired nonces. Default 60 s. */
  nonceCleanupIntervalMs?: number;
};

const DEFAULT_CLEANUP_INTERVAL_MS = 60_000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS used_nonces (
  network TEXT NOT NULL,
  signer TEXT NOT NULL,
  nonce TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (network, signer, nonce)
);

CREATE INDEX IF NOT EXISTS idx_used_nonces_expires_at
  ON used_nonces(expires_at);

CREATE TABLE IF NOT EXISTS settlements (
  id TEXT PRIMARY KEY,
  network TEXT NOT NULL,
  stream_ref TEXT NOT NULL,
  locker_address TEXT NOT NULL,
  beneficiary_address TEXT NOT NULL,
  amount INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('requested', 'offered', 'completed', 'cancelled')),
  tx_cbor TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_settlements_network_status
  ON settlements(network, status);

CREATE TABLE IF NOT EXISTS demo_state (
  network TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (network, key)
);
`;

export class LiquiVestDb {
  readonly db: DatabaseSync;
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;

  constructor(path: string, options: DbOptions = {}) {
    if (path !== ":memory:") {
      const dir = dirname(path);
      if (dir && dir !== ".") mkdirSync(dir, { recursive: true });
    }
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode=WAL;");
    this.db.exec("PRAGMA busy_timeout=5000;");
    this.db.exec("PRAGMA foreign_keys=ON;");
    this.db.exec(SCHEMA);
    this.purgeExpiredNonces();

    const interval = options.nonceCleanupIntervalMs ?? DEFAULT_CLEANUP_INTERVAL_MS;
    if (interval > 0) {
      this.cleanupTimer = setInterval(() => {
        try {
          this.purgeExpiredNonces();
        } catch {
          // A transient lock must not crash the process; the next tick retries.
        }
      }, interval);
      this.cleanupTimer.unref?.();
    }
  }

  /**
   * Consume a nonce. Returns true when the nonce was fresh and is now stored;
   * returns false when the same (network, signer, nonce) was already used.
   * The INSERT itself is the atomic check, never a SELECT followed by INSERT.
   */
  consumeNonce(params: {
    network: string;
    signer: string;
    nonce: string;
    expiresAt: number;
    nowMs?: number;
  }): boolean {
    this.purgeExpiredNonces(params.nowMs ?? Date.now());
    try {
      this.db
        .prepare(
          "INSERT INTO used_nonces (network, signer, nonce, expires_at) VALUES (?, ?, ?, ?)",
        )
        .run(params.network, params.signer, params.nonce, params.expiresAt);
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/UNIQUE|PRIMARY KEY|constraint/i.test(message)) return false;
      throw err;
    }
  }

  /** Delete expired nonce rows. Returns the number of deleted rows. */
  purgeExpiredNonces(nowMs: number = Date.now()): number {
    const result = this.db
      .prepare("DELETE FROM used_nonces WHERE expires_at <= ?")
      .run(nowMs);
    return Number(result.changes);
  }

  close(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    this.db.close();
  }
}

export function openDatabase(path: string, options?: DbOptions): LiquiVestDb {
  return new LiquiVestDb(path, options);
}
