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

export type SettlementStatus =
  | "requested"
  | "offered"
  | "completed"
  | "cancelled";

export type SettlementRow = {
  id: string;
  network: string;
  stream_ref: string;
  locker_address: string;
  beneficiary_address: string;
  amount: number;
  status: SettlementStatus;
  tx_cbor: string | null;
  requested_by: string | null;
  offered_by: string | null;
  created_at: number;
  updated_at: number;
};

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
  requested_by TEXT,
  offered_by TEXT,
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
    this.migrate();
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

  getDemoState(network: string, key: string): string | undefined {
    const row = this.db
      .prepare("SELECT value FROM demo_state WHERE network = ? AND key = ?")
      .get(network, key) as { value: string } | undefined;
    return row?.value;
  }

  setDemoState(
    network: string,
    key: string,
    value: string,
    nowMs: number = Date.now(),
  ): void {
    this.db
      .prepare(
        `INSERT INTO demo_state (network, key, value, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(network, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(network, key, value, nowMs);
  }

  deleteDemoState(network: string, key: string): void {
    this.db
      .prepare("DELETE FROM demo_state WHERE network = ? AND key = ?")
      .run(network, key);
  }

  /** Add LV-15 columns to databases created by LV-13. */
  private migrate(): void {
    const columns = this.db
      .prepare("PRAGMA table_info(settlements)")
      .all() as Array<{ name: string }>;
    const names = new Set(columns.map((c) => c.name));
    if (!names.has("requested_by")) {
      this.db.exec("ALTER TABLE settlements ADD COLUMN requested_by TEXT");
    }
    if (!names.has("offered_by")) {
      this.db.exec("ALTER TABLE settlements ADD COLUMN offered_by TEXT");
    }
  }

  createSettlement(params: {
    id: string;
    network: string;
    streamRef: string;
    lockerAddress: string;
    beneficiaryAddress: string;
    amount: number;
    requestedBy: string;
    nowMs: number;
  }): void {
    this.db
      .prepare(
        `INSERT INTO settlements (
          id, network, stream_ref, locker_address, beneficiary_address,
          amount, status, tx_cbor, requested_by, offered_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'requested', NULL, ?, NULL, ?, ?)`,
      )
      .run(
        params.id,
        params.network,
        params.streamRef,
        params.lockerAddress,
        params.beneficiaryAddress,
        params.amount,
        params.requestedBy,
        params.nowMs,
        params.nowMs,
      );
  }

  getSettlement(id: string): SettlementRow | undefined {
    return this.db
      .prepare("SELECT * FROM settlements WHERE id = ?")
      .get(id) as unknown as SettlementRow | undefined;
  }

  listOpenSettlements(network: string): SettlementRow[] {
    return this.db
      .prepare(
        "SELECT * FROM settlements WHERE network = ? AND status IN ('requested', 'offered') ORDER BY created_at ASC",
      )
      .all(network) as unknown as SettlementRow[];
  }

  transitionSettlement(params: {
    id: string;
    network: string;
    from: SettlementStatus[];
    to: SettlementStatus;
    txCbor?: string | null;
    offeredBy?: string | null;
    nowMs: number;
  }): boolean {
    const placeholders = params.from.map(() => "?").join(", ");
    const result = this.db
      .prepare(
        `UPDATE settlements
         SET status = ?, tx_cbor = COALESCE(?, tx_cbor), offered_by = COALESCE(?, offered_by), updated_at = ?
         WHERE id = ? AND network = ? AND status IN (${placeholders})`,
      )
      .run(
        params.to,
        params.txCbor ?? null,
        params.offeredBy ?? null,
        params.nowMs,
        params.id,
        params.network,
        ...params.from,
      );
    return Number(result.changes) > 0;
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
